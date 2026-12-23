// Pre-sign client policy: real challenge/signature adapters with controlled
// ledger/clock/transport fixtures, plus an actual generated-runtime journey.
// This suite does not establish browser, proof, or node admission behaviour.
import { contractRead, dataRead } from './sdk-fixtures.js';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { CompiledContract } from '@midnightntwrk/compact-js';
import { ContractOperation, ContractState } from '@midnight-ntwrk/compact-runtime';
import { Contract, type Witnesses } from '../wallet/contract.js';
import { CustodyAccount, GrantPreflightError, type GrantPreflightOptions } from '../wallet/account.js';
import { AccountBundleError, accountBundleId, accountVerifierHashes, readAccountLedger } from '../index.js';
import { allCircuits } from '../wallet/wave-deploy.js';
import { checkGrantExpiry } from '../wallet/grant-preflight.js';
import { deviceAtId, JubjubDevice, JubjubGrantee, K256Device, K256Grantee, spendScope, readOnlyScope, openingOf, jubjubChallenges, scopeDigest,
  RECIPIENT_CONTRACT_ADDRESS, RECIPIENT_ZSWAP_COIN_PUBLIC_KEY, type AnyGrantee } from '../wallet/signer.js';
import { bytesToHex } from '../wallet/hex.js';
import { k256DeviceReportingEnvelope } from './k256-fixtures.js';
import { softwarePasskey } from './p256-fixtures.js';
import { AccountSim } from './sim.js';
import { emptyCoinStore, makeWitnesses, withCoin, type CoinStorePrivateState } from '../wallet/witnesses.js';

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
  const providers = { privateStateProvider: { forContract() { return this; }, get: async () => { state.onCoin?.(); return structuredClone(privateState); },
    set: async (_id: string, value: CoinStorePrivateState) => { privateState = structuredClone(value); } } };
  const account = Reflect.construct(CustodyAccount, [bytesToHex(b(7)), b(7), providers, 'test', { callTx }]) as CustodyAccount;
  account.ledgerState = async () => {
    state.ledgerReads++;
    const record = { ...state.record, scope: { ...state.record.scope } };
    return { spec_version: 10n, network_context: b(8), view_revision: 0n, device_nonces: { member: () => true, lookup: () => 0n },
      auth_grants: { member: () => false }, device_epoch: state.epoch,
      grant_generation: state.generation, enc_key: new Uint8Array(state.encKey),
      grant_issuers: { member: () => true, lookup: () => 0n }, devices: { member: () => true },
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

for (const arm of arms) {
  test(`${arm}: zero and self shielded grant spends fail before coin selection or signing`, async () => {
    const { account, grantee, opening, state, options } = fixture(arm);
    const change = new Uint8Array(192);
    state.onCoin = () => assert.fail('unexpected coin selection');
    await assert.rejects(account.withdrawShieldedWithGrant(grantee, opening, b(6), b(5), 0n, change, undefined, options),
      expectCode('invalid_amount'));
    await assert.rejects(account.withdrawShieldedToContractWithGrant(grantee, opening, b(6), b(5), 0n, change, undefined, options),
      expectCode('invalid_amount'));
    await assert.rejects(account.withdrawShieldedToContractWithGrant(grantee, opening, account.addressBytes.slice(), b(5), 1n, change, undefined, options),
      expectCode('self_recipient'));
    assert.equal(state.signs, 0);
    assert.equal(state.submissions, 0);
  });
}

test('shielded grant issuance refuses only the self contract pin before signing', async t => {
  const { account, state, options } = fixture();
  (account as any).requireUseCounter = async () => ({ counter: 0n, epoch: 2n });
  const device = deviceAtId(new JubjubDevice(31n), 0n);
  const sign = t.mock.method(device, 'sign');
  const terms = { withdrawShieldedToContract: true, color: b(5), cap: 10n, expiresAt: 0n,
    recipient: account.addressBytes.slice(), readPkHash: b(9) };
  const pinned = spendScope({ ...terms, recipientKind: RECIPIENT_CONTRACT_ADDRESS });
  await assert.rejects(account.issueGrant(device, b(2), pinned, b(3), options), expectCode('self_recipient'));
  assert.equal(sign.mock.callCount(), 0);
  assert.equal(state.submissions, 0);
  await account.issueGrant(device, b(2), { ...pinned, recipient: b(6) }, b(3), options);
  // The same bytes in a coin public key do not address the account.
  const user = spendScope({ ...terms, withdrawShielded: true, recipientKind: RECIPIENT_ZSWAP_COIN_PUBLIC_KEY });
  await account.issueGrant(device, b(4), user, b(5), options);
  assert.equal(sign.mock.callCount(), 2);
  assert.equal(state.submissions, 2);
});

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
  const device = deviceAtId(new JubjubDevice(31n), 0n), original = device.sign.bind(device);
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
  const f = fixture(), device = deviceAtId(new JubjubDevice(32n), 0n);
  const scope = readOnlyScope({ readPkHash: b(1), expiresAt: 0n });
  const id = b(2), salt = b(3);
  const auth = device.sign(jubjubChallenges.issueGrant(await f.account.callContext(device), device.pk, id, scopeDigest(salt, scope), scope.read), 0n);
  f.state.failSubmission = true;
  await assert.rejects(() => f.account.issueGrantWithAuth(id, scope, salt, auth), /1010: Invalid Transaction: grant already active/);
  assert.equal(f.state.submissions, 1);
});

test('high-level issuance makes one dispatch and reevaluates expiry on caller retry', async () => {
  const f = fixture();
  (f.account as any).requireUseCounter = async () => ({ counter: 0n, epoch: 2n });
  const device = deviceAtId(new JubjubDevice(32n), 0n), original = device.sign.bind(device);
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
  const providers = { privateStateProvider: { forContract() { return this; }, get: async () => sim.privateState,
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
  await assert.rejects(() => f.account.issueGrant(deviceAtId(JubjubDevice.generate(), 0n), target, unusable, b(2)), /recipient kind incompatible/);
  await assert.rejects(() => f.account.issueGrant(deviceAtId(JubjubDevice.generate(), 0n), target, pinned, b(2)), /unsupported_scheme/);
  await assert.rejects(() => f.account.issueGrant(deviceAtId(JubjubDevice.generate(), 0n), b(3), pinned, b(2)), /grantee credential/);
  assert.equal(confirmations, 0);
  assert.equal(f.state.submissions, 0);
});

test('K256 contract payment refuses envelope 1 before signing', async t => {
  const f = fixture();
  const device = deviceAtId(k256DeviceReportingEnvelope(new K256Device(17n), 1n), 0n);
  const sign = t.mock.method(device, 'sign');
  await assert.rejects(() => f.account.withdrawUnshieldedToContract(device, b(5), 1n, b(9)),
    { message: 'unsupported_scheme: K256 contract payment requires envelope 0' });
  assert.equal(sign.mock.callCount(), 0);
  assert.equal(f.state.submissions, 0);
});

test('connect checks the live account before touching private state, even without a checkpoint', async () => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(41n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const compile = (ctor: typeof Contract) => CompiledContract.make('account', ctor).pipe(
    CompiledContract.withWitnesses(makeWitnesses()), CompiledContract.withCompiledFileAssets('contracts/managed/account'));
  const compiled = compile(Contract);
  const connect = (data: ContractState['data'], bundle = compiled) => CustodyAccount.connect({
    config: { networkId: 'undeployed', ttlSeconds: 60 },
    zkConfigProvider: { getArtifactRuntimeVersion: async () => '0.22.0' },
    publicDataProvider: {
      queryContractState: async () => dataRead(data),
      watchForDeployTxData: async () => { throw new Error('reached SDK attachment'); },
    },
    privateStateProvider: {
      forContract: () => { throw new Error('reached private state'); },
      set: () => assert.fail('unexpected private state write'),
    },
  }, bundle, sim.addressHex);
  for (const name of ['account-schema1.bin', 'account-schema5.bin']) {
    const { data } = ContractState.deserialize(readFileSync(new URL(`./vectors/${name}`, import.meta.url)));
    await assert.rejects(connect(data), /schema 10 account layout/);
  }
  for (const version of [0n, 1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n, 11n]) {
    // Even a matching layout must declare the supported version.
    sim.setCounter('spec_version', version);
    await assert.rejects(connect(sim.state), new RegExp(`schema 10 required, found ${version}`));
  }
  sim.setCounter('spec_version', 10n);
  assert.equal(readAccountLedger(sim.state).spec_version, 10n);
  class IncompleteBundle<PS, W extends Witnesses<PS>> extends Contract<PS, W> {
    constructor(witnesses: W) {
      super(witnesses);
      Reflect.deleteProperty(this.provableCircuits, 'confirm_rotation_with_p256');
    }
  }
  await assert.rejects(connect(sim.state, compile(IncompleteBundle)), /schema 10 account bundle required/);
});

test('bundle ID is stable for the recorded schema 8 deployment regardless of key order', () => {
  const receipt = new URL('../../evidence/device-recovery/inbox-rotation-localnet.json', import.meta.url);
  const verifierHashes: Record<string, string> = JSON.parse(readFileSync(receipt, 'utf8')).details.verifierHashes;
  const expected = 'sha256:1a418ff3283a05c5a3e8cea7d1f89b6769b55bdf07418714d2d199a633f5d3ff';
  assert.equal(accountBundleId(verifierHashes), expected);
  assert.equal(accountBundleId(Object.fromEntries(Object.entries(verifierHashes).reverse())), expected);
});

test('schema 9 bundle IDs differ only in the twelve shielded withdrawal verifiers', () => {
  const receipt = new URL('../../evidence/schema-9/receipt.json', import.meta.url);
  const { verifiers } = JSON.parse(readFileSync(receipt, 'utf8')).deployment;
  const before = Object.fromEntries(verifiers.map(({ circuit, sha256 }) => [circuit, sha256]));
  const hashes = new URL('../../evidence/shielded-withdrawals/verifier-hashes.json', import.meta.url);
  const after: Record<string, string> = JSON.parse(readFileSync(hashes, 'utf8'));
  assert.equal(accountBundleId(before), 'sha256:c4c61882a74baf85c154c1f3d893296051d8e5fa75a107d9a6ff3d43e7116d22');
  assert.equal(accountBundleId(after), 'sha256:4946a7c5bb8617981451a499fe38fa677db5d8fca968d7a3747094d19042656e');
  const ids = Object.keys(after).sort();
  assert.equal(ids.length, 73);
  assert.deepEqual(ids, Object.keys(before).sort());
  assert.deepEqual(ids.filter(id => before[id] !== after[id]), arms.flatMap(arm => [
    `withdraw_shielded_with_${arm}`, `withdraw_shielded_to_contract_with_${arm}`,
    `withdraw_shielded_with_grant_${arm}`, `withdraw_shielded_to_contract_with_grant_${arm}`,
  ]).sort());
});

test('schema 10 bundle IDs differ only in recover_submit, which gained the deadline bound', () => {
  const receipt = new URL('../../evidence/deposit-freshness/localnet.json', import.meta.url);
  const before: Record<string, string> = JSON.parse(readFileSync(receipt, 'utf8')).verifiers;
  const roster = new URL('../../evidence/deposit-freshness/circuits.json', import.meta.url);
  const circuits: Record<string, { after: { verifierSha256: string } }> = JSON.parse(readFileSync(roster, 'utf8')).circuits;
  const after = Object.fromEntries(Object.entries(circuits).map(([id, row]) => [id, row.after.verifierSha256]));
  assert.equal(accountBundleId(before), 'sha256:7b245e015f58e536d9248c6a1a5fdedaf1785db70293028a30ee319b1b436c3c');
  assert.equal(accountBundleId(after), 'sha256:866e0fc76100e53b903fab35f807d61f91da85f41e6c54cc11dab9b154312b4a');
  const ids = Object.keys(after).sort();
  assert.equal(ids.length, 73);
  assert.deepEqual(ids, Object.keys(before).sort());
  assert.deepEqual(ids.filter(id => before[id] !== after[id]), ['recover_submit']);
});

test('bundle IDs cover arbitrary operation names and require lowercase SHA-256 digests', () => {
  const hashes = { future_op: 'cd'.repeat(32), ['__proto__']: 'ab'.repeat(32) };
  const expected = 'sha256:2a826ad6f88d7eb2f2670cf429c39e2dafa073ed3537ad29655729b7d0c961b8';
  assert.equal(accountBundleId(hashes), expected);
  assert.equal(accountBundleId(Object.fromEntries(Object.entries(hashes).reverse())), expected);
  assert.throws(() => accountBundleId({}), /verifier|SHA-256/);
  for (const bad of ['bad', 'AA'.repeat(32), 'zz'.repeat(32)]) {
    assert.throws(() => accountBundleId({ ...hashes, future_op: bad }), /verifier|SHA-256/);
  }
});

function verifierFixtures() {
  // Real serialised keys exercise the runtime codec without generating proving keys in PR CI.
  const fixtures = new URL('../../../experiments/redjubjub-wallet-rs/contracts/managed/schnorr-wallet/keys/', import.meta.url);
  const first = readFileSync(new URL('deposit.verifier', fixtures));
  const second = readFileSync(new URL('withdraw.verifier', fixtures));
  return { first, second };
}

function operation(verifier?: Uint8Array) {
  const op = new ContractOperation();
  if (verifier) op.verifierKey = verifier;
  return op;
}

test('deployed verifier hashes distinguish binary operation IDs from text names', () => {
  const { first, second } = verifierFixtures();
  const live = new ContractState();
  live.setOperation(new Uint8Array([255]), operation(first));
  live.setOperation('#ff', operation(second));
  assert.deepEqual(accountVerifierHashes(live), {
    '#ff': createHash('sha256').update(first).digest('hex'),
    '##ff': createHash('sha256').update(second).digest('hex'),
  });
});

test('connect identifies the deployed verifier bundle before accessing private state', async t => {
  const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(41n).pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  const compiled = CompiledContract.make('account', Contract).pipe(
    CompiledContract.withWitnesses(makeWitnesses()), CompiledContract.withCompiledFileAssets('contracts/managed/account'));
  const { first, second } = verifierFixtures();
  const grant = 'withdraw_shielded_to_contract_with_grant_p256', deposit = 'deposit_unshielded';
  const local: Record<string, Uint8Array> = Object.fromEntries(allCircuits().map(id => [id, id === grant ? second : first]));
  const bundleId = (keys: Record<string, Uint8Array>) => accountBundleId(Object.fromEntries(
    Object.entries(keys).map(([id, key]) => [id, createHash('sha256').update(key).digest('hex')])));
  const localId = bundleId(local);
  const touch = t.mock.fn(() => { throw new Error('reached private state'); });
  const connect = (installed: Record<string, Uint8Array | undefined>, getVerifierKey = async (id: string) => local[id],
    privateStateId?: string) => {
    const live = new ContractState();
    live.data = sim.state;
    for (const [id, verifier] of Object.entries(installed)) live.setOperation(id, operation(verifier));
    return CustodyAccount.connect({
      config: { networkId: 'undeployed', ttlSeconds: 60 },
      publicDataProvider: {
        queryContractState: async () => contractRead(live),
        watchForDeployTxData: async () => { throw new Error('reached SDK attachment'); },
      },
      zkConfigProvider: { getVerifierKey, getArtifactRuntimeVersion: async () => '0.22.0' },
      privateStateProvider: { forContract: touch, set: touch },
    }, compiled, sim.addressHex, undefined, { privateStateId });
  };

  async function checkDifference(installed: typeof local, missing: string[], extra: string[], mismatched: string[]) {
    const required = bundleId(installed);
    const fetched: string[] = [];
    await assert.rejects(connect(installed, async id => { fetched.push(id); return local[id]; }), error => {
      assert.ok(error instanceof AccountBundleError);
      assert.equal(error.name, 'AccountBundleError');
      assert.equal(error.message, `This deployment requires account bundle ${required}. Local bundle ${localId}.`
        + (mismatched.length ? ` Different verifiers for ${mismatched.join(', ')}.` : '')
        + (missing.length ? ` Missing on chain (${missing.join(', ')}).` : '')
        + (extra.length ? ` Extra on chain (${extra.join(', ')}).` : ''));
      assert.equal(error.requiredBundleId, required);
      assert.equal(error.localBundleId, localId);
      assert.notEqual(localId, required);
      assert.deepEqual(error.missingCircuitIds, missing);
      assert.deepEqual(error.extraCircuitIds, extra);
      assert.deepEqual(error.mismatchedCircuitIds, mismatched);
      assert.deepEqual(error.unavailableCircuitIds, []);
      return true;
    });
    assert.deepEqual(fetched.sort(), Object.keys(local).sort());
  }

  // Swapping keys preserves the set of digests but changes the circuit-to-key mapping.
  const swapped = { [grant]: first, [deposit]: second };
  const extra = { future_op: second, ['__proto__']: first };
  const missingIds = ['deposit_shielded', 'rotate_enc_key_with_k256'];
  const extraIds = ['__proto__', 'future_op'];
  const partial = { ...local };
  for (const id of missingIds) delete partial[id];
  await checkDifference({ ...local, ...swapped }, [], [], [deposit, grant]);
  // A deployment that predates the recover_submit deadline bound differs in that verifier alone.
  await checkDifference({ ...local, recover_submit: second }, [], [], ['recover_submit']);
  await checkDifference(partial, missingIds, [], []);
  await checkDifference({ ...local, ...extra }, [], extraIds, []);
  await checkDifference({ ...partial, ...extra, ...swapped }, missingIds, extraIds, [deposit, grant]);
  await assert.rejects(connect({ ...local, ...swapped }, undefined, 'saved-account'), AccountBundleError);
  assert.equal(touch.mock.callCount(), 0);

  const cause = new Error('missing local verifier file');
  await assert.rejects(connect(local, async id => {
    if (id === deposit) throw cause;
    return local[id];
  }), error => {
    assert.ok(error instanceof AccountBundleError);
    assert.equal(error.name, 'AccountBundleError');
    assert.equal(error.message, `This deployment requires account bundle ${localId}. Could not load local verifiers for ${deposit}.`);
    assert.equal(error.requiredBundleId, localId);
    assert.equal(error.localBundleId, undefined);
    assert.deepEqual(error.mismatchedCircuitIds, []);
    assert.deepEqual(error.unavailableCircuitIds, [deposit]);
    assert.equal(error.cause, cause);
    return true;
  });
  const mixed = { ...partial, ...extra, ...swapped };
  await assert.rejects(connect(mixed, async id => {
    if (id === deposit) throw cause;
    if (id === 'deposit_shielded') return new Uint8Array();
    return local[id];
  }), error => {
    assert.ok(error instanceof AccountBundleError);
    assert.equal(error.name, 'AccountBundleError');
    assert.equal(error.message, `This deployment requires account bundle ${bundleId(mixed)}.`
      + ` Could not load local verifiers for deposit_shielded, ${deposit}. Different verifiers for ${grant}.`
      + ' Missing on chain (deposit_shielded, rotate_enc_key_with_k256). Extra on chain (__proto__, future_op).');
    assert.equal(error.requiredBundleId, bundleId(mixed));
    assert.equal(error.localBundleId, undefined);
    assert.deepEqual(error.missingCircuitIds, missingIds);
    assert.deepEqual(error.extraCircuitIds, extraIds);
    assert.deepEqual(error.unavailableCircuitIds, ['deposit_shielded', deposit]);
    assert.deepEqual(error.mismatchedCircuitIds, [grant]);
    return true;
  });
  await assert.rejects(connect({ ...local, [grant]: undefined }), /account_not_capable: missing deployed verifier/);
  assert.equal(touch.mock.callCount(), 0);
  await assert.rejects(connect(local), /reached SDK attachment/);
  assert.equal(touch.mock.callCount(), 0);
});
