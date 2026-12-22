// Schema 10 enrolments and issuer liveness in the generated Compact runtime.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createCallContext, createCircuitContext } from '@midnight-ntwrk/compact-runtime';
import { Contract, pureCircuits as c, type QualifiedCoin } from '../wallet/contract.js';
import { bytesToHex, hexToBytes } from '../wallet/hex.js';
import {
  authArgs, deviceAtId, grantAuthArgs, JubjubDevice, JubjubGrantee, K256Device, K256Grantee, K256_ENVELOPE_CONNECTOR,
  jubjubChallenges, k256Challenges, k256GrantChallenges, jubjubGrantChallenges, p256GrantChallenges,
  openingOf, originHash, type AnyGrantee, JUBJUB_R, bytesToBigIntLE,
  p256Challenges, scopeArgs, scopeDigest, spendScope, type AnyDevice, type EnrolledDevice,
} from '../wallet/signer.js';
import { coinId, makeWitnesses, withCoin, withSelectedCoin } from '../wallet/witnesses.js';
import { generateEncKeyPair, openInboxEntry, sealInboxEntry } from '../wallet/inbox.js';
import { recoverSubmitArgs, recoverSubmitChallenge, signRecoverSubmit } from '../wallet/recovery-gate.js';
import { softwarePasskey, TEST_ORIGIN } from './p256-fixtures.js';
import { approvalDomain } from '../wallet/approval.js';
import { signAuthenticationIssue } from '../wallet/authentication-grant.js';
import { AccountSim } from './sim.js';
import { proveWithdrawal } from './withdrawal-proofs.js';
import { predictChangeCoin, predictSentCoin } from './grant-coins.js';

const bytes = (value: number) => new Uint8Array(32).fill(value);
const color = bytes(2);
const recovery = new JubjubDevice(81n);
const create = () => AccountSim.create({
  initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n,
});

const vectors = JSON.parse(readFileSync(new URL('../../../docs/mps-mip/mips/schema-8-device-signing-vectors.json',
  import.meta.url), 'utf8'));

test('the documented schema 8 tuples reproduce the signing vectors independently of Compact', () => {
  // Encode the published field widths and order directly, without wallet or circuit helpers.
  function hash(tag: string, ...parts: Buffer[]) {
    const prefix = Buffer.alloc(32);
    prefix.write(tag, 'ascii');
    return createHash('sha256').update(Buffer.concat([prefix, ...parts])).digest('hex');
  }
  const v = vectors.viewingDomain;
  const versions = Buffer.alloc(24);
  versions.writeUInt32LE(v.epoch, 0);
  versions.writeUInt32LE(v.cursor, 4);
  versions.writeBigUInt64LE(BigInt(v.revision), 8);
  versions.writeBigUInt64LE(BigInt(v.view), 16);
  assert.equal(hash('passport:device:domain:v8', Buffer.from(v.network, 'hex'), Buffer.from(v.account, 'hex'), versions), v.hash);
  const inner = Buffer.from(vectors.inner, 'hex');
  for (const row of vectors.bindings) {
    const id = Buffer.alloc(2);
    id.writeUInt16LE(row.id);
    assert.equal(row.id === 0 ? vectors.inner : hash('passport:device:entry:v7', id, inner), row.entry);
    assert.equal(row.id === 0 ? vectors.inner : hash('passport:device:approval:v7', id, inner), row.approval);
    assert.equal(hash('passport:device:remove:v7', id), row.removal);
  }
});

test('schema 8 viewing domain and ID bindings match the published signing vectors', () => {
  const v = vectors.viewingDomain, inner = hexToBytes(vectors.inner);
  assert.equal(bytesToHex(c.device_approval_domain(hexToBytes(v.network), { bytes: hexToBytes(v.account) },
    BigInt(v.epoch), BigInt(v.cursor), BigInt(v.revision), BigInt(v.view)).bytes), v.hash);
  assert.deepEqual(vectors.bindings.map(row => row.id), [0, 0x1234]);
  for (const row of vectors.bindings) {
    const id = BigInt(row.id);
    assert.equal(bytesToHex(c.bind_device_entry(id, inner)), row.entry);
    assert.equal(bytesToHex(c.bind_device_challenge(id, inner)), row.approval);
    assert.equal(bytesToHex(c.device_removal_intent(id)), row.removal);
  }
});

async function enrol<D extends AnyDevice>(sim: AccountSim, device: D, id: bigint, counter = 0n) {
  const epoch = sim.ledger().device_epoch;
  const inner = deviceAtId(device, 0n).entryAt(sim.address, epoch, counter);
  await sim.authorised('add_device', (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, inner), [inner]);
  const bound = deviceAtId(device, id);
  assert.deepEqual(sim.ledger().devices.lookup(id), bound.entryAt(sim.address, epoch, counter));
  assert.equal(sim.ledger().next_device_id, id + 1n);
  return bound;
}

function remove(sim: AccountSim, id: bigint, owner = sim.device) {
  return sim.authorised('remove_device',
    (ctx, d) => jubjubChallenges.removeDevice(ctx, d.pk, c.device_removal_intent(id)), [id], owner);
}

function propose(sim: AccountSim, device: EnrolledDevice<JubjubDevice>, inner: Uint8Array) {
  return sim.authorised('propose_rotation', (ctx, d) => jubjubChallenges.proposeRotation(ctx, d.pk, inner), [inner], device);
}

function confirmation(sim: AccountSim, replacement: EnrolledDevice<JubjubDevice>) {
  const pending = sim.ledger().pending_rotations.lookup(replacement.deviceId);
  return replacement.sign(jubjubChallenges.confirmRotation(sim.callContext(replacement), replacement.pk, pending), 0n);
}

async function confirm(sim: AccountSim, replacement: EnrolledDevice<JubjubDevice>) {
  await sim.submitApproval('confirm_rotation', [], replacement, confirmation(sim, replacement));
  return replacement;
}

async function rotate(sim: AccountSim, device: EnrolledDevice<JubjubDevice>, replacement = JubjubDevice.generate()) {
  const inner = deviceAtId(replacement, 0n).entryAt(sim.address, sim.ledger().device_epoch, 0n);
  await propose(sim, device, inner);
  return confirm(sim, deviceAtId(replacement, device.deviceId));
}

async function rejectsUnchanged(sim: AccountSim, call: () => Promise<unknown>, reason: RegExp) {
  const before = sim.state.state.encode();
  await assert.rejects(call, reason);
  assert.deepEqual(sim.state.state.encode(), before);
}

test('a sole owner can use, overwrite and cancel a proposal that cannot be confirmed', async () => {
  const sim = await create(), owner = sim.device;
  const replacement = deviceAtId(JubjubDevice.generate(), 0n);
  const inner = replacement.entryAt(sim.address, 0n, 0n);
  await propose(sim, owner, replacement.entryAt(sim.address, 1n, 0n));
  await rejectsUnchanged(sim, () => confirm(sim, replacement), /rotation credential mismatch/);
  await sim.authorised('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, color), [color]);
  assert.deepEqual(sim.ledger().devices.lookup(0n), owner.entryAt(sim.address, 0n, 2n));
  await propose(sim, owner, inner);
  const stale = confirmation(sim, replacement);
  const submit = () => sim.call('confirm_rotation_with_jubjub', ...authArgs(stale));
  await rejectsUnchanged(sim, () => sim.call('confirm_rotation_with_jubjub',
    ...authArgs({ ...stale, use_counter: 1n })), /start at counter zero/);
  await rejectsUnchanged(sim, () => sim.authorised('rotate_enc_key',
    (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, color), [color], replacement), /unknown device entry/);
  await propose(sim, owner, bytes(0));
  assert.equal(sim.ledger().pending_rotations.isEmpty(), true);
  await rejectsUnchanged(sim, submit, /no pending rotation/);
  await rejectsUnchanged(sim, () => propose(sim, owner, bytes(0)), /no pending rotation/);
  await propose(sim, owner, inner);
  await rejectsUnchanged(sim, submit, /invalid signature|range error/);
  await confirm(sim, replacement);
  assert.equal(sim.ledger().pending_rotations.isEmpty(), true);
  assert.equal(sim.ledger().device_count, 1n);
  assert.equal(sim.ledger().device_nonces.lookup(0n), 6n);
  assert.deepEqual(sim.ledger().devices.lookup(0n), replacement.entryAt(sim.address, 0n, 1n));
  await rejectsUnchanged(sim, submit, /no pending rotation/);
  await rejectsUnchanged(sim, () => propose(sim, owner, inner), /unknown device entry/);
});

test('confirmation signs its own operation, account, epoch, candidate, nonce and ID', async () => {
  const sim = await create(), target = await sim.enrolDevice();
  const replacement = deviceAtId(JubjubDevice.generate(), target.deviceId);
  const inner = deviceAtId(replacement, 0n).entryAt(sim.address, 0n, 0n);
  await propose(sim, target, inner);
  const ctx = sim.callContext(target), pending = sim.ledger().pending_rotations.lookup(target.deviceId);
  const altered = [
    jubjubChallenges.proposeRotation(ctx, replacement.pk, pending),
    jubjubChallenges.confirmRotation({ ...ctx, contractAddress: bytes(42) }, replacement.pk, pending),
    jubjubChallenges.confirmRotation({ ...ctx, authNonce: ctx.authNonce - 1n }, replacement.pk, pending),
    jubjubChallenges.confirmRotation({ ...ctx, snapshot: { ...ctx.snapshot!, device_epoch: 1n } }, replacement.pk, pending),
    jubjubChallenges.confirmRotation(ctx, replacement.pk, bytes(7)),
  ];
  for (const challenge of altered) {
    const signed = replacement.sign(challenge, 0n);
    await rejectsUnchanged(sim, () => sim.call('confirm_rotation_with_jubjub', ...authArgs(signed)), /invalid signature|range error/);
  }
  const wrongId = deviceAtId(replacement, 0n).sign(jubjubChallenges.confirmRotation(ctx, replacement.pk, pending), 0n);
  await rejectsUnchanged(sim, () => sim.call('confirm_rotation_with_jubjub',
    ...authArgs({ ...wrongId, device_id: target.deviceId })), /invalid signature|range error/);
  await confirm(sim, replacement);
});

test('removal clears only the targeted proposal and recovery clears all remaining proposals', async () => {
  const sim = await create(), owner = sim.device, other = await sim.enrolDevice();
  const replacement = deviceAtId(JubjubDevice.generate(), 0n);
  const inner = replacement.entryAt(sim.address, 0n, 0n);
  await propose(sim, owner, inner);
  const removeOther = owner.sign(jubjubChallenges.removeDevice(sim.callContext(owner), owner.pk,
    c.device_removal_intent(other.deviceId)), 2n);
  await propose(sim, other, inner);
  const otherAuth = confirmation(sim, deviceAtId(replacement, other.deviceId));
  await sim.submitApproval('remove_device', [other.deviceId], owner, removeOther);
  assert.equal(sim.ledger().pending_rotations.member(other.deviceId), false);
  assert.deepEqual(sim.ledger().pending_rotations.lookup(0n), inner);
  await rejectsUnchanged(sim, () => sim.call('confirm_rotation_with_jubjub', ...authArgs(otherAuth)), /unknown device entry/);
  await sim.recoverSubmit(recovery, owner, JubjubDevice.generate().pk, BigInt(sim.now));
  const third = await sim.enrolDevice();
  await propose(sim, third, inner);
  const old = confirmation(sim, replacement);
  assert.equal(sim.ledger().pending_rotations.size(), 2n);
  sim.advanceTime(2);
  await sim.call('recover_finalise');
  assert.equal(sim.ledger().pending_rotations.isEmpty(), true);
  await rejectsUnchanged(sim, () => sim.call('confirm_rotation_with_jubjub', ...authArgs(old)), /no pending rotation/);
  assert.equal(sim.ledger().device_nonces.lookup(0n), 0n);
});

test('confirmation rejects weak replacement keys on all three arms without changing state', async () => {
  const sim = await create(), candidate = deviceAtId(JubjubDevice.generate(), 0n);
  const pending = candidate.entryAt(sim.address, 0n, 0n);
  await propose(sim, sim.device, pending);
  const auth = confirmation(sim, candidate);
  await rejectsUnchanged(sim, () => sim.call('confirm_rotation_with_jubjub',
    ...authArgs({ ...auth, pk: c.compute_public_point_with_jubjub(0n) })), /small order/);
  for (const key of [K256Device.generate(), softwarePasskey().device]) {
    const signer = deviceAtId(key, 0n);
    const signed = await signer.sign(pending, 0n);
    for (const identity of [true, false]) {
      const pk = { x: 0n, y: 0n, identity };
      // Both supported runtimes reject these before the zero-coordinate
      // assertion. The flagged identity fails on X, the other at decoding.
      const reason = identity
        ? /cannot extract the x-coordinate of the secp256[kr]1 identity point/
        : key.arm === 'p256' ? /expected value of type struct P256Auth<pk: Secp256r1Point/
          : /expected value of type Secp256k1Point/;
      await rejectsUnchanged(sim, () => sim.call(`confirm_rotation_with_${key.arm}`,
        ...authArgs({ ...signed, pk })), reason);
    }
  }
  await confirm(sim, candidate);
});

function revoke(sim: AccountSim, id: Uint8Array) {
  return sim.authorised('revoke_grant', (ctx, d) => jubjubChallenges.revokeGrant(ctx, d.pk, id), [id]);
}

// Both grant kinds share an ID namespace. Sign each use against the current
// record so a refusal tests issuer liveness with otherwise valid inputs.
function grant(sim: AccountSim, slot: bigint, grantee: AnyGrantee = new K256Grantee(72n)) {
  const origin = originHash(grantee.arm === 'p256' ? TEST_ORIGIN : 'https://app.example');
  const id = grantee.grantId(sim.address, origin, slot);
  const self = { bytes: sim.address };
  const salt = bytes(20 + Number(slot));
  const scope = spendScope({ withdrawUnshielded: true, color, cap: 10n, expiresAt: 0n,
    rpIdHash: grantee.arm === 'p256' ? grantee.policy.rp_id_hash : undefined });
  const network = sim.ledger().network_context;
  const operation = bytes(3), digest = bytes(4);
  const opening = { origin_hash: origin, slot, salt, count: 1n, c0: { bytes: bytes(5) }, c1: { bytes: bytes(0) } };
  const policy = c.derive_auth_grant_policy(self, salt, operation, opening.count, opening.c0, opening.c1);
  const authScope = c.derive_auth_grant_scope_digest(self, network, policy, 0n);
  const authIssue = { digest: authScope, args: [id, operation, opening.count, opening.c0, opening.c1, 0n, salt] };
  return {
    id, authIssue,
    issueSpend: (issuer: EnrolledDevice<JubjubDevice>) => sim.authorised('issue_grant',
      (ctx, d) => jubjubChallenges.issueGrant(ctx, d.pk, id, scopeDigest(salt, scope), scope.read),
      [id, ...scopeArgs(scope), salt], issuer),
    issueAuth: (issuer: EnrolledDevice<JubjubDevice>) => sim.authorised('issue_auth_grant',
      (ctx, d) => (r, grind) => c.challenge_issue_auth_grant_with_jubjub(
        approvalDomain(ctx, 'grant', id), r, d.pk, id, authScope, ctx.authNonce, grind),
      authIssue.args, issuer),
    async spend() {
      const record = sim.ledger().grants.lookup(id);
      const ctx = { contractAddress: sim.address, grantId: id, issuedAt: record.issued_at, grantNonce: record.nonce };
      const recipient = bytes(6);
      const auth = grantee.arm === 'jubjub'
        ? grantee.sign(jubjubGrantChallenges.withdrawUnshielded(ctx, grantee.pk, color, 1n, recipient))
        : await grantee.sign((grantee.arm === 'p256' ? p256GrantChallenges : k256GrantChallenges)
          .withdrawUnshielded(ctx, grantee.pk, color, 1n, recipient));
      // Each successful withdrawal in this fixture spends exactly one unit.
      const args = grantAuthArgs({ ...openingOf(scope, salt, origin, slot), spentPrev: record.nonce }, auth);
      await sim.call(`withdraw_unshielded_with_grant_${grantee.arm}`, color, 1n, { bytes: recipient }, ...args);
      assert.equal(sim.ledger().grants.lookup(id).nonce, record.nonce + 1n);
    },
    async authenticate() {
      assert.equal(grantee.arm, 'k256');
      const record = sim.ledger().auth_grants.lookup(id);
      const proof = grantee.sign(c.challenge_auth_grant_use_with_k256(
        self, grantee.pk, id, record.issued_at, network, opening.c0, operation, digest, record.nonce));
      const circuit = 'authenticate_with_grant_k256';
      const context = createCircuitContext({ circuitId: circuit, contractAddress: sim.addressHex,
        coinPublicKeyOrZswapState: sim.coinPk, contractState: sim.state, privateState: sim.privateState, time: sim.now });
      context.callContext = createCallContext(circuit, sim.addressHex, sim.coinPk, sim.state, sim.privateState, sim.now,
        undefined, { tag: 'contract', address: bytesToHex(opening.c0.bytes) });
      context.queryContexts[sim.addressHex] = context.callContext.currentQueryContext;
      const contract = new Contract(makeWitnesses({ ...proof, opening }));
      const result = await contract.provableCircuits[circuit](context, id, operation, digest);
      sim.state = result.context.callContext.currentQueryContext.state;
      assert.equal(sim.ledger().auth_grants.lookup(id).nonce, record.nonce + 1n);
    },
  };
}

for (const grantee of [JubjubGrantee.generate(), softwarePasskey().grantee]) {
  test(`${grantee.arm} spending checks the issuing ID in the circuit after removal`, async () => {
    const sim = await create(), issuer = await sim.enrolDevice();
    await sim.call('deposit_unshielded', color, 10n);
    const revoked = grant(sim, 0n, grantee), independent = grant(sim, 1n, grantee);
    await revoked.issueSpend(issuer);
    await independent.issueSpend(sim.device);
    await revoked.spend();
    await remove(sim, issuer.deviceId);
    await rejectsUnchanged(sim, revoked.spend, /grant issuer removed/);
    await independent.spend();
    assert.equal(sim.ledger().unshielded_balances.lookup(color), 8n);
  });
}

for (const counter of [0n, 4097n]) {
  test(`removal invalidates retained owner approvals at private counter ${counter}`, async () => {
    const sim = await create();
    await sim.call('deposit_unshielded', color, 10n);
    const device = await enrol(sim, sim.device, 1n, counter);
    const ctx = sim.callContext(device), recipient = bytes(7);
    const entry = sim.entryFor(deviceAtId(JubjubDevice.generate(), 0n));
    const salt = bytes(5), id = grant(sim, 0n).id;
    const scope = spendScope({ withdrawUnshielded: true, color, cap: 5n, expiresAt: 0n });
    // Capture everything before removal. No wallet lookup can reject on behalf of the circuit.
    const add = device.sign(jubjubChallenges.addDevice(ctx, device.pk, entry), counter);
    const spend = device.sign(jubjubChallenges.withdrawUnshielded(ctx, device.pk, color, 1n, recipient), counter);
    const issue = device.sign(jubjubChallenges.issueGrant(ctx, device.pk, id, scopeDigest(salt, scope), scope.read), counter);
    await remove(sim, device.deviceId);
    await rejectsUnchanged(sim, () => sim.call('add_device_with_jubjub', entry, ...authArgs(add)), /unknown device entry/);
    await rejectsUnchanged(sim, () => sim.call('withdraw_unshielded_with_jubjub',
      color, 1n, { bytes: recipient }, ...authArgs(spend)), /unknown device entry/);
    await rejectsUnchanged(sim, () => sim.call('issue_grant_with_jubjub',
      id, ...scopeArgs(scope), salt, ...authArgs(issue)), /unknown device entry/);
  });
}

test('a valid removal approval for an absent target leaves both live IDs unchanged', async () => {
  const sim = await create(), owner = sim.device;
  await sim.enrolDevice();
  const target = 2n;
  const signed = owner.sign(jubjubChallenges.removeDevice(sim.callContext(owner), owner.pk,
    c.device_removal_intent(target)), 1n);
  await rejectsUnchanged(sim, () => sim.call('remove_device_with_jubjub', target, ...authArgs(signed)), /unknown device entry/);
});

test('equal keys at equal counters sign both caller and removal target IDs', async () => {
  const sim = await create();
  assert.equal(sim.ledger().next_device_id, 1n);
  await assert.rejects(remove(sim, 0n), /last device/);
  const key = JubjubDevice.generate();
  const first = await enrol(sim, key, 1n);
  const second = await enrol(sim, key, 2n);
  assert.notDeepEqual(sim.ledger().devices.lookup(1n), sim.ledger().devices.lookup(2n));
  await assert.rejects(remove(sim, 1n, first), /authorising device/);
  const signed = first.sign(jubjubChallenges.removeDevice(sim.callContext(first), first.pk, c.device_removal_intent(0n)), 0n);
  const before = sim.state.toString(false);
  await assert.rejects(sim.call('remove_device_with_jubjub', 0n, ...authArgs({ ...signed, device_id: 2n })),
    /invalid signature|range error/);
  await assert.rejects(sim.call('remove_device_with_jubjub', 2n, ...authArgs(signed)), /invalid signature|range error/);
  assert.equal(sim.state.toString(false), before);
  await remove(sim, 1n, second);
  assert.equal(sim.ledger().devices.member(1n), false);
  assert.deepEqual(sim.ledger().devices.lookup(2n), second.entryAt(sim.address, 0n, 1n));
  await assert.rejects(remove(sim, 0n, first), /unknown device entry/);
  await enrol(sim, key, 3n);
});

test('rotation preserves grants and removing the issuer invalidates only its own grants', async () => {
  const sim = await create();
  await sim.call('deposit_unshielded', color, 100n);
  const issuer = await enrol(sim, sim.device, 1n);
  const spend = grant(sim, 0n), auth = grant(sim, 1n);
  const otherSpend = grant(sim, 2n), otherAuth = grant(sim, 3n);
  await spend.issueSpend(issuer);
  await auth.issueAuth(issuer);
  await otherSpend.issueSpend(sim.device);
  await otherAuth.issueAuth(sim.device);
  for (const { id } of [spend, auth]) assert.equal(sim.ledger().grant_issuers.lookup(id), 1n);
  for (const { id } of [otherSpend, otherAuth]) assert.equal(sim.ledger().grant_issuers.lookup(id), 0n);

  const ctx = sim.callContext();
  const pending = sim.device.sign(jubjubChallenges.removeDevice(ctx, sim.device.pk, c.device_removal_intent(1n)), 3n);
  const replacement = JubjubDevice.generate();
  const rotated = await rotate(sim, issuer, replacement);
  assert.deepEqual(sim.ledger().devices.lookup(1n), rotated.entryAt(sim.address, 0n, 1n));
  assert.equal(sim.ledger().next_device_id, 2n);
  await assert.rejects(remove(sim, 0n, issuer), /unknown device entry/);
  await spend.spend();
  await auth.authenticate();
  const laterSpend = grant(sim, 4n), laterAuth = grant(sim, 5n);
  await laterSpend.issueSpend(rotated);
  await laterAuth.issueAuth(rotated);
  await laterSpend.spend();
  await laterAuth.authenticate();
  await sim.submitApproval('remove_device', [1n], sim.device, pending);
  assert.equal(sim.ledger().grant_generation, 0n);
  assert.equal(sim.ledger().grants.lookup(spend.id).active, true);
  assert.equal(sim.ledger().auth_grants.lookup(auth.id).active, true);
  await assert.rejects(laterSpend.spend(), /grant issuer removed/);
  await assert.rejects(laterAuth.authenticate(), /grant issuer removed/);
  await assert.rejects(rotate(sim, rotated), /unknown device entry/);
  const next = await enrol(sim, replacement, 2n);
  await assert.rejects(spend.spend(), /grant issuer removed/);
  await assert.rejects(auth.authenticate(), /grant issuer removed/);
  await otherSpend.spend();
  await otherAuth.authenticate();

  await spend.issueSpend(next);
  await auth.issueAuth(next);
  for (const { id } of [spend, auth]) assert.equal(sim.ledger().grant_issuers.lookup(id), 2n);
  await spend.spend();
  await auth.authenticate();
  await remove(sim, 2n);
  // Switching kind on reissue must retire the record sharing the issuer link.
  await spend.issueAuth(sim.device);
  await auth.issueSpend(sim.device);
  assert.equal(sim.ledger().grants.member(spend.id), false);
  assert.equal(sim.ledger().auth_grants.member(auth.id), false);
  await spend.authenticate();
  await auth.spend();
});

test('one owner can revoke both grant kinds from every issuer, but other owners can issue again', async () => {
  const sim = await create(), other = await sim.enrolDevice();
  const spending = grant(sim, 0n), signIn = grant(sim, 1n);
  await spending.issueSpend(sim.device);
  await signIn.issueAuth(sim.device);
  await grant(sim, 2n).issueSpend(other);
  await grant(sim, 3n).issueAuth(other);
  const before = sim.ledger();
  assert.equal(before.grants.size(), 2n);
  assert.equal(before.auth_grants.size(), 2n);
  assert.equal(before.grant_issuers.size(), 4n);
  await sim.authorised('revoke_all_grants', (ctx, d) => jubjubChallenges.revokeAllGrants(ctx, d.pk), [], sim.device);
  const after = sim.ledger();
  assert.equal(after.grant_generation, before.grant_generation + 1n);
  assert.ok(after.grants.isEmpty() && after.auth_grants.isEmpty() && after.grant_issuers.isEmpty());
  await signIn.issueAuth(other);
  assert.equal(sim.ledger().grant_issuers.lookup(signIn.id), other.deviceId);
  await signIn.authenticate();
});

test('a signed removal survives repeated target rotations and cannot be replayed', async () => {
  const sim = await create();
  const target = await sim.enrolDevice();
  const id = target.deviceId;
  const owner = sim.device;
  const ctx = sim.callContext();
  const signed = owner.sign(jubjubChallenges.removeDevice(ctx, owner.pk, c.device_removal_intent(id)), 1n);
  const rotated = await rotate(sim, await rotate(sim, target));
  assert.equal(sim.ledger().device_nonces.lookup(id), 4n);
  assert.equal(sim.ledger().device_nonces.lookup(0n), ctx.authNonce);
  const submit = () => sim.call('remove_device_with_jubjub', id, ...authArgs(signed));
  await submit();
  assert.equal(sim.ledger().device_nonces.lookup(0n), ctx.authNonce + 1n);
  assert.equal(sim.ledger().device_nonces.member(id), false);
  await rejectsUnchanged(sim, submit, /unknown device entry/);
  assert.equal(sim.ledger().devices.member(id), false);
  await assert.rejects(rotate(sim, rotated), /unknown device entry/);
});

for (const kind of ['ordinary', 'authentication']) {
  test(`issuer rotation during ${kind} grant revocation keeps the grant ID`, async () => {
    const sim = await create();
    const issuer = await sim.enrolDevice();
    const g = grant(sim, 0n);
    if (kind === 'ordinary') await g.issueSpend(issuer);
    else await g.issueAuth(issuer);
    const record = () => (kind === 'ordinary' ? sim.ledger().grants : sim.ledger().auth_grants).lookup(g.id);
    const issuedAt = record().issued_at;
    const owner = sim.device;
    const signed = owner.sign(jubjubChallenges.revokeGrant(sim.callContext(), owner.pk, g.id), 1n);
    await rotate(sim, issuer);
    if (kind === 'ordinary') {
      await sim.call('deposit_unshielded', color, 5n);
      await g.spend();
    } else await g.authenticate();
    await sim.call('revoke_grant_with_jubjub', g.id, ...authArgs(signed));
    assert.equal(record().issued_at, issuedAt);
    assert.equal(record().active, false);
    assert.equal(sim.ledger().devices.member(issuer.deviceId), true);
  });
}

for (const changeKind of [false, true]) {
  test(`pending revocation cannot touch a replacement grant (change kind: ${changeKind})`, async () => {
    const sim = await create();
    const issuer = await sim.enrolDevice(), owner = sim.device;
    const g = grant(sim, 0n);
    await g.issueSpend(issuer);
    const old = sim.ledger().grants.lookup(g.id);
    const approval = owner.sign(jubjubChallenges.revokeGrant(sim.callContext(owner), owner.pk, g.id), 1n);
    await sim.authorised('revoke_grant', (ctx, d) => jubjubChallenges.revokeGrant(ctx, d.pk, g.id), [g.id], issuer);
    if (changeKind) await g.issueAuth(issuer);
    else await g.issueSpend(issuer);
    const record = (changeKind ? sim.ledger().auth_grants : sim.ledger().grants).lookup(g.id);
    assert.ok(record.issued_at > old.issued_at && record.active);
    assert.equal(sim.ledger().device_nonces.lookup(0n), 1n);
    const before = sim.state.state.encode();
    await assert.rejects(sim.call('revoke_grant_with_jubjub', g.id, ...authArgs(approval)), /invalid signature|range error/);
    assert.deepEqual(sim.state.state.encode(), before);
  });
}

test('two different actions signed at the same enrolment nonce cannot both execute', async () => {
  const sim = await create(), owner = sim.device;
  const target = await sim.enrolDevice();
  const ctx = sim.callContext(owner);
  const removal = owner.sign(jubjubChallenges.removeDevice(ctx, owner.pk, c.device_removal_intent(target.deviceId)), 1n);
  const key = bytes(11);
  const change = owner.sign(jubjubChallenges.rotateEncKey(ctx, owner.pk, key), 1n);
  await sim.submitApproval('rotate_enc_key', [key], owner, change);
  await rejectsUnchanged(sim, () => sim.submitApproval('remove_device', [target.deviceId], owner, removal), /unknown device entry/);
  assert.equal(sim.ledger().devices.member(target.deviceId), true);
  assert.equal(sim.ledger().device_nonces.lookup(0n), ctx.authNonce + 1n);
});

test('a pending addition cannot silently acquire a different ID', async () => {
  const sim = await create(), owner = sim.device;
  const other = await sim.enrolDevice();
  const entry = sim.entryFor(deviceAtId(JubjubDevice.generate(), 0n));
  const signed = owner.sign(jubjubChallenges.addDevice(sim.callContext(), owner.pk, entry), 1n);
  await sim.authorised('add_device', (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, entry), [entry], other);
  await assert.rejects(sim.call('add_device_with_jubjub', entry, ...authArgs(signed)), /invalid signature|range error/);
  assert.equal(sim.ledger().next_device_id, 3n);
  assert.equal(sim.ledger().device_nonces.lookup(0n), 1n);
});

test('rotating away and back to a credential never restores an old approval', async () => {
  const sim = await create();
  const signer = await sim.enrolDevice();
  // Match the use counter after confirmation so the nonce alone rejects replay.
  await sim.authorised('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, color), [color], signer);
  const signed = signer.sign(jubjubChallenges.removeDevice(sim.callContext(signer), signer.pk, c.device_removal_intent(0n)), 1n);
  await rotate(sim, await rotate(sim, signer), deviceAtId(signer, 0n));
  assert.deepEqual(sim.ledger().devices.lookup(1n), signer.entryAt(sim.address, 0n, 1n));
  assert.equal(sim.ledger().device_nonces.lookup(1n), 5n);
  await assert.rejects(sim.call('remove_device_with_jubjub', 0n, ...authArgs(signed)), /invalid signature|range error/);
  assert.equal(sim.ledger().device_count, 2n);
});

test('same key, ID and nonce in a recovered epoch cannot revive a prior signature', async () => {
  const sim = await create(), owner = sim.device;
  const entry = bytes(11);
  const signed = owner.sign(jubjubChallenges.rotateEncKey(sim.callContext(), owner.pk, entry), 0n);
  await sim.recoverSubmit(recovery, owner, JubjubDevice.generate().pk, BigInt(sim.now));
  sim.advanceTime(2);
  await sim.call('recover_finalise');
  assert.equal(sim.ledger().device_nonces.lookup(0n), 0n);
  await assert.rejects(sim.call('rotate_enc_key_with_jubjub', entry, ...authArgs(signed)), /invalid signature|range error/);
  await sim.authorised('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, entry), [entry]);
});

function changeViewingKey(sim: AccountSim, key: Uint8Array) {
  return sim.authorised('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, key), [key]);
}

// A stale Jubjub challenge can fail the scalar conversion before verification.
// Pick a valid approval whose recomputed challenge also fits, so the test
// specifically exercises the signature assertion.
function canonicalAfterRotation<T>(sign: () => T, recompute: (approval: T) => Uint8Array): T {
  for (let attempt = 0; attempt < 1024; attempt++) {
    const approval = sign();
    if (bytesToBigIntLE(recompute(approval)) < JUBJUB_R) return approval;
  }
  assert.fail('could not prepare a canonical challenge for both viewing revisions');
}

function nextViewingDomain(sim: AccountSim) {
  const state = sim.ledger();
  return c.device_approval_domain(state.network_context, { bytes: sim.address }, state.device_epoch, 0n, 0n, state.view_revision + 1n);
}

// ID 0 has already authorised the enrolment. Its nonce differs from ID 1's,
// so looking up the initial device's nonce by mistake fails the signature.
function testSecondDevice<D extends AnyDevice>(operation: string, key: D,
  run: (sim: AccountSim, device: EnrolledDevice<D>, circuit: string) => Promise<void>, uses = 1n) {
  const name = `${operation}_with_${key.arm}`;
  const envelope = key.arm === 'k256' && key.envelope === K256_ENVELOPE_CONNECTOR ? ' (connector)' : '';
  test(`${name}${envelope} consumes only ID 1's entry and nonce`, async () => {
    const sim = await create(), device = await enrol(sim, key, 1n);
    const before = sim.ledger();
    assert.equal(before.device_nonces.lookup(0n), 1n);
    assert.equal(before.device_nonces.lookup(1n), 0n);
    await run(sim, device, name);
    const after = sim.ledger();
    assert.equal(after.device_nonces.lookup(1n), uses);
    assert.deepEqual(after.devices.lookup(1n), device.entryAt(sim.address, after.device_epoch, uses));
    assert.equal(after.device_nonces.lookup(0n), before.device_nonces.lookup(0n));
    assert.deepEqual(after.devices.lookup(0n), before.devices.lookup(0n));
  });
}

// Connector signatures are admitted for K256 devices, unlike spend grants.
for (const key of [JubjubDevice.generate(), K256Device.generate(), K256Device.generateConnector(), softwarePasskey().device]) {
  for (const toContract of [false, true]) {
    const operation = toContract ? 'withdraw_shielded_to_contract' : 'withdraw_shielded';
    const method = toContract ? 'withdrawShieldedToContract' : 'withdrawShielded';
    testSecondDevice(operation, key, async (sim, device, name) => {
      const recipient = bytes(9), coin = { nonce: bytes(4), color, value: 9n, mt_index: 1n };
      await sim.call('deposit_shielded', coin, new Uint8Array(192));
      const select = (input: QualifiedCoin) => {
        sim.privateState = withSelectedCoin(withCoin(sim.privateState, { ...input, mtIndex: input.mt_index }), input);
      };
      const withdraw = async (input: QualifiedCoin, amount: bigint, counter: bigint, signedColor = color) => {
        const ctx = sim.callContext(device);
        assert.equal(ctx.authNonce, counter);
        const auth = device.arm === 'jubjub'
          ? device.sign(jubjubChallenges[method](ctx, device.pk, recipient, signedColor, amount, input), counter)
          : await device.sign((device.arm === 'k256' ? k256Challenges : p256Challenges)
            [method](ctx, device.pk, recipient, signedColor, amount, input), counter);
        await sim.call(name, { bytes: recipient }, signedColor, amount, ...authArgs(auth));
        if (key.arm !== 'k256' || key.envelope !== K256_ENVELOPE_CONNECTOR) {
          await proveWithdrawal(sim, name, input.value > amount);
        }
        assert.ok(sim.privateState.spentCoins?.[coinId(input)]);
        const zswap = sim.lastZswap;
        assert.ok(zswap);
        assert.deepEqual(zswap.inputs, [input]);
        assert.equal(zswap.outputs.length, input.value > amount ? 2 : 1);
        const [sent, change] = zswap.outputs;
        assert.deepEqual(sent.coinInfo, predictSentCoin(input, amount));
        assert.equal(sent.recipient.is_left, !toContract);
        assert.deepEqual((toContract ? sent.recipient.right : sent.recipient.left).bytes, recipient);
        if (change) {
          assert.equal(change.recipient.is_left, false);
          assert.deepEqual(change.recipient.right.bytes, sim.address);
          assert.deepEqual(change.coinInfo, predictChangeCoin(input, amount));
          return change.coinInfo;
        }
      };

      select(coin);
      const store = structuredClone(sim.privateState);
      await rejectsUnchanged(sim, () => sim.withWitnessColor(coin.color, () => withdraw(coin, 5n, 0n, bytes(7))),
        /^CompactError: failed assert: shielded coin color mismatch$/);
      assert.deepEqual(sim.privateState, store);
      await rejectsUnchanged(sim, () => withdraw(coin, 10n, 0n),
        /^CompactError: failed assert: result of subtraction would be negative$/);
      assert.deepEqual(sim.privateState, store);

      const change = await withdraw(coin, 5n, 0n);
      assert.ok(change);
      // Give the returned change a simulated tree index for the next spend.
      const next = { ...change, mt_index: 2n };
      select(next);
      await withdraw(next, 4n, 1n);
    }, 2n);
  }
}

for (const key of [JubjubDevice.generate(), K256Device.generate(), softwarePasskey().device]) {
  test(`${key.arm} inbox append survives credential rotation but requires the current viewing revision`, async () => {
    const sim = await create(), old = generateEncKeyPair(), next = generateEncKeyPair();
    await changeViewingKey(sim, old.publicKey);
    const device = await enrol(sim, key, 1n);
    const coin = { color, nonce: bytes(3), value: 7n };
    const entry = sealInboxEntry(old.publicKey, coin);
    const name = `append_inbox_with_${device.arm}`;
    const sign = async (payload: Uint8Array, counter: bigint, beforeRotation = false) => {
      const ctx = sim.callContext(device);
      if (device.arm !== 'jubjub') return device.sign((device.arm === 'k256' ? k256Challenges : p256Challenges)
        .appendInbox(ctx, device.pk, payload), counter);
      const build = jubjubChallenges.appendInbox(ctx, device.pk, payload);
      if (!beforeRotation) return device.sign(build, counter);
      const nextDomain = nextViewingDomain(sim);
      return canonicalAfterRotation(() => device.sign(build, counter), auth => c.bind_device_challenge(device.deviceId,
        c.challenge_append_inbox_with_jubjub(nextDomain, auth.sig_r, device.pk, payload, ctx.authNonce, auth.grind_nonce)));
    };
    const valid = await sign(entry, 0n);
    const owner = await rotate(sim, sim.device);
    await sim.call(name, entry, ...authArgs(valid));
    const stale = await sign(entry, 1n, true);
    await sim.authorised('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, next.publicKey),
      [next.publicKey], owner);
    assert.equal(sim.ledger().device_nonces.lookup(1n), 1n);
    await rejectsUnchanged(sim, () => sim.call(name, entry, ...authArgs(stale)),
      device.arm === 'p256' ? /invalid WebAuthn signature/ : /invalid signature/);
    const fresh = sealInboxEntry(next.publicKey, coin);
    await sim.call(name, fresh, ...authArgs(await sign(fresh, 1n)));
    assert.equal(sim.ledger().inbox_count, 2n);
    assert.equal(openInboxEntry(next.secretKey, entry), null);
    assert.deepEqual(openInboxEntry(next.secretKey, sim.ledger().inbox.lookup(1n)), coin);
  });

  testSecondDevice('withdraw_unshielded_to_contract', key, async (sim, device, name) => {
    const recipient = bytes(9), amount = 5n;
    await sim.call('deposit_unshielded', color, 9n);
    const ctx = sim.callContext(device);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.withdrawUnshieldedToContract(ctx, device.pk, color, amount, recipient), 0n)
      : await device.sign((device.arm === 'k256' ? k256Challenges : p256Challenges)
        .withdrawUnshieldedToContract(ctx, device.pk, color, amount, recipient), 0n);
    await sim.call(name, color, amount, { bytes: recipient }, ...authArgs(auth));
    assert.equal(sim.ledger().unshielded_balances.lookup(color), 4n);
  });

  if (key.arm === 'k256' || key.arm === 'p256') {
    testSecondDevice('issue_auth_grant', key, async (sim, device, name) => {
      const { id, authIssue } = grant(sim, 0n);
      const auth = await signAuthenticationIssue(device, sim.callContext(device), id, authIssue.digest, 0n);
      await sim.call(name, ...authIssue.args, ...authArgs(auth));
      assert.ok(sim.ledger().auth_grants.member(id));
      assert.equal(sim.ledger().grant_issuers.lookup(id), 1n);
    });
  }

  if (key.arm === 'p256') {
    testSecondDevice('issue_grant_v3', key, async (sim, device, name) => {
      const { id } = grant(sim, 0n), salt = bytes(5);
      const scope = spendScope({ withdrawUnshieldedToContract: true, recipient: bytes(9), color, cap: 5n, expiresAt: 0n });
      const challenge = p256Challenges.issueGrantV3(sim.callContext(device), device.pk, id, scopeDigest(salt, scope), scope.read);
      await sim.call(name, id, ...scopeArgs(scope), salt, ...authArgs(await device.sign(challenge, 0n)));
      assert.ok(sim.ledger().grants.member(id));
      assert.equal(sim.ledger().grant_issuers.lookup(id), 1n);
    });
  }

  if (key.arm === 'k256') {
    testSecondDevice('add_device', key, async (sim, device, name) => {
      const added = JubjubDevice.generate();
      const inner = sim.entryFor(deviceAtId(added, 0n));
      const auth = device.sign(k256Challenges.addDevice(sim.callContext(device), device.pk, inner), 0n);
      await sim.call(name, inner, ...authArgs(auth));
      assert.deepEqual(sim.ledger().devices.lookup(2n), sim.entryFor(deviceAtId(added, 2n)));
      assert.equal(sim.ledger().device_nonces.lookup(2n), 0n);
    });

    testSecondDevice('recover_cancel', key, async (sim, device, name) => {
      await sim.recoverSubmit(recovery, JubjubDevice.generate(), JubjubDevice.generate().pk, BigInt(sim.now));
      assert.ok(sim.ledger().pending_recovery);
      const auth = device.sign(k256Challenges.recoverCancel(sim.callContext(device), device.pk), 0n);
      await sim.call(name, ...authArgs(auth));
      assert.equal(sim.ledger().pending_recovery, false);
      assert.equal(sim.ledger().pending_not_before, 0n);
    });

    testSecondDevice('publish_recovery_session', key, async (sim, device, name) => {
      const pk = JubjubDevice.generate().pk, session = bytes(7), wrap = new Uint8Array(64);
      const phi = [1n, 2n, 0n, 0n] as const;
      const challenge = k256Challenges.publishRecoverySession(sim.callContext(device), device.pk, pk, session, phi, 2n, wrap);
      await sim.call(name, pk, session, ...phi, 2n, wrap, ...authArgs(device.sign(challenge, 0n)));
      assert.deepEqual(sim.ledger().recovery_key_hash, c.recovery_key_hash_with_jubjub(pk));
      assert.deepEqual(sim.ledger().recovery_session, session);
    });
  }
}

test('another device changing the viewing key invalidates an outstanding key rotation', async () => {
  const sim = await create(), device = await enrol(sim, K256Device.generate(), 1n);
  const key = generateEncKeyPair().publicKey;
  const signed = device.sign(k256Challenges.rotateEncKey(sim.callContext(device), device.pk, key), 0n);
  await changeViewingKey(sim, generateEncKeyPair().publicKey);
  await rejectsUnchanged(sim, () => sim.call('rotate_enc_key_with_k256', key, ...authArgs(signed)), /invalid signature/);
});

test('publishing a new session invalidates an unsubmitted recovery', async () => {
  const sim = await create(), device = await sim.enrolDevice();
  const args = sim.recoverSubmitArgs(recovery, JubjubDevice.generate(), JubjubDevice.generate().pk, BigInt(sim.now));
  const pk = JubjubDevice.generate().pk, session = bytes(7), wrap = new Uint8Array(64);
  const phi = [1n, 2n, 0n, 0n] as const;
  await sim.authorised('publish_recovery_session', (ctx, d) =>
    jubjubChallenges.publishRecoverySession(ctx, d.pk, pk, session, phi, 2n, wrap), [pk, session, ...phi, 2n, wrap], device);
  await rejectsUnchanged(sim, () => sim.call('recover_submit', ...args), /stale recovery revision/);
});

test('changing only the viewing revision invalidates an unsubmitted recovery', async () => {
  const sim = await create(), successor = JubjubDevice.generate();
  const snapshot = sim.ledger(), next = JubjubDevice.generate().pk, nowUpper = BigInt(sim.now);
  const ctx = { snapshot, contractAddress: sim.address, authNonce: snapshot.recovery_revision };
  const challenge = recoverSubmitChallenge(ctx, recovery.pk, successor.pk, next, 1n, nowUpper);
  const domain = nextViewingDomain(sim);
  const approval = canonicalAfterRotation(() => signRecoverSubmit(recovery, successor, challenge, {
    successorRecoveryPk: next, expectedEpoch: 0n, expectedNonce: ctx.authNonce, nowUpper,
  }), a => c.challenge_recover_submit(domain, snapshot.recovery_key_hash, a.sig_r_recovery, successor.pk,
    a.sig_r_successor, c.recovery_key_hash_with_jubjub(next), 1n, ctx.authNonce, nowUpper, a.grind_nonce));
  await changeViewingKey(sim, generateEncKeyPair().publicKey);
  assert.equal(sim.ledger().recovery_revision, ctx.authNonce);
  await rejectsUnchanged(sim, () => sim.call('recover_submit', ...recoverSubmitArgs(approval)), /invalid recovery signature/);
});

test('a spending-only grant approval survives a viewing-key change', async () => {
  const sim = await create(), issuer = await sim.enrolDevice(), id = grant(sim, 0n).id;
  const scope = spendScope({ withdrawUnshielded: true, color, cap: 10n, expiresAt: 0n }), salt = bytes(8);
  assert.equal(scope.read, false);
  const auth = issuer.sign(jubjubChallenges.issueGrant(sim.callContext(issuer), issuer.pk, id,
    scopeDigest(salt, scope), scope.read), 0n);
  await changeViewingKey(sim, generateEncKeyPair().publicKey);
  await sim.call('issue_grant_with_jubjub', id, ...scopeArgs(scope), salt, ...authArgs(auth));
  assert.equal(sim.ledger().grant_issuers.lookup(id), issuer.deviceId);
});

test('grant issue approvals bind prior issuance, generation and the read key revision', async () => {
  const sim = await create(), owner = sim.device;
  const other = await sim.enrolDevice();
  const g = grant(sim, 0n), salt = bytes(4);
  const scope = spendScope({ withdrawShielded: true, color, cap: 10n, expiresAt: 0n, readPkHash: bytes(9) });
  const sign = () => owner.sign(jubjubChallenges.issueGrant(sim.callContext(), owner.pk, g.id,
    scopeDigest(salt, scope), scope.read), 1n);
  const submit = (auth: ReturnType<typeof sign>) =>
    sim.call('issue_grant_with_jubjub', g.id, ...scopeArgs(scope), salt, ...authArgs(auth));
  const first = sign();
  await g.issueAuth(other);
  await sim.authorised('revoke_grant', (ctx, d) => jubjubChallenges.revokeGrant(ctx, d.pk, g.id), [g.id], other);
  await assert.rejects(submit(first), /invalid signature|range error/);
  const second = sign();
  await sim.authorised('revoke_all_grants', (ctx, d) => jubjubChallenges.revokeAllGrants(ctx, d.pk), [], other);
  await assert.rejects(submit(first), /invalid signature|range error/);
  await assert.rejects(submit(second), /invalid signature|range error/);
  const third = sign(), next = bytes(6);
  await sim.authorised('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, next), [next], other);
  await assert.rejects(submit(third), /invalid signature|range error/);
  await submit(sign());
  assert.equal(sim.ledger().grants.lookup(g.id).issued_at, sim.ledger().grant_issuance);
});

test('a device rotation preserves a recovery submission and a veto cannot cross attempts', async () => {
  const sim = await create(), owner = sim.device;
  const target = await sim.enrolDevice();
  const submit = () => sim.recoverSubmitArgs(recovery, JubjubDevice.generate(), JubjubDevice.generate().pk, BigInt(sim.now));
  const first = submit();
  const rotated = await rotate(sim, target);
  await sim.call('recover_submit', ...first);
  const veto = owner.sign(jubjubChallenges.recoverCancel(sim.callContext(), owner.pk), 1n);
  await sim.authorised('recover_cancel', (ctx, d) => jubjubChallenges.recoverCancel(ctx, d.pk), [], rotated);
  await assert.rejects(sim.call('recover_submit', ...first), /stale recovery revision/);
  await sim.call('recover_submit', ...submit());
  await assert.rejects(sim.call('recover_cancel_with_jubjub', ...authArgs(veto)), /invalid signature|range error/);
  assert.equal(sim.ledger().pending_recovery, true);
});

test('removing a holder preserves grants from another issuer until explicit revocation by ID', async () => {
  const sim = await create();
  await sim.call('deposit_unshielded', color, 100n);
  const holder = K256Device.generate();
  const grantee = new K256Grantee(holder.sk);
  const spend = grant(sim, 0n, grantee), auth = grant(sim, 1n, grantee);
  await spend.issueSpend(sim.device);
  await auth.issueAuth(sim.device);
  await enrol(sim, holder, 1n);
  await remove(sim, 1n);
  await spend.spend();
  await auth.authenticate();
  await revoke(sim, spend.id);
  await assert.rejects(spend.spend(), /grant revoked/);
  await auth.authenticate();
  await revoke(sim, auth.id);
  await assert.rejects(auth.authenticate(), /authentication grant revoked/);
});

test('exhausting the issuance serial cannot wrap or consume an approval', async () => {
  const sim = await create();
  sim.setCounter('grant_issuance', (1n << 64n) - 1n);
  const before = sim.state.state.encode();
  await assert.rejects(grant(sim, 0n).issueSpend(sim.device), /grant issuance exhausted/);
  assert.deepEqual(sim.state.state.encode(), before);
});

test('ID 65535 is usable and removal does not recycle it', async () => {
  const sim = await create();
  sim.setCounter('next_device_id', 65535n);
  const last = await sim.enrolDevice();
  assert.deepEqual(sim.ledger().devices.lookup(65535n), sim.entryFor(last));
  assert.equal(sim.ledger().next_device_id, 65536n);
  await remove(sim, 65535n);
  const before = sim.state.toString(false);
  await assert.rejects(sim.enrolDevice(), /device IDs exhausted/);
  assert.equal(sim.state.toString(false), before);
});

test('recovery restarts IDs in a fresh epoch with no inherited issuer links', async () => {
  const sim = await create();
  const spend = grant(sim, 0n), auth = grant(sim, 1n);
  await spend.issueSpend(sim.device);
  await auth.issueAuth(await sim.enrolDevice());
  const successor = deviceAtId(JubjubDevice.generate(), 0n);
  await sim.recoverSubmit(recovery, successor, JubjubDevice.generate().pk, BigInt(sim.now));
  await sim.enrolDevice();
  sim.advanceTime(1);
  await sim.call('recover_finalise');
  const state = sim.ledger();
  assert.equal(state.device_epoch, 1n);
  assert.equal(state.device_count, 1n);
  assert.equal(state.next_device_id, 1n);
  assert.deepEqual(state.devices.lookup(0n), successor.entryAt(sim.address, 1n, 0n));
  for (const id of [1n, 2n]) assert.equal(state.devices.member(id), false);
  for (const { id } of [spend, auth]) assert.equal(state.grant_issuers.member(id), false);
  await assert.rejects(spend.spend(), /grant epoch stale/);
  await assert.rejects(auth.authenticate(), /stale authentication grant/);
  await auth.issueAuth(successor);
  await auth.authenticate();
});

for (const key of [K256Device.generate(), K256Device.generateConnector(), softwarePasskey().device]) {
  const profile = key.arm === 'k256' ? `K256 envelope ${key.envelope}` : 'P256';
  test(`${profile} approval from ID 1 removes a rotated ID 0`, async () => {
    const sim = await create();
    const device = await enrol(sim, key, 1n);
    const ctx = sim.callContext(device);
    const target = c.device_removal_intent(0n);
    const signed = device.arm === 'k256'
      ? device.sign(k256Challenges.removeDevice(ctx, device.pk, target), 0n)
      : await device.sign(p256Challenges.removeDevice(ctx, device.pk, target), 0n);
    await rotate(sim, sim.device);
    await sim.call(`remove_device_with_${device.arm}`, 0n, ...authArgs(signed));
    assert.equal(sim.ledger().devices.member(0n), false);
    assert.equal(sim.ledger().device_nonces.lookup(1n), 1n);
  });

  test(`${profile} rotates its own ID to a JubJub credential`, async () => {
    const sim = await create();
    const device = await enrol(sim, key, 1n);
    const replacement = JubjubDevice.generate();
    const inner = deviceAtId(replacement, 0n).entryAt(sim.address, 0n, 0n);
    const ctx = sim.callContext(device);
    const signed = device.arm === 'k256'
      ? device.sign(k256Challenges.proposeRotation(ctx, device.pk, inner), 0n)
      : await device.sign(p256Challenges.proposeRotation(ctx, device.pk, inner), 0n);
    await sim.call(`propose_rotation_with_${device.arm}`, inner, ...authArgs(signed));
    const rotated = await confirm(sim, deviceAtId(replacement, 1n));
    await remove(sim, 0n, rotated);
    assert.equal(sim.ledger().devices.member(0n), false);
    assert.equal(sim.ledger().device_count, 1n);
  });
}
