// A pending call keeps the gas the ledger builder declared on its snapshot,
// while third-party deposits keep landing. Offline emulation with the builder's
// initial ledger parameters; not run on a node.
// Long mode (`npm run test:deposit-gas-long`) runs this file once per long
// campaign, each in its own process, with DEPOSIT_GAS_LONG_CASE set to its index.
// One process for all of them exhausts the onchain runtime's WASM heap.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { readAccountLedger } from '../wallet/account-ledger.js';
import type { Ledger } from '../wallet/contract.js';
import { hexToBytes } from '../wallet/hex.js';
import { recoveryKeyHash } from '../wallet/recovery-gate.js';
import { authArgs, deviceInnerEntry, JubjubDevice, jubjubChallenges, type ChallengeBuilder, type CallContext } from '../wallet/signer.js';
import { sampleContractAddress } from '@midnight-ntwrk/compact-runtime';
import type { RunningCost } from '@midnightntwrk/ledger-v9';
import { declared, land, LedgerMirror, measuredCost, replayDeclared, settle, unboundedGas } from './replay.js';
import { AccountSim, type Prepared } from './sim.js';

const colour = (n: number) => new Uint8Array(32).fill(n);
const digest = (tag: string, i: number) => new Uint8Array(createHash('sha256').update(`${tag}:${i}`).digest());

// A random 32-byte cell that ends in a zero byte lowers a fresh account's written or
// deleted bytes, by 4 for one zero byte, and can move a rebuild position. Fixtures draw
// every such cell to end in a non-zero byte, except a `short` one, which ends in exactly
// one zero byte.
// `device_entry` is the device's entry in `devices`. `next_device_entry` is the entry
// the pending call stores in its place.
type Cell = 'recovery_key_hash' | 'device_entry' | 'next_device_entry' | 'pending_entry' | 'pending_recovery_key_hash';

const fits = (cell: Uint8Array, short: boolean) => short ? cell[31] === 0 && cell[30] !== 0 : cell[31] !== 0;

function draw<T>(make: () => T, accept: (drawn: T) => boolean): T {
  for (;;) {
    const drawn = make();
    if (accept(drawn)) return drawn;
  }
}

/** The account's random 32-byte cells that end in a zero byte, each with how many end it. */
function trailingZeros(sim: AccountSim): Record<string, number> {
  const ledger = sim.ledger();
  const cells: Record<string, Uint8Array> = {
    enc_key: ledger.enc_key,
    recovery_key_hash: ledger.recovery_key_hash,
    device_entry: ledger.devices.lookup(0n),
    next_device_entry: sim.device.entryAt(sim.address, ledger.device_epoch, 1n),
  };
  if (ledger.pending_recovery) {
    cells.pending_entry = ledger.pending_entry;
    cells.pending_recovery_key_hash = ledger.pending_recovery_key_hash;
  }
  const zeros = (cell: Uint8Array) => cell.length - cell.reduce((kept, byte, i) => byte === 0 ? kept : i + 1, 0);
  return Object.fromEntries(Object.entries(cells).map(([name, cell]) => [name, zeros(cell)]).filter(([, count]) => count !== 0));
}

interface Deposits { label: string; deposit(i: number): [circuit: string, ...args: unknown[]] }

const newColours: Deposits = {
  label: 'deposits of new colours',
  deposit: i => ['deposit_unshielded', digest('colour', i), 1n],
};

const sharedPrefixColours: Deposits = {
  label: 'deposits of new colours sharing a 30-byte prefix',
  deposit: i => {
    const key = colour(0xab);
    key[30] = ((i - 1) >> 8) & 0xff;
    key[31] = (i - 1) & 0xff;
    return ['deposit_unshielded', key, 1n];
  },
};

const shieldedDeposits: Deposits = {
  label: 'shielded deposits',
  deposit: i => ['deposit_shielded', { nonce: digest('nonce', i), color: colour(0xd4), value: 1n }, new Uint8Array(192)],
};

// Odd deposits are shielded, even ones a new colour.
const alternatingDeposits: Deposits = {
  label: 'deposits alternating shielded and new colours',
  deposit: i => (i % 2 === 1 ? shieldedDeposits : newColours).deposit(i),
};

const shieldedThenColours = (half: number): Deposits => ({
  label: 'deposits, the first half shielded and the rest new colours,',
  deposit: i => (i <= half ? shieldedDeposits : newColours).deposit(i),
});

const prepareDeposit = (sim: AccountSim, deposits: Deposits, i: number) => {
  const [circuit, ...args] = deposits.deposit(i);
  return sim.prepare(circuit, ...args);
};

interface Pending {
  label: string;
  /** Sign once and return a builder that reuses that approval on the current state. */
  approve(sim: AccountSim, recoveryKey: JubjubDevice, short?: Cell): Promise<() => Promise<Prepared>>;
  check(before: Ledger, after: Ledger): void;
}

function signOnce(sim: AccountSim, challenge: (ctx: CallContext, device: JubjubDevice) => ChallengeBuilder) {
  return authArgs(sim.device.sign(challenge(sim.callContext(sim.device), sim.device), 0n));
}

const recoveryCancel: Pending = {
  label: 'a pending recovery cancel',
  async approve(sim, recoveryKey, short) {
    const nextEpoch = sim.ledger().device_epoch + 1n;
    const successor = draw(() => JubjubDevice.generate(),
      device => fits(deviceInnerEntry(device, sim.address, nextEpoch, 0n), short === 'pending_entry'));
    const nextRecoveryKey = draw(() => JubjubDevice.generate(),
      key => fits(recoveryKeyHash(key.pk), short === 'pending_recovery_key_hash'));
    await sim.call('recover_submit', ...sim.recoverSubmitArgs(recoveryKey, successor, nextRecoveryKey.pk, BigInt(sim.now)));
    const approval = signOnce(sim, (ctx, d) => jubjubChallenges.recoverCancel(ctx, d.pk));
    return () => sim.prepare('recover_cancel_with_jubjub', ...approval);
  },
  check(before, after) {
    assert.equal(before.pending_recovery, true);
    assert.equal(after.pending_recovery, false);
    assert.equal(after.recovery_revision, before.recovery_revision + 1n);
    assert.equal(after.device_nonces.lookup(0n), before.device_nonces.lookup(0n) + 1n);
  },
};

const WITHDRAWN = colour(0xa1), recipient = colour(0x5e);
const ownerWithdrawal: Pending = {
  label: 'a pending owner withdrawal',
  async approve(sim) {
    if (!sim.ledger().unshielded_balances.member(WITHDRAWN)) await sim.call('deposit_unshielded', WITHDRAWN, 100n);
    const approval = signOnce(sim, (ctx, d) => jubjubChallenges.withdrawUnshielded(ctx, d.pk, WITHDRAWN, 5n, recipient));
    return () => sim.prepare('withdraw_unshielded_with_jubjub', WITHDRAWN, 5n, { bytes: recipient }, ...approval);
  },
  check(before, after) {
    assert.equal(after.unshielded_balances.lookup(WITHDRAWN), before.unshielded_balances.lookup(WITHDRAWN) - 5n);
    assert.equal(after.device_nonces.lookup(0n), before.device_nonces.lookup(0n) + 1n);
  },
};

/** A dormant account's state does not bind its address, so the address is drawn
 *  until the device's entries at counters 0 and 1 fit, then the device is activated. */
async function activateWithShortEntry(dormant: AccountSim, short: 'device_entry' | 'next_device_entry') {
  const epoch = dormant.ledger().device_epoch;
  const addressHex = draw(sampleContractAddress, drawn => {
    const address = hexToBytes(drawn.replace(/^0x/, ''));
    return fits(dormant.device.entryAt(address, epoch, 0n), short === 'device_entry')
      && fits(dormant.device.entryAt(address, epoch, 1n), short === 'next_device_entry');
  });
  Object.assign(dormant, { addressHex, address: hexToBytes(addressHex.replace(/^0x/, '')) });
  await dormant.call('activate_initial_device_with_jubjub', dormant.device.pk, dormant.initialDeviceSalt);
}

async function account(seasoned: boolean, short?: Cell) {
  const recoveryKey = draw(() => JubjubDevice.generate(), key => fits(recoveryKeyHash(key.pk), short === 'recovery_key_hash'));
  const options = { initialRecoveryPk: recoveryKey.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 3600n };
  let sim: AccountSim;
  if (short === 'device_entry' || short === 'next_device_entry') {
    do sim = await AccountSim.createDormant(options); while (sim.ledger().enc_key[31] === 0);
    await activateWithShortEntry(sim, short);
  } else {
    do sim = await AccountSim.create(options); while (Object.keys(trailingZeros(sim)).some(name => name !== short));
  }
  if (seasoned) {
    // The state deposit-concurrency.ts calls seasoned: four colours, four inbox entries.
    for (const n of [0, 0xa1, 0xb2, 0xc3]) await sim.call('deposit_unshielded', colour(n), 100n);
    for (let i = 1; i <= 4; i++) await sim.call('deposit_shielded', { nonce: colour(i), color: colour(0xd4), value: 3n }, new Uint8Array(192));
  }
  return { sim, recoveryKey };
}

const scaled = (value: bigint, factor: number, round: (x: number) => number) => BigInt(round(Number(value) * factor));

/** The gas `partitionTranscripts` declares for a measured cost: `gas_heuristic` in
 *  ledger/src/construct.rs at tag ledger-9.1.0.2, in the same f64 arithmetic.
 *  Times get 1.2x, truncated. Written bytes get 1.2x on net growth only, rounded
 *  up. 95% of deleted bytes are claimed as credit, rounded down. */
function builderDeclares(measured: RunningCost): RunningCost {
  const churned = measured.bytesWritten < measured.bytesDeleted ? measured.bytesWritten : measured.bytesDeleted;
  return {
    readTime: scaled(measured.readTime, 1.2, Math.trunc),
    computeTime: scaled(measured.computeTime, 1.2, Math.trunc),
    bytesWritten: churned + scaled(measured.bytesWritten - churned, 1.2, Math.ceil),
    bytesDeleted: scaled(measured.bytesDeleted, 0.95, Math.floor),
  };
}

const UNBOUNDED_TIME = { readTime: 1n << 62n, computeTime: 1n << 62n };
const UNBOUNDED_BYTES = { bytesWritten: 1n << 62n, bytesDeleted: 0n };

type ByteDimension = 'bytesWritten' | 'bytesDeleted';

/** `rebuilds` is the expected rebuild positions. `firstFails` is the declared byte
 *  dimensions that, each alone, fail the replay at the first rebuild. */
async function campaign(t: TestContext, seasoned: boolean, pending: Pending, deposits: Deposits, count: number,
  rebuilds: number[], firstFails?: ByteDimension[], short?: Cell) {
  const { sim, recoveryKey } = await account(seasoned, short);
  const build = await pending.approve(sim, recoveryKey, short);
  assert.deepEqual(trailingZeros(sim), short ? { [short]: 1 } : {});
  const before = sim.ledger();
  let call = await build(), gas = declared(call);
  assert.equal(gas.segment, 'fallible');
  for (const i of [0, 1]) assert.equal(declared(await prepareDeposit(sim, deposits, i)).segment, 'guaranteed');
  const measured = measuredCost(call, gas);
  assert.deepEqual({ ...gas.transcript.gas }, builderDeclares(measured));
  // No write margin: one extra written byte forces a rebuild.
  assert.ok(measured.bytesWritten <= measured.bytesDeleted, 'the pending call writes no more than it deletes');

  const rebuiltAfter: number[] = [], failing: ByteDimension[][] = [];
  const mirror = LedgerMirror.of(sim.state);
  try {
    for (let i = 1; i <= count; i++) {
      const deposit = await prepareDeposit(sim, deposits, i);
      sim.adopt(land(deposit, sim.state));
      mirror.land(deposit);
      if (replayDeclared(call, gas, mirror).landed) continue;
      assert.ok(replayDeclared(call, gas, mirror, unboundedGas()).landed, `deposit ${i}: a pinned read failed`);
      assert.ok(replayDeclared(call, gas, call.snapshot).landed, `deposit ${i}: the declared gas never fitted`);
      const { readTime, computeTime, bytesWritten, bytesDeleted } = gas.transcript.gas;
      assert.ok(replayDeclared(call, gas, mirror, { readTime, computeTime, ...UNBOUNDED_BYTES }).landed,
        `deposit ${i}: the declared time did not fit`);
      assert.equal(replayDeclared(call, gas, mirror, { ...UNBOUNDED_TIME, bytesWritten, bytesDeleted }).landed, false,
        `deposit ${i}: the declared bytes fitted`);
      const alone = { bytesWritten: { bytesWritten, bytesDeleted: 0n }, bytesDeleted: { bytesWritten: 1n << 62n, bytesDeleted } };
      failing.push((['bytesWritten', 'bytesDeleted'] as const)
        .filter(d => !replayDeclared(call, gas, mirror, { ...UNBOUNDED_TIME, ...alone[d] }).landed));
      rebuiltAfter.push(i);
      call = await build();
      gas = declared(call);
    }
    t.diagnostic(`rebuilt after deposits ${rebuiltAfter.map((at, k) => `${at} (${failing[k].join(', ')})`).join(', ') || 'none'}`);
    assert.deepEqual(rebuiltAfter, rebuilds);
    if (firstFails) assert.deepEqual(failing[0], firstFails);
    assert.ok(replayDeclared(call, gas, mirror).landed);
  } finally {
    mirror.free();
  }

  const outcome = settle(call, sim.state);
  assert.equal(outcome.kind, 'settled');
  const after = readAccountLedger((outcome as { state: typeof sim.state }).state);
  pending.check(before, after);
  assert.equal(after.round, before.round + BigInt(count) + 1n);
}

const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen'];

const LONG_CASE = process.env.DEPOSIT_GAS_LONG_CASE;
const defaultTest = (LONG_CASE === undefined ? test : () => {}) as typeof test;

defaultTest('declared gas pads time by a fifth, pads written bytes on net growth only, and claims 95% of deletions', async () => {
  const { sim, recoveryKey } = await account(false);
  const deposit = await prepareDeposit(sim, newColours, 0);
  const cancel = await (await recoveryCancel.approve(sim, recoveryKey))();
  for (const [call, grows] of [[deposit, true], [cancel, false]] as const) {
    const gas = declared(call), measured = measuredCost(call, gas), declaredGas = { ...gas.transcript.gas };
    assert.equal(measured.bytesWritten > measured.bytesDeleted, grows, `${call.circuit} net growth`);
    assert.deepEqual(declaredGas, builderDeclares(measured));
    if (grows) assert.ok(declaredGas.bytesWritten > measured.bytesWritten);
    else assert.equal(declaredGas.bytesWritten, measured.bytesWritten);
    // A deletion credit above what the call deletes is rejected.
    const claim = (bytesDeleted: bigint) => replayDeclared(call, gas, call.snapshot, { ...declaredGas, bytesDeleted }).landed;
    assert.ok(claim(measured.bytesDeleted));
    assert.equal(claim(measured.bytesDeleted + 1n), false);
  }
});

// Round before the call: [written, deleted] bytes of the recovery cancel.
const FRESH_CANCEL_BYTES: [bigint, [bigint, bigint]][] = [
  [9n, [1820n, 1960n]], [30n, [1820n, 1960n]], [31n, [1822n, 1960n]], [32n, [1822n, 1962n]], [254n, [1822n, 1962n]],
  [255n, [1824n, 1962n]], [256n, [1824n, 1964n]], [65535n, [1826n, 1964n]], [65536n, [1826n, 1966n]],
];

defaultTest('the recovery cancel\'s written and deleted bytes step with the round on a fresh account and stay at 180 on a seasoned one', async () => {
  const bytesAt = async (seasoned: boolean) => {
    const { sim, recoveryKey } = await account(seasoned);
    const build = await recoveryCancel.approve(sim, recoveryKey);
    const table: [bigint, [bigint, bigint]][] = [];
    for (const [round] of FRESH_CANCEL_BYTES) {
      sim.setCounter('round', round);
      const call = await build(), { bytesWritten, bytesDeleted } = measuredCost(call, declared(call));
      table.push([round, [bytesWritten, bytesDeleted]]);
    }
    return table;
  };
  assert.deepEqual(await bytesAt(false), FRESH_CANCEL_BYTES);
  assert.deepEqual(await bytesAt(true), FRESH_CANCEL_BYTES.map(([round]) => [round, [180n, 180n]]));
});

// The cell ending in one zero byte: [written, deleted] bytes of the recovery cancel at round 9.
const SHORT_CELL_CANCEL_BYTES: [Cell, [bigint, bigint]][] = [
  ['recovery_key_hash', [1816n, 1956n]], ['device_entry', [1820n, 1956n]], ['next_device_entry', [1816n, 1960n]],
  ['pending_entry', [1820n, 1956n]], ['pending_recovery_key_hash', [1820n, 1956n]],
];

defaultTest('one stored 32-byte cell ending in one zero byte takes 4 bytes off what a fresh account\'s recovery cancel writes, deletes or both', async () => {
  for (const [cell, bytes] of SHORT_CELL_CANCEL_BYTES) {
    const { sim, recoveryKey } = await account(false, cell);
    const build = await recoveryCancel.approve(sim, recoveryKey, cell);
    assert.deepEqual(trailingZeros(sim), { [cell]: 1 });
    sim.setCounter('round', 9n);
    const call = await build(), { bytesWritten, bytesDeleted } = measuredCost(call, declared(call));
    assert.deepEqual([bytesWritten, bytesDeleted], bytes, cell);
  }
});

defaultTest('a WASM trap in a replay propagates as itself and is never read as a verdict', async () => {
  const { sim } = await account(false);
  const deposit = await prepareDeposit(sim, newColours, 0), trap = new WebAssembly.RuntimeError('unreachable');
  // Each replay reads `initialQueryContext` once; `throws[k]` replaces the k-th read.
  const failing = (...throws: (Error | undefined)[]) => {
    let reads = 0;
    const frame = new Proxy(deposit.frame, {
      get(target, key, receiver) {
        const thrown = key === 'initialQueryContext' ? throws[reads++] : undefined;
        if (thrown) throw thrown;
        return Reflect.get(target, key, receiver);
      },
    });
    return { ...deposit, frame };
  };
  const rejected = new Error('rejected');
  assert.throws(() => settle(failing(trap), sim.state), error => error === trap);
  assert.throws(() => settle(failing(rejected, trap), sim.state), error => error === trap);
  assert.equal(settle(failing(rejected), sim.state).kind, 'conflict');

  const gas = declared(deposit);
  const transcript = (thrown: Error) => ({
    ...gas,
    transcript: Object.defineProperty({ ...gas.transcript }, 'program', { enumerable: true, get() { throw thrown; } }),
  });
  assert.throws(() => replayDeclared(deposit, transcript(trap), sim.state), error => error === trap);
  assert.equal(replayDeclared(deposit, transcript(rejected), sim.state).landed, false);
});

defaultTest('a first non-zero inbox entry fails a fresh account\'s pending cancel on its deletion credit alone', async () => {
  const { sim, recoveryKey } = await account(false);
  const call = await (await recoveryCancel.approve(sim, recoveryKey))(), gas = declared(call);
  const entry = await sim.prepare('deposit_shielded', { nonce: digest('nonce', 1), color: colour(0xd4), value: 1n }, new Uint8Array(192).fill(1));
  sim.adopt(land(entry, sim.state));
  const { readTime, computeTime, bytesWritten, bytesDeleted } = gas.transcript.gas;
  const lands = (budget: RunningCost) => replayDeclared(call, gas, sim.state, budget).landed;
  assert.equal(lands(gas.transcript.gas), false);
  assert.ok(lands({ readTime, computeTime, ...UNBOUNDED_BYTES }));
  assert.ok(lands({ ...UNBOUNDED_TIME, bytesWritten, bytesDeleted: 0n }));
  assert.equal(lands({ ...UNBOUNDED_TIME, bytesWritten: 1n << 62n, bytesDeleted }), false);
});

function campaignTest(seasoned: boolean, pending: Pending, deposits: Deposits, count: number, rebuilds: number[],
  firstFails?: ByteDimension[], short?: Cell) {
  const n = rebuilds.length;
  const times = n === 1 ? 'one rebuild' : `${WORDS[n] ?? n} rebuilds`;
  const start = (seasoned ? 'a seasoned account' : 'a fresh account') + (short ? ` whose ${short.replaceAll('_', ' ')} ends in one zero byte` : '');
  const credit = firstFails ? `, the first on ${firstFails.map(d => d === 'bytesWritten' ? 'written bytes' : 'the deletion credit').join(' and ')}` : '';
  test(`${count} ${deposits.label} force ${times} of ${pending.label} on ${start}${credit}`,
    t => campaign(t, seasoned, pending, deposits, count, rebuilds, firstFails, short));
}

const longCases: Parameters<typeof campaignTest>[] = [
  [false, recoveryCancel, newColours, 4000, [1]],
  [false, recoveryCancel, sharedPrefixColours, 4000, [1]],
  [true, recoveryCancel, newColours, 4000, [2, 7]],
  [false, recoveryCancel, shieldedDeposits, 4000, [1]],
  [true, recoveryCancel, shieldedDeposits, 4000, [3, 9, 336, 3992]],
  [true, recoveryCancel, alternatingDeposits, 8000, [3, 14, 15, 17]],
  [true, recoveryCancel, shieldedThenColours(4000), 8000, [3, 9, 336, 3992, 4005, 4007]],
];

if (LONG_CASE === 'count') {
  console.log(`deposit-gas long cases: ${longCases.length}`);
} else if (LONG_CASE !== undefined) {
  const selected = longCases[Number(LONG_CASE)];
  if (!/^\d+$/.test(LONG_CASE) || !selected) throw new Error(`no long case ${LONG_CASE}`);
  campaignTest(...selected);
} else {
  campaignTest(false, recoveryCancel, newColours, 300, [1], ['bytesWritten', 'bytesDeleted']);
  campaignTest(false, recoveryCancel, shieldedDeposits, 40, [1], ['bytesWritten', 'bytesDeleted']);
  campaignTest(true, recoveryCancel, shieldedDeposits, 40, [3, 9]);
  campaignTest(true, recoveryCancel, newColours, 40, [2, 7]);
  campaignTest(false, ownerWithdrawal, newColours, 300, [1, 8, 9, 29, 133, 245]);
  campaignTest(false, ownerWithdrawal, newColours, 300, [1, 8, 9, 29, 63, 133, 245], undefined, 'next_device_entry');
  campaignTest(true, recoveryCancel, alternatingDeposits, 80, [3, 14, 15, 17]);
  campaignTest(true, recoveryCancel, shieldedThenColours(40), 80, [3, 9, 45, 47]);
}
