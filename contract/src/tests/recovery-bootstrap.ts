// Dormant-account recovery regressions against the generated Compact runtime.
// These exercise the constructor, all bootstrap arms, recovery signatures,
// device membership, and explicit block time. They do not generate ZK proofs.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { serialize } from 'node:v8';
import {
  ChargedState, CompactTypeJubjubPoint, ContractState, StateValue, createConstructorContext,
} from '@midnight-ntwrk/compact-runtime';
import { Contract, type JubjubPoint } from '../wallet/contract.js';
import { emptyCoinStore, makeWitnesses } from '../wallet/witnesses.js';
import { JUBJUB_IDENTITY, JUBJUB_ORDER_TWO, recoveryKeyHash } from '../wallet/recovery-gate.js';
import { fieldToBytes } from '../wallet/recovery.js';
import { AccountSim } from './sim.js';
import { softwarePasskey } from './p256-fixtures.js';
import { deviceAtId,
  authArgs, JubjubDevice, K256Device, jubjubChallenges, k256Challenges,
  type AnyDevice, type EnrolledDevice,
} from '../wallet/signer.js';
import { p256Challenges } from '../wallet/signer-p256.js';

const bytes = (length = 32) => new Uint8Array(randomBytes(length));
const zero32 = new Uint8Array(32);
const WINDOW = 10n;
const profiles: { name: string; device: () => AnyDevice }[] = [
  { name: 'JubJub', device: () => JubjubDevice.generate() },
  { name: 'K256, raw envelope', device: () => K256Device.generate() },
  { name: 'K256, connector envelope', device: () => K256Device.generateConnector() },
  { name: 'P256', device: () => softwarePasskey().device },
];

async function dormant(original: AnyDevice) {
  const salt = bytes();
  const recovery = JubjubDevice.generate();
  const nextRecovery = JubjubDevice.generate();
  const successor = JubjubDevice.generate();
  const sim = await AccountSim.createDormant({
    initialRecoveryPk: recovery.pk,
    initialWrap: bytes(64),
    vetoWindowSeconds: WINDOW,
  }, original.bootCommitment(salt));
  assert.equal(sim.ledger().booted, false);
  assert.deepEqual(sim.ledger().boot, original.bootCommitment(salt));
  assertDevices(sim, []);
  return { sim, original: deviceAtId(original, 0n), salt, recovery, nextRecovery, successor: deviceAtId(successor, 0n) };
}

async function activate(sim: AccountSim, device: AnyDevice, salt: Uint8Array) {
  const extra = device.arm === 'k256' ? [device.envelope]
    : device.arm === 'p256' ? [device.policy] : [];
  return sim.call(`activate_initial_device_with_${device.arm}`, device.pk, salt, ...extra);
}

async function rotate(sim: AccountSim, device: EnrolledDevice, counter: bigint, key = bytes()) {
  const ctx = sim.callContext(device);
  const auth = device.arm === 'jubjub'
    ? device.sign(jubjubChallenges.rotateEncKey(ctx, device.pk, key), counter)
    : device.arm === 'k256'
      ? device.sign(k256Challenges.rotateEncKey(ctx, device.pk, key), counter)
      : await device.sign(p256Challenges.rotateEncKey(ctx, device.pk, key), counter);
  await sim.call(`rotate_enc_key_with_${device.arm}`, key, ...authArgs(auth));
  assert.deepEqual(sim.ledger().enc_key, key);
}

async function cancel(sim: AccountSim, device: EnrolledDevice, counter: bigint) {
  const ctx = sim.callContext(device);
  const auth = device.arm === 'jubjub'
    ? device.sign(jubjubChallenges.recoverCancel(ctx, device.pk), counter)
    : device.arm === 'k256'
      ? device.sign(k256Challenges.recoverCancel(ctx, device.pk), counter)
      : await device.sign(p256Challenges.recoverCancel(ctx, device.pk), counter);
  await sim.call(`recover_cancel_with_${device.arm}`, ...authArgs(auth));
}

async function submit(f: Awaited<ReturnType<typeof dormant>>) {
  await f.sim.recoverSubmit(f.recovery, f.successor, f.nextRecovery.pk, BigInt(f.sim.now));
  assert.equal(f.sim.ledger().pending_recovery, true);
}

function assertDevices(sim: AccountSim, expected: Uint8Array[]) {
  const l = sim.ledger();
  assert.equal(l.device_count, BigInt(expected.length), 'device_count matches the expected membership');
  assert.equal(l.devices.size(), BigInt(expected.length), 'actual set size matches device_count');
  const hex = (entry: Uint8Array) => Buffer.from(entry).toString('hex');
  assert.deepEqual([...l.devices].map(([, entry]) => hex(entry)).sort(), expected.map(hex).sort(), 'exact live device set');
  expected.forEach((entry, id) => assert.deepEqual(l.devices.lookup(BigInt(id)), entry));
}

function snapshot(sim: AccountSim): string {
  const l = sim.ledger();
  return JSON.stringify({
    boot: l.boot, booted: l.booted, epoch: l.device_epoch,
    count: l.device_count, devices: [...l.devices], nonces: [...l.device_nonces], round: l.round,
    pending: l.pending_recovery, pendingEntry: l.pending_entry,
    pendingKey: l.pending_recovery_key_hash, pendingTime: l.pending_not_before,
    recoveryKey: l.recovery_key_hash, phi: [...l.recovery_phi], phiLength: l.recovery_phi_len,
    session: l.recovery_session, wrap: l.recovery_wrap, version: l.recovery_version,
    vetoWindow: l.veto_window, encKey: l.enc_key,
  }, (_, value) => typeof value === 'bigint' ? value.toString() : value);
}

async function rejectsUnchanged(sim: AccountSim, call: () => Promise<unknown>, error: RegExp) {
  const before = snapshot(sim);
  await assert.rejects(call, error);
  assert.equal(snapshot(sim), before, 'a rejected call preserves all bootstrap, device, and recovery state');
}

function assertConsumed(sim: AccountSim) {
  assert.equal(sim.ledger().booted, true, 'bootstrap authority is permanently consumed');
  assert.deepEqual(sim.ledger().boot, zero32, 'the initial boot commitment is erased');
}

test('the constructor refuses an all-zero recovery commitment', async () => {
  const contract = new Contract(makeWitnesses());
  await assert.rejects(async () => contract.initialState(
    createConstructorContext(emptyCoinStore(), { bytes: zero32 }),
    bytes(), bytes(), zero32, bytes(64), WINDOW, 0n, zero32, bytes(),
  ), /empty recovery key hash/);
});

const coordinates = ({ x, y }: JubjubPoint) => [Buffer.from(fieldToBytes(x)), Buffer.from(fieldToBytes(y))];

test('the coordinate scan detects a publicly encoded Jubjub point', () => {
  const pk = new JubjubDevice(9n).pk;
  const cell = { alignment: CompactTypeJubjubPoint.alignment(), value: CompactTypeJubjubPoint.toValue(pk) };
  const state = new ContractState();
  state.data = new ChargedState(StateValue.newCell(cell));
  const publicState = Buffer.from(state.serialize());
  for (const coordinate of coordinates(pk)) {
    assert.ok(publicState.includes(coordinate), 'coordinate visible in a public ledger cell');
    assert.ok(serialize(cell).includes(coordinate), 'coordinate visible in a serialized public value');
  }
});

for (const profile of profiles) {
  test(`${profile.name}: dormant recovery admits only the successor across later operations and recovery`, async () => {
    const f = await dormant(profile.device());
    const { sim, original, salt, successor, nextRecovery } = f;
    await submit(f);
    sim.advanceTime(Number(WINDOW));
    await sim.call('recover_finalise');

    // Try the original attack before inspecting the new fields: the old
    // runtime accepts this activation and fails this negative control.
    await rejectsUnchanged(sim, () => activate(sim, original, salt), /already activated/);
    assertConsumed(sim);
    assert.equal(sim.ledger().device_epoch, 1n);
    assert.equal(sim.ledger().device_nonces.lookup(0n), 0n);
    assert.deepEqual(sim.ledger().recovery_key_hash, recoveryKeyHash(nextRecovery.pk));
    assert.equal(sim.ledger().pending_recovery, false);
    assertDevices(sim, [successor.entryAt(sim.address, 1n, 0n)]);
    await rejectsUnchanged(sim, () => rotate(sim, original, 0n), /unknown device entry/);

    await rotate(sim, successor, 0n);
    assertDevices(sim, [successor.entryAt(sim.address, 1n, 1n)]);
    await rejectsUnchanged(sim, () => activate(sim, original, salt), /already activated/);
    assertConsumed(sim);

    const enrolled = deviceAtId(JubjubDevice.generate(), 1n);
    const enrolledEntry = deviceAtId(enrolled, 0n).entryAt(sim.address, 1n, 0n);
    const add = successor.sign(jubjubChallenges.addDevice(sim.callContext(), successor.pk, enrolledEntry), 1n);
    await sim.call('add_device_with_jubjub', enrolledEntry, ...authArgs(add));
    assertDevices(sim, [successor.entryAt(sim.address, 1n, 2n), enrolled.entryAt(sim.address, 1n, 0n)]);
    await rotate(sim, enrolled, 0n);
    assertDevices(sim, [successor.entryAt(sim.address, 1n, 2n), enrolled.entryAt(sim.address, 1n, 1n)]);
    await rejectsUnchanged(sim, () => activate(sim, original, salt), /already activated/);

    // A second legitimate recovery must retain the consumed bootstrap and
    // retire every previously live entry, including a successor-enrolled key.
    const laterSuccessor = deviceAtId(JubjubDevice.generate(), 0n);
    const laterRecovery = JubjubDevice.generate();
    await sim.recoverSubmit(nextRecovery, laterSuccessor, laterRecovery.pk, BigInt(sim.now));
    const beforeFinalise = sim.ledger();
    const previousEntries = [...beforeFinalise.devices];
    sim.advanceTime(Number(WINDOW));
    await sim.call('recover_finalise');
    assert.equal(sim.ledger().device_epoch, 2n);
    assert.equal(sim.ledger().device_nonces.lookup(0n), 0n);
    assert.deepEqual(sim.ledger().recovery_key_hash, recoveryKeyHash(laterRecovery.pk));
    assertConsumed(sim);
    assertDevices(sim, [laterSuccessor.entryAt(sim.address, 2n, 0n)]);
    for (const [, entry] of previousEntries) assert.notDeepEqual(sim.ledger().devices.lookup(0n), entry);
    await rejectsUnchanged(sim, () => activate(sim, original, salt), /already activated/);
    await rejectsUnchanged(sim, () => rotate(sim, successor, 2n), /unknown device entry/);
    await rejectsUnchanged(sim, () => rotate(sim, enrolled, 1n), /unknown device entry/);
    await rotate(sim, laterSuccessor, 0n);
    assertDevices(sim, [laterSuccessor.entryAt(sim.address, 2n, 1n)]);
  });

  test(`${profile.name}: only the committed key and salt can perform normal activation`, async () => {
    const f = await dormant(profile.device());
    const { sim, original, salt } = f;
    await rejectsUnchanged(sim, () => activate(sim, profile.device(), salt), /boot commitment mismatch/);
    const wrongSalt = Uint8Array.from(salt);
    wrongSalt[0] ^= 1;
    await rejectsUnchanged(sim, () => activate(sim, original, wrongSalt), /boot commitment mismatch/);
    for (const other of profiles.filter(p => p.name !== profile.name)) {
      await rejectsUnchanged(sim, () => activate(sim, other.device(), salt), /boot commitment mismatch/);
    }
    await activate(sim, original, salt);
    assertConsumed(sim);
    assert.equal(sim.ledger().device_epoch, 0n);
    assert.equal(sim.ledger().device_nonces.lookup(0n), 0n, 'normal activation starts ID 0 at nonce zero');
    assert.equal(sim.ledger().round, 1n);
    assertDevices(sim, [original.entryAt(sim.address, 0n, 0n)]);
    await rotate(sim, original, 0n);
    assertDevices(sim, [original.entryAt(sim.address, 0n, 1n)]);
    await rejectsUnchanged(sim, () => activate(sim, original, salt), /already activated/);
  });

  test(`${profile.name}: premature finalisation preserves dormant bootstrap and the complete pending record`, async () => {
    const f = await dormant(profile.device());
    await rejectsUnchanged(f.sim, () => f.sim.call('recover_finalise'), /no recovery pending/);
    await submit(f);
    f.sim.advanceTime(Number(WINDOW) - 1);
    await rejectsUnchanged(f.sim, () => f.sim.call('recover_finalise'), /veto window still open/);
    assert.equal(f.sim.ledger().booted, false);
    assert.deepEqual(f.sim.ledger().boot, f.original.bootCommitment(f.salt));
    assertDevices(f.sim, []);
    // The failed finalisation must not prevent the committed device from
    // activating while it still has time to veto the pending recovery.
    await activate(f.sim, f.original, f.salt);
    assert.equal(f.sim.ledger().pending_recovery, true);
    assertDevices(f.sim, [f.original.entryAt(f.sim.address, 0n, 0n)]);
    await cancel(f.sim, f.original, 0n);
    assert.equal(f.sim.ledger().pending_recovery, false);
    assertDevices(f.sim, [f.original.entryAt(f.sim.address, 0n, 1n)]);
  });

  test(`${profile.name}: activation during pending recovery permits cancellation and normal operation`, async () => {
    const f = await dormant(profile.device());
    const { sim, original, salt, recovery } = f;
    await submit(f);
    await activate(sim, original, salt);
    assert.equal(sim.ledger().pending_recovery, true);
    assert.equal(sim.ledger().device_nonces.lookup(0n), 0n);
    await cancel(sim, original, 0n);
    assertConsumed(sim);
    assert.equal(sim.ledger().pending_recovery, false);
    assert.deepEqual(sim.ledger().pending_entry, zero32);
    assert.deepEqual(sim.ledger().pending_recovery_key_hash, zero32);
    assert.equal(sim.ledger().pending_not_before, 0n);
    assert.deepEqual(sim.ledger().recovery_key_hash, recoveryKeyHash(recovery.pk), 'cancellation preserves the recovery key');
    assert.equal(sim.ledger().device_epoch, 0n);
    assertDevices(sim, [original.entryAt(sim.address, 0n, 1n)]);
    sim.advanceTime(Number(WINDOW));
    await rejectsUnchanged(sim, () => sim.call('recover_finalise'), /no recovery pending/);
    await rotate(sim, original, 1n);
    assertDevices(sim, [original.entryAt(sim.address, 0n, 2n)]);
  });

  test(`${profile.name}: finalisation retires a device activated while recovery was pending`, async () => {
    const f = await dormant(profile.device());
    const { sim, original, salt, successor } = f;
    await submit(f);
    await activate(sim, original, salt);
    await rotate(sim, original, 0n);
    const retiredEntry = original.entryAt(sim.address, 0n, 1n);
    assertDevices(sim, [retiredEntry]);
    sim.advanceTime(Number(WINDOW));
    await sim.call('recover_finalise');
    assertConsumed(sim);
    assert.equal(sim.ledger().device_epoch, 1n);
    assert.notDeepEqual(sim.ledger().devices.lookup(0n), retiredEntry);
    assertDevices(sim, [successor.entryAt(sim.address, 1n, 0n)]);
    await rejectsUnchanged(sim, () => activate(sim, original, salt), /already activated/);
    await rejectsUnchanged(sim, () => rotate(sim, original, 1n), /unknown device entry/);
    await rotate(sim, successor, 0n);
    assertDevices(sim, [successor.entryAt(sim.address, 1n, 1n)]);
  });
}

for (const { name, device } of profiles) test(name + ': publication binds the recovery key and keeps it private', async () => {
  // Fixed points keep the byte-scan controls deterministic. The prover sees
  // both coordinates in its private input, whereas observers see the digest.
  const birth = new JubjubDevice(7n), current = new JubjubDevice(9n), next = new JubjubDevice(11n);
  const owner = deviceAtId(device(), 0n), salt = bytes();
  const sim = await AccountSim.createDormant({
    initialRecoveryPk: birth.pk, initialWrap: bytes(64), vetoWindowSeconds: WINDOW,
  }, owner.bootCommitment(salt));
  function check(keys: JubjubDevice[], withOpening = false) {
    const state = new ContractState();
    state.data = sim.state;
    const publicState = Buffer.from(state.serialize());
    const transcript = serialize(sim.lastPublicTranscript);
    for (const { pk } of [birth, current, next]) {
      for (const coordinate of coordinates(pk)) {
        assert.ok(!publicState.includes(coordinate));
        assert.ok(!transcript.includes(coordinate));
      }
    }
    for (const { pk } of keys) {
      const hash = Buffer.from(recoveryKeyHash(pk));
      assert.ok(publicState.includes(hash), 'positive control for the public state scan');
      if (withOpening) {
        assert.ok(transcript.includes(hash), 'positive control for the public transcript scan');
        for (const coordinate of coordinates(pk)) {
          assert.ok(Buffer.from(sim.lastProofPreimage!).includes(coordinate), 'private input control');
        }
      }
    }
  }
  check([birth]);
  await activate(sim, owner, salt);
  check([birth]);
  const session = bytes(), wrap = bytes(64), phi = [1n, 0n, 0n, 0n] as const;
  const ctx = sim.callContext(owner);
  const sign = async (pk: JubjubPoint) => owner.arm === 'jubjub'
    ? owner.sign(jubjubChallenges.publishRecoverySession(ctx, owner.pk, pk, session, phi, 1n, wrap), 0n)
    : owner.sign((owner.arm === 'p256' ? p256Challenges : k256Challenges)
        .publishRecoverySession(ctx, owner.pk, pk, session, phi, 1n, wrap), 0n);
  const approval = await sign(current.pk);
  const publish = (pk: JubjubPoint, auth = approval) =>
    sim.call('publish_recovery_session_with_' + owner.arm, pk, session, ...phi, 1n, wrap, ...authArgs(auth));
  // The altered Jubjub challenge can fail its scalar cast before signature verification.
  const mismatch = owner.arm === 'jubjub' ? /invalid signature|range error/
    : owner.arm === 'p256' ? /invalid WebAuthn signature/ : /invalid signature/;
  await rejectsUnchanged(sim, () => publish(next.pk), mismatch);
  await rejectsUnchanged(sim, () => publish(JUBJUB_IDENTITY), /recovery key is the identity/);
  await rejectsUnchanged(sim, () => publish(JUBJUB_ORDER_TWO), /small order|unreachable/);
  await rejectsUnchanged(sim, async () => publish(birth.pk, await sign(birth.pk)), /recovery commitment reused/);
  await publish(current.pk);
  check([current], true);
  await sim.recoverSubmit(current, JubjubDevice.generate(), next.pk, BigInt(sim.now));
  check([current, next], true);
  await cancel(sim, owner, 1n);
  check([current]);
  await sim.recoverSubmit(current, JubjubDevice.generate(), next.pk, BigInt(sim.now));
  sim.advanceTime(Number(WINDOW));
  await sim.call('recover_finalise');
  check([next]);
});
