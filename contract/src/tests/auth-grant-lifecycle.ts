// Execute the schema-6 Compact issuers and revocation paths against local ledger state.
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ChargedState, CompactTypeUnsignedInteger, StateValue } from '@midnight-ntwrk/compact-runtime';
import { pureCircuits as c } from '../wallet/contract.js';
import { authenticationPolicy, signAuthenticationIssue } from '../wallet/authentication-grant.js';
import { bytesToHex, hexToBytes } from '../wallet/hex.js';
import {
  authArgs, JubjubDevice, K256Device, K256Grantee, jubjubChallenges, k256Challenges,
  originHash, scopeArgs, scopeDigest, spendScope, type AnyDevice,
} from '../wallet/signer.js';
import { p256Challenges } from '../wallet/signer-p256.js';
import { softwarePasskey } from './p256-fixtures.js';
import { AccountSim } from './sim.js';

const random = (n = 32) => new Uint8Array(randomBytes(n));
const loadVector = (name: string) => JSON.parse(readFileSync(
  new URL(`../../../docs/mps-mip/mips/${name}`, import.meta.url), 'utf8'));
const issuance = loadVector('grant-authentication-issuance-vector.json');
const vectorScope = issuance.scope;
const addr = (s: string) => ({ bytes: hexToBytes(s) });
const asLE = (s: string) => BigInt('0x' + Buffer.from(s, 'hex').reverse().toString('hex'));
const point = (s: string) => ({ x: asLE(s.slice(0, 64)), y: asLE(s.slice(64)) });

const policy = c.derive_auth_grant_policy(addr(issuance.self), hexToBytes(vectorScope.scope_salt),
  hexToBytes(vectorScope.operation), BigInt(vectorScope.caller_count), addr(vectorScope.caller0), addr(vectorScope.caller1));
assert.equal(bytesToHex(policy), vectorScope.auth_policy);
const digest = c.derive_auth_grant_scope_digest(addr(issuance.self), hexToBytes(issuance.network.deployment_tag),
  policy, BigInt(vectorScope.expires_at));
assert.equal(bytesToHex(digest), vectorScope.scope_digest);
const challenge = c.challenge_issue_auth_grant_with_k256(addr(issuance.self),
  { ...point(issuance.owner.pk_xy_le), identity: false }, hexToBytes(issuance.grantee.grant_id), digest, BigInt(issuance.owner.auth_nonce));
assert.equal(bytesToHex(challenge), issuance.issuance.challenge);
const signedDigest = c.envelope_digest(BigInt(issuance.owner.envelope), challenge);
assert.equal(bytesToHex(signedDigest), issuance.issuance.signed_digest);
assert.ok(secp256k1.verify(new secp256k1.Signature(asLE(issuance.issuance.r_le), asLE(issuance.issuance.s_le)).toBytes(),
  signedDigest, secp256k1.Point.fromAffine(point(issuance.owner.pk_xy_le)).toBytes(), { prehash: false, lowS: false }));
for (const vector of loadVector('grant-authentication-hashcheck/owner-hash-vectors.json').vectors) {
  const args = [hexToBytes(vector.grant_id), hexToBytes(vector.scope_digest), BigInt(vector.owner_nonce)] as const;
  const owner = point(vector.owner_pk_xy_le);
  const h = vector.arm === 'v1'
    ? c.challenge_issue_auth_grant_with_jubjub(addr(vector.account), point(vector.R_xy_le), owner, ...args, BigInt(vector.grind_nonce))
    : c.challenge_issue_auth_grant_with_p256(addr(vector.account), { ...owner, identity: false }, ...args);
  assert.equal(bytesToHex(h), vector.challenge);
}

const origin = 'https://names.example';
const grantee = new K256Grantee(31n);
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest();
const usedSignInNonces = new Set<string>();
// Each probe is a fresh, correctly signed base §10 fixture. Its fixed origin, chain,
// time window and fresh nonce isolate the chain-state predicate under test.
function ordinarySignIn(sim: AccountSim, id: Uint8Array, incarnation: bigint): boolean {
  const host = new URL(origin).host;
  const now = (t: number) => new Date(t * 1000).toISOString();
  const message = [
    `${host} wants you to sign in with your Midnight account:`, sim.addressHex, '',
    `URI: ${origin}/login`, 'Version: 1', 'Chain ID: midnight:undeployed',
    `Nonce: ${bytesToHex(random(16))}`, `Issued At: ${now(sim.now)}`,
    `Expiration Time: ${now(sim.now + 60)}`, `Grant ID: ${bytesToHex(id)}`, `Incarnation: ${incarnation}`,
  ].join('\n');
  const domain = Buffer.alloc(64);
  domain.write('midnight:account:grant:signin:v1');
  const digest = sha256(Buffer.concat([domain, sha256(Buffer.from(message))]));
  const { sig } = grantee.sign(digest);
  assert.ok(secp256k1.verify(new secp256k1.Signature(sig.r, sig.s).toBytes(), sha256(digest),
    secp256k1.Point.fromAffine(grantee.pk).toBytes(), { prehash: false, lowS: false }));
  const [domainLine, account, blank, uri, version, chain, nonceLine, issuedLine, expiresLine, grantLine, incarnationLine] = message.split('\n');
  assert.equal(domainLine, host + ' wants you to sign in with your Midnight account:');
  assert.equal(account, sim.addressHex);
  assert.equal(blank, '');
  assert.equal(new URL(uri.slice('URI: '.length)).origin, origin);
  assert.equal(version, 'Version: 1');
  assert.equal(chain, 'Chain ID: midnight:undeployed');
  const nonce = nonceLine.slice('Nonce: '.length);
  assert.match(nonce, /^[a-zA-Z0-9]{32}$/);
  assert.ok(!usedSignInNonces.has(nonce));
  assert.equal(Date.parse(issuedLine.slice('Issued At: '.length)), sim.now * 1000);
  assert.ok(Date.parse(expiresLine.slice('Expiration Time: '.length)) > sim.now * 1000);
  const grantId = hexToBytes(grantLine.slice('Grant ID: '.length));
  assert.deepEqual(grantId, grantee.grantId(sim.address, originHash(origin), 1n));
  const ledger = sim.ledger();
  if (!ledger.grants.member(grantId)) return false;
  const ordinary = ledger.grants.lookup(grantId);
  const eligible = ordinary.active && ordinary.epoch === ledger.device_epoch && ordinary.gen === ledger.grant_generation
    && ordinary.issued_at === BigInt(incarnationLine.slice('Incarnation: '.length))
    && (ordinary.scope.expires_at === 0n || BigInt(sim.now) < ordinary.scope.expires_at);
  if (eligible) usedSignInNonces.add(nonce);
  return eligible;
}

// Set counters directly only to reach exhaustion in finite time. The generated
// ledger getter confirms the modified schema-6 field before running the real circuit.
function setCounter(sim: AccountSim, index: number, width: number, value: bigint) {
  const type = new CompactTypeUnsignedInteger((1n << BigInt(width * 8)) - 1n, width);
  const root = (sim.state as ChargedState).state.asArray()!;
  const modified = StateValue.newCell({ alignment: type.alignment(), value: type.toValue(value) });
  const array = (a: StateValue[]) => a.reduce((r, item) => r.arrayPush(item), StateValue.newArray());
  const flat = root.flatMap(row => row.asArray()!);
  flat[index] = modified;
  let start = 0;
  sim.state = new ChargedState(array(root.map(row => {
    const end = start + row.asArray()!.length;
    const replacement = array(flat.slice(start, end));
    start = end;
    return replacement;
  })));
}

async function lifecycle(owner: AnyDevice) {
  const birth = JubjubDevice.generate();
  const bootSalt = random();
  const sim = await AccountSim.createDormant({
    initialRecoveryPk: birth.pk, initialWrap: random(64), vetoWindowSeconds: 3n,
  }, owner.bootCommitment(bootSalt));
  const activationFields = owner.arm === 'jubjub' ? [] : owner.arm === 'k256' ? [owner.envelope] : [owner.policy];
  await sim.call(`activate_initial_device_with_${owner.arm}`, owner.pk, bootSalt, ...activationFields);
  let counter = 0n;
  const id = grantee.grantId(sim.address, originHash(origin), 1n);
  const callers = [vectorScope.caller0, vectorScope.caller1];
  const operation = hexToBytes(vectorScope.operation);
  const authArgsFor = async (salt: Uint8Array, expiresAt: number, audience = callers, network = sim.ledger().network_context) => {
    const p = authenticationPolicy(sim.address, { operation: vectorScope.operation, callers: audience, expires_at: expiresAt }, salt);
    const hash = c.derive_auth_grant_scope_digest({ bytes: sim.address }, network, p.policy, BigInt(expiresAt));
    const auth = await signAuthenticationIssue(owner, sim.address, id, hash, sim.ledger().auth_nonce, counter);
    return [id, operation, p.count, p.c0, p.c1, BigInt(expiresAt), salt, ...authArgs(auth)];
  };
  const submitAuth = async (args: unknown[]) => {
    await sim.call(`issue_auth_grant_with_${owner.arm}`, ...args);
    counter++;
  };
  const issueAuth = async (expiresAt = 0) => submitAuth(await authArgsFor(random(), expiresAt));
  async function ordinaryArgs(v3: boolean, expiresAt = 0n) {
    const salt = random();
    const scope = spendScope({ withdrawUnshielded: !v3, withdrawUnshieldedToContract: v3,
      recipientKind: 0n, color: random(), cap: 10n, expiresAt });
    const hash = scopeDigest(salt, scope), ctx = sim.callContext();
    const builder = v3 ? 'issueGrantV3' : 'issueGrant';
    const auth = owner.arm === 'jubjub'
      ? owner.sign(jubjubChallenges[builder](ctx, owner.pk, id, hash), counter)
      : await owner.sign((owner.arm === 'k256' ? k256Challenges : p256Challenges)[builder](ctx, owner.pk, id, hash), counter);
    return [id, ...scopeArgs(scope), salt, ...authArgs(auth)];
  }
  const submitOrdinary = async (v3: boolean, args: unknown[]) => {
    await sim.call(`issue_grant${v3 ? '_v3' : ''}_with_${owner.arm}`, ...args);
    counter++;
  };
  const issueOrdinary = async (v3: boolean, expiresAt = 0n) => submitOrdinary(v3, await ordinaryArgs(v3, expiresAt));
  async function revoke() {
    const ctx = sim.callContext();
    const auth = owner.arm === 'jubjub'
      ? owner.sign(jubjubChallenges.revokeGrant(ctx, owner.pk, id), counter)
      : await owner.sign((owner.arm === 'k256' ? k256Challenges : p256Challenges).revokeGrant(ctx, owner.pk, id), counter);
    await sim.call(`revoke_grant_with_${owner.arm}`, id, ...authArgs(auth));
    counter++;
  }

  const sample = await authArgsFor(random(), 0);
  // Exercise circuit validation below wallet preflight, using identical owner material.
  for (const [i, value, need] of [
    [1, new Uint8Array(32), /empty authentication operation/],
    [2, 0n, /caller count/], [2, 3n, /caller count/], [2, 1n, /second authentication caller/],
    [3, { bytes: new Uint8Array(32) }, /missing authentication caller/],
    [4, sample[3], /distinct and sorted/], [4, { bytes: new Uint8Array(32) }, /distinct and sorted/],
  ] as const) {
    const bad = sample.slice(); bad[i] = value;
    await assert.rejects(() => submitAuth(bad), need);
  }
  const reversed = sample.slice();
  [reversed[3], reversed[4]] = [sample[4], sample[3]];
  await assert.rejects(() => submitAuth(reversed), /distinct and sorted/);
  // These inputs are canonical yet no longer match the terms the owner signed.
  for (const [i, value] of [[1, random()], [3, { bytes: new Uint8Array(32).fill(0x55) }],
    [5, 10n], [6, random()]] as const) {
    const changed = sample.slice(); changed[i] = value;
    await assert.rejects(() => submitAuth(changed));
  }
  await assert.rejects(async () => submitAuth(await authArgsFor(random(), 0, callers, random())));
  assert.equal(sim.ledger().auth_nonce, 0n);
  assert.equal(sim.ledger().auth_grants.member(id), false);

  // Both successful signatures were made against the same prestate. Settling one
  // invalidates the competing transaction’s owner entry, nonce, and occupancy read.
  const racingOrdinary = await ordinaryArgs(false);
  await submitAuth(sample);
  const authRecord = sim.ledger().auth_grants.lookup(id);
  assert.deepEqual(authRecord, { epoch: 0n, gen: 0n, issued_at: 1n, nonce: 0n, active: true, expires_at: 0n,
    policy: c.derive_auth_grant_policy({ bytes: sim.address }, sample[6] as Uint8Array, operation, 2n,
      addr(callers[0]), addr(callers[1])) });
  assert.equal(sim.ledger().grants.member(id), false);
  assert.equal(ordinarySignIn(sim, id, authRecord.issued_at), false);
  await assert.rejects(() => submitOrdinary(false, racingOrdinary), /unknown device/);
  for (const v3 of [false, true]) await assert.rejects(() => issueOrdinary(v3), /grant already active/);
  assert.equal(sim.ledger().auth_nonce, 1n);
  await revoke();

  for (const v3 of [false, true]) {
    const racingAuth = await authArgsFor(random(), 0);
    await issueOrdinary(v3);
    const ordinary = sim.ledger().grants.lookup(id);
    assert.ok(ordinary.issued_at > authRecord.issued_at);
    assert.equal(sim.ledger().auth_grants.lookup(id).active, false);
    assert.equal(ordinarySignIn(sim, id, ordinary.issued_at), true);
    assert.equal(ordinarySignIn(sim, id, authRecord.issued_at), false);
    await assert.rejects(() => submitAuth(racingAuth), /unknown device/);
    await assert.rejects(() => issueAuth(), /grant already active/);
    await revoke();
    assert.equal(ordinarySignIn(sim, id, ordinary.issued_at), false);

    await issueAuth(sim.now - 1);
    const expired = sim.ledger().auth_grants.lookup(id);
    // A stale ordinary tombstone cannot shadow the occupying, expired authentication grant.
    await assert.rejects(() => issueOrdinary(v3), /grant already active/);
    await assert.rejects(() => issueAuth(), /grant already active/);
    assert.equal(ordinarySignIn(sim, id, expired.issued_at), false);
    await revoke();
    assert.deepEqual(sim.ledger().auth_grants.lookup(id), { ...expired, active: false });
    const nonce = sim.ledger().auth_nonce;
    await assert.rejects(() => revoke(), /grant not live/);
    assert.equal(sim.ledger().auth_nonce, nonce);
  }

  await issueOrdinary(true, BigInt(sim.now - 1));
  await assert.rejects(() => issueAuth(), /grant already active/);
  await assert.rejects(() => issueOrdinary(false), /grant already active/);
  await revoke();

  // Lexicographic ordering starts at byte zero. Numeric little-endian
  // comparison of this pair would produce the opposite result.
  const ordered = ['01' + 'ff'.repeat(31), '02' + '00'.repeat(31)];
  await submitAuth(await authArgsFor(random(), 0, ordered));
  await revoke();
  await submitAuth(await authArgsFor(random(), 0, [callers[0]]));
  assert.equal(sim.ledger().auth_grants.lookup(id).active, true);
  await revoke();
  if (owner.arm !== 'jubjub') return;
  // Exhaustion cannot reset issued_at or reactivate earlier epochs/generations.
  const before = sim.state;
  setCounter(sim, 9, 8, (1n << 64n) - 1n);
  assert.equal(sim.ledger().auth_nonce, (1n << 64n) - 1n);
  await assert.rejects(() => issueAuth(), /authorisation nonce exhausted/);
  sim.state = before;
  setCounter(sim, 15, 4, 0xffff_ffffn);
  assert.equal(sim.ledger().grant_generation, 0xffff_ffffn);
  const revokeAll = async () => {
    assert.equal(owner.arm, 'jubjub');
    const auth = owner.sign(jubjubChallenges.revokeAllGrants(sim.callContext(), owner.pk), counter);
    await sim.call('revoke_all_grants_with_jubjub', ...authArgs(auth));
    counter++;
  };
  await assert.rejects(revokeAll, /grant generation exhausted/);
  sim.state = before;

  await issueAuth();
  await revokeAll();
  assert.equal(sim.ledger().grant_generation, 1n);
  assert.equal(sim.ledger().auth_grants.member(id), false);
  await issueOrdinary(false);
  const old = sim.ledger().grants.lookup(id);
  // The reference revoke-all clears both maps. Retain the bytes in this fixture
  // to exercise the §10 predicate on the alternative MIP-permitted stale state.
  const ordinaryState = sim.state, ordinaryCounter = counter;
  setCounter(sim, 15, 4, old.gen + 1n);
  await issueAuth();
  assert.equal(ordinarySignIn(sim, id, old.issued_at), false);
  assert.equal(ordinarySignIn(sim, id, sim.ledger().auth_grants.lookup(id).issued_at), false);
  sim.state = ordinaryState;
  counter = ordinaryCounter;
  const successor = JubjubDevice.generate();
  await sim.recoverSubmit(birth, successor, JubjubDevice.generate().pk, BigInt(sim.now + 1));
  sim.advanceTime(10);
  const pending = sim.state;
  setCounter(sim, 7, 4, 0xffff_ffffn);
  assert.equal(sim.ledger().device_epoch, 0xffff_ffffn);
  await assert.rejects(() => sim.call('recover_finalise'), /device epoch exhausted/);
  sim.state = pending;
  await sim.call('recover_finalise');
  assert.equal(sim.ledger().device_epoch, 1n);
  assert.equal(ordinarySignIn(sim, id, old.issued_at), false);
  owner = successor;
  counter = 0n;
  await issueAuth();
  assert.ok(sim.ledger().auth_grants.lookup(id).issued_at > old.issued_at);
  assert.equal(sim.ledger().auth_grants.lookup(id).nonce, 0n);
  assert.equal(ordinarySignIn(sim, id, old.issued_at), false);
  assert.equal(ordinarySignIn(sim, id, sim.ledger().auth_grants.lookup(id).issued_at), false);
  await revoke();
  assert.equal(sim.ledger().auth_grants.lookup(id).active, false);
  // The obsolete ordinary record survives at its original epoch and incarnation.
  assert.deepEqual(sim.ledger().grants.lookup(id), old);
}

for (const owner of [JubjubDevice.generate(), K256Device.generate(), softwarePasskey().device]) {
  await lifecycle(owner);
}
console.log('PASS MIP-0033 authentication issuance vectors, all owner signatures, cross-map occupancy, §10 sign-in eligibility, revocation, and recovery.');
