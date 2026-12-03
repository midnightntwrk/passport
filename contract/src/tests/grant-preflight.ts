// Pre-sign client policy: real challenge/signature adapters with controlled
// ledger/clock/transport fixtures, plus an actual generated-runtime journey.
// This suite does not establish browser, proof, or node admission behaviour.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ChargedState, CompactTypeBoolean, CompactTypeBytes, CompactTypeJubjubPoint, CompactTypeUnsignedInteger, StateMap, StateValue, type CompactType } from '@midnight-ntwrk/compact-runtime';
import { CustodyAccount, GrantPreflightError, type GrantPreflightOptions } from '../wallet/account.js';
import { readAccountLedger, type HistoricalLedgerReaders } from '../index.js';
import { checkGrantExpiry } from '../wallet/grant-preflight.js';
import { JubjubDevice, JubjubGrantee, K256Device, K256Grantee, spendScope, readOnlyScope, openingOf, jubjubChallenges, scopeDigest,
  type AnyGrantee } from '../wallet/signer.js';
import { bytesToHex } from '../wallet/hex.js';
import { softwarePasskey } from './p256-fixtures.js';
import { AccountSim } from './sim.js';
import { emptyCoinStore, withCoin, type CoinStorePrivateState } from '../wallet/witnesses.js';

const b = (n: number) => new Uint8Array(32).fill(n);
const MAX = (1n << 64n) - 1n;
const arms = ['jubjub', 'k256', 'p256'] as const;
const twins = ['unshielded', 'shielded', 'contract'] as const;
type Twin = typeof twins[number];

function expectCode(code: string) {
  return (error: unknown) => error instanceof GrantPreflightError && error.code === code;
}

function fixture(arm: typeof arms[number] = 'jubjub') {
  const grantee: AnyGrantee = arm === 'jubjub' ? new JubjubGrantee(21n)
    : arm === 'k256' ? new K256Grantee(22n) : softwarePasskey().grantee;
  const state = {
    present: true, now: 1000n, head: 1000n, headReads: 0, ledgerReads: 0,
    signs: 0, submissions: 0, onSign: undefined as undefined | (() => void),
    onCoin: undefined as undefined | (() => void), failSubmission: false,
    epoch: 2n, generation: 3n, encKey: b(8),
    record: { active: true, epoch: 2n, gen: 3n, issued_at: 4n, nonce: 5n, scope: { expires_at: 2000n } },
  };
  const coin = { nonce: b(4), color: b(5), value: 10n, mt_index: 1n };
  const callTx = new Proxy({}, { get: (_, name: string) => async () => {
    state.submissions++;
    if (state.failSubmission) throw new Error('SubmissionError: 1010: Invalid Transaction: grant already active');
    return { public: { txId: name }, private: { result: name.includes('_to_contract_')
      ? [coin, { is_some: false, value: coin }] : { is_some: false, value: coin } } };
  } });
  let privateState: CoinStorePrivateState = withCoin(emptyCoinStore(), { ...coin, mtIndex: coin.mt_index });
  const providers = { privateStateProvider: { get: async () => { state.onCoin?.(); return structuredClone(privateState); },
    set: async (_id: string, value: CoinStorePrivateState) => { privateState = structuredClone(value); } } };
  const account = Reflect.construct(CustodyAccount, [bytesToHex(b(7)), b(7), providers, 'test', { callTx }]) as CustodyAccount;
  account.ledgerState = async () => {
    state.ledgerReads++;
    const record = { ...state.record, scope: { ...state.record.scope } };
    return { spec_version: 4n, auth_nonce: 0n, device_epoch: state.epoch,
      grant_generation: state.generation, enc_key: new Uint8Array(state.encKey),
      grants: { member: () => state.present, lookup: () => record } } as any;
  };
  const sign = grantee.sign.bind(grantee);
  (grantee as any).sign = (challenge: any) => { state.signs++; const result = sign(challenge); state.onSign?.(); return result; };
  const scope = spendScope({ withdrawUnshielded: true, color: b(5), cap: 20n, expiresAt: 2000n });
  const opening = openingOf(scope, b(9), b(10), 0n);
  const options: GrantPreflightOptions = {
    nowSeconds: () => state.now,
    readNodeHeadTimeSeconds: async () => { state.headReads++; return state.head; },
    admissionMarginSeconds: 10n, proveAndBalanceSeconds: 15n,
  };
  const invoke = (twin: Twin, timing: GrantPreflightOptions | undefined = options) => {
    if (twin === 'unshielded') return account.withdrawUnshieldedWithGrant(grantee, opening, b(5), 1n, b(6), timing);
    if (twin === 'shielded') return account.withdrawShieldedWithGrant(grantee, opening, b(6), b(5), 1n, new Uint8Array(192), undefined, timing);
    return account.withdrawShieldedToContractWithGrant(grantee, opening, b(6), b(5), 1n, new Uint8Array(192), undefined, timing);
  };
  return { account, grantee, opening, state, options, invoke };
}

for (const arm of arms) for (const twin of twins) {
  test(`${arm} ${twin}: unusable grants never request a signature or submit`, async () => {
    const faults: [string, (f: ReturnType<typeof fixture>) => void][] = [
      ['missing', f => { f.state.present = false; }],
      ['inactive', f => { f.state.record.active = false; }],
      ['stale_epoch', f => { f.state.record.epoch--; }],
      ['stale_generation', f => { f.state.record.gen--; }],
      ['expired', f => { f.state.now = 2000n; }],
      ['expired', f => { f.state.head = 2000n; }],
      ['insufficient_horizon', f => { f.state.head = 1975n; }],
      ['insufficient_horizon', f => { f.state.now = 1975n; }],
    ];
    for (const [code, fault] of faults) {
      const f = fixture(arm); fault(f);
      await assert.rejects(() => f.invoke(twin), expectCode(code));
      assert.equal(f.state.signs, 0, code);
      assert.equal(f.state.submissions, 0, code);
    }
  });
  test(`${arm} ${twin}: valid finite grants sign and dispatch once`, async () => {
    const f = fixture(arm);
    await f.invoke(twin);
    assert.equal(f.state.signs, 1); assert.equal(f.state.submissions, 1);
    assert.equal(f.state.ledgerReads, 2); assert.equal(f.state.headReads, 2);
  });
}

test('explicit never-expiring grants still check liveness, but never read clocks', async () => {
  for (const twin of twins) {
    const f = fixture(); f.state.record.scope.expires_at = 0n;
    f.options.nowSeconds = () => { throw Error('unexpected wall clock read'); };
    f.options.readNodeHeadTimeSeconds = async () => { throw Error('unexpected head read'); };
    await f.invoke(twin);
    assert.equal(f.state.signs, 1); assert.equal(f.state.submissions, 1);
    f.state.record.active = false;
    await assert.rejects(() => f.invoke(twin), expectCode('inactive'));
    assert.equal(f.state.signs, 1);
  }
});

test('finite expiry requires explicit timing and rejects invalid units or bounds', async () => {
  const f = fixture();
  await assert.rejects(() => f.account.withdrawUnshieldedWithGrant(f.grantee, f.opening, b(5), 1n, b(6)), expectCode('timing_required'));
  for (const invalid of [undefined, -1n, MAX + 1n, 2000, NaN, '2000']) {
    await assert.rejects(() => checkGrantExpiry(invalid as any, f.options), expectCode('invalid_time'));
  }
  for (const field of ['admissionMarginSeconds', 'proveAndBalanceSeconds'] as const) {
    for (const invalid of [undefined, -1n, MAX + 1n, 15]) {
      await assert.rejects(() => checkGrantExpiry(2000n, { ...f.options, [field]: invalid } as any), expectCode('invalid_time'));
    }
  }
  await assert.rejects(() => checkGrantExpiry(2000n, { ...f.options, readNodeHeadTimeSeconds: async () => 1000 as any }), expectCode('invalid_time'));
  await assert.rejects(() => checkGrantExpiry(2000n, { ...f.options, nowSeconds: () => -1n }), expectCode('invalid_time'));
  assert.equal(f.state.signs, 0); assert.equal(f.state.submissions, 0);
});

test('wall clock skew and the separate timing budgets constrain the horizon', async () => {
  const f = fixture();
  f.state.now = 1000n; f.state.head = 1020n;
  await assert.rejects(() => checkGrantExpiry(1045n, f.options), expectCode('insufficient_horizon'));
  await checkGrantExpiry(1046n, f.options);
  f.state.now = 1020n; f.state.head = 1000n;
  await assert.rejects(() => checkGrantExpiry(1045n, f.options), expectCode('insufficient_horizon'));
  await checkGrantExpiry(1046n, f.options);
  await checkGrantExpiry(1040n, { ...f.options, proveAndBalanceSeconds: 0n });
  await assert.rejects(() => checkGrantExpiry(1040n, f.options), expectCode('insufficient_horizon'));
  f.state.now = MAX - 1n; f.state.head = MAX - 1n;
  await assert.rejects(() => checkGrantExpiry(MAX, f.options), expectCode('insufficient_horizon'));
  await checkGrantExpiry(MAX, { ...f.options, admissionMarginSeconds: 0n, proveAndBalanceSeconds: 0n });
});

test('head-read latency and awaited coin selection cannot age the pre-sign check', async () => {
  const f = fixture();
  f.options.readNodeHeadTimeSeconds = async () => { f.state.now = 2000n; return 1000n; };
  await assert.rejects(() => f.invoke('unshielded'), expectCode('expired'));
  assert.equal(f.state.signs, 0);
  for (const twin of ['shielded', 'contract'] as const) {
    const g = fixture(); g.state.onCoin = () => { g.state.now = 2000n; };
    await assert.rejects(() => g.invoke(twin), expectCode('expired'));
    assert.equal(g.state.signs, 0); assert.equal(g.state.submissions, 0);
  }
});

test('slow signing or changed grant state refuses dispatch without silently re-signing', async () => {
  for (const twin of twins) {
    for (const change of ['expiry', 'nonce', 'revocation', 'epoch', 'generation', 'incarnation']) {
      const f = fixture('p256');
      f.state.onSign = () => {
        if (change === 'expiry') f.state.now = 2000n;
        if (change === 'nonce') f.state.record.nonce++;
        if (change === 'revocation') f.state.record.active = false;
        if (change === 'epoch') f.state.epoch++;
        if (change === 'generation') f.state.generation++;
        if (change === 'incarnation') f.state.record.issued_at++;
      };
      await assert.rejects(() => f.invoke(twin), GrantPreflightError);
      assert.equal(f.state.signs, 1); assert.equal(f.state.submissions, 0);
    }
  }
});

test('shielded twins use snapshot encryption key and refuse key changes', async () => {
  for (const twin of ['shielded', 'contract'] as const) {
    const f = fixture();
    f.account.encKey = async () => { throw Error('separate enc_key read would mix snapshots'); };
    await f.invoke(twin);
    f.state.onSign = () => { f.state.encKey = b(99); };
    await assert.rejects(() => f.invoke(twin), expectCode('encryption_key_changed'));
    assert.equal(f.state.submissions, 1);
  }
});

test('admission refusal dispatches once; a caller retry rereads current state and head', async () => {
  for (const twin of twins) {
    const f = fixture(); f.state.failSubmission = true;
    await assert.rejects(() => f.invoke(twin), /SubmissionError/);
    assert.equal(f.state.signs, 1); assert.equal(f.state.submissions, 1);
    f.state.failSubmission = false; f.state.head = 2000n;
    await assert.rejects(() => f.invoke(twin), expectCode('expired'));
    assert.equal(f.state.signs, 1); assert.equal(f.state.submissions, 1);
    f.state.head = 1000n; f.state.record.nonce++;
    await f.invoke(twin);
    assert.equal(f.state.signs, 2); assert.equal(f.state.submissions, 2);
    assert.equal(f.state.headReads, 5);
  }
});

test('scope constructors require an explicit expiry decision, including explicit zero', () => {
  const read = { readPkHash: b(1) }, spend = { withdrawUnshielded: true, color: b(2), cap: 5n };
  for (const value of [undefined, null, -1n, MAX + 1n, 0, '0']) {
    assert.throws(() => readOnlyScope({ ...read, expiresAt: value } as any), expectCode('invalid_time'));
    assert.throws(() => spendScope({ ...spend, expiresAt: value } as any), expectCode('invalid_time'));
  }
  assert.equal(readOnlyScope({ ...read, expiresAt: 0n }).expiresAt, 0n);
  assert.equal(spendScope({ ...spend, expiresAt: 0n }).expiresAt, 0n);
  assert.equal(spendScope({ ...spend, expiresAt: MAX }).expiresAt, MAX);
});

test('missing node data fails closed without a wall-clock or indexer fallback', async () => {
  const f = fixture();
  f.options.readNodeHeadTimeSeconds = async () => { throw Error('node unavailable'); };
  await assert.rejects(() => f.invoke('unshielded'), /node unavailable/);
  assert.equal(f.state.signs, 0); assert.equal(f.state.submissions, 0);
});

test('finite grant issuance checks expiry before and after an owner signature', async () => {
  const f = fixture();
  (f.account as any).requireUseCounter = async () => ({ counter: 0n, epoch: 2n });
  const device = new JubjubDevice(31n), original = device.sign.bind(device);
  let signs = 0;
  device.sign = (...args) => { signs++; return original(...args); };
  const scope = readOnlyScope({ readPkHash: b(1), expiresAt: 1000n });
  await assert.rejects(() => f.account.issueGrant(device, b(2), scope, b(3), f.options), expectCode('expired'));
  assert.equal(signs, 0);
  scope.expiresAt = 2000n;
  await assert.rejects(() => f.account.issueGrant(device, b(2), scope, b(3)), expectCode('timing_required'));
  assert.equal(signs, 0);
  device.sign = (...args) => { signs++; const auth = original(...args); f.state.now = 2000n; return auth; };
  await assert.rejects(() => f.account.issueGrant(device, b(2), scope, b(3), f.options), expectCode('expired'));
  assert.equal(signs, 1); assert.equal(f.state.submissions, 0);
});

test('a definite node refusal of a supplied grant authorisation is dispatched once', async () => {
  const f = fixture(), device = new JubjubDevice(32n);
  const scope = readOnlyScope({ readPkHash: b(1), expiresAt: 0n });
  const id = b(2), salt = b(3);
  const auth = device.sign(jubjubChallenges.issueGrant(await f.account.callContext(), device.pk, id, scopeDigest(salt, scope)), 0n);
  f.state.failSubmission = true;
  await assert.rejects(() => f.account.issueGrantWithAuth(id, scope, salt, auth), /1010: Invalid Transaction: grant already active/);
  assert.equal(f.state.submissions, 1);
});

test('high-level issuance makes one dispatch and reevaluates expiry on caller retry', async () => {
  const f = fixture();
  (f.account as any).requireUseCounter = async () => ({ counter: 0n, epoch: 2n });
  const device = new JubjubDevice(32n), original = device.sign.bind(device);
  let signs = 0;
  device.sign = (...args) => { signs++; return original(...args); };
  const scope = readOnlyScope({ readPkHash: b(1), expiresAt: 2000n });
  f.state.failSubmission = true;
  await assert.rejects(() => f.account.issueGrant(device, b(2), scope, b(3), f.options), /SubmissionError/);
  assert.equal(signs, 1); assert.equal(f.state.submissions, 1);
  f.state.head = 2000n;
  await assert.rejects(() => f.account.issueGrant(device, b(2), scope, b(3), f.options), expectCode('expired'));
  assert.equal(signs, 1); assert.equal(f.state.submissions, 1);
});

test('finite grant issue, spend, and revocation exercise generated account circuits', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(41n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  let submissions = 0, signs = 0;
  const callTx = new Proxy({}, { get: (_, name: string) => async (...args: unknown[]) => {
    submissions++; const result = await sim.call(name, ...args);
    return { public: { txId: `simulated-${submissions}` }, private: { result } };
  } });
  const providers = { privateStateProvider: { get: async () => sim.privateState,
    set: async (_id: string, state: CoinStorePrivateState) => { sim.privateState = state; } } };
  const account = Reflect.construct(CustodyAccount, [bytesToHex(sim.address), sim.address, providers, 'test', { callTx }]) as CustodyAccount;
  account.ledgerState = async () => sim.ledger();
  const grantee = new JubjubGrantee(42n), sign = grantee.sign.bind(grantee);
  grantee.sign = challenge => { signs++; return sign(challenge); };
  const scope = spendScope({ withdrawUnshielded: true, color: b(5), cap: 10n, expiresAt: BigInt(sim.now + 60) });
  const opening = openingOf(scope, b(6), b(7), 0n);
  const id = account.grantIdOf(grantee, opening.originHash, opening.slot);
  const options: GrantPreflightOptions = { readNodeHeadTimeSeconds: async () => BigInt(sim.now),
    nowSeconds: () => BigInt(sim.now), admissionMarginSeconds: 10n, proveAndBalanceSeconds: 15n };
  await sim.call('deposit_unshielded', b(5), 10n);
  await account.issueGrant(sim.device, id, scope, opening.scopeSalt, options);
  await account.withdrawUnshieldedWithGrant(grantee, opening, b(5), 2n, b(8), options);
  assert.equal(sim.ledger().grants.lookup(id).nonce, 1n);
  assert.equal(sim.ledger().unshielded_balances.lookup(b(5)), 8n);
  await account.revokeGrant(sim.device, id);
  const before = submissions;
  await assert.rejects(() => account.withdrawUnshieldedWithGrant(grantee, { ...opening, spentPrev: 2n }, b(5), 1n, b(8), options), expectCode('inactive'));
  assert.equal(signs, 1); assert.equal(submissions, before);
});

test('contract-payment issuance defaults to a contract pin and separates wildcard consent', async () => {
  const { describeContractGrantRecipient, contractPaymentGrantId } = await import('../wallet/contract-payment-grant.js');
  const opts = { withdrawUnshieldedToContract: true, cap: 20n, perCallCap: 10n, expiresAt: 0n, color: b(7) };
  assert.throws(() => spendScope(opts), /recipient or an explicit wildcard/);
  assert.throws(() => spendScope({ ...opts, recipientKind: 3n }), /recipient or an explicit wildcard/);
  const pinned = spendScope({ ...opts, recipient: b(9) });
  assert.equal(pinned.recipientKind, 3n);
  assert.equal(pinned.maxCoinValue, 10n);
  assert.match(describeContractGrantRecipient(pinned), new RegExp(bytesToHex(b(9))));
  const wildcard = spendScope({ ...opts, recipientKind: 0n });
  assert.match(describeContractGrantRecipient(wildcard), /including one it controls/);
  assert.match(describeContractGrantRecipient({ ...wildcard, recipient: b(9) }), /any contract/);
  assert.throws(() => spendScope({ ...opts, recipientKind: 0n, recipient: b(9) }), /invalid_scope: noncanonical wildcard recipient/);
  assert.throws(() => spendScope({ ...opts, recipient: b(9), caller: b(1) }), /invalid_scope/);
  assert.throws(() => spendScope({ ...opts, recipientKind: 1n, recipient: b(9) }), /incompatible/);
  const mixed = { ...opts, withdrawUnshielded: true, recipient: b(9) };
  assert.throws(() => spendScope(mixed), /specify recipientKind/);
  assert.throws(() => spendScope({ ...mixed, recipientKind: 1n }), /recipient kind incompatible/);
  assert.equal(spendScope({ ...mixed, recipientKind: 3n }).recipientKind, 3n);
  const shielded = { ...opts, recipient: b(9), readPkHash: b(6) };
  assert.throws(() => spendScope({ ...shielded, withdrawShielded: true }), /specify recipientKind/);
  assert.throws(() => spendScope({ ...shielded, withdrawShielded: true, recipientKind: 2n }), /recipient kind incompatible/);
  assert.equal(spendScope({ ...shielded, withdrawShieldedToContract: true }).recipientKind, 3n);
  let confirmations = 0;
  const target = { grantee: new K256Grantee(17n, 1n), originHash: b(1), slot: 2n, confirm: () => { confirmations++; return true; } };
  assert.throws(() => contractPaymentGrantId(b(7), target, pinned), /unsupported_scheme/);
  const f = fixture();
  const unusable = { ...pinned, recipientKind: 1n, opWithdrawUnshielded: true };
  assert.throws(() => describeContractGrantRecipient(unusable), /recipient kind incompatible/);
  await assert.rejects(() => f.account.issueGrant(JubjubDevice.generate(), target, unusable, b(2)), /recipient kind incompatible/);
  await assert.rejects(() => f.account.issueGrant(JubjubDevice.generate(), target, pinned, b(2)), /unsupported_scheme/);
  await assert.rejects(() => f.account.issueGrant(JubjubDevice.generate(), b(3), pinned, b(2)), /grantee credential/);
  assert.equal(confirmations, 0);
  assert.equal(f.state.submissions, 0);
});

test('K256 contract payment refuses envelope 1 before signing', async t => {
  const f = fixture();
  const device = new K256Device(17n, 1n);
  const sign = t.mock.method(device, 'sign');
  await assert.rejects(() => f.account.withdrawUnshieldedToContract(device, b(5), 1n, b(9)), /K256 contract payment requires envelope 0/);
  assert.equal(sign.mock.callCount(), 0);
  assert.equal(f.state.submissions, 0);
});

const historicalDevice = new JubjubDevice(19n);

function historicalState(version: bigint, recovery: boolean | 'commitment' = version >= 3n): ChargedState {
  // Compact stored the early v1/v2 accounts in one flat array. Adding recovery split
  // the fields into two rows. Signed bootstrap later added two cells before grants.
  const array = (fields: StateValue[]) => fields.reduce((a, f) => a.arrayPush(f), StateValue.newArray());
  const cell = <T>(type: CompactType<T>, value: T) => StateValue.newCell({ alignment: type.alignment(), value: type.toValue(value) });
  const uint32 = new CompactTypeUnsignedInteger(0xffff_ffffn, 4);
  const uint64 = new CompactTypeUnsignedInteger(MAX, 8);
  const bytes32 = new CompactTypeBytes(32);
  const keyedMap = (key: Uint8Array) => StateValue.newMap(new StateMap().insert(
    { alignment: bytes32.alignment(), value: bytes32.toValue(key) }, StateValue.newNull()));
  const missing = StateValue.newNull();
  const fields = [missing, missing, missing, missing, missing, cell(uint32, version),
    keyedMap(historicalDevice.entryAt(b(1), 2n, 0n)), cell(uint32, 2n), missing, cell(uint64, 7n),
    cell(bytes32, b(8)), cell(CompactTypeBoolean, true)];
  if (version >= 4n) fields.push(missing, missing);
  if (version >= 2n) fields.push(keyedMap(b(6)), cell(uint32, 0n));
  if (recovery) {
    const key = recovery === 'commitment' ? cell(bytes32, b(3)) : cell(CompactTypeJubjubPoint, historicalDevice.pk);
    fields.push(key, ...Array<StateValue>(10).fill(missing));
  }
  const split = version >= 4n ? 12 : 10;
  const root = recovery ? array([array(fields.slice(0, split)), array(fields.slice(split))]) : array(fields);
  return new ChargedState(root);
}

function historicalAccount(version: bigint, readers?: HistoricalLedgerReaders,
  recovery: boolean | 'commitment' = version >= 3n): CustodyAccount {
  const data = historicalState(version, recovery);
  const providers = { publicDataProvider: { queryContractState: async () => ({ data }) },
    privateStateProvider: { get: async () => emptyCoinStore(), set: async () => {} } };
  const handle = { callTx: { withdraw_unshielded_with_jubjub: async () => ({ public: { txId: 'withdrawal' } }) } };
  return Reflect.construct(CustodyAccount, [bytesToHex(b(1)), b(1), providers, 'test', handle, undefined, undefined, readers]);
}

test('ordinary historical operations read flat and grouped Compact state without grant readers', async () => {
  const scope = readOnlyScope({ readPkHash: b(5), expiresAt: 0n });
  const unused = () => { throw new Error('unrelated reader was called'); };
  for (const [version, recovery] of [[1n, false], [2n, false], [2n, true], [3n, true], [4n, true], [5n, true]] as const) {
    const account = historicalAccount(version, { schema3Ledger: unused, schema4Ledger: unused }, recovery);
    assert.equal((await account.callContext()).authNonce, 7n);
    const l = await account.ledgerState();
    assert.deepEqual(l.boot, b(8));
    assert.equal(l.booted, true);
    if (recovery) assert.deepEqual(l.recovery_pk, historicalDevice.pk);
    assert.equal(await account.resolveUseCounter(historicalDevice), 0n);
    assert.deepEqual(await account.withdrawUnshielded(historicalDevice, b(2), 1n, b(9)), { txId: 'withdrawal' });
    if (version < 3n) {
      await assert.rejects(() => account.issueGrant(historicalDevice, b(6), scope, b(1)),
        /account_not_capable: scoped grants require spec_version >= 3/);
      await assert.rejects(() => account.grantRecord(b(6)), /account_not_capable/);
    }
  }
  const earlyRecovery = await historicalAccount(2n, {}, 'commitment').ledgerState();
  assert.equal(earlyRecovery.auth_nonce, 7n);
  assert.throws(() => earlyRecovery.recovery_pk, /expected JubjubPoint/);
});

test('only grant lookup and iteration require the matching historical reader', async () => {
  const unused = () => { throw new Error('unrelated reader was called'); };
  for (const version of [3n, 4n]) {
    const readers = version === 3n ? { schema4Ledger: unused } : { schema3Ledger: unused };
    const account = historicalAccount(version, readers);
    const l = await account.ledgerState();
    assert.equal(l.grants.size(), 1n);
    assert.equal(await account.grantRecord(b(7)), null);
    const needsReader = new RegExp(`account_not_capable: schema ${version} grant records require options\\.schema${version}Ledger`);
    await assert.rejects(() => account.grantRecord(b(6)), needsReader);
    assert.throws(() => [...l.grants], needsReader);
  }
  const unknown = historicalAccount(7n, { schema3Ledger: unused, schema4Ledger: unused });
  assert.equal((await unknown.callContext()).authNonce, 7n);
  await assert.rejects(() => unknown.grantRecord(b(6)), /unsupported grant record schema 7/);
  const misplaced = () => ({ spec_version: 3n, bootstrap_mode: 0n, bootstrap_network: b(0) }) as any;
  const wrong = historicalAccount(3n, { schema3Ledger: misplaced });
  await assert.rejects(() => wrong.grantRecord(b(6)), /historical reader layout/);
  const currentDecoder = () => ({ spec_version: 4n, bootstrap_mode: 0n, bootstrap_network: b(0),
    grants: { lookup: () => ({ scope: { op_withdraw_unshielded_to_contract: false } }) } }) as any;
  const wrongLedger = await historicalAccount(4n, { schema4Ledger: currentDecoder }).ledgerState();
  assert.throws(() => wrongLedger.grants.lookup(b(6)), /expected a historical grant scope/);
});

test('matching schema-3 and schema-4 readers preserve grant openings and expose an absent contract payment permission', async () => {
  const tag = b(6), record = { active: true, scope: { op_withdraw_unshielded: true, object_commit: b(3) } };
  for (const version of [3n, 4n]) {
    const old = { spec_version: version, ...(version === 4n ? { bootstrap_mode: 0n, bootstrap_network: b(0) } : {}),
      grants: { member: () => true, lookup: () => record,
      *[Symbol.iterator]() { yield [tag, record]; } } };
    const read = () => old as any;
    const unused = () => { throw new Error('reader from a different schema was selected'); };
    const readers = { schema3Ledger: version === 3n ? read : unused, schema4Ledger: version === 4n ? read : unused };
    const account = historicalAccount(version, readers);
    const current = readAccountLedger(historicalState(version), readers);
    const lookup = (await account.grantRecord(tag))!;
    assert.deepEqual(current.grants.lookup(tag), lookup);
    assert.equal(lookup.scope.op_withdraw_unshielded_to_contract, false);
    assert.equal(lookup.scope.op_withdraw_unshielded, true);
    assert.deepEqual(lookup.scope.object_commit, b(3));
    assert.deepEqual([...current.grants], [[tag, lookup]]);
    if (version === 3n) assert.throws(() => current.bootstrap_mode, /schema 3 has no signed bootstrap/);
  }
  assert.equal('op_withdraw_unshielded_to_contract' in record.scope, false);
});
