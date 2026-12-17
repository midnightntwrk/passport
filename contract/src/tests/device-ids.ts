// Schema 8 enrolments and issuer liveness in the generated Compact runtime.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCallContext, createCircuitContext } from '@midnight-ntwrk/compact-runtime';
import { Contract, pureCircuits as c } from '../wallet/contract.js';
import { bytesToHex } from '../wallet/hex.js';
import {
  authArgs, deviceAtId, grantAuthArgs, JubjubDevice, K256Device, K256Grantee,
  jubjubChallenges, k256Challenges, k256GrantChallenges, openingOf, originHash,
  p256Challenges, scopeArgs, scopeDigest, spendScope, type AnyDevice, type EnrolledDevice,
} from '../wallet/signer.js';
import { makeWitnesses } from '../wallet/witnesses.js';
import { softwarePasskey } from './p256-fixtures.js';
import { approvalDomain } from '../wallet/approval.js';
import { AccountSim } from './sim.js';

const bytes = (value: number) => new Uint8Array(32).fill(value);
const color = bytes(2);
const recovery = new JubjubDevice(81n);
const create = () => AccountSim.create({
  initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n,
});

async function enrol<D extends AnyDevice>(sim: AccountSim, device: D, id: bigint) {
  const epoch = sim.ledger().device_epoch;
  const inner = deviceAtId(device, 0n).entryAt(sim.address, epoch, 0n);
  await sim.authorised('add_device', (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, inner), [inner]);
  const bound = deviceAtId(device, id);
  assert.deepEqual(sim.ledger().devices.lookup(id), bound.entryAt(sim.address, epoch, 0n));
  assert.equal(sim.ledger().next_device_id, id + 1n);
  return bound;
}

function remove(sim: AccountSim, id: bigint, owner = sim.device) {
  return sim.authorised('remove_device',
    (ctx, d) => jubjubChallenges.removeDevice(ctx, d.pk, c.device_removal_intent(id)), [id], owner);
}

async function rotate(sim: AccountSim, device: EnrolledDevice<JubjubDevice>, replacement = JubjubDevice.generate()) {
  const inner = deviceAtId(replacement, 0n).entryAt(sim.address, sim.ledger().device_epoch, 0n);
  await sim.authorised('rotate_device', (ctx, d) => jubjubChallenges.rotateDevice(ctx, d.pk, inner), [inner], device);
  return deviceAtId(replacement, device.deviceId);
}

function revoke(sim: AccountSim, id: Uint8Array) {
  return sim.authorised('revoke_grant', (ctx, d) => jubjubChallenges.revokeGrant(ctx, d.pk, id), [id]);
}

// Both grant kinds share an ID namespace. Sign each use against the current
// record so a refusal tests issuer liveness with otherwise valid inputs.
function grant(sim: AccountSim, slot: bigint, grantee = new K256Grantee(72n)) {
  const origin = originHash('https://app.example');
  const id = grantee.grantId(sim.address, origin, slot);
  const self = { bytes: sim.address };
  const salt = bytes(20 + Number(slot));
  const scope = spendScope({ withdrawUnshielded: true, color, cap: 10n, expiresAt: 0n });
  const network = sim.ledger().network_context;
  const operation = bytes(3), digest = bytes(4);
  const opening = { origin_hash: origin, slot, salt, count: 1n, c0: { bytes: bytes(5) }, c1: { bytes: bytes(0) } };
  const policy = c.derive_auth_grant_policy(self, salt, operation, opening.count, opening.c0, opening.c1);
  const authScope = c.derive_auth_grant_scope_digest(self, network, policy, 0n);
  return {
    id,
    issueSpend: (issuer: EnrolledDevice<JubjubDevice>) => sim.authorised('issue_grant',
      (ctx, d) => jubjubChallenges.issueGrant(ctx, d.pk, id, scopeDigest(salt, scope), scope.read),
      [id, ...scopeArgs(scope), salt], issuer),
    issueAuth: (issuer: EnrolledDevice<JubjubDevice>) => sim.authorised('issue_auth_grant',
      (ctx, d) => (r, grind) => c.challenge_issue_auth_grant_with_jubjub(
        approvalDomain(ctx, 'grant', id), r, d.pk, id, authScope, ctx.authNonce, grind),
      [id, operation, opening.count, opening.c0, opening.c1, 0n, salt], issuer),
    async spend() {
      const record = sim.ledger().grants.lookup(id);
      const ctx = { contractAddress: sim.address, grantId: id, issuedAt: record.issued_at, grantNonce: record.nonce };
      const recipient = bytes(6);
      const auth = grantee.sign(k256GrantChallenges.withdrawUnshielded(ctx, grantee.pk, color, 1n, recipient));
      // Each successful withdrawal in this fixture spends exactly one unit.
      const args = grantAuthArgs({ ...openingOf(scope, salt, origin, slot), spentPrev: record.nonce }, auth);
      await sim.call('withdraw_unshielded_with_grant_k256', color, 1n, { bytes: recipient }, ...args);
      assert.equal(sim.ledger().grants.lookup(id).nonce, record.nonce + 1n);
    },
    async authenticate() {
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
  assert.deepEqual(sim.ledger().devices.lookup(1n), rotated.entryAt(sim.address, 0n, 0n));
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

test('a signed removal survives repeated target rotations and cannot be replayed', async () => {
  const sim = await create();
  const target = await sim.enrolDevice();
  const id = target.deviceId;
  const owner = sim.device;
  const ctx = sim.callContext();
  const signed = owner.sign(jubjubChallenges.removeDevice(ctx, owner.pk, c.device_removal_intent(id)), 1n);
  const rotated = await rotate(sim, await rotate(sim, target));
  assert.equal(sim.ledger().device_nonces.lookup(id), 2n);
  assert.equal(sim.ledger().device_nonces.lookup(0n), ctx.authNonce);
  const submit = () => sim.call('remove_device_with_jubjub', id, ...authArgs(signed));
  await submit();
  assert.equal(sim.ledger().device_nonces.lookup(0n), ctx.authNonce + 1n);
  assert.equal(sim.ledger().device_nonces.member(id), false);
  await assert.rejects(submit());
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
  await assert.rejects(sim.submitApproval('remove_device', [target.deviceId], owner, removal), /unknown device entry|invalid signature|range error/);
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
  const signed = signer.sign(jubjubChallenges.removeDevice(sim.callContext(signer), signer.pk, c.device_removal_intent(0n)), 0n);
  await rotate(sim, await rotate(sim, signer), deviceAtId(signer, 0n));
  assert.deepEqual(sim.ledger().devices.lookup(1n), signer.entryAt(sim.address, 0n, 0n));
  assert.equal(sim.ledger().device_nonces.lookup(1n), 2n);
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
  assert.equal(sim.ledger().grants.lookup(g.id).issued_at, sim.ledger().round);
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

test('exhausting the issuance round cannot wrap or consume an approval', async () => {
  const sim = await create();
  sim.setCounter('round', (1n << 64n) - 1n);
  const before = sim.state.state.encode();
  await assert.rejects(grant(sim, 0n).issueSpend(sim.device), /account round exhausted/);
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
      ? device.sign(k256Challenges.rotateDevice(ctx, device.pk, inner), 0n)
      : await device.sign(p256Challenges.rotateDevice(ctx, device.pk, inner), 0n);
    await sim.call(`rotate_device_with_${device.arm}`, inner, ...authArgs(signed));
    await remove(sim, 0n, deviceAtId(replacement, 1n));
    assert.equal(sim.ledger().devices.member(0n), false);
    assert.equal(sim.ledger().device_count, 1n);
  });
}
