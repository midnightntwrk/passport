// The reference wallet's rebuild of a recovery cancel that the chain recorded
// as failed: `recordedFailure` and `submitWithRebuild` directly, and
// `CustodyAccount.recoverCancel` against a stubbed callTx over the simulator.
// Each stubbed invocation builds the call on the current state; deposits
// force gas failures under the builder's declared gas (initial ledger
// parameters). Recorded failures use the SDK's own TxFailedError; refusals
// are built to the installed SDK and wallet-SDK shapes, not captured from a
// node. Offline emulation; not run on a node. Also the verdict the localnet
// gas-retry scenario gives a settled cancel, from made-up outcomes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { ProviderFailedError, TxFailedError } from '@midnightntwrk/midnight-js-contracts';
import { FailEntirely, FailFallible, SegmentFail, SegmentSuccess, SucceedEntirely } from '@midnightntwrk/midnight-js-types';
import { Data, Effect } from 'effect';
import {
  CallApprovalConsumed, CallGuardFailed, CallRebuildExhausted, CustodyAccount, deviceApprovalChange, type ApprovalChange, type RebuildOptions,
} from '../wallet/account.js';
import { pureCircuits, type Ledger } from '../wallet/contract.js';
import { bytesToHex } from '../wallet/hex.js';
import { recordedFailure, submitWithRebuild } from '../wallet/rebuild.js';
import { deviceAtId, JubjubDevice, jubjubChallenges, K256Device, type AnyDevice, type EnrolledDevice } from '../wallet/signer.js';
import type { CoinStorePrivateState } from '../wallet/witnesses.js';
import { classify, SUBMIT_MARGIN_MS, type Attempt as ScenarioAttempt, type Classification, type Outcome } from './gas-retry-verdict.js';
import { softwarePasskey } from './p256-fixtures.js';
import { declared, land, replayDeclared, unboundedGas } from './replay.js';
import { AccountSim, type Prepared } from './sim.js';

const VETO = 3600n;
const digest = (tag: string, i: number) => new Uint8Array(createHash('sha256').update(`${tag}:${i}`).digest());

// ── SDK error shapes ─────────────────────────────────────────────────────────

/**
 * What `[Submit]` throws for a non-success status (midnight-js-contracts 6.0.0
 * dist/index.js:3559-3570): a TxFailedError over the indexer's v9 record.
 */
const record = (status: string, txId?: string) => ({
  era: 'v9', tx: undefined, status, ...(txId === undefined ? {} : { txId, identifiers: [txId] }), txHash: 'hash',
  blockHash: txId === undefined ? 'block' : `block-${txId}`, blockHeight: 1, blockTimestamp: 0, blockAuthor: null, indexerId: 1, protocolVersion: 1,
  fees: { paidFees: '1', estimatedFees: '1' }, unshielded: [],
  segmentStatusMap: new Map([[0, SegmentSuccess], [1, SegmentFail]]),
});

type Surface = (txId: string, circuit: string) => unknown;

const recorded = (status: string = FailFallible): Surface => (txId, circuit) =>
  new TxFailedError('call', record(status, txId) as never, { circuitId: circuit });

// Same tags and fields as wallet-sdk-capabilities, wallet-sdk-node-client and
// @polkadot/rpc-provider, none of which is a direct dependency.
class CapabilitySubmissionError extends Data.TaggedError('SubmissionError')<{ message: string; cause: unknown }> {}
class NodeSubmissionError extends Data.TaggedError('SubmissionError')<{ message: string; txData: Uint8Array; cause: unknown }> {}

class RpcError extends Error {
  constructor(message: string, readonly code: number, readonly data?: unknown) {
    super(message);
    Object.defineProperty(this, 'name', { value: 'RpcError', enumerable: false });
  }
}

const txData = new Uint8Array();

function fiberFailure(error: unknown): unknown {
  try {
    Effect.runSync(Effect.fail(error));
  } catch (thrown) {
    return thrown;
  }
  throw new Error('Effect.runSync did not throw');
}

/** A node refusal as the node client raises it, before the SDK sees it. */
const rawRefusal = (data: string) => fiberFailure(new CapabilitySubmissionError({
  message: 'Transaction submission error',
  cause: new NodeSubmissionError({ message: 'Transaction submission failed', txData, cause: new RpcError(`1010: ${data}`, 1010, data) }),
}));

/**
 * A provider rejection as SDK 6 delivers it: ProviderFailedError over plain
 * Errors named after each link's class (`sanitizeProviderCause` and
 * `describeCauseKind`, dist/index.js:2888-2894 and :2956-2981). Each chain
 * below is the sanitizer's output for the matching raw wallet-SDK error.
 */
function sanitized(circuit: string, ...links: string[]): ProviderFailedError {
  const cause = links.reduceRight<Error | undefined>((inner, message) => new Error(message, inner && { cause: inner }), undefined);
  return new ProviderFailedError('submitTx', circuit, cause!);
}

const viaSubmission = (circuit: string, ...links: string[]) =>
  sanitized(circuit, '(FiberFailure) SubmissionError: Transaction submission error', 'SubmissionError: Transaction submission error', ...links);

const refused = (code: number): Surface => (_, circuit) =>
  viaSubmission(circuit, 'SubmissionError: Transaction submission failed', `RpcError: 1010: Invalid Transaction: Custom error: ${code}`);

// ── recordedFailure ──────────────────────────────────────────────────────────

const TX_FAILED = 'MIDNIGHT_JS_C_TX_FAILED';
const coded = (fields: object) => Object.assign(new Error('foreign copy'), { code: TX_FAILED, ...fields });

const accepted: [string, unknown, unknown][] = [
  ['a TxFailedError recorded as FailFallible', recorded()('tx-a', 'c'), { transactionId: 'tx-a', blockHash: 'block-tx-a', blockHeight: 1 }],
  ['a TxFailedError recorded as FailEntirely', recorded(FailEntirely)('tx-b', 'c'), { transactionId: 'tx-b', blockHash: 'block-tx-b', blockHeight: 1 }],
  ['a TxFailedError whose record has no transaction id', new TxFailedError('call', record(FailFallible) as never, { circuitId: 'c' }),
    { blockHash: 'block', blockHeight: 1 }],
  ['an Error from another SDK copy carrying the code and a failed record', coded({ record: record(FailFallible, 'tx-c') }),
    { transactionId: 'tx-c', blockHash: 'block-tx-c', blockHeight: 1 }],
  ['an Error with the code and a failed record that names no block', coded({ record: { status: FailFallible, txId: 'tx-l' } }), { transactionId: 'tx-l' }],
];

const rejected: [string, unknown][] = [
  ['a TxFailedError recorded as SucceedEntirely', recorded(SucceedEntirely)('tx-d', 'c')],
  ['an Error with the code and no record', coded({})],
  ['an Error with the code and a record without a status', coded({ record: { txId: 'tx-e' } })],
  ['an Error with the code and a record with an undefined status', coded({ record: { ...record(FailFallible, 'tx-i'), status: undefined } })],
  ['an Error with the code and a record with a null status', coded({ record: { ...record(FailFallible, 'tx-j'), status: null } })],
  ["a TxFailedError recorded with a status of 'Pending'", recorded('Pending')('tx-k', 'c')],
  ['an Error with the code and the SDK 5 finalizedTxData field', coded({ finalizedTxData: record(FailFallible, 'tx-f') })],
  ['a plain object with the code and a failed record', { code: TX_FAILED, record: record(FailFallible, 'tx-g') }],
  ['a TxFailedError nested as a cause', new Error('wrapped', { cause: recorded()('tx-h', 'c') })],
  ['a node refusal as the SDK delivers it', refused(104)('', 'c')],
  ['a node refusal in its raw chain', rawRefusal('Invalid Transaction: Custom error: 104')],
];

for (const [label, error, expected] of accepted) {
  test(`recordedFailure accepts ${label}`, () => {
    assert.deepStrictEqual(recordedFailure(error), expected);
  });
}

for (const [label, error] of rejected) {
  test(`recordedFailure rejects ${label}`, () => {
    assert.equal(recordedFailure(error), undefined);
  });
}

// ── submitWithRebuild without recoverCancel ──────────────────────────────────

test('submitWithRebuild with no options stops after three rebuilds', async () => {
  let invocations = 0;
  const error = await submitWithRebuild('c', async () => {
    invocations++;
    throw recorded()(`tx-${invocations}`, 'c');
  }, async () => undefined).then(() => assert.fail('resolved'), (e: unknown) => e);
  assert.ok(error instanceof CallRebuildExhausted);
  assert.deepStrictEqual({ invocations, attempts: error.attempts, transactionIds: error.transactionIds },
    { invocations: 4, attempts: 4, transactionIds: ['tx-1', 'tx-2', 'tx-3', 'tx-4'] });
});

test('submitWithRebuild hands the guard the block of each failed receipt', async () => {
  const blocks: unknown[] = [];
  let invocations = 0;
  const { rebuilds } = await submitWithRebuild('c', async () => {
    if (++invocations <= 2) throw recorded()(`tx-${invocations}`, 'c');
    return 'landed';
  }, async failedAt => { blocks.push(failedAt); return undefined; });
  assert.equal(rebuilds, 2);
  assert.deepStrictEqual(blocks, [{ blockHash: 'block-tx-1', blockHeight: 1 }, { blockHash: 'block-tx-2', blockHeight: 1 }]);
});

for (const [label, fields] of [
  ['no block hash', { blockHeight: 1 }],
  ['no block height', { blockHash: 'block' }],
] as const) {
  test(`submitWithRebuild stops with CallGuardFailed, without a guard read, when the failed receipt has ${label}`, async () => {
    const thrown = coded({ record: { status: FailFallible, txId: 'tx-1', ...fields } });
    let invocations = 0, guardReads = 0;
    const error = await submitWithRebuild('c', async () => {
      invocations++;
      throw thrown;
    }, async () => { guardReads++; return undefined; }).then(() => assert.fail('resolved'), (e: unknown) => e);
    assert.ok(error instanceof CallGuardFailed);
    assert.deepStrictEqual(
      { invocations, guardReads, transactionIds: error.transactionIds, guardError: (error.guardError as Error).message },
      { invocations: 1, guardReads: 0, transactionIds: ['tx-1'], guardError: 'the failed receipt names no block' });
    assert.equal(error.cause, thrown);
  });
}

test('ledgerState at a block queries the provider at that block and rejects a missing state', async () => {
  const calls: unknown[][] = [];
  const providers = { publicDataProvider: { queryContractState: async (...args: unknown[]) => { calls.push(args); return null; } } };
  const account = Reflect.construct(CustodyAccount, ['aa', new Uint8Array(32), providers, 'test', {}]) as CustodyAccount;
  await assert.rejects(account.ledgerState({ type: 'blockHash', blockHash: 'b7' }), /^Error: no contract state found at aa in block b7$/);
  await assert.rejects(account.ledgerState(), /^Error: no contract state found at aa$/);
  assert.deepStrictEqual(calls, [['aa', { type: 'blockHash', blockHash: 'b7' }], ['aa']]);
});

// ── recoverCancel fixture ────────────────────────────────────────────────────

interface Attempt { attempt: number; txId: string; prepared: Prepared; sim: AccountSim; circuit: string }
type Respond = (attempt: Attempt) => Promise<unknown>;

function landed({ sim, prepared, txId }: Attempt) {
  sim.adopt(land(prepared, sim.state));
  return { public: { txId } };
}

const lands: Respond = async attempt => landed(attempt);

const fails = (surface: Surface, thrown: unknown[] = []): Respond => async ({ txId, circuit }) => {
  const error = surface(txId, circuit);
  thrown.push(error);
  throw error;
};

/** Fail the first `count` attempts through `surface`, then land. */
const failsThenLands = (surface: Surface, count: number, thrown: unknown[] = []): Respond => async attempt =>
  attempt.attempt <= count ? fails(surface, thrown)(attempt) : landed(attempt);

/** Run `move` on the ledger after the first attempt is built, then fail it. */
const movesThenFails = (move: (sim: AccountSim) => Promise<void>, thrown: unknown[] = []): Respond => async attempt => {
  await move(attempt.sim);
  return fails(recorded(), thrown)(attempt);
};

interface Forced { afterDeposit: number; fitsUnbounded: boolean; fitsOwnSnapshot: boolean }

/**
 * For the first `forced` attempts, land new-colour deposits until the call no
 * longer fits its declared gas, then report the failure through `surface`.
 * Later attempts settle under their declared gas.
 */
function overDeclaredGas(surface: Surface, forced: number, trace: Forced[], thrown: unknown[] = []): Respond {
  let deposits = 0;
  return async attempt => {
    const { sim, prepared, txId, circuit } = attempt;
    const call = declared(prepared);
    assert.equal(call.segment, 'fallible');
    while (attempt.attempt <= forced && replayDeclared(prepared, call, sim.state).landed) {
      if (deposits >= 30) throw new Error('30 deposits did not push the cancel over its declared gas');
      await sim.call('deposit_unshielded', digest('colour', ++deposits), 1n);
    }
    if (replayDeclared(prepared, call, sim.state).landed) return landed(attempt);
    trace.push({
      afterDeposit: deposits,
      fitsUnbounded: replayDeclared(prepared, call, sim.state, unboundedGas()).landed,
      fitsOwnSnapshot: replayDeclared(prepared, call, prepared.snapshot).landed,
    });
    const error = surface(txId, circuit);
    thrown.push(error);
    throw error;
  };
}

/** Enrol `key` through the simulator's device 0 and return it bound to its ID. */
async function enrol(sim: AccountSim, key: AnyDevice): Promise<EnrolledDevice> {
  const id = sim.ledger().next_device_id;
  const inner = deviceAtId(key, 0n).entryAt(sim.address, sim.ledger().device_epoch, 0n);
  await sim.authorised('add_device', (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, inner), [inner]);
  return deviceAtId(key, id);
}

/**
 * An account with a pending recovery and a CustodyAccount over it. The wallet
 * cancels with `key` (enrolled first) or with a second view of the simulator's
 * device 0, so simulator-side signatures are not counted.
 */
async function fixture(t: TestContext, key?: AnyDevice) {
  const recoveryKey = JubjubDevice.generate();
  const sim = await AccountSim.create({ initialRecoveryPk: recoveryKey.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: VETO });
  const device = key ? await enrol(sim, key) : deviceAtId(Object.getPrototypeOf(sim.device) as JubjubDevice, 0n);
  const submitRecovery = () => sim.call('recover_submit',
    ...sim.recoverSubmitArgs(recoveryKey, JubjubDevice.generate(), JubjubDevice.generate().pk, BigInt(sim.now)));
  await submitRecovery();
  const sign = t.mock.method(device, 'sign');
  const log = { builds: 0, submissions: 0, guardReads: 0, guardBlocks: [] as unknown[], args: [] as unknown[][], circuits: [] as string[] };
  let respond: Respond = lands;
  let beforeBuild = async (_build: number) => {};
  let guardError: unknown;
  let laggingLatest: Ledger | undefined;
  const callTx = new Proxy({}, { get: (_, circuit: string) => async (...args: unknown[]) => {
    log.builds++;
    log.args.push(args);
    log.circuits.push(circuit);
    await beforeBuild(log.builds);
    const prepared = await sim.prepare(circuit, ...args);
    log.submissions++;
    return respond({ attempt: log.submissions, txId: `tx-${log.submissions}`, prepared, sim, circuit });
  } });
  const providers = { privateStateProvider: { forContract() { return this; }, get: async () => sim.privateState,
    set: async (_id: string, state: CoinStorePrivateState) => { sim.privateState = state; } } };
  const account = Reflect.construct(CustodyAccount, [bytesToHex(sim.address), sim.address, providers, 'test', { callTx }]) as CustodyAccount;
  // A read at a block sees the simulator's state. A read with no block is the
  // indexer's latest, which `lagLatest` holds back.
  account.ledgerState = async at => {
    if (log.builds > 0) {
      log.guardReads++;
      log.guardBlocks.push(at);
      if (guardError) throw guardError;
    }
    return at || !laggingLatest ? sim.ledger() : laggingLatest;
  };
  await account.resolveUseCounter(device);
  const hint = account.deviceCounterHint(device);
  const before = sim.ledger();
  assert.equal(before.pending_recovery, true);
  return {
    sim, device, sign, log, account, hint, before, submitRecovery,
    id: device.deviceId,
    circuit: `recover_cancel_with_${device.arm}`,
    respondWith(next: Respond) { respond = next; },
    beforeBuild(hook: (build: number) => Promise<void>) { beforeBuild = hook; },
    failGuard(error: unknown) { guardError = error; },
    lagLatest(ledger: Ledger) { laggingLatest = ledger; },
    cancel: (options?: RebuildOptions) => account.recoverCancel(device, options),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const facts = (l: Ledger, id: bigint) => ({
  pending_recovery: l.pending_recovery,
  recovery_revision: l.recovery_revision,
  device_epoch: l.device_epoch,
  device_nonce: l.device_nonces.member(id) ? l.device_nonces.lookup(id) : undefined,
  device_entry: l.devices.member(id) ? bytesToHex(l.devices.lookup(id)) : undefined,
});

const unchanged = (f: Fixture) => assert.deepStrictEqual(facts(f.sim.ledger(), f.id), facts(f.before, f.id));

/** The ledger after exactly one landed cancel by the wallet's device, from `start`. */
function cancelledOnce(f: Fixture, start = f.before, counter = 1n) {
  assert.deepStrictEqual(facts(f.sim.ledger(), f.id), {
    ...facts(start, f.id),
    pending_recovery: false,
    recovery_revision: start.recovery_revision + 1n,
    device_nonce: start.device_nonces.lookup(f.id) + 1n,
    device_entry: bytesToHex(f.device.entryAt(f.sim.address, start.device_epoch, counter)),
  });
}

const counterHint = (f: Fixture, counter: string) => assert.deepStrictEqual(f.account.deviceCounterHint(f.device), { ...f.hint, counter });

function sameApproval(f: Fixture, invocations: number) {
  assert.equal(f.log.args.length, invocations);
  for (const args of f.log.args) assert.deepStrictEqual(args, f.log.args[0]);
  for (const circuit of f.log.circuits) assert.equal(circuit, f.circuit);
}

const rejection = (promise: Promise<unknown>) => promise.then(() => assert.fail('the cancel resolved'), (e: unknown) => e);

// ── recoverCancel: rebuilds ──────────────────────────────────────────────────

test('a recovery cancel recorded as FailFallible after a deposit is rebuilt with one signature', async t => {
  const f = await fixture(t);
  const trace: Forced[] = [];
  const events: unknown[] = [];
  f.respondWith(overDeclaredGas(recorded(), 1, trace));
  const result = await f.cancel({ onRebuild: event => events.push(event) });
  t.diagnostic(`forced after deposit ${trace.map(x => x.afterDeposit).join(', ')}`);
  assert.deepStrictEqual(result, { txId: 'tx-2', rebuilds: 1 });
  assert.deepStrictEqual(trace.map(({ fitsUnbounded, fitsOwnSnapshot }) => ({ fitsUnbounded, fitsOwnSnapshot })),
    [{ fitsUnbounded: true, fitsOwnSnapshot: true }]);
  assert.deepStrictEqual(events, [{ circuitId: f.circuit, attempt: 1, transactionId: 'tx-1' }]);
  assert.equal(f.sign.mock.callCount(), 1);
  sameApproval(f, 2);
  assert.equal(f.log.guardReads, 1);
  cancelledOnce(f);
  counterHint(f, '1');
});

test('a recovery cancel refused by the node for gas after deposits is rethrown without a rebuild', async t => {
  const f = await fixture(t);
  const trace: Forced[] = [];
  const thrown: unknown[] = [];
  const events: unknown[] = [];
  f.respondWith(overDeclaredGas(refused(104), 1, trace, thrown));
  const error = await rejection(f.cancel({ onRebuild: event => events.push(event) }));
  t.diagnostic(`refused after deposit ${trace.map(x => x.afterDeposit).join(', ')}`);
  assert.equal(error, thrown[0]);
  assert.deepStrictEqual(trace.map(({ fitsUnbounded, fitsOwnSnapshot }) => ({ fitsUnbounded, fitsOwnSnapshot })),
    [{ fitsUnbounded: true, fitsOwnSnapshot: true }]);
  assert.deepStrictEqual({ builds: f.log.builds, guardReads: f.log.guardReads, events }, { builds: 1, guardReads: 0, events: [] });
  assert.equal(f.sign.mock.callCount(), 1);
  unchanged(f);
  counterHint(f, '0');
});

test('a recovery cancel recorded as failed twice lands on the third build with one signature', async t => {
  const f = await fixture(t);
  const thrown: unknown[] = [];
  const events: unknown[] = [];
  f.respondWith(failsThenLands(recorded(), 2, thrown));
  assert.deepStrictEqual(await f.cancel({ onRebuild: event => events.push(event) }), { txId: 'tx-3', rebuilds: 2 });
  assert.deepStrictEqual(events, [
    { circuitId: f.circuit, attempt: 1, transactionId: 'tx-1' },
    { circuitId: f.circuit, attempt: 2, transactionId: 'tx-2' },
  ]);
  assert.equal(thrown.length, 2);
  assert.equal(f.sign.mock.callCount(), 1);
  sameApproval(f, 3);
  assert.equal(f.log.guardReads, 2);
  cancelledOnce(f);
  counterHint(f, '1');
});

test('a recovery cancel recorded as FailEntirely is rebuilt', async t => {
  const f = await fixture(t);
  const events: unknown[] = [];
  f.respondWith(failsThenLands(recorded(FailEntirely), 1));
  assert.deepStrictEqual(await f.cancel({ onRebuild: event => events.push(event) }), { txId: 'tx-2', rebuilds: 1 });
  assert.deepStrictEqual(events, [{ circuitId: f.circuit, attempt: 1, transactionId: 'tx-1' }]);
  assert.equal(f.sign.mock.callCount(), 1);
  sameApproval(f, 2);
  cancelledOnce(f);
});

for (const [arm, key] of [['k256', () => K256Device.generate()], ['P-256', () => softwarePasskey().device]] as const) {
  test(`a ${arm} recovery cancel that failed once is rebuilt with one signature`, async t => {
    const f = await fixture(t, key());
    f.respondWith(failsThenLands(recorded(), 1));
    assert.deepStrictEqual(await f.cancel(), { txId: 'tx-2', rebuilds: 1 });
    assert.equal(f.sign.mock.callCount(), 1);
    sameApproval(f, 2);
    cancelledOnce(f);
    counterHint(f, '1');
  });
}

test('a recovery cancel that lands on the first attempt reports zero rebuilds', async t => {
  const f = await fixture(t);
  const events: unknown[] = [];
  assert.deepStrictEqual(await f.cancel({ onRebuild: event => events.push(event) }), { txId: 'tx-1', rebuilds: 0 });
  assert.deepStrictEqual(events, []);
  assert.equal(f.sign.mock.callCount(), 1);
  assert.deepStrictEqual({ builds: f.log.builds, guardReads: f.log.guardReads }, { builds: 1, guardReads: 0 });
  cancelledOnce(f);
  counterHint(f, '1');
});

// ── recoverCancel: bounds and settings ───────────────────────────────────────

for (const [label, options, invocations] of [
  ['the default bound of eight', {}, 9],
  ['an explicit undefined bound', { maxRebuilds: undefined }, 9],
  ['a bound of zero', { maxRebuilds: 0 }, 1],
  ['a bound above the default', { maxRebuilds: 20 }, 21],
] as const) {
  test(`a recovery cancel that never lands stops at ${label} with the approval unconsumed`, async t => {
    const f = await fixture(t);
    const thrown: unknown[] = [];
    const events: unknown[] = [];
    f.respondWith(fails(recorded(), thrown));
    const error = await rejection(f.cancel({ ...options, onRebuild: event => events.push(event) }));
    assert.ok(error instanceof CallRebuildExhausted);
    assert.deepStrictEqual(
      { circuitId: error.circuitId, attempts: error.attempts, transactionIds: error.transactionIds, message: error.message },
      { circuitId: f.circuit, attempts: invocations, transactionIds: Array.from({ length: invocations }, (_, i) => `tx-${i + 1}`),
        message: `recover_cancel_with_jubjub failed ${invocations} attempts (recorded as failed)` });
    assert.equal(error.cause, thrown.at(-1));
    assert.equal(events.length, invocations - 1);
    assert.equal(f.sign.mock.callCount(), 1);
    sameApproval(f, invocations);
    unchanged(f);
    counterHint(f, '0');
  });
}

test('an invalid rebuild bound is refused before the device signs', async t => {
  const f = await fixture(t);
  for (const maxRebuilds of [-1, 1.5, NaN, Infinity]) {
    await assert.rejects(f.cancel({ maxRebuilds }), RangeError);
  }
  assert.deepStrictEqual({ signatures: f.sign.mock.callCount(), builds: f.log.builds }, { signatures: 0, builds: 0 });
  unchanged(f);
});

// ── recoverCancel: failures that are not recorded on chain ───────────────────

const notRecorded: [string, (circuit: string) => unknown][] = [
  ['a node refusal for gas as the SDK delivers it', circuit => refused(104)('', circuit)],
  ['a node refusal for gas in its raw chain', () => rawRefusal('Invalid Transaction: Custom error: 104')],
  ['pool status Invalid', circuit => viaSubmission(circuit, 'TransactionInvalidError: Transaction is invalid and was rejected by the node')],
  ['pool status Dropped', circuit => viaSubmission(circuit, 'TransactionDroppedError: Transaction got dropped')],
  ['pool status Usurped', circuit => viaSubmission(circuit, 'TransactionUsurpedError: Transaction got usurped')],
  ['a finality timeout', circuit => viaSubmission(circuit, 'TransactionProgressError: Transaction did not reach finality within expected time')],
  ['a connection error', circuit => viaSubmission(circuit, 'ConnectionError: conn', 'Error: ws closed')],
  ['a socket reset', () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
  ['a recorded failure nested as a cause', circuit => new Error('wrapped', { cause: recorded()('tx-1', circuit) })],
  ['a TxFailedError with a success status', circuit => recorded(SucceedEntirely)('tx-1', circuit)],
];

for (const [label, make] of notRecorded) {
  test(`a recovery cancel that fails with ${label} is rethrown after one build without a ledger read`, async t => {
    const f = await fixture(t);
    const thrown: unknown[] = [];
    const events: unknown[] = [];
    f.respondWith(fails((_, circuit) => make(circuit), thrown));
    const error = await rejection(f.cancel({ onRebuild: event => events.push(event) }));
    assert.equal(error, thrown[0]);
    assert.deepStrictEqual({ builds: f.log.builds, guardReads: f.log.guardReads, events }, { builds: 1, guardReads: 0, events: [] });
    assert.equal(f.sign.mock.callCount(), 1);
    unchanged(f);
    counterHint(f, '0');
  });
}

// Mock timers stand in for the DUST loop's three 10-second waits.
for (const [label, make] of [
  ['as the SDK delivers it', (circuit: string) => refused(196)('', circuit)],
  ['in its raw chain', () => rawRefusal('Invalid Transaction: Malformed(DustDoubleSpend)')],
] as const) {
  test(`a DUST race ${label} is left to the DUST retry and not rebuilt`, async t => {
    const f = await fixture(t);
    t.mock.method(console, 'log', () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const race = make(f.circuit);
    const events: unknown[] = [];
    f.respondWith(fails(() => race));
    let settled = false;
    const outcome = rejection(f.cancel({ onRebuild: event => events.push(event) })).finally(() => { settled = true; });
    for (let turn = 0; turn < 200 && !settled; turn++) {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(10_000);
    }
    assert.ok(settled, 'the cancel settled');
    assert.equal(await outcome, race);
    assert.deepStrictEqual({ builds: f.log.builds, guardReads: f.log.guardReads, events }, { builds: 4, guardReads: 0, events: [] });
    assert.equal(f.sign.mock.callCount(), 1);
    unchanged(f);
  });
}

// ── recoverCancel: the approval moved ────────────────────────────────────────

/** A real gated call by device 0 through the simulator's own signer: moves its nonce and entry. */
const gatedCallByDeviceZero = async (sim: AccountSim) => {
  const entry = sim.entryFor(deviceAtId(JubjubDevice.generate(), 0n));
  await sim.authorised('add_device', (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, entry), [entry]);
};

const finalise = async (sim: AccountSim) => {
  sim.advanceTime(Number(VETO) + 1);
  await sim.call('recover_finalise');
};

const changeText: Record<ApprovalChange, string> = {
  epoch: 'device epoch changed',
  removed: 'device was removed',
  nonce: 'device nonce changed',
  entry: 'device entry changed',
  revision: 'recovery revision changed',
};

/** Every signed-over field that differs between `before` and `after` for device `id`, in guard order. */
function moved(before: Ledger, after: Ledger, id: bigint): ApprovalChange[] {
  const present = after.devices.member(id) && after.device_nonces.member(id);
  const differs: [ApprovalChange, boolean][] = [
    ['epoch', after.device_epoch !== before.device_epoch],
    ['removed', !present],
    ['nonce', present && after.device_nonces.lookup(id) !== before.device_nonces.lookup(id)],
    ['entry', present && bytesToHex(after.devices.lookup(id)) !== bytesToHex(before.devices.lookup(id))],
    ['revision', after.recovery_revision !== before.recovery_revision],
  ];
  return differs.filter(([, differ]) => differ).map(([change]) => change);
}

// Each row names every field that moved; the guard reports the first in its order.
const changes: [string, ApprovalChange, AnyDevice | undefined, (sim: AccountSim, before: Ledger) => Promise<void>, ApprovalChange[], boolean][] = [
  ['a finalised recovery', 'epoch', undefined, finalise, ['epoch', 'entry', 'revision'], false],
  ['a finalised recovery seen by a device enrolled at ID 1', 'epoch', JubjubDevice.generate(), finalise, ['epoch', 'removed', 'revision'], false],
  ['a removed device', 'removed', JubjubDevice.generate(), async sim => {
    await sim.authorised('remove_device', (ctx, d) => jubjubChallenges.removeDevice(ctx, d.pk, pureCircuits.device_removal_intent(1n)), [1n]);
  }, ['removed'], true],
  ['another call by the same device', 'nonce', undefined, gatedCallByDeviceZero, ['nonce', 'entry'], true],
  ['a rolled entry with the nonce put back', 'entry', undefined, async (sim, before) => {
    await gatedCallByDeviceZero(sim);
    sim.setCounter('device_nonce', before.device_nonces.lookup(0n));
  }, ['entry'], true],
  ['a rolled entry with the nonce put back and a moved recovery revision', 'entry', undefined, async (sim, before) => {
    await sim.authorised('recover_cancel', (ctx, d) => jubjubChallenges.recoverCancel(ctx, d.pk), []);
    sim.setCounter('device_nonce', before.device_nonces.lookup(0n));
  }, ['entry', 'revision'], false],
];

for (const [label, change, key, move, fields, pending] of changes) {
  test(`${label} after a failed attempt stops the rebuild with change '${change}'`, async t => {
    const f = await fixture(t, key);
    const thrown: unknown[] = [];
    f.respondWith(movesThenFails(sim => move(sim, f.before), thrown));
    const error = await rejection(f.cancel());
    assert.ok(error instanceof CallApprovalConsumed);
    assert.deepStrictEqual(
      { circuitId: error.circuitId, change: error.change, transactionIds: error.transactionIds, message: error.message },
      { circuitId: 'recover_cancel_with_jubjub', change, transactionIds: ['tx-1'],
        message: `recover_cancel_with_jubjub: ${changeText[change]} on chain after a failed attempt; not resubmitted` });
    assert.equal(error.cause, thrown[0]);
    assert.deepStrictEqual({ builds: f.log.builds, guardReads: f.log.guardReads }, { builds: 1, guardReads: 1 });
    const after = f.sim.ledger();
    assert.deepStrictEqual({ moved: moved(f.before, after, f.id), pending_recovery: after.pending_recovery }, { moved: fields, pending_recovery: pending });
    counterHint(f, '0');
  });
}

// Device 0 vetoes; the wallet cancels with an enrolled device whose own fields stay put.
for (const [label, newRecovery, revisions] of [
  ["another device's veto", false, 1n],
  ["another device's veto and a new recovery", true, 2n],
] as const) {
  test(`${label} after a failed attempt stops the rebuild with change 'revision'`, async t => {
    const f = await fixture(t, JubjubDevice.generate());
    const thrown: unknown[] = [];
    const events: unknown[] = [];
    f.respondWith(movesThenFails(async sim => {
      await sim.authorised('recover_cancel', (ctx, d) => jubjubChallenges.recoverCancel(ctx, d.pk), []);
      if (newRecovery) await f.submitRecovery();
    }, thrown));
    const error = await rejection(f.cancel({ onRebuild: event => events.push(event) }));
    assert.ok(error instanceof CallApprovalConsumed);
    assert.deepStrictEqual(
      { circuitId: error.circuitId, change: error.change, transactionIds: error.transactionIds, message: error.message },
      { circuitId: 'recover_cancel_with_jubjub', change: 'revision', transactionIds: ['tx-1'],
        message: 'recover_cancel_with_jubjub: recovery revision changed on chain after a failed attempt; not resubmitted' });
    assert.equal(error.cause, thrown[0]);
    assert.deepStrictEqual(
      { builds: f.log.builds, submissions: f.log.submissions, guardReads: f.log.guardReads, signatures: f.sign.mock.callCount(), events },
      { builds: 1, submissions: 1, guardReads: 1, signatures: 1, events: [] });
    const after = f.sim.ledger();
    assert.deepStrictEqual(
      { pending_recovery: after.pending_recovery, recovery_revision: after.recovery_revision },
      { pending_recovery: newRecovery, recovery_revision: f.before.recovery_revision + revisions });
    assert.deepStrictEqual(
      { nonce: after.device_nonces.lookup(f.id), entry: bytesToHex(after.devices.lookup(f.id)) },
      { nonce: f.before.device_nonces.lookup(f.id), entry: bytesToHex(f.before.devices.lookup(f.id)) });
    counterHint(f, '0');
  });
}

test("another device's veto behind a lagging latest read is seen at the failed block, at a bound of zero", async t => {
  const f = await fixture(t, JubjubDevice.generate());
  f.lagLatest(f.before);
  f.respondWith(movesThenFails(async sim => {
    await sim.authorised('recover_cancel', (ctx, d) => jubjubChallenges.recoverCancel(ctx, d.pk), []);
  }));
  const error = await rejection(f.cancel({ maxRebuilds: 0 }));
  assert.ok(error instanceof CallApprovalConsumed);
  assert.equal(error.change, 'revision');
  assert.deepStrictEqual({ builds: f.log.builds, guardBlocks: f.log.guardBlocks },
    { builds: 1, guardBlocks: [{ type: 'blockHash', blockHash: 'block-tx-1' }] });
  assert.equal(f.sim.ledger().pending_recovery, false);
});

test('a consumed approval at a bound of zero reports the change, not exhaustion', async t => {
  const f = await fixture(t);
  f.respondWith(movesThenFails(gatedCallByDeviceZero));
  const error = await rejection(f.cancel({ maxRebuilds: 0 }));
  assert.ok(error instanceof CallApprovalConsumed);
  assert.equal(error.change, 'nonce');
  assert.equal(f.log.builds, 1);
});

test('a recovery cancel that landed but was reported failed is not resubmitted', async t => {
  const f = await fixture(t);
  const thrown: unknown[] = [];
  f.respondWith(async attempt => {
    landed(attempt);
    return fails(recorded(), thrown)(attempt);
  });
  const error = await rejection(f.cancel());
  assert.ok(error instanceof CallApprovalConsumed);
  assert.deepStrictEqual({ change: error.change, transactionIds: error.transactionIds }, { change: 'nonce', transactionIds: ['tx-1'] });
  assert.equal(error.cause, thrown[0]);
  assert.equal(f.log.builds, 1);
  assert.equal(f.sign.mock.callCount(), 1);
  cancelledOnce(f);
  counterHint(f, '0');
});

test('a ledger read that fails after a failed attempt stops the rebuild with both errors', async t => {
  const f = await fixture(t);
  const thrown: unknown[] = [];
  const guardError = new Error('indexer unavailable');
  f.failGuard(guardError);
  f.respondWith(fails(recorded(), thrown));
  const error = await rejection(f.cancel());
  assert.ok(error instanceof CallGuardFailed);
  assert.deepStrictEqual({ circuitId: error.circuitId, transactionIds: error.transactionIds }, { circuitId: f.circuit, transactionIds: ['tx-1'] });
  assert.equal(error.guardError, guardError);
  assert.equal(error.cause, thrown[0]);
  assert.deepStrictEqual({ builds: f.log.builds, guardReads: f.log.guardReads }, { builds: 1, guardReads: 1 });
  unchanged(f);
  counterHint(f, '0');
});

// ── recoverCancel: the rebuild observer ──────────────────────────────────────

for (const [label, observer] of [
  ['throws', () => { throw new Error('observer failed'); }],
  ['returns a rejected promise', () => Promise.reject(new Error('observer failed'))],
] as const) {
  test(`an onRebuild that ${label} is ignored and the cancel lands after its rebuilds`, async t => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', listener);
    t.after(() => { process.off('unhandledRejection', listener); });
    const f = await fixture(t);
    const onRebuild = t.mock.fn(observer);
    f.respondWith(failsThenLands(recorded(), 2));
    assert.deepStrictEqual(await f.cancel({ onRebuild }), { txId: 'tx-3', rebuilds: 2 });
    // Unhandled rejections are reported after the microtask queue drains.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual({ observed: onRebuild.mock.callCount(), unhandled }, { observed: 2, unhandled: [] });
    assert.equal(f.sign.mock.callCount(), 1);
    sameApproval(f, 3);
    cancelledOnce(f);
    counterHint(f, '1');
  });
}

// ── deviceApprovalChange ─────────────────────────────────────────────────────

async function signedOver() {
  const sim = await AccountSim.create({ initialRecoveryPk: JubjubDevice.generate().pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: VETO });
  await gatedCallByDeviceZero(sim);
  const ledger = sim.ledger();
  return { ledger, epoch: ledger.device_epoch, nonce: ledger.device_nonces.lookup(0n), entry: ledger.devices.lookup(0n) };
}

const otherEntry = (entry: Uint8Array) => entry.map(byte => byte ^ 0xff);

for (const [label, args, expected] of [
  ['another epoch, whatever the nonce and entry', s => [s.ledger, 0n, s.epoch + 1n, s.nonce + 1n, otherEntry(s.entry)], 'epoch'],
  ['an ID the ledger does not hold', s => [s.ledger, 7n, s.epoch, s.nonce, s.entry], 'removed'],
  ['another nonce, whatever the entry', s => [s.ledger, 0n, s.epoch, s.nonce + 1n, otherEntry(s.entry)], 'nonce'],
  ['another entry with the same nonce', s => [s.ledger, 0n, s.epoch, s.nonce, otherEntry(s.entry)], 'entry'],
  ['every field as signed', s => [s.ledger, 0n, s.epoch, s.nonce, s.entry], undefined],
] as [string, (s: Awaited<ReturnType<typeof signedOver>>) => Parameters<typeof deviceApprovalChange>, ApprovalChange | undefined][]) {
  test(`deviceApprovalChange on a simulator ledger reports ${expected === undefined ? 'nothing' : `'${expected}'`} for ${label}`, async () => {
    assert.equal(deviceApprovalChange(...args(await signedOver())), expected);
  });
}

/** Only the fields the guard reads; records every lookup and throws on a missing key. */
function stubLedger(epoch: bigint, entry: Uint8Array | undefined, nonce: bigint | undefined) {
  const lookups: string[] = [];
  const map = <V>(name: string, value: V | undefined) => ({
    member: (id: bigint) => id === 0n && value !== undefined,
    lookup: (id: bigint) => {
      lookups.push(name);
      if (id !== 0n || value === undefined) throw new Error(`${name}: no entry for ${id}`);
      return value;
    },
  });
  const ledger = { device_epoch: epoch, devices: map('devices', entry), device_nonces: map('device_nonces', nonce) } as unknown as Ledger;
  return { ledger, lookups };
}

test("deviceApprovalChange on a stub ledger holding the entry and no nonce reports 'removed' without a nonce lookup", () => {
  const entry = new Uint8Array(32).fill(1);
  const { ledger, lookups } = stubLedger(0n, entry, undefined);
  assert.deepStrictEqual({ change: deviceApprovalChange(ledger, 0n, 0n, 0n, entry), lookups }, { change: 'removed', lookups: ['devices'] });
});

test("deviceApprovalChange on a stub ledger holding the nonce and no entry reports 'removed' without a lookup", () => {
  const { ledger, lookups } = stubLedger(0n, undefined, 0n);
  assert.deepStrictEqual({ change: deviceApprovalChange(ledger, 0n, 0n, 0n, new Uint8Array(32)), lookups }, { change: 'removed', lookups: [] });
});

// ── recoverCancel: the build refuses a stale approval ────────────────────────

/** CompactError carries nothing but its message. */
const compactFailure = (error: unknown) =>
  ({ compact: (error as { isCompactError?: boolean }).isCompactError, message: (error as Error).message });

test('a rebuild after the cancel landed fails while building and submits nothing', async t => {
  const f = await fixture(t);
  f.respondWith(fails(recorded()));
  // The guard has passed; the same approval lands before the rebuild is built.
  f.beforeBuild(async build => {
    if (build === 2) await f.sim.call(f.circuit, ...f.log.args[0]);
  });
  const error = await rejection(f.cancel());
  assert.deepStrictEqual(compactFailure(error), { compact: true, message: 'failed assert: unknown device entry' });
  assert.deepStrictEqual({ builds: f.log.builds, submissions: f.log.submissions }, { builds: 2, submissions: 1 });
  sameApproval(f, 2);
  cancelledOnce(f);
  counterHint(f, '0');
});

// ── recoverCancel: the next call after a typed error ─────────────────────────

for (const [label, prepare, counter] of [
  ['CallRebuildExhausted', async (f: Fixture) => {
    f.respondWith(fails(recorded()));
    assert.ok(await rejection(f.cancel({ maxRebuilds: 0 })) instanceof CallRebuildExhausted);
  }, '1'],
  ['CallApprovalConsumed', async (f: Fixture) => {
    f.respondWith(movesThenFails(gatedCallByDeviceZero));
    assert.ok(await rejection(f.cancel()) instanceof CallApprovalConsumed);
  }, '2'],
  ['CallGuardFailed', async (f: Fixture) => {
    f.failGuard(new Error('indexer unavailable'));
    f.respondWith(fails(recorded()));
    assert.ok(await rejection(f.cancel()) instanceof CallGuardFailed);
    f.failGuard(undefined);
  }, '1'],
] as const) {
  test(`the next recovery cancel after ${label} resyncs the counter from the ledger and lands`, async t => {
    const f = await fixture(t);
    await prepare(f);
    counterHint(f, '0');
    const start = f.sim.ledger();
    const builds = f.log.builds;
    f.respondWith(lands);
    assert.deepStrictEqual(await f.cancel(), { txId: `tx-${builds + 1}`, rebuilds: 0 });
    assert.equal(f.sign.mock.callCount(), 2);
    cancelledOnce(f, start, BigInt(counter));
    counterHint(f, counter);
  });
}

// ── Localnet gas-retry verdict ───────────────────────────────────────────────

const scenarioAttempt = (over: Partial<ScenarioAttempt> = {}): ScenarioAttempt => ({
  identifiers: ['id'], hash: 'h', held: true, intentSegment: 1, segment: 'fallible', declaredGas: {} as ScenarioAttempt['declaredGas'],
  intentTtl: '', submittedAt: '', ttlMarginMs: 500_000, submitted: 'tx1', ...over,
});
const finalised = (status: string, segments: [number, string][], txId = 'tx1') =>
  ({ finalized: { txId, status, segments, blockHeight: 7, blockHash: 'b', fees: {} } } as unknown as Partial<ScenarioAttempt>);
const landedReceipt = (status: string = SucceedEntirely, txId = 'tx2', blockHeight = 8) =>
  ({ finalized: { txId, status, segments: [[0, SegmentSuccess], [1, SegmentSuccess]], blockHeight, blockHash: 'b2', fees: {} } } as unknown as Partial<ScenarioAttempt>);
// The first attempt failed at block 7 and the wallet rebuilt once. The second landed at block 8, both final.
const rebuiltOnce = (first: Partial<ScenarioAttempt>, over: Partial<Outcome> = {}, second = landedReceipt()): Outcome => ({
  predicted: 'fallible', attempts: [scenarioAttempt(first), scenarioAttempt({ held: false, submitted: 'tx2', ...second })],
  rebuildEvents: [{ circuitId: 'recover_cancel_with_jubjub', attempt: 1, transactionId: 'tx1', failedAttempt: 0 }],
  rebuilds: 1, nonceBefore: 3n, nonceAtFailedBlock: 3n,
  resultTxId: 'tx2', atLandedBlock: { deviceNonce: 4n, pendingRecovery: false }, finalisedHeight: 8, ...over,
});
const landing = (over: Record<string, unknown> = {}) => ({
  resultTxId: 'tx2', status: SucceedEntirely, blockHeight: 8, deviceNonce: 4n, pendingRecovery: false,
  failedBlockHeight: 7, finalisedHeight: 8, ...over,
});
const refusedHeld = (ttlMarginMs: number, over: Partial<Outcome> = {}): Outcome => ({
  predicted: 'fallible',
  attempts: [scenarioAttempt({ submitted: undefined, ttlMarginMs, refusal: { nodeRefusal: true, customError: '104', causes: [] } })],
  rebuildEvents: [], rebuilds: undefined, failure: { name: 'ProviderFailedError', recorded: false },
  nonceBefore: 3n, nonceAtFailedBlock: undefined, ...over,
});
const failFallibleSegmentFail = finalised(FailFallible, [[0, SegmentSuccess], [1, SegmentFail]]);
const seenRecorded = (status: string, cancelSegment: string | null, over: Record<string, unknown> = {}) => ({
  predicted: 'fallible', seen: 'recorded', heldAttempt: true, recordedIsThisAttempt: true, status, cancelSegment,
  nonceAtFailedBlock: 3n, ...over,
});
const seenRefused = (ttlMarginMs: number) =>
  ({ predicted: 'fallible', seen: 'refused', heldAttempt: true, customError: '104', ttlMarginMs });

const verdicts: [string, Outcome, Omit<Classification, 'summary'>][] = [
  ['a failed held cancel and a final SucceedEntirely receipt of the returned transaction is PASS',
    rebuiltOnce(failFallibleSegmentFail),
    { verdict: 'PASS', firstFailure: seenRecorded(FailFallible, SegmentFail), landing: landing() }],
  ['a rebuilt transaction with no receipt is PARTIAL landing-unconfirmed',
    rebuiltOnce(failFallibleSegmentFail, {}, {}),
    { verdict: 'PARTIAL', errorCode: 'landing-unconfirmed', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ status: null, blockHeight: null }) }],
  ['a receipt of another transaction than the one the wallet returned is PARTIAL landing-unconfirmed',
    rebuiltOnce(failFallibleSegmentFail, {}, landedReceipt(SucceedEntirely, 'tx9')),
    { verdict: 'PARTIAL', errorCode: 'landing-unconfirmed', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ status: null, blockHeight: null }) }],
  ['a wallet result with no transaction ID is PARTIAL landing-unconfirmed',
    rebuiltOnce(failFallibleSegmentFail, { resultTxId: undefined }),
    { verdict: 'PARTIAL', errorCode: 'landing-unconfirmed', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ resultTxId: null, status: null, blockHeight: null }) }],
  ['a FailFallible receipt of the returned transaction is PARTIAL landing-unconfirmed',
    rebuiltOnce(failFallibleSegmentFail, {}, landedReceipt(FailFallible)),
    { verdict: 'PARTIAL', errorCode: 'landing-unconfirmed', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ status: FailFallible }) }],
  ['a device nonce that did not move once at the landed block is PARTIAL landing-state',
    rebuiltOnce(failFallibleSegmentFail, { atLandedBlock: { deviceNonce: 3n, pendingRecovery: false } }),
    { verdict: 'PARTIAL', errorCode: 'landing-state', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ deviceNonce: 3n }) }],
  ['a recovery still pending at the landed block is PARTIAL landing-state',
    rebuiltOnce(failFallibleSegmentFail, { atLandedBlock: { deviceNonce: 4n, pendingRecovery: true } }),
    { verdict: 'PARTIAL', errorCode: 'landing-state', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ pendingRecovery: true }) }],
  ['a missing account read at the landed block is PARTIAL landing-state',
    rebuiltOnce(failFallibleSegmentFail, { atLandedBlock: null }),
    { verdict: 'PARTIAL', errorCode: 'landing-state', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ deviceNonce: null, pendingRecovery: null }) }],
  ['a landed block above the finalised height is PARTIAL not-final',
    rebuiltOnce(failFallibleSegmentFail, { finalisedHeight: 7 }),
    { verdict: 'PARTIAL', errorCode: 'not-final', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ finalisedHeight: 7 }) }],
  ['a failed block above the finalised height is PARTIAL not-final',
    rebuiltOnce(failFallibleSegmentFail, { finalisedHeight: 6 }),
    { verdict: 'PARTIAL', errorCode: 'not-final', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ finalisedHeight: 6 }) }],
  ['an unknown finalised height is PARTIAL not-final',
    rebuiltOnce(failFallibleSegmentFail, { finalisedHeight: null }),
    { verdict: 'PARTIAL', errorCode: 'not-final', firstFailure: seenRecorded(FailFallible, SegmentFail),
      landing: landing({ finalisedHeight: null }) }],
  ['a FailEntirely record of the held cancel is PARTIAL failed-not-fallible',
    rebuiltOnce(finalised(FailEntirely, [[1, SegmentFail]])),
    { verdict: 'PARTIAL', errorCode: 'failed-not-fallible', firstFailure: seenRecorded(FailEntirely, SegmentFail) }],
  ['a FailFallible record without the cancel segment is PARTIAL segment-missing',
    rebuiltOnce(finalised(FailFallible, [[0, SegmentSuccess]])),
    { verdict: 'PARTIAL', errorCode: 'segment-missing', firstFailure: seenRecorded(FailFallible, null) }],
  ['a FailFallible record with an empty segment map is PARTIAL segment-missing',
    rebuiltOnce(finalised(FailFallible, [])),
    { verdict: 'PARTIAL', errorCode: 'segment-missing', firstFailure: seenRecorded(FailFallible, null) }],
  ['a FailFallible record with the cancel segment SegmentSuccess is PARTIAL segment-not-failed',
    rebuiltOnce(finalised(FailFallible, [[1, SegmentSuccess]])),
    { verdict: 'PARTIAL', errorCode: 'segment-not-failed', firstFailure: seenRecorded(FailFallible, SegmentSuccess) }],
  ['a recorded failure under a guaranteed-segment prediction is PARTIAL unpredicted-failure',
    rebuiltOnce(failFallibleSegmentFail, { predicted: 'guaranteed' }),
    { verdict: 'PARTIAL', errorCode: 'unpredicted-failure',
      firstFailure: seenRecorded(FailFallible, SegmentFail, { predicted: 'guaranteed' }) }],
  ['a device nonce moved at the failed block is PARTIAL unpredicted-failure',
    rebuiltOnce(failFallibleSegmentFail, { nonceAtFailedBlock: 4n }),
    { verdict: 'PARTIAL', errorCode: 'unpredicted-failure',
      firstFailure: seenRecorded(FailFallible, SegmentFail, { nonceAtFailedBlock: 4n }) }],
  ['a missing device nonce read at the failed block is PARTIAL unpredicted-failure',
    rebuiltOnce(failFallibleSegmentFail, { nonceAtFailedBlock: null }),
    { verdict: 'PARTIAL', errorCode: 'unpredicted-failure',
      firstFailure: seenRecorded(FailFallible, SegmentFail, { nonceAtFailedBlock: null }) }],
  ['a recorded failure of an attempt other than the held one is PARTIAL unpredicted-failure',
    rebuiltOnce({ ...failFallibleSegmentFail, held: false }),
    { verdict: 'PARTIAL', errorCode: 'unpredicted-failure',
      firstFailure: seenRecorded(FailFallible, SegmentFail, { heldAttempt: false }) }],
  ['a record of another transaction than the one rebuilt after is PARTIAL unpredicted-failure',
    rebuiltOnce(finalised(FailFallible, [[1, SegmentFail]], 'tx9')),
    { verdict: 'PARTIAL', errorCode: 'unpredicted-failure',
      firstFailure: seenRecorded(FailFallible, SegmentFail, { recordedIsThisAttempt: false }) }],
  ['a SucceedEntirely record of the attempt rebuilt after is PARTIAL unpredicted-failure',
    rebuiltOnce(finalised(SucceedEntirely, [[1, SegmentSuccess]])),
    { verdict: 'PARTIAL', errorCode: 'unpredicted-failure',
      firstFailure: seenRecorded(FailFallible, null, { seen: 'unknown', recordedIsThisAttempt: null, status: null }) }],
  ['a node refusal of the held cancel is PARTIAL refused-not-rebuilt',
    refusedHeld(500_000),
    { verdict: 'PARTIAL', errorCode: 'refused-not-rebuilt', firstFailure: seenRefused(500_000) }],
  ['a node refusal of the held cancel at the TTL margin is PARTIAL refused-not-rebuilt',
    refusedHeld(SUBMIT_MARGIN_MS),
    { verdict: 'PARTIAL', errorCode: 'refused-not-rebuilt', firstFailure: seenRefused(SUBMIT_MARGIN_MS) }],
  ['a node refusal of the held cancel inside the TTL margin is FAIL inconclusive',
    refusedHeld(SUBMIT_MARGIN_MS - 1),
    { verdict: 'FAIL', errorCode: 'inconclusive' }],
  ['a node refusal of an attempt other than the held one is FAIL error',
    refusedHeld(500_000, { attempts: [scenarioAttempt({ ...refusedHeld(500_000).attempts[0], held: false })] }),
    { verdict: 'FAIL', errorCode: 'error' }],
  ['a refusal of the held cancel that is not a node refusal is FAIL error',
    refusedHeld(500_000, { attempts: [scenarioAttempt({ submitted: undefined,
      refusal: { nodeRefusal: false, customError: null, causes: [] } })] }),
    { verdict: 'FAIL', errorCode: 'error' }],
  ['a node refusal after a rebuild is FAIL error',
    refusedHeld(500_000, { rebuildEvents: rebuiltOnce({}).rebuildEvents }),
    { verdict: 'FAIL', errorCode: 'error' }],
  ['a typed wallet error is FAIL with the error name',
    { predicted: 'fallible', attempts: [scenarioAttempt()], rebuildEvents: [], rebuilds: undefined,
      failure: { name: 'CallRebuildExhausted', typed: 'CallRebuildExhausted', recorded: true },
      nonceBefore: 3n, nonceAtFailedBlock: undefined },
    { verdict: 'FAIL', errorCode: 'CallRebuildExhausted' }],
  ['a typed wallet error after a node refusal of the held cancel is FAIL with the error name',
    refusedHeld(500_000, { failure: { name: 'CallGuardFailed', typed: 'CallGuardFailed', recorded: false } }),
    { verdict: 'FAIL', errorCode: 'CallGuardFailed' }],
  ['an untyped wallet error after a recorded failure is FAIL error',
    refusedHeld(500_000, { failure: { name: 'Error', recorded: true } }),
    { verdict: 'FAIL', errorCode: 'error' }],
  ['a cancel that landed on its first attempt is FAIL inconclusive',
    { predicted: 'fallible', attempts: [scenarioAttempt()], rebuildEvents: [], rebuilds: 0,
      nonceBefore: 3n, nonceAtFailedBlock: undefined },
    { verdict: 'FAIL', errorCode: 'inconclusive' }],
  ['a refused held cancel that a fresh build landed without a rebuild is FAIL inconclusive',
    refusedHeld(500_000, { failure: undefined, rebuilds: 0,
      attempts: [...refusedHeld(500_000).attempts, scenarioAttempt({ held: false, submitted: 'tx2' })] }),
    { verdict: 'FAIL', errorCode: 'inconclusive' }],
];

for (const [label, outcome, expected] of verdicts) {
  test(label, () => {
    const { summary, ...verdict } = classify(outcome);
    assert.deepStrictEqual(verdict, expected);
    assert.equal(typeof summary, 'string');
  });
}
