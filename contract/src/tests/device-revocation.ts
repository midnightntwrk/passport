// Schema 7 regression of complete device revocation against generated circuits.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountSim } from './sim.js';
import { softwarePasskey } from './p256-fixtures.js';
import { authArgs, JubjubDevice, JubjubGrantee, K256Device, K256Grantee, jubjubChallenges, k256Challenges, originHash, scopeArgs, scopeDigest, spendScope, type AnyDevice, type K256Envelope } from '../wallet/signer.js';
import { p256Challenges } from '../wallet/signer-p256.js';
import { authenticationPolicy } from '../wallet/authentication-grant.js';
import { deviceId } from '../wallet/device-identity.js';
import { pureCircuits } from '../wallet/contract.js';

const birth = () => ({ initialRecoveryPk: JubjubDevice.generate().pk,
  initialWrap: new Uint8Array(64), vetoWindowSeconds: 10n });
const key = (value: number) => new Uint8Array(32).fill(value);

async function enrol(sim: AccountSim, target: AnyDevice, counter = 0n, epoch = sim.ledger().device_epoch) {
  const entry = target.entryAt(sim.address, epoch, counter);
  await sim.addDeviceWithJubjub(entry, target);
  return entry;
}

async function revoke(sim: AccountSim, target: AnyDevice, compromise = false) {
  const id = deviceId(sim.address, target);
  const intent = pureCircuits.removal_intent(id, compromise);
  await sim.authorised('remove_device',
    (ctx, device) => jubjubChallenges.removeDevice(ctx, device.pk, intent),
    [id, compromise]);
}

async function rotate(sim: AccountSim, device: AnyDevice, counter: bigint) {
  const nextKey = key(10);
  const context = sim.callContext();
  const auth = device.arm === 'jubjub'
    ? device.sign(jubjubChallenges.rotateEncKey(context, device.pk, nextKey), counter)
    : device.arm === 'k256'
      ? device.sign(k256Challenges.rotateEncKey(context, device.pk, nextKey), counter)
      : await device.sign(p256Challenges.rotateEncKey(context, device.pk, nextKey), counter);
  await sim.call(`rotate_enc_key_with_${device.arm}`, nextKey, ...authArgs(auth));
}

for (const profile of [
  { name: 'Jubjub', device: () => JubjubDevice.generate() },
  { name: 'K256', device: () => K256Device.generate() },
  { name: 'K256 connector', device: () => K256Device.generateConnector() },
  { name: 'P256', device: () => softwarePasskey().device },
]) {
  test(`${profile.name}: duplicate, hidden, future and retired entries are refused`, async () => {
    const sim = await AccountSim.create(birth());
    const target = profile.device();
    const id = deviceId(sim.address, target);
    const original = await enrol(sim, target);
    assert.equal(sim.ledger().device_count, 2n);
    assert.equal(sim.ledger().device_index.lookup(id).counter, 0n);
    await rotate(sim, target, 0n); // vacate counter 0, matching the original probe

    for (const counter of [0n, 4097n]) {
      const entry = target.entryAt(sim.address, 0n, counter);
      const before = sim.state.toString(false);
      await assert.rejects(() => sim.addDeviceWithJubjub(entry, target), /already enrolled/);
      assert.equal(sim.state.toString(false), before);
    }
    if (target.arm === 'k256') {
      const altered = { arm: 'k256' as const, pk: target.pk,
        envelope: (target.envelope === 0n ? 1n : 0n) as K256Envelope };
      assert.deepEqual(deviceId(sim.address, altered), id);
      const entry = pureCircuits.derive_device_entry_with_k256(
        { bytes: sim.address }, altered.pk, altered.envelope, 0n, 0n);
      const before = sim.state.toString(false);
      await assert.rejects(() => sim.addDeviceWithJubjub(entry, altered), /already enrolled/);
      assert.equal(sim.state.toString(false), before);
    }
    if (target.arm === 'p256') {
      const origin = Uint8Array.from(target.policy.origin);
      origin[0] = origin[0] === 65 ? 66 : 65;
      const altered = { arm: 'p256' as const, pk: target.pk, policy: { ...target.policy, origin } };
      assert.deepEqual(deviceId(sim.address, altered), id);
      const entry = pureCircuits.derive_device_entry_with_p256(
        { bytes: sim.address }, altered.pk, altered.policy, 0n, 0n);
      const before = sim.state.toString(false);
      await assert.rejects(() => sim.addDeviceWithJubjub(entry, altered), /already enrolled/);
      assert.equal(sim.state.toString(false), before);
    }
    for (const epoch of [1n, 0xffffffffn]) {
      const foreign = profile.device();
      const entry = foreign.entryAt(sim.address, epoch, 0n);
      const before = sim.state.toString(false);
      await assert.rejects(() => sim.addDeviceWithJubjub(entry, foreign), /invalid device enrolment/);
      assert.equal(sim.state.toString(false), before);
    }

    const grantee = new JubjubGrantee(71n);
    const origin = originHash('https://revocation.example');
    const grantId = grantee.grantId(sim.address, origin, 0n);
    const salt = key(12);
    const scope = spendScope({ withdrawUnshielded: true, color: key(2), cap: 5n, expiresAt: 0n });
    await sim.authorised('issue_grant',
      (ctx, device) => jubjubChallenges.issueGrant(ctx, device.pk, grantId, scopeDigest(salt, scope)),
      [grantId, ...scopeArgs(scope), salt]);
    assert.equal(sim.ledger().grants.lookup(grantId).active, true);
    const authGrantee = new K256Grantee(72n);
    const authGrantId = authGrantee.grantId(sim.address, originHash('https://revocation-auth.example'), 1n);
    const authSalt = key(13);
    const policy = authenticationPolicy(sim.address, {
      operation: Buffer.from(key(14)).toString('hex'),
      callers: [Buffer.from(key(15)).toString('hex')], expires_at: 0,
    }, authSalt);
    const authDigest = pureCircuits.derive_auth_grant_scope_digest(
      { bytes: sim.address }, sim.ledger().network_context, policy.policy, 0n);
    await sim.authorised('issue_auth_grant',
      (ctx, device) => (r, g) => pureCircuits.challenge_issue_auth_grant_with_jubjub(
        { bytes: ctx.contractAddress }, r, device.pk, authGrantId, authDigest, ctx.authNonce, g),
      [authGrantId, policy.operation, policy.count, policy.c0, policy.c1, 0n, authSalt]);
    assert.equal(sim.ledger().auth_grants.lookup(authGrantId).active, true);
    const used = target.entryAt(sim.address, 0n, 1n);
    assert.equal(sim.ledger().device_index.lookup(id).counter, 1n);
    await revoke(sim, target, true);
    assert.equal(sim.ledger().device_count, 1n);
    assert.equal(sim.ledger().grant_generation, 1n);
    assert.equal(sim.ledger().grants.member(grantId), false);
    assert.equal(sim.ledger().auth_grants.member(authGrantId), false);
    assert.equal(sim.ledger().device_index.lookup(id).active, false);
    assert.equal(sim.ledger().devices.member(original), false);
    assert.equal(sim.ledger().devices.member(used), false);
    const before = sim.state.toString(false);
    await assert.rejects(() => rotate(sim, target, 1n), /unknown device entry/);
    assert.equal(sim.state.toString(false), before);

    // The next admission skips past both old rolling positions.
    const reentry = target.entryAt(sim.address, 0n, 2n);
    await sim.addDeviceWithJubjub(reentry, target);
    assert.equal(sim.ledger().device_index.lookup(id).counter, 2n);
    assert.equal(sim.ledger().devices.member(reentry), true);
    await assert.rejects(() => rotate(sim, target, 0n), /unknown device entry/);
    await rotate(sim, target, 2n);

    // Routine retirement uses the same signed removal intent but leaves
    // independent delegated authorities for the owner to manage selectively.
    await sim.authorised('issue_grant',
      (ctx, device) => jubjubChallenges.issueGrant(ctx, device.pk, grantId, scopeDigest(salt, scope)),
      [grantId, ...scopeArgs(scope), salt]);
    await sim.authorised('issue_auth_grant',
      (ctx, device) => (r, g) => pureCircuits.challenge_issue_auth_grant_with_jubjub(
        { bytes: ctx.contractAddress }, r, device.pk, authGrantId, authDigest, ctx.authNonce, g),
      [authGrantId, policy.operation, policy.count, policy.c0, policy.c1, 0n, authSalt]);
    await revoke(sim, target, false);
    assert.equal(sim.ledger().device_index.lookup(id).active, false);
    assert.equal(sim.ledger().grant_generation, 1n);
    assert.equal(sim.ledger().grants.lookup(grantId).active, true);
    assert.equal(sim.ledger().auth_grants.lookup(authGrantId).active, true);
  });
}

test('capacity and pending recovery enforce the same identity invariant', async () => {
  const recovery = JubjubDevice.generate();
  const sim = await AccountSim.create({ initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 10n });
  const target = JubjubDevice.generate();
  const entry = target.entryAt(sim.address, 0n, 0n);
  sim.setSchema6Counter('device_count', 255n);
  await assert.rejects(() => sim.addDeviceWithJubjub(entry, target), /capacity/);
  assert.equal(sim.ledger().device_index.size(), 1n);
  sim.setSchema6Counter('device_count', 1n);
  const successor = JubjubDevice.generate();
  await sim.recoverSubmit(recovery, successor, JubjubDevice.generate().pk, BigInt(sim.now));
  await enrol(sim, target);
  sim.advanceTime(10);
  await sim.call('recover_finalise');
  assert.equal(sim.ledger().device_count, 1n);
  assert.equal(sim.ledger().device_index.size(), 1n);
  assert.equal(sim.ledger().device_index.member(deviceId(sim.address, target)), false);
});

test('zero-value unshielded withdrawal does not consume owner authorisation', async () => {
  const sim = await AccountSim.create(birth());
  const color = key(2);
  const recipient = key(3);
  await sim.call('deposit_unshielded', color, 10n);
  const before = sim.state.toString(false);
  await assert.rejects(() => sim.authorised('withdraw_unshielded',
    (ctx, device) => jubjubChallenges.withdrawUnshielded(ctx, device.pk, color, 0n, recipient),
    [color, 0n, { bytes: recipient }]), /positive/);
  assert.equal(sim.state.toString(false), before);
});

test('weak keys cannot be enrolled through a typed circuit', async () => {
  const sim = await AccountSim.create(birth());
  const identity = { x: 0n, y: 1n };
  const entry = pureCircuits.derive_device_entry_with_jubjub({ bytes: sim.address }, identity, 0n, 0n);
  const before = sim.state.toString(false);
  await assert.rejects(() => sim.addDeviceWithJubjub(entry, { arm: 'jubjub', pk: identity }),
    /small order|identity|curve|canonical/);
  assert.equal(sim.state.toString(false), before);
});
