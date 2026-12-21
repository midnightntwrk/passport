// Offline recovery checks with a generated ledger snapshot for signing.
//
// Exercises the client-side halves of the recovery MIP: the BUSS split and
// reconstruction over the field (§5, §6), the share derivation in its
// tagged, length-prefixed form (§4), the trial-assignment fallback (§6
// step 1), the wrap container v1 (§8), and the challenge domain
// separation of the two new seam operations. The circuit behaviour matrix
// runs in the simulator (recovery-sim.ts); the end-to-end flow runs on a
// node (recovery-conformance.ts).

import { throws } from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

import { runScenario, step } from './runner.js';
import { AccountSim } from './sim.js';
import { pureCircuits } from '../wallet/contract.js';
import { deviceAtId, JubjubDevice, jubjubChallenges, k256Challenges, p256Challenges, JUBJUB_R, type CallContext } from '../wallet/signer.js';
import {
  recoveryKey,
  recoveryScalar,
  recoveryKeyHash,
  matchesRecoveryKeyHash,
  eqPoint,
  recoverSubmitChallenge,
  signRecoverSubmit,
  recoverSubmitArgs,
  readArtefactSet,
} from '../wallet/recovery-gate.js';
import {
  FQ,
  fieldToBytes,
  fieldFromBytes,
  wideReduce,
  guardianSecretFromPrf,
  newPaperKey,
  deriveShare,
  split,
  reconstruct,
  reconstructByTrial,
  sealWrap,
  openWrap,
  newRecoverySecret,
  newSessionNonce,
  WRAP_SIZE,
  type IndexedShare,
} from '../wallet/recovery.js';

function assert(cond: boolean, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
  console.log(`  ✓ ${label}`);
}

const eqBytes = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

await runScenario('recovery-offline', async () => {
  step('field encoding and the wide reduction (§2)');
  const s = newRecoverySecret();
  assert(s.field < FQ, 'secret is a field element');
  assert(fieldFromBytes(s.bytes) === s.field, 'canonical repr round-trips');
  assert(fieldToBytes(s.field).length === 32, 'repr is 32 bytes');
  throws(() => fieldFromBytes(new Uint8Array(32).fill(0xff)), /non-canonical field encoding/);
  const u = new Uint8Array(64).fill(0xff);
  assert(wideReduce(u) < FQ, 'wide reduction lands in the field');

  step('guardian secrets: three profiles, one share type (§3)');
  const addr = new Uint8Array(randomBytes(32));
  const sid = newSessionNonce();
  const prfA = guardianSecretFromPrf(new Uint8Array(randomBytes(32)));
  const prfB = guardianSecretFromPrf(new Uint8Array(randomBytes(32)));
  const paper = newPaperKey();
  assert(prfA !== prfB, 'distinct PRF outputs give distinct guardian secrets');
  assert(paper < FQ, 'a paper key is a field element');

  step('share derivation is tagged and input-separated (§4)');
  const sigma = deriveShare(sid, addr, prfA);
  assert(sigma === deriveShare(sid, addr, prfA), 'derivation deterministic');
  assert(sigma !== deriveShare(newSessionNonce(), addr, prfA), 'a fresh session moves every share');
  assert(sigma !== deriveShare(sid, new Uint8Array(randomBytes(32)), prfA), 'the account separates shares');
  assert(sigma !== deriveShare(sid, addr, prfB), 'the guardian secret separates shares');

  step('split and reconstruct: |phi| = n - t (§5, §8)');
  // Five guardians at threshold three (t = 2): phi has three entries.
  const guardians = [prfA, prfB, paper, newPaperKey(), guardianSecretFromPrf(new Uint8Array(randomBytes(32)))];
  const t = 2;
  const shares: IndexedShare[] = guardians.map((g, i) => ({
    index: i + 1,
    sigma: deriveShare(sid, addr, g),
  }));
  const phi = split(s.field, shares, t);
  assert(phi.length === guardians.length - t, '|phi| = n - t (five at threshold three publish three)');
  const quorum = [shares[0], shares[2], shares[4]];
  assert(reconstruct(phi, quorum, t) === s.field, 't+1 shares reconstruct the secret');
  assert(reconstruct(phi, [shares[1], shares[3], shares[0]], t) === s.field, 'any t+1 subset works');

  step('threshold behaviour (§9 REC-5, Testing)');
  let below = false;
  try {
    reconstruct(phi, [shares[0], shares[1]], t);
  } catch {
    below = true;
  }
  assert(below, 't shares refuse to reconstruct');
  const wrong: IndexedShare = { index: 3, sigma: (shares[2].sigma + 1n) % FQ };
  assert(
    reconstruct(phi, [shares[0], wrong, shares[4]], t) !== s.field,
    'one wrong share yields a wrong candidate (no identifiable abort)',
  );
  assert(
    reconstruct(phi, [shares[0], shares[2], shares[4]], t) === s.field,
    'substituting the correct share recovers',
  );
  // Removal effectiveness: a fresh session with the guardian excluded.
  const sid2 = newSessionNonce();
  const s2 = newRecoverySecret();
  const roster2 = guardians.slice(0, 4); // guardian 5 removed
  const shares2: IndexedShare[] = roster2.map((g, i) => ({
    index: i + 1,
    sigma: deriveShare(sid2, addr, g),
  }));
  const phi2 = split(s2.field, shares2, t);
  const staleShare: IndexedShare = { index: 4, sigma: deriveShare(sid, addr, guardians[4]) };
  assert(
    reconstruct(phi2, [shares2[0], shares2[1], staleShare], t) !== s2.field,
    'an excluded guardian share from a prior session contributes nothing (REC-5)',
  );

  step('trial assignment when the roster record is lost (§6 step 1)');
  const pk = recoveryKey(s.field).pk;
  const commitment = recoveryKeyHash(pk);
  const bare = [shares[4].sigma, shares[0].sigma, shares[2].sigma]; // shuffled, unindexed
  const hit = reconstructByTrial(phi, bare, t, guardians.length, (candidate) =>
    matchesRecoveryKeyHash(candidate, commitment),
  );
  assert(hit !== null && hit.secret === s.field, 'indices recovered by trial against the recovery key');
  const junk = [1n, 2n, 3n];
  assert(
    reconstructByTrial(phi, junk, t, guardians.length, (candidate) => matchesRecoveryKeyHash(candidate, commitment)) === null,
    'trial assignment fails cleanly on garbage shares',
  );

  step('gate key (§2): P = s·G, deterministic, binding, reduced into r_J');
  assert(eqPoint(pk, recoveryKey(s.bytes).pk), 'the key is the same from the field element and its canonical bytes');
  assert(!eqPoint(pk, recoveryKey(newRecoverySecret().field).pk), 'distinct secrets give distinct keys');
  assert(recoveryScalar(FQ - 1n) < JUBJUB_R, 'a secret above r_J is reduced into the scalar field');
  assert(eqPoint(recoveryKey(FQ - 1n).pk, recoveryKey(recoveryScalar(FQ - 1n)).pk), 'the reduction is what the key is computed over');
  throws(() => recoveryScalar(JUBJUB_R), /recovery secret reduces to zero/);

  step('artefact-set reader refuses an unknown version (§10)');
  {
    const fakeLedger = {
      recovery_version: 2n,
      recovery_key_hash: commitment,
      recovery_session: sid,
      recovery_phi_len: 3n,
      recovery_phi: { lookup: (k: bigint) => phi[Number(k) - 1] },
      recovery_wrap: new Uint8Array(64),
    };
    for (const version of [1n, 3n]) {
      throws(() => readArtefactSet({ ...fakeLedger, recovery_version: version }), /artefact set version .* is not implemented/);
    }
    const plainArray = Array.from(commitment) as unknown as Uint8Array;
    const overlong = Uint8Array.of(...commitment, 0);
    for (const hash of [new Uint8Array(32), commitment.slice(1), overlong, plainArray]) {
      throws(() => readArtefactSet({ ...fakeLedger, recovery_key_hash: hash }), /invalid recovery key hash/);
      assert(!matchesRecoveryKeyHash(s.field, hash), 'a malformed stored hash cannot match');
    }
    assert(!matchesRecoveryKeyHash(JUBJUB_R, commitment), 'a zero-reducing candidate cannot match');
    const v2 = readArtefactSet(fakeLedger);
    assert(v2.phi.length === 3 && v2.phi[0] === phi[0] && v2.phi[2] === phi[2], 'the v2 reader returns the shares in slot order');
    assert(eqBytes(v2.recoveryKeyHash, commitment), 'the reader returns the public hash');
    v2.recoveryKeyHash[0] ^= 1;
    assert(eqBytes(fakeLedger.recovery_key_hash, recoveryKeyHash(pk)), 'the returned digest is independent of the ledger');
  }

  step('wrap container v1 (§8)');
  const encSecret = new Uint8Array(randomBytes(32));
  const wrap = sealWrap(s.bytes, addr, encSecret);
  assert(wrap.length === WRAP_SIZE, 'container is 64 bytes');
  assert(wrap[0] === 0x01 && wrap[1] === 0x01, 'version and suite bytes');
  assert(wrap[62] === 0 && wrap[63] === 0, 'padding zeroed');
  const opened = openWrap(s.bytes, addr, wrap);
  assert(opened !== null && eqBytes(opened, encSecret), 'wrap opens under the recovery secret (REC-7)');
  assert(openWrap(newRecoverySecret().bytes, addr, wrap) === null, 'wrong secret is refused');
  assert(openWrap(s.bytes, new Uint8Array(randomBytes(32)), wrap) === null, 'wrap is bound to the account');
  const tampered = new Uint8Array(wrap);
  tampered[20] ^= 0x01;
  assert(openWrap(s.bytes, addr, tampered) === null, 'tampered ciphertext is refused');
  const badVersion = new Uint8Array(wrap);
  badVersion[0] = 0x02;
  assert(openWrap(s.bytes, addr, badVersion) === null, 'unknown version is refused, not best-effort parsed (§10)');

  step('cross-implementation vectors (buss-rs pins the same bytes)');
  {
    // Constants shared with buss-rs/tests/v1_vectors.rs: both
    // implementations must derive these exact bytes for these inputs.
    const vecGs = guardianSecretFromPrf(new Uint8Array(32).fill(0x11));
    assert(
      Buffer.from(fieldToBytes(vecGs)).toString('hex') ===
        '3ca3592cdd6ab2c6e2d451cbd96fedaf2ed95c58f1ad60e56bb6876ea4ebb617',
      'Profile A guardian secret matches the Rust fork',
    );
    const vecSigma = deriveShare(
      new Uint8Array(32).fill(0x33),
      new Uint8Array(32).fill(0x22),
      vecGs,
    );
    assert(
      Buffer.from(fieldToBytes(vecSigma)).toString('hex') ===
        '3ca7810ce096e24ff66e0e0bdd1389a8a9a837b4fa0a21f3720e4eb71e366c07',
      'v1 share derivation matches the Rust fork',
    );

    step('independent SHA-256 vectors for the v2 commitment and recovery signatures');
    // Encode the v2 transcript independently of the Compact hash helpers.
    const G = (k: bigint) => pureCircuits.compute_public_point_with_jubjub(k);
    const vecAddr = { bytes: new Uint8Array(32).fill(0x22) };
    const sha = (...parts: Uint8Array[]) => createHash('sha256').update(Buffer.concat(parts)).digest();
    const tag = (value: string) => {
      const bytes = Buffer.alloc(64);
      bytes.write(value, 'ascii');
      return sha(bytes);
    };
    const point = (k: bigint) => Buffer.concat([fieldToBytes(G(k).x), fieldToBytes(G(k).y)]);
    const hash = (k: bigint) => sha(tag('midnight:account:recovery:key:jubjub:v1'), point(k));
    const current = recoveryKeyHash(G(1n)), next = recoveryKeyHash(G(5n));
    assert(eqBytes(current, hash(1n)) && eqBytes(next, hash(5n)), 'hash binds the scheme and both canonical coordinates');
    assert(Buffer.from(current).toString('hex') === '4be9ea705950effe35980374950c32063e058ca09c0eb11ed991d57db6c9c902',
      'JubJub recovery commitment vector for G');

    // The publication suffix is common to all owners. The Jubjub arm also
    // binds a nonce point before the owner and a grind nonce at the end.
    const session = Buffer.alloc(32, 0x33), wrapped = Buffer.alloc(64, 0x44);
    const slots = [11n, 22n, 33n, 44n] as const;
    const payload = [next, session, ...slots, 4n, wrapped, 7n] as const;
    const le64 = (x: bigint) => {
      const out = Buffer.alloc(8);
      out.writeBigUInt64LE(x);
      return out;
    };
    const suffix = [hash(5n), session, ...slots.map(fieldToBytes), Buffer.of(4), wrapped, le64(7n)];
    const pubJ = pureCircuits.challenge_publish_recovery_session_with_jubjub(vecAddr, G(2n), G(1n), ...payload, 9n);
    assert(eqBytes(pubJ, sha(tag('midnight:account:auth:v2:publish_recovery_session'),
      vecAddr.bytes, point(2n), point(1n), ...suffix, le64(9n))), 'Jubjub v2 publication vector');
    // The foreign coordinates occupy the full 256 bits. Preserve them
    // without reducing modulo the Compact field.
    const le256 = (x: bigint) => Buffer.from(x.toString(16).padStart(64, '0'), 'hex').reverse();
    for (const [scheme, owner, publish] of [
      ['k1', pureCircuits.compute_public_point_with_k256(1n), pureCircuits.challenge_publish_recovery_session_with_k256],
      ['r1', pureCircuits.compute_public_point_with_p256(1n), pureCircuits.challenge_publish_recovery_session_with_p256],
    ] as const) {
      const expected = sha(tag(`midnight:account:auth:${scheme}:v2:publish_recovery_session`),
        vecAddr.bytes, le256(owner.x), le256(owner.y), ...suffix);
      assert(eqBytes(publish(vecAddr, owner, ...payload), expected), `${scheme} v2 publication vector`);
    }

    const bindings = Buffer.alloc(28);
    bindings.writeUInt32LE(1);
    bindings.writeBigUInt64LE(7n, 4);
    bindings.writeBigUInt64LE(1_800_000_000n, 12);
    const vecChallenge = pureCircuits.challenge_recover_submit(
      vecAddr, current, G(2n), G(3n), G(4n), next, 1n, 7n, 1_800_000_000n, 0n,
    );
    assert(eqBytes(vecChallenge, sha(tag('midnight:account:recovery:submit:v2'), vecAddr.bytes,
      hash(1n), point(2n), point(3n), point(4n), hash(5n), bindings)), 'v2 challenge binds both hashes in order');
    assert(Buffer.from(vecChallenge).toString('hex') === 'a294b2cf9528c84d60a131c4b1aa6de12853f54457685457b935e84487a0a882',
      'v2 recovery challenge vector');
    assert(
      Buffer.from(pureCircuits.challenge_recover_cancel_with_jubjub(vecAddr, G(2n), G(1n), 7n, 0n)).toString('hex') ===
        'b44a176275e796dc11313d2d6c7ce80859e5cda5f5e37c738ae97b46745be14b',
      'recover_cancel jubjub challenge vector (R=2G, pk=1G, nonce 7, grind 0)',
    );
  }

  step('challenge domain separation for the new operations (AUTH-3)');
  const device = deviceAtId(JubjubDevice.generate(), 0n);
  const sim = await AccountSim.create({ initialRecoveryPk: pk, initialWrap: wrap, vetoWindowSeconds: 1n });
  const ctx: CallContext = { snapshot: sim.ledger(), contractAddress: addr, authNonce: 0n };
  const phiTuple: [bigint, bigint, bigint, bigint] = [phi[0], phi[1], phi[2], 0n];
  const publishBuilder = jubjubChallenges.publishRecoverySession(
    ctx, device.pk, pk, sid, phiTuple, 3n, wrap,
  );
  const cancelBuilder = jubjubChallenges.recoverCancel(ctx, device.pk);
  const auth = device.sign(publishBuilder, 0n);
  assert(
    !eqBytes(publishBuilder(auth.sig_r, auth.grind_nonce), cancelBuilder(auth.sig_r, auth.grind_nonce)),
    'publish and cancel tags separate',
  );
  const publication = { owner: 1n, pk, sid, slots: phiTuple, length: 3n, wrap };
  const challenges = ({ owner, pk, sid, slots, length, wrap }: typeof publication) => {
    const args = [pk, sid, slots, length, wrap] as const;
    return {
      jubjub: jubjubChallenges.publishRecoverySession(ctx, pureCircuits.compute_public_point_with_jubjub(owner), ...args)(
        auth.sig_r, auth.grind_nonce),
      k256: k256Challenges.publishRecoverySession(ctx, pureCircuits.compute_public_point_with_k256(owner), ...args),
      p256: p256Challenges.publishRecoverySession(ctx, pureCircuits.compute_public_point_with_p256(owner), ...args),
    };
  };
  const original = challenges(publication);
  function checkBinding(field: string, change: Partial<typeof publication>) {
    const changed = challenges({ ...publication, ...change });
    for (const arm of ['jubjub', 'k256', 'p256'] as const) {
      assert(!eqBytes(original[arm], changed[arm]), `${arm} publication binds ${field}`);
    }
  }
  checkBinding('device key', { owner: 2n });
  checkBinding('recovery key', { pk: recoveryKey(s2.field).pk });
  checkBinding('session nonce', { sid: sid2 });
  checkBinding('phi length', { length: 4n });
  checkBinding('wrap', { wrap: tampered });
  for (let i = 0; i < phiTuple.length; i++) {
    const slots: typeof phiTuple = [...phiTuple];
    slots[i] ^= 1n;
    checkBinding(`phi slot ${i + 1}`, { slots });
  }

  step('the recover-gate challenge (§6 step 4): its own tag, every binding live');
  {
    const successor = JubjubDevice.generate();
    const nextPk = recoveryKey(newRecoverySecret().field).pk;
    const build = recoverSubmitChallenge(ctx, pk, successor.pk, nextPk, 1n, 1_800_000_000n);
    const r1 = JubjubDevice.generate().pk;
    const r2 = JubjubDevice.generate().pk;
    const base = build(r1, r2, 0n);
    assert(!eqBytes(base, publishBuilder(r1, 0n)) && !eqBytes(base, cancelBuilder(r1, 0n)), 'submit tag separates from publish and cancel');
    assert(!eqBytes(base, build(r2, r1, 0n)), 'the two nonce points are bound in order');
    assert(!eqBytes(base, recoverSubmitChallenge(ctx, pk, successor.pk, nextPk, 1n, 1_800_000_001n)(r1, r2, 0n)), 'the wall-clock bound is bound');
    assert(!eqBytes(base, recoverSubmitChallenge(ctx, pk, successor.pk, nextPk, 2n, 1_800_000_000n)(r1, r2, 0n)), 'the post-bump epoch is bound');
    assert(!eqBytes(base, recoverSubmitChallenge({ ...ctx, authNonce: 1n }, pk, successor.pk, nextPk, 1n, 1_800_000_000n)(r1, r2, 0n)), 'the authorisation nonce is bound');
    assert(!eqBytes(base, recoverSubmitChallenge(ctx, pk, JubjubDevice.generate().pk, nextPk, 1n, 1_800_000_000n)(r1, r2, 0n)), 'the successor key is bound');
    assert(!eqBytes(base, recoverSubmitChallenge(ctx, pk, successor.pk, recoveryKey(newRecoverySecret().field).pk, 1n, 1_800_000_000n)(r1, r2, 0n)), "the successor recovery key P' is bound");
    assert(!eqBytes(base, recoverSubmitChallenge(ctx, nextPk, successor.pk, nextPk, 1n, 1_800_000_000n)(r1, r2, 0n)), 'the stored recovery key is bound');

    step('a submission hands the prover the opening and signatures without the signing secrets (REC-6, REC-11)');
    const auth2 = signRecoverSubmit(recoveryKey(s.field), successor, build, {
      successorRecoveryPk: nextPk, expectedEpoch: 0n, expectedNonce: 0n, nowUpper: 1_800_000_000n,
    });
    const args = recoverSubmitArgs(auth2);
    assert(args.length === 11 && eqPoint(auth2.recovery_pk, pk), 'the prover receives the correct opening');
    assert(!args.includes(s.field) && !args.includes(recoveryScalar(s.field)) && !args.includes(successor.sk), 'no scalar secret among the arguments');
    assert(auth2.sig_s_recovery < JUBJUB_R && auth2.sig_s_successor < JUBJUB_R, 'both response scalars are canonical');
    assert(bytesBelowOrder(build(auth2.sig_r_recovery, auth2.sig_r_successor, auth2.grind_nonce)), 'the ground challenge reads below r_J');
  }
});

function bytesBelowOrder(h: Uint8Array): boolean {
  let v = 0n;
  for (let i = h.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(h[i]);
  return v < JUBJUB_R;
}
