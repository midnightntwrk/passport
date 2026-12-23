// Client regressions over real generated entry derivations. Most discovery
// cases use a snapshot membership provider; the final cases execute actual
// generated account circuits. No proof server, browser, or node is exercised.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  CustodyAccount, DEVICE_ROTATION_WARNING, DeviceCounterCursorError, DeviceCounterSearchExhaustedError,
  UnknownDeviceRemovalError,
  type DeviceRotationOptions, type PendingDeviceEnrolment,
  type DeviceCounterCursor, type DeviceCounterHint, type DeviceCounterSearchResult,
} from '../wallet/account.js';
import {
  type EnrolledDevice, JubjubDevice, JubjubGrantee, K256Device, P256Device,
  authArgs, deviceAtId, deviceEnrolmentEntry, jubjubChallenges, openingOf, spendScope,
} from '../wallet/signer.js';
import { bytesToHex } from '../wallet/hex.js';
import { pureCircuits } from '../wallet/contract.js';
import { AccountSim } from './sim.js';
import { emptyCoinStore } from '../wallet/witnesses.js';
import { k256DeviceEnvelopeError as deviceEnvelopeError, k256DeviceReportingEnvelope } from './k256-fixtures.js';
import { softwarePasskey, TEST_ORIGIN, TEST_RP } from './p256-fixtures.js';

const MAX = (1n << 64n) - 1n;
const jsonCopy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

// Exercise the real constructor and its initial empty roster. The private
// constructor is reached reflectively only to replace network transport.
function client(address: Uint8Array, ledgerState: () => unknown, callTx: object = {}): CustodyAccount {
  let privateState = emptyCoinStore();
  const providers = { privateStateProvider: { forContract() { return this; }, get: async () => privateState, set: async (_id: string, state: typeof privateState) => { privateState = state; } } };
  const account = Reflect.construct(CustodyAccount, [
    bytesToHex(address), address, providers, 'test', { callTx },
  ]) as CustodyAccount;
  account.ledgerState = async () => ledgerState() as any;
  return account;
}

function membership() {
  const address = new Uint8Array(32).fill(7);
  let epoch = 0n, authNonce = 0n, lookups = 0;
  // A live ID with a different commitment exercises bounded discovery.
  const entries = new Map<bigint, Uint8Array>([[0n, new Uint8Array(32)]]);
  const state = () => {
    const snapshot = new Map(entries);
    return { spec_version: 10n, device_epoch: epoch, device_nonces: { member: (id: bigint) => snapshot.has(id), lookup: () => authNonce },
      network_context: new Uint8Array(32).fill(1), view_revision: 0n, devices: {
      member: (id: bigint) => snapshot.has(id),
      lookup: (id: bigint) => { lookups++; return snapshot.get(id); },
    } };
  };
  return {
    address, account: client(address, state), fresh: () => client(address, state),
    put: (device: EnrolledDevice, counter: bigint) => entries.set(device.deviceId, device.entryAt(address, epoch, counter)),
    clear: () => entries.clear(),
    changeEpoch: () => { epoch++; authNonce++; entries.clear(); },
    changeNonce: () => { authNonce++; },
    lookups: () => lookups,
  };
}

function exhausted(result: DeviceCounterSearchResult): DeviceCounterCursor {
  assert.equal(result.status, 'exhausted');
  if (result.status !== 'exhausted') throw new Error('expected exhausted page');
  assert.ok(result.cursor);
  return jsonCopy(result.cursor);
}

test('fresh pages cover 4095, 4096, and 20000, and survive a client restart', async () => {
  const device = deviceAtId(new JubjubDevice(11n), 0n);
  for (const counter of [4095n, 4096n, 20000n]) {
    const h = membership(); h.put(device, counter);
    let account = h.account;
    let result = await account.discoverUseCounter(device);
    let pages = 1;
    while (result.status === 'exhausted') {
      assert.equal(result.probes, 4096);
      const cursor = exhausted(result);
      account = h.fresh();
      result = await account.discoverUseCounter(device, { cursor });
      pages++;
    }
    assert.equal(result.counter, counter);
    assert.equal(h.lookups(), pages);
    assert.equal(pages, Number(counter / 4096n) + 1);
    const restored = await h.fresh().discoverUseCounter(device, { hint: jsonCopy(result.hint), maxProbes: 1 });
    assert.equal(restored.status, 'found');
    assert.equal(restored.probes, 1);
  }
});

test('a missing ID fails immediately and an unmatched live entry exhausts one search page', async () => {
  const h = membership(), device = deviceAtId(new JubjubDevice(12n), 0n);
  await assert.rejects(h.account.resolveUseCounter(deviceAtId(device, 1n)), /unknown device entry/);
  await assert.rejects(() => h.account.resolveUseCounter(device, { maxProbes: 3 }), (error: unknown) => {
    assert.ok(error instanceof DeviceCounterSearchExhaustedError);
    assert.equal(error.result.probes, 3);
    assert.equal(error.result.cursor?.nextCounter, '3');
    assert.match(error.message, /registration is undetermined/);
    return true;
  });
  assert.equal(h.lookups(), 1);
  for (const maxProbes of [0, -1, 1.5, 4097, NaN, Infinity]) {
    await assert.rejects(() => h.account.discoverUseCounter(device, { maxProbes }), RangeError);
  }
  assert.equal(h.lookups(), 1);
});

test('both P256 policy fields isolate cached counters', async () => {
  const passkey = softwarePasskey();
  const originVariant = new P256Device(passkey.pk, TEST_RP, 'http://localhost:8974', passkey.assertion);
  const rpVariant = new P256Device(passkey.pk, TEST_RP, TEST_ORIGIN, passkey.assertion);
  rpVariant.policy.rp_id_hash[0] ^= 1; // Entry derivation binds the complete opaque policy.
  const devices = [passkey.device, originVariant, rpVariant].map((device, i) => deviceAtId(device, BigInt(i)));
  const h = membership();
  devices.forEach((device, index) => h.put(device, BigInt(9 - index * 4)));
  for (let turn = 0; turn < 2; turn++) {
    for (const [index, device] of devices.entries()) {
      const result = await h.account.discoverUseCounter(device);
      assert.equal(result.status, 'found');
      if (result.status === 'found') assert.equal(result.counter, BigInt(9 - index * 4));
      if (turn) assert.equal(result.probes, 1);
    }
  }
  const hint = h.account.deviceCounterHint(devices[0])!;
  await assert.rejects(() => h.account.discoverUseCounter(devices[1], { hint }), DeviceCounterCursorError);
});

test('stale high hints support both forward advancement and lower-counter resumption', async () => {
  const h = membership(), device = deviceAtId(new JubjubDevice(14n), 0n);
  h.put(device, 9000n);
  let result = await h.account.discoverUseCounter(device);
  while (result.status === 'exhausted') result = await h.account.discoverUseCounter(device, { cursor: exhausted(result) });
  const highHint = h.account.deviceCounterHint(device)!;
  h.clear(); h.put(device, 9001n);
  result = await h.account.discoverUseCounter(device);
  assert.equal(result.status, 'found'); assert.equal(result.probes, 3);
  h.clear(); h.put(device, 0n);
  result = await h.account.discoverUseCounter(device);
  assert.equal(result.status, 'found'); assert.equal(result.probes, 2);
  h.clear(); h.put(device, 13n);
  result = await h.account.discoverUseCounter(device, { hint: highHint, maxProbes: 4 });
  let previousEnd = 0n;
  while (result.status === 'exhausted') {
    assert.ok(result.probes <= 4);
    assert.ok(result.toCounter > previousEnd);
    previousEnd = result.toCounter;
    result = await h.fresh().discoverUseCounter(device, { cursor: exhausted(result), maxProbes: 4 });
  }
  assert.equal(result.counter, 13n);
});

test('cursor and hint scope, epoch, and numeric bounds are checked', async () => {
  const h = membership(), device = deviceAtId(new JubjubDevice(15n), 0n), other = deviceAtId(new JubjubDevice(16n), 0n);
  const cursor = exhausted(await h.account.discoverUseCounter(device, { maxProbes: 1 }));
  const malformed = [
    { ...cursor, deviceId: undefined },
    { ...cursor, version: 2 }, { ...cursor, account: '00' }, { ...cursor, epoch: '-1' },
    { ...cursor, epoch: '01' }, { ...cursor, nextCounter: (MAX + 1n).toString() },
    { ...cursor, nextCounter: '1e3' }, { ...cursor, nextCounter: 1 },
  ];
  for (const value of malformed) await assert.rejects(
    () => h.account.discoverUseCounter(device, { cursor: value as DeviceCounterCursor }), DeviceCounterCursorError,
  );
  await assert.rejects(() => h.account.discoverUseCounter(other, { cursor }), DeviceCounterCursorError);
  h.changeNonce();
  const resumed = await h.account.discoverUseCounter(device, { cursor, maxProbes: 1 });
  assert.equal(resumed.status, 'exhausted');
  if (resumed.status === 'exhausted') assert.equal(resumed.fromCounter, 1n);
  const current = exhausted(await h.account.discoverUseCounter(device, { maxProbes: 1 }));
  h.changeEpoch(); h.put(device, 0n);
  await assert.rejects(() => h.account.discoverUseCounter(device, { cursor: current }), /epoch changed/);
  const oldHint: DeviceCounterHint = { version: 1, account: cursor.account, credential: cursor.credential,
    deviceId: '0', epoch: '0', counter: '9000' };
  await assert.rejects(h.account.discoverUseCounter(device, { hint: { ...oldHint, deviceId: undefined } }), DeviceCounterCursorError);
  const result = await h.account.discoverUseCounter(device, { hint: oldHint, maxProbes: 1 });
  assert.equal(result.status, 'found'); assert.equal(result.probes, 1);
  await assert.rejects(() => h.account.discoverUseCounter(device, { cursor, hint: oldHint }), /not both/);
  await assert.rejects(() => h.account.discoverUseCounter(device, { hint: { ...oldHint, account: '00' } }), DeviceCounterCursorError);
  await assert.rejects(() => h.account.discoverUseCounter(device, { hint: { ...oldHint, counter: '-1' } }), DeviceCounterCursorError);
});

test('Uint64 end is bounded and never produces an overflowing cursor', async () => {
  const h = membership(), device = deviceAtId(new JubjubDevice(17n), 0n);
  const cursor = exhausted(await h.account.discoverUseCounter(device, { maxProbes: 1 }));
  cursor.nextCounter = MAX.toString();
  let result = await h.account.discoverUseCounter(device, { cursor });
  assert.equal(result.status, 'exhausted'); assert.equal(result.probes, 1);
  if (result.status === 'exhausted') { assert.equal(result.cursor, null); assert.equal(result.toCounter, MAX + 1n); }
  h.put(device, MAX);
  result = await h.account.discoverUseCounter(device, { cursor });
  assert.equal(result.status, 'found'); assert.equal(result.probes, 1);
});

test('legacy registration resets hints without assigning a signing profile', async () => {
  const h = membership(), device = deviceAtId(softwarePasskey().device, 0n);
  const unrelated = deviceAtId(new JubjubDevice(25n), 1n);
  h.put(unrelated, 5000n);
  let found = await h.account.discoverUseCounter(unrelated);
  while (found.status === 'exhausted') found = await h.account.discoverUseCounter(unrelated, { cursor: exhausted(found) });
  h.put(device, 9n); await h.account.resolveUseCounter(device);
  h.clear(); h.put(device, 0n); h.put(unrelated, 5000n);
  h.account.registerDevice(device.pk);
  assert.equal(await h.account.resolveUseCounter(device, { maxProbes: 1 }), 0n);
  assert.equal(await h.account.resolveUseCounter(unrelated, { maxProbes: 1 }), 5000n);
});

function ownerPlan(sim: AccountSim, nextDeviceId: bigint, targets: bigint[]) {
  return { account: bytesToHex(sim.address), networkContext: bytesToHex(sim.ledger().network_context), deviceId: 0n,
    epoch: 0n, nextDeviceId, targets };
}

function simulationClient(sim: AccountSim, ledgerState: () => unknown = () => sim.ledger()): CustodyAccount {
  let calls = 0;
  const callTx = new Proxy({}, { get: (_, name: string) => async (...args: unknown[]) => {
    const result = await sim.call(name, ...args);
    return { public: { txId: `simulated-${++calls}` }, private: { result } };
  } });
  return client(sim.address, ledgerState, callTx);
}

test('fresh discovery authorises real simulated calls and resynchronises after another client acts', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(19n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const raw = new JubjubDevice(20n), entry = deviceAtId(raw, 0n).entryAt(sim.address, 0n, 8193n);
  await sim.authorised('add_device', (ctx, owner) => jubjubChallenges.addDevice(ctx, owner.pk, entry), [entry]);
  const device = deviceAtId(raw, 1n);
  const account = simulationClient(sim);
  let result = await account.discoverUseCounter(device);
  while (result.status === 'exhausted') {
    const key = new Uint8Array(32).fill(8);
    await sim.authorised('rotate_enc_key', (ctx, owner) => jubjubChallenges.rotateEncKey(ctx, owner.pk, key), [key]);
    result = await account.discoverUseCounter(device, { cursor: exhausted(result) });
  }
  assert.equal(result.counter, 8193n);
  await account.rotateEncKey(device, new Uint8Array(32).fill(1));
  assert.equal(account.deviceCounterHint(device)?.counter, '8194');
  const key = new Uint8Array(32).fill(2);
  const auth = device.sign(jubjubChallenges.rotateEncKey(sim.callContext(device), device.pk, key), 8194n);
  await sim.call('rotate_enc_key_with_jubjub', key, ...authArgs(auth));
  await account.rotateEncKey(device, new Uint8Array(32).fill(3));
  assert.equal(account.deviceCounterHint(device)?.counter, '8196');
  assert.deepEqual(sim.ledger().devices.lookup(device.deviceId), device.entryAt(sim.address, 0n, 8196n));
  const restarted = simulationClient(sim);
  await restarted.resolveUseCounter(device, { hint: jsonCopy(account.deviceCounterHint(device)!), maxProbes: 1 });
  await restarted.rotateEncKey(device, new Uint8Array(32).fill(4));
  assert.deepEqual(sim.ledger().devices.lookup(device.deviceId), device.entryAt(sim.address, 0n, 8197n));
});

for (const raw of [JubjubDevice.generate(), K256Device.generate(), softwarePasskey().device]) {
  test(`addDevice returns a usable ${raw.arm} signer and an unbound credential never probes ID 0`, async t => {
    const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(27n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
    const account = simulationClient(sim);
    const { device, deviceId } = await account.addDevice(sim.device, raw);
    assert.equal(device.deviceId, deviceId);
    assert.equal(raw.deviceId, undefined);
    const color = new Uint8Array(32), recipient = new Uint8Array(32).fill(5);
    await sim.call('deposit_unshielded', color, 2n);
    const probe = t.mock.method(raw, 'entryAt');
    // @ts-expect-error JavaScript callers can still supply an unbound credential.
    await assert.rejects(account.withdrawUnshielded(raw, color, 1n, recipient), /explicit device ID/);
    // @ts-expect-error Discovery must reject this before a counter search.
    await assert.rejects(account.resolveUseCounter(raw), /explicit device ID/);
    assert.equal(probe.mock.callCount(), 0);
    probe.mock.restore();
    await account.withdrawUnshielded(device, color, 1n, recipient);
    assert.equal(sim.ledger().unshielded_balances.lookup(color), 1n);
    assert.equal(sim.ledger().device_nonces.lookup(deviceId), 1n);
    assert.equal(sim.ledger().device_nonces.lookup(0n), 1n);
  });
}

test('a duplicate credential cannot silently issue a grant as ID 0', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(27n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  const phone = new JubjubDevice(sim.device.sk);
  const { device: enrolled, deviceId } = await account.addDevice(sim.device, phone);
  const color = new Uint8Array(32), salt = new Uint8Array(32).fill(2), origin = new Uint8Array(32).fill(3);
  const scope = spendScope({ withdrawUnshielded: true, color, cap: 2n, expiresAt: 0n });
  const grantee = new JubjubGrantee(25n);
  const id = grantee.grantId(sim.address, origin, 0n);
  // @ts-expect-error A matching public key is insufficient to choose an issuer.
  await assert.rejects(account.issueGrant(phone, id, scope, salt), /explicit device ID/);
  assert.equal(sim.ledger().grant_issuers.member(id), false);
  await account.issueGrant(enrolled, id, scope, salt);
  assert.equal(sim.ledger().grant_issuers.lookup(id), deviceId);
  assert.equal(sim.ledger().device_nonces.lookup(0n), 1n);
  await account.removeDeviceById(sim.device, deviceId);
  assert.equal(sim.ledger().devices.member(0n), true);
  await assert.rejects(account.withdrawUnshieldedWithGrant(grantee, openingOf(scope, salt, origin, 0n),
    color, 1n, new Uint8Array(32).fill(4)), /grant issuer removed/);
});

test('a lost enrolment receipt can be recovered without prompting the passkey', async t => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(44n).pk,
    initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const phone = softwarePasskey().device, sign = t.mock.method(phone, 'sign');
  let saved: PendingDeviceEnrolment | undefined;
  const account = client(sim.address, () => sim.ledger(), {
    async add_device_with_jubjub(...args: unknown[]) {
      assert.deepEqual(saved, {
        account: bytesToHex(sim.address), networkContext: bytesToHex(sim.ledger().network_context),
        epoch: '0', deviceId: '1',
      });
      await sim.call('add_device_with_jubjub', ...args);
      throw new Error('acknowledgement lost');
    },
  });
  await assert.rejects(account.addDeviceEntry(sim.device, deviceEnrolmentEntry(phone, sim.address, 0n), {
    beforeSubmit: async () => { throw new Error('storage failed'); },
  }), /storage failed/);
  assert.equal(sim.ledger().next_device_id, 1n);
  await assert.rejects(account.addDevice(sim.device, phone, {
    beforeSubmit: async pending => { await Promise.resolve(); saved = jsonCopy(pending); },
  }), /acknowledgement lost/);
  const restarted = simulationClient(sim);
  const page = await restarted.findDeviceIds(phone);
  assert.equal(page.epoch, BigInt(saved!.epoch));
  assert.deepEqual(page.matches, [{ deviceId: 1n, highestCounter: 0n, hasIssuedGrants: false }]);
  assert.equal(phone.deviceId, undefined);
  assert.equal(sign.mock.callCount(), 0);
  await restarted.rotateEncKey(deviceAtId(phone, BigInt(saved!.deviceId)), new Uint8Array(32).fill(5));
  assert.equal(sign.mock.callCount(), 1);
});

test('addDeviceWithAuth returns the signed allocation even if the next ID advances again', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(44n).pk,
    initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const lagging = sim.ledger();
  await sim.enrolDevice();
  const inner = deviceEnrolmentEntry(K256Device.generate(), sim.address, 0n);
  const auth = sim.device.sign(jubjubChallenges.addDevice(sim.callContext(), sim.device.pk, inner), 1n);
  const account = client(sim.address, () => lagging, {
    async add_device_with_jubjub(...args: unknown[]) {
      await sim.call('add_device_with_jubjub', ...args);
      const nextContractState = sim.state;
      await simulationClient(sim).addDevice(sim.device, JubjubDevice.generate());
      return { public: { txId: 'external', nextContractState } };
    },
  });
  assert.equal(lagging.next_device_id, 1n);
  const result = await account.addDeviceWithAuth(inner, auth);
  assert.equal(sim.ledger().next_device_id, 4n);
  assert.deepEqual(result, { deviceId: 2n, txId: 'external' });
});

test('lost ID discovery reports all copies, independent counters and retained issuer links', async () => {
  const recovery = JubjubDevice.generate();
  const sim = await AccountSim.create({ initialRecoveryPk: recovery.pk,
    initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim), raw = new JubjubDevice(sim.device.sk);
  const a = await account.addDevice(sim.device, raw);
  const b = await account.addDevice(sim.device, raw);
  const id = new JubjubGrantee(25n).grantId(sim.address, new Uint8Array(32).fill(3), 0n);
  const scope = spendScope({ withdrawUnshielded: true, color: new Uint8Array(32), cap: 2n, expiresAt: 0n });
  await account.issueGrant(a.device, id, scope, new Uint8Array(32).fill(2));
  const fresh = simulationClient(sim);
  const matches = [
    { deviceId: 0n, highestCounter: 2n, hasIssuedGrants: false },
    { deviceId: 1n, highestCounter: 1n, hasIssuedGrants: true },
    { deviceId: 2n, highestCounter: 0n, hasIssuedGrants: false },
  ];
  assert.deepEqual((await fresh.findDeviceIds(raw, { maxCounters: 3 })).matches, matches);
  assert.equal(raw.deviceId, undefined);
  // @ts-expect-error Finding several enrolments never chooses a signing ID.
  await assert.rejects(fresh.resolveUseCounter(raw), /explicit device ID/);
  const first = await fresh.findDeviceIds(raw, { maxCounters: 1 });
  assert.deepEqual(first, { epoch: 0n, fromCounter: 0n, toCounter: 0n, nextCounter: 1n, matches: matches.slice(2) });
  const second = await fresh.findDeviceIds(raw, { fromCounter: first.nextCounter!, maxCounters: 2 });
  assert.deepEqual(second.matches, matches.slice(0, 2));
  await account.removeDeviceById(sim.device, b.deviceId);
  await account.revokeGrant(sim.device, id);
  assert.equal(sim.ledger().grants.lookup(id).active, false);
  const remaining = await fresh.findDeviceIds(raw, { maxCounters: 8 });
  assert.deepEqual(remaining.matches, [{ ...matches[0], highestCounter: 4n }, matches[1]]);
  await account.revokeAllGrants(sim.device);
  const cleared = await fresh.findDeviceIds(raw, { maxCounters: 8 });
  assert.deepEqual(cleared.matches, [{ ...matches[0], highestCounter: 5n }, { ...matches[1], hasIssuedGrants: false }]);
  await sim.recoverSubmit(recovery, sim.device, JubjubDevice.generate().pk, BigInt(sim.now));
  sim.advanceTime(2);
  await sim.call('recover_finalise');
  const recovered = await fresh.findDeviceIds(raw, { maxCounters: 8 });
  assert.equal(recovered.epoch, 1n);
  assert.deepEqual(recovered.matches, [{ deviceId: 0n, highestCounter: 0n, hasIssuedGrants: false }]);
});

test('lost ID discovery handles sparse IDs and counter limits', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(44n).pk,
    initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim), raw = K256Device.generate();
  sim.setCounter('next_device_id', 65535n);
  const inner = deviceAtId(raw, 0n).entryAt(sim.address, 0n, MAX);
  await account.addDeviceEntry(sim.device, inner);
  const options = { fromCounter: MAX - 1n, maxCounters: 10 };
  const result = await account.findDeviceIds(raw, options);
  assert.equal(result.toCounter, MAX);
  assert.equal(result.nextCounter, null);
  assert.deepEqual(result.matches, [{ deviceId: 65535n, highestCounter: MAX, hasIssuedGrants: false }]);
  assert.equal(await account.resolveUseCounter(deviceAtId(raw, 65535n), { maxProbes: 1 }), MAX);
  for (const fromCounter of [-1n, MAX + 1n]) await assert.rejects(account.findDeviceIds(raw, { fromCounter }), /Uint64/);
  for (const maxCounters of [0, 1.5, 4097]) await assert.rejects(account.findDeviceIds(raw, { maxCounters }), /maxCounters/);
});

test('a large roster shortens the counter page without dropping the last ID', async () => {
  const address = new Uint8Array(32).fill(2), raw = JubjubDevice.generate();
  const devices = new Map<bigint, Uint8Array>();
  for (let id = 0n; id < 512n; id++) devices.set(id, new Uint8Array(32));
  devices.set(511n, deviceAtId(raw, 511n).entryAt(address, 0n, 127n));
  const account = client(address, () => ({ devices, device_epoch: 0n, next_device_id: 512n, grant_issuers: new Map() }));
  const page = await account.findDeviceIds(raw, { maxCounters: 4096 });
  assert.equal(page.toCounter, 127n);
  assert.equal(page.nextCounter, 128n);
  assert.deepEqual(page.matches, [{ deviceId: 511n, highestCounter: 127n, hasIssuedGrants: false }]);
});

test('rotation warns before either signature and cancellation never prompts for a replacement', async t => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(44n).pk,
    initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim), replacement = softwarePasskey().device;
  const ownerSign = t.mock.method(sim.device, 'sign'), replacementSign = t.mock.method(replacement, 'sign');
  const warn = t.mock.method(console, 'warn', () => {});
  const decline: DeviceRotationOptions = { confirm: async notice => {
    assert.deepEqual(notice, { account: sim.addressHex, deviceId: 0n, warning: DEVICE_ROTATION_WARNING });
    return false;
  } };
  await assert.rejects(account.proposeRotation(sim.device, replacement, decline), /user_rejected/);
  await assert.rejects(account.proposeRotationEntry(sim.device,
    deviceEnrolmentEntry(replacement, sim.address, 0n), decline), /user_rejected/);
  assert.equal(ownerSign.mock.callCount(), 0);
  await account.proposeRotation(sim.device, replacement);
  assert.equal(ownerSign.mock.callCount(), 1);
  assert.match(DEVICE_ROTATION_WARNING, /keeps.*grants.*stolen key.*remove.*re-add.*revoke_all_grants.*every issuer/);
  assert.deepEqual(warn.mock.calls[0].arguments, [DEVICE_ROTATION_WARNING]);
  assert.deepEqual((await account.findDeviceIds(replacement, { maxCounters: 2 })).matches, []);
  await assert.rejects(account.confirmRotation(deviceAtId(replacement, 0n), decline), /user_rejected/);
  await account.cancelRotation(sim.device);
  assert.equal(replacementSign.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 1);
});

const rotationProfiles = [
  ['Jubjub', JubjubDevice.generate],
  ['k256', K256Device.generate],
  ['P-256', () => softwarePasskey().device],
] as const;

for (const [from, current] of rotationProfiles) {
  for (const [to, candidate] of rotationProfiles) {
    test(`separate clients rotate ID 1 from ${from} to ${to}`, async () => {
      const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(43n).pk,
        initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
      const oldClient = simulationClient(sim), newClient = simulationClient(sim);
      const { device, deviceId } = await oldClient.addDevice(sim.device, current());
      const newKey = candidate();
      const inner = deviceEnrolmentEntry(newKey, sim.address, sim.ledger().device_epoch);
      const consent: DeviceRotationOptions = { confirm: notice => {
        assert.equal(notice.deviceId, deviceId);
        return true;
      } };
      const proposal = await oldClient.proposeRotationEntry(device, inner, consent);
      const replacement = deviceAtId(newKey, proposal.deviceId);
      const proposed = sim.ledger();
      assert.equal(deviceId, 1n);
      assert.deepEqual(proposed.devices.lookup(deviceId), device.entryAt(sim.address, 0n, 1n));
      assert.deepEqual(proposed.pending_rotations.lookup(deviceId), replacement.entryAt(sim.address, 0n, 0n));
      assert.equal(proposed.device_nonces.lookup(deviceId), 1n);
      assert.equal(oldClient.deviceCounterHint(device)?.counter, '1');
      const confirmed = await newClient.confirmRotation(replacement, consent);
      assert.equal(confirmed.deviceId, deviceId);
      assert.equal(sim.ledger().pending_rotations.isEmpty(), true);
      assert.equal(sim.ledger().device_nonces.lookup(deviceId), 2n);
      assert.equal(sim.ledger().device_nonces.lookup(0n), 1n);
      assert.equal(newClient.deviceCounterHint(confirmed.device)?.counter, '1');
      await newClient.rotateEncKey(confirmed.device, new Uint8Array(32).fill(7));
      assert.deepEqual(sim.ledger().devices.lookup(deviceId), replacement.entryAt(sim.address, 0n, 2n));
    });
  }
}

test('a lost replacement can be cancelled or superseded without prompting the wrong passkey', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(43n).pk,
    initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim), owner = sim.device;
  const passkey = softwarePasskey();
  let prompts = 0;
  const lost = deviceAtId(new P256Device(passkey.pk, TEST_RP, TEST_ORIGIN, async () => {
    prompts++;
    throw new Error('authenticator unavailable');
  }), 0n);
  await assert.rejects(account.proposeRotationEntry(owner, new Uint8Array(32)), /nonzero/);
  await assert.rejects(account.cancelRotation(owner), /no pending rotation/);
  await account.proposeRotation(owner, lost);
  const before = sim.state.state.encode();
  await assert.rejects(account.confirmRotation(lost), /authenticator unavailable/);
  assert.deepEqual(sim.state.state.encode(), before);
  await account.cancelRotation(owner);
  await assert.rejects(account.confirmRotation(lost), /no pending rotation/);
  await account.proposeRotation(owner, lost);
  const next = deviceAtId(K256Device.generate(), 0n);
  await account.proposeRotation(owner, next);
  await assert.rejects(account.confirmRotation(lost), /rotation credential mismatch/);
  assert.equal(prompts, 1);
  await account.rotateEncKey(owner, new Uint8Array(32).fill(7));
  await account.confirmRotation(next);
  assert.equal(sim.ledger().device_nonces.lookup(0n), 6n);
  assert.equal(sim.ledger().device_count, 1n);
});

test('the same key in two slots has independent hints and supports rotation and removal by ID', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(27n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  const { deviceId, device: second } = await account.addDevice(sim.device, sim.device);
  assert.equal(deviceId, 1n);
  assert.equal(account.deviceCounterHint(sim.device)?.counter, '1');
  assert.equal(account.deviceCounterHint(second)?.counter, '0');
  await assert.rejects(account.discoverUseCounter(second, { hint: account.deviceCounterHint(sim.device) }), DeviceCounterCursorError);
  const replacement = K256Device.generate();
  const proposal = await account.proposeRotation(second, replacement);
  const rotated = await account.confirmRotation(deviceAtId(replacement, proposal.deviceId));
  assert.equal(account.deviceCounterHint(rotated.device)?.counter, '1');
  assert.equal(account.deviceCounterHint(second), undefined);
  assert.equal(rotated.deviceId, deviceId);
  await account.rotateEncKey(rotated.device, new Uint8Array(32).fill(8));
  // The surviving device needs only the target ID after a key and counter change.
  await simulationClient(sim).removeDeviceById(sim.device, deviceId);
  assert.equal(sim.ledger().devices.member(deviceId), false);
  assert.deepEqual(sim.ledger().devices.lookup(0n), sim.device.entryAt(sim.address, 0n, 2n));
});

test('a separate submitter uses the signed ID after the target spends and rotates', async t => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(32n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim), phone = sim.device;
  const { device: laptop, deviceId: targetId } = await account.addDevice(phone, JubjubDevice.generate());
  const original = sim.ledger().devices.lookup(targetId);
  const sign = t.mock.method(phone, 'sign');
  const ctx = await account.callContext(phone);
  const intent = pureCircuits.device_removal_intent(targetId);
  const auth = phone.sign(jubjubChallenges.removeDevice(ctx, phone.pk, intent), await account.resolveUseCounter(phone));

  const color = new Uint8Array(32);
  await sim.call('deposit_unshielded', color, 2n);
  await account.withdrawUnshielded(laptop, color, 1n, new Uint8Array(32).fill(7));
  assert.notDeepEqual(sim.ledger().devices.lookup(targetId), original);
  const next = deviceAtId(K256Device.generate(), targetId);
  await account.proposeRotation(laptop, next);
  await account.confirmRotation(next);

  const submitter = simulationClient(sim);
  t.mock.method(submitter, 'ledgerState', () => { throw new Error('submission must not resolve a rolling entry'); });
  // @ts-expect-error Even an untyped client cannot supply stale bytes in place of an ID.
  await assert.rejects(submitter.removeDeviceByIdWithAuth(original, auth), /Uint16/);
  await submitter.removeDeviceByIdWithAuth(targetId, auth);
  assert.equal(sign.mock.callCount(), 1);
  assert.equal(sim.ledger().devices.member(targetId), false);
  assert.equal(sim.ledger().device_nonces.lookup(phone.deviceId), ctx.authNonce + 1n);
});

for (const source of ['ID', 'current entry']) {
  test(`a removal by ${source} signs once and survives two target rotations`, async t => {
    const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(32n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
    const laptop = await sim.enrolDevice();
    const phoneSign = t.mock.method(sim.device, 'sign');
    const account = client(sim.address, () => sim.ledger(), {
      async remove_device_with_jubjub(...args: unknown[]) {
        assert.equal(phoneSign.mock.callCount(), 1);
        const other = simulationClient(sim);
        const next = K256Device.generate();
        await other.proposeRotation(laptop, next);
        const rotated = await other.confirmRotation(deviceAtId(next, laptop.deviceId));
        const last = deviceAtId(JubjubDevice.generate(), laptop.deviceId);
        await other.proposeRotation(rotated.device, last);
        await other.confirmRotation(last);
        const result = await sim.call('remove_device_with_jubjub', ...args);
        return { public: { txId: 'removal' }, private: { result } };
      },
    });
    if (source === 'ID') {
      await account.removeDeviceById(sim.device, laptop.deviceId);
    } else {
      await account.removeDeviceEntry(sim.device, sim.ledger().devices.lookup(laptop.deviceId));
    }
    assert.equal(phoneSign.mock.callCount(), 1);
    assert.equal(sim.ledger().devices.member(laptop.deviceId), false);
    assert.equal(sim.ledger().device_nonces.lookup(0n), 2n);
  });
}

test('removing a shared credential requires an explicit target ID, including zero', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(28n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  const duplicate = await account.addDevice(sim.device, sim.device);
  const { device: owner } = await account.addDevice(sim.device, new JubjubDevice(29n));
  const before = sim.state;
  // @ts-expect-error Check that untyped callers must also provide the target ID.
  await assert.rejects(account.removeDevice(owner, new JubjubDevice(sim.device.sk)), /explicit.*device ID/);
  assert.equal(sim.state, before);
  await account.removeDevice(owner, duplicate.device);
  assert.equal(sim.ledger().devices.member(duplicate.deviceId), false);
  assert.equal(sim.ledger().devices.member(0n), true);
  await account.removeDevice(owner, deviceAtId(sim.device, 0n));
  assert.equal(sim.ledger().devices.member(0n), false);
});

test('removeUnknownDevices removes an ID planted before removal and keeps every known ID', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(30n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim), owner = sim.device;
  const tablet = await account.addDevice(owner, new JubjubDevice(31n));
  const laptop = await account.addDevice(owner, new JubjubDevice(32n));
  const plant = await account.addDevice(laptop.device, new JubjubDevice(33n));
  const recoveryPk = new JubjubDevice(34n).pk, session = new Uint8Array(32).fill(7), wrap = new Uint8Array(64);
  const phi = [1n, 2n, 0n, 0n] as const;
  // Signed while enrolled, so only the circuit can refuse it.
  const takeover = plant.device.sign(jubjubChallenges.publishRecoverySession(
    await account.callContext(plant.device), plant.device.pk, recoveryPk, session, phi, 2n, wrap), 0n);

  const plan = await account.planUnknownDeviceRemoval(owner, [tablet.deviceId]);
  assert.deepEqual(plan, ownerPlan(sim, 4n, [laptop.deviceId, plant.deviceId]));
  assert.deepEqual(await account.removeUnknownDevices(owner, plan), {
    removed: [{ txId: 'simulated-4', deviceId: laptop.deviceId }, { txId: 'simulated-5', deviceId: plant.deviceId }],
    remaining: [],
  });
  const live = sim.ledger();
  assert.equal(live.device_count, 2n);
  for (const id of [0n, tablet.deviceId]) assert.equal(live.devices.member(id), true);
  for (const id of [laptop.deviceId, plant.deviceId]) assert.equal(live.devices.member(id), false);
  const before = sim.state;
  await assert.rejects(sim.call('publish_recovery_session_with_jubjub',
    recoveryPk, session, ...phi, 2n, wrap, ...authArgs(takeover)), /unknown device entry/);
  assert.equal(sim.state, before);
  await account.rotateEncKey(tablet.device, new Uint8Array(32).fill(8));
});

test('removeUnknownDevices sends nothing when every live ID is known', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(35n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  const tablet = await account.addDevice(sim.device, new JubjubDevice(36n));
  const before = sim.state;
  const plan = await account.planUnknownDeviceRemoval(sim.device, new Set([tablet.deviceId]));
  assert.deepEqual(plan, ownerPlan(sim, 2n, []));
  assert.deepEqual(await account.removeUnknownDevices(sim.device, plan), { removed: [], remaining: [] });
  await assert.rejects(account.planUnknownDeviceRemoval(sim.device, [0x10000n]), /Uint16/);
  await assert.rejects(account.removeUnknownDevices(sim.device, ownerPlan(sim, 2n, [0n])), /authorising device/);
  assert.equal(sim.state, before);
});

test('a single-use iterator of known IDs is refused by the plan and by the removal', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(41n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  await account.addDevice(sim.device, new JubjubDevice(42n));
  await account.addDevice(sim.device, new JubjubDevice(43n));
  const known = new Map([[0n, 'owner'], [1n, 'tablet']]).keys();
  const before = sim.state;
  // @ts-expect-error Untyped callers can pass an iterator.
  await assert.rejects(account.planUnknownDeviceRemoval(sim.device, known), /array or a Set/);
  // @ts-expect-error The removal takes a plan, never the known IDs.
  await assert.rejects(account.removeUnknownDevices(sim.device, known), /plan from planUnknownDeviceRemoval/);
  assert.deepEqual([...known], [0n, 1n]);
  assert.equal(sim.state, before);
});

test('removeUnknownDevices removes only the planned IDs and reports one enrolled after the plan', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(44n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  const tablet = await account.addDevice(sim.device, new JubjubDevice(45n));
  const laptop = await account.addDevice(sim.device, new JubjubDevice(46n));
  const plan = await account.planUnknownDeviceRemoval(sim.device, [0n, tablet.deviceId]);
  assert.deepEqual(plan, ownerPlan(sim, 3n, [laptop.deviceId]));
  const later = await account.addDevice(tablet.device, new JubjubDevice(47n));
  assert.deepEqual(await account.removeUnknownDevices(sim.device, plan), {
    removed: [{ txId: 'simulated-4', deviceId: laptop.deviceId }], remaining: [later.deviceId],
  });
  for (const id of [0n, tablet.deviceId, later.deviceId]) assert.equal(sim.ledger().devices.member(id), true);
});

test('a removal plan is refused for another account, authorising ID or network before any signature', async () => {
  const create = (seed: bigint) => AccountSim.create({ initialRecoveryPk: new JubjubDevice(seed).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const a = await create(64n), b = await create(65n);
  await simulationClient(a).addDevice(a.device, new JubjubDevice(66n));
  const account = simulationClient(b);
  const trusted = await account.addDevice(b.device, new JubjubDevice(67n));
  let prompts = 0;
  const owner: typeof b.device = Object.create(b.device, { sign: { value: (...args: Parameters<typeof b.device.sign>) => {
    prompts++;
    return b.device.sign(...args);
  } } });
  const foreign = await simulationClient(a).planUnknownDeviceRemoval(deviceAtId(b.device, 0n), []);
  assert.deepEqual(foreign.targets, [trusted.deviceId]);
  const own = await account.planUnknownDeviceRemoval(owner, []);
  const before = b.state;
  await assert.rejects(account.removeUnknownDevices(owner, foreign), /^Error: removal plan belongs to another account$/);
  await assert.rejects(account.removeUnknownDevices(trusted.device, { ...own, targets: [] }),
    /^Error: removal plan belongs to another authorising device$/);
  await assert.rejects(account.removeUnknownDevices(owner, { ...own, networkContext: '09'.repeat(32) }), (error: unknown) => {
    assert.ok(error instanceof UnknownDeviceRemovalError);
    assert.deepEqual(error.removed, []);
    assert.match((error.cause as Error).message, /^removal plan belongs to another network$/);
    return true;
  });
  assert.equal(prompts, 0);
  assert.equal(b.state, before);
});

test('a ledger read older than the plan stops the pass instead of skipping its target', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(68n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const stale = sim.ledger();
  const laptop = await simulationClient(sim).addDevice(sim.device, new JubjubDevice(69n));
  let served = false;
  const lagging = simulationClient(sim, () => {
    if (served) return sim.ledger();
    served = true;
    return stale;
  });
  const plan = ownerPlan(sim, 2n, [laptop.deviceId]);
  const before = sim.state;
  await assert.rejects(lagging.removeUnknownDevices(sim.device, plan), (error: unknown) => {
    assert.ok(error instanceof UnknownDeviceRemovalError);
    assert.deepEqual(error.removed, []);
    assert.equal(error.deviceId, laptop.deviceId);
    assert.match((error.cause as Error).message, /^ledger snapshot is older than the removal plan$/);
    return true;
  });
  assert.equal(sim.state, before);
  assert.deepEqual(await lagging.removeUnknownDevices(sim.device, plan), {
    removed: [{ txId: 'simulated-1', deviceId: laptop.deviceId }], remaining: [],
  });
});

test('a planned target still live on the final read is reported as remaining', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(70n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const laptop = await simulationClient(sim).addDevice(sim.device, new JubjubDevice(71n));
  // The receipt arrives, but the removal never reaches the ledger.
  const dropped = client(sim.address, () => sim.ledger(),
    new Proxy({}, { get: (_, name: string) => async () => ({ public: { txId: name }, private: {} }) }));
  const plan = await dropped.planUnknownDeviceRemoval(sim.device, []);
  assert.deepEqual(await dropped.removeUnknownDevices(sim.device, plan), {
    removed: [{ txId: 'remove_device_with_jubjub', deviceId: laptop.deviceId }], remaining: [laptop.deviceId],
  });
});

test('a cancelled signature reports the completed removals, and the same plan resumes', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(48n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  const laptop = await account.addDevice(sim.device, new JubjubDevice(49n));
  const plant = await account.addDevice(sim.device, new JubjubDevice(50n));
  let prompts = 0;
  const owner: typeof sim.device = Object.create(sim.device, { sign: { value: (...args: Parameters<typeof sim.device.sign>) => {
    if (++prompts === 2) throw new Error('signature cancelled');
    return sim.device.sign(...args);
  } } });
  const plan = await account.planUnknownDeviceRemoval(owner, []);
  await assert.rejects(account.removeUnknownDevices(owner, plan), (error: unknown) => {
    assert.ok(error instanceof UnknownDeviceRemovalError);
    assert.deepEqual(error.removed, [{ txId: 'simulated-3', deviceId: laptop.deviceId }]);
    assert.equal(error.deviceId, plant.deviceId);
    assert.match((error.cause as Error).message, /^signature cancelled$/);
    return true;
  });
  assert.equal(sim.ledger().devices.member(laptop.deviceId), false);
  assert.equal(sim.ledger().devices.member(plant.deviceId), true);
  assert.deepEqual(await account.removeUnknownDevices(owner, plan), {
    removed: [{ txId: 'simulated-4', deviceId: plant.deviceId }], remaining: [],
  });
  assert.equal(sim.ledger().device_count, 1n);
});

// Recovery restores the same signer at ID 0, then two new devices take IDs 1 and 2.
async function recoverAndReuseIds(sim: AccountSim, recovery: JubjubDevice, second: JubjubDevice) {
  await sim.recoverSubmit(recovery, sim.device, new JubjubDevice(60n).pk, BigInt(sim.now + 1));
  sim.advanceTime(3);
  await sim.call('recover_finalise');
  const account = simulationClient(sim);
  await account.addDevice(sim.device, new JubjubDevice(61n));
  await account.addDevice(sim.device, second);
}

// Runs `once` after this client's first transaction lands.
function racingClient(sim: AccountSim, once: () => Promise<unknown>): CustodyAccount {
  let pending: typeof once | undefined = once;
  const callTx = new Proxy({}, { get: (_, name: string) => async (...args: unknown[]) => {
    const result = await sim.call(name, ...args);
    const run = pending;
    pending = undefined;
    await run?.();
    return { public: { txId: name }, private: { result } };
  } });
  return client(sim.address, () => sim.ledger(), callTx);
}

function stoppedOnEpoch(removed: bigint[], deviceId: bigint | null) {
  return (error: unknown) => {
    assert.ok(error instanceof UnknownDeviceRemovalError);
    assert.deepEqual(error.removed, removed.map(id => ({ txId: 'remove_device_with_jubjub', deviceId: id })));
    assert.equal(error.deviceId, deviceId);
    assert.match((error.cause as Error).message, /^device epoch changed since the removal plan$/);
    return true;
  };
}

test('removeUnknownDevices signs nothing for a plan from an earlier device epoch', async () => {
  const recovery = new JubjubDevice(51n);
  const sim = await AccountSim.create({ initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  await account.addDevice(sim.device, new JubjubDevice(52n));
  await account.addDevice(sim.device, new JubjubDevice(53n));
  const plan = await account.planUnknownDeviceRemoval(sim.device, []);
  assert.deepEqual(plan, ownerPlan(sim, 3n, [1n, 2n]));
  await recoverAndReuseIds(sim, recovery, new JubjubDevice(54n));
  const before = sim.state;
  await assert.rejects(account.removeUnknownDevices(sim.device, plan), stoppedOnEpoch([], 1n));
  assert.equal(sim.state, before);
});

test('a recovery during the pass stops it before a reused ID is removed', async () => {
  const recovery = new JubjubDevice(55n), reused = new JubjubDevice(56n);
  const sim = await AccountSim.create({ initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  await account.addDevice(sim.device, new JubjubDevice(57n));
  await account.addDevice(sim.device, new JubjubDevice(58n));
  const racing = racingClient(sim, () => recoverAndReuseIds(sim, recovery, reused));
  const plan = await racing.planUnknownDeviceRemoval(sim.device, []);
  await assert.rejects(racing.removeUnknownDevices(sim.device, plan), stoppedOnEpoch([1n], 2n));
  assert.deepEqual(sim.ledger().devices.lookup(2n), deviceAtId(reused, 2n).entryAt(sim.address, 1n, 0n));
});

test('a recovery after the last removal stops the pass instead of listing new-epoch IDs as remaining', async () => {
  const recovery = new JubjubDevice(59n), reused = new JubjubDevice(62n);
  const sim = await AccountSim.create({ initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  await simulationClient(sim).addDevice(sim.device, new JubjubDevice(63n));
  const racing = racingClient(sim, () => recoverAndReuseIds(sim, recovery, reused));
  const plan = await racing.planUnknownDeviceRemoval(sim.device, []);
  assert.deepEqual(plan, ownerPlan(sim, 2n, [1n]));
  await assert.rejects(racing.removeUnknownDevices(sim.device, plan), stoppedOnEpoch([1n], null));
  assert.deepEqual(sim.ledger().devices.lookup(2n), deviceAtId(reused, 2n).entryAt(sim.address, 1n, 0n));
});

test('removeUnknownDevices reports an ID enrolled during the pass', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(37n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim);
  const laptop = await account.addDevice(sim.device, new JubjubDevice(38n));
  const plant = await account.addDevice(laptop.device, new JubjubDevice(39n));
  // The planted ID enrols another one as soon as the first removal lands.
  const racing = racingClient(sim, () => account.addDevice(plant.device, new JubjubDevice(40n)));
  assert.deepEqual(await racing.removeUnknownDevices(sim.device, await racing.planUnknownDeviceRemoval(sim.device, [])), {
    removed: [{ txId: 'remove_device_with_jubjub', deviceId: laptop.deviceId }, { txId: 'remove_device_with_jubjub', deviceId: plant.deviceId }],
    remaining: [3n],
  });
  assert.deepEqual(await account.removeUnknownDevices(sim.device, await account.planUnknownDeviceRemoval(sim.device, [])), {
    removed: [{ txId: 'simulated-4', deviceId: 3n }], remaining: [],
  });
  assert.equal(sim.ledger().device_count, 1n);
});

test('lost-device removal works with independently restored high-counter owner and target', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(21n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const targetKey = new JubjubDevice(22n), entry = deviceAtId(targetKey, 0n).entryAt(sim.address, 0n, 4096n);
  await sim.authorised('add_device', (ctx, owner) => jubjubChallenges.addDevice(ctx, owner.pk, entry), [entry]);
  const target = deviceAtId(targetKey, 1n);
  const ownerKey = new JubjubDevice(26n), ownerEntry = deviceAtId(ownerKey, 0n).entryAt(sim.address, 0n, 8192n);
  await sim.authorised('add_device', (ctx, initial) => jubjubChallenges.addDevice(ctx, initial.pk, ownerEntry), [ownerEntry]);
  const owner = deviceAtId(ownerKey, 2n);
  const account = simulationClient(sim);
  let ownerPosition = await account.discoverUseCounter(owner);
  while (ownerPosition.status === 'exhausted') {
    ownerPosition = await account.discoverUseCounter(owner, { cursor: exhausted(ownerPosition) });
  }
  let cursor: DeviceCounterCursor;
  await assert.rejects(() => account.removeDevice(owner, target), (error: unknown) => {
    assert.ok(error instanceof DeviceCounterSearchExhaustedError);
    cursor = exhausted(error.result); return true;
  });
  await account.removeDevice(owner, target, { cursor: cursor! });
  assert.equal(sim.ledger().devices.member(target.deviceId), false);
  await account.rotateEncKey(owner, new Uint8Array(32).fill(5));
});

test('local and external recovery reset a reused successor in the existing client', async () => {
  for (const local of [true, false]) {
    const recovery = new JubjubDevice(23n);
    const sim = await AccountSim.create({ initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
    const account = simulationClient(sim);
    await account.rotateEncKey(sim.device, new Uint8Array(32).fill(6));
    assert.equal(account.deviceCounterHint(sim.device)?.counter, '1');
    await sim.recoverSubmit(recovery, sim.device, new JubjubDevice(24n).pk, BigInt(sim.now + 1));
    sim.advanceTime(3);
    if (local) await account.recoverFinalise();
    else await sim.call('recover_finalise');
    await account.rotateEncKey(sim.device, new Uint8Array(32).fill(7));
    assert.equal(sim.ledger().device_epoch, 1n);
    assert.deepEqual(sim.ledger().devices.lookup(0n), sim.device.entryAt(sim.address, 1n, 1n));
    assert.equal(account.deviceCounterHint(sim.device)?.epoch, '1');
  }
});

const reportingEnvelope1 = (secret: bigint) => k256DeviceReportingEnvelope(new K256Device(secret), 1n);
const consent: DeviceRotationOptions = { confirm: () => true };

for (const arm of ['jubjub', 'k256'] as const) {
  test(`a ${arm} owner is not asked to sign for a k256 device that reports envelope 1`, async t => {
    const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(27n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
    const account = simulationClient(sim);
    const owner = arm === 'jubjub' ? sim.device : (await account.addDevice(sim.device, new K256Device(46n))).device;
    const sign = t.mock.method(owner, 'sign'), before = sim.state.state.encode();
    await assert.rejects(account.addDevice(owner, reportingEnvelope1(47n)), deviceEnvelopeError);
    await assert.rejects(account.proposeRotation(owner, reportingEnvelope1(47n), consent), deviceEnvelopeError);
    assert.equal(sign.mock.callCount(), 0);
    assert.deepEqual(sim.state.state.encode(), before);

    const { deviceId } = await account.addDevice(owner, new K256Device(47n));
    await account.proposeRotation(owner, new K256Device(47n), consent);
    assert.equal(sign.mock.callCount(), 2);
    assert.equal(sim.ledger().devices.member(deviceId), true);
    assert.equal(sim.ledger().pending_rotations.member(owner.deviceId), true);
  });
}

test('a stored or pending k256 device that reports envelope 1 is not asked to sign', async t => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(27n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim), key = new Uint8Array(32).fill(8);
  const entry = pureCircuits.derive_device_entry_with_k256({ bytes: sim.address }, new K256Device(47n).pk, 1n, 0n, 0n);
  const { deviceId } = await account.addDeviceEntry(sim.device, entry);
  await account.proposeRotationEntry(sim.device, entry, consent);
  const stored = deviceAtId(reportingEnvelope1(47n), deviceId), pending = deviceAtId(reportingEnvelope1(47n), 0n);
  const signs = [stored, pending].map(device => t.mock.method(device, 'sign')), before = sim.state.state.encode();
  await assert.rejects(account.rotateEncKey(stored, key), deviceEnvelopeError);
  await assert.rejects(account.confirmRotation(pending, consent), deviceEnvelopeError);
  assert.deepEqual(signs.map(sign => sign.mock.callCount()), [0, 0]);
  assert.deepEqual(sim.state.state.encode(), before);

  const replacement = deviceAtId(new K256Device(47n), 0n);
  await account.proposeRotation(sim.device, replacement, consent);
  await account.confirmRotation(replacement, consent);
  await account.rotateEncKey(replacement, key);
  assert.deepEqual(sim.ledger().enc_key, key);
});

test('a device search skips an entry stored under envelope 1, and a k256 owner removes it by ID', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(27n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const account = simulationClient(sim), key = new K256Device(47n), search = { maxCounters: 4 };
  const { device: owner } = await account.addDevice(sim.device, new K256Device(46n));
  const entry = pureCircuits.derive_device_entry_with_k256({ bytes: sim.address }, key.pk, 1n, 0n, 0n);
  const { deviceId: dead } = await account.addDeviceEntry(owner, entry);
  assert.deepEqual(sim.ledger().devices.lookup(dead), pureCircuits.bind_device_entry(dead, entry));
  assert.deepEqual((await account.findDeviceIds(key, search)).matches, []);

  // The same key enrolled by the wallet is found, so the empty result is not a blind search.
  const { deviceId: usable } = await account.addDevice(owner, key);
  assert.deepEqual((await account.findDeviceIds(key, search)).matches,
    [{ deviceId: usable, highestCounter: 0n, hasIssuedGrants: false }]);
  await account.removeDeviceById(owner, dead);
  assert.equal(sim.ledger().devices.member(dead), false);
  assert.deepEqual([...sim.ledger().devices].map(([id]) => id), [0n, owner.deviceId, usable]);
});
