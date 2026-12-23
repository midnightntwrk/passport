// Calls built on snapshot S0 and settled after third-party deposits land.
// Settling replays the S0 transcript onto the later state (replay.ts), so
// these tests judge pinned reads only, not effects or fees. The replay
// budget is set so gas never decides. The chained-cancel cases extend
// deposit-freshness.ts's veto cases to a longer chain with a new colour; the
// other replay cases are absent there.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChargedState } from '@midnight-ntwrk/compact-runtime';
import { readAccountLedger } from '../wallet/account-ledger.js';
import {
  authArgs, deviceAtId, JubjubDevice, K256Device, jubjubChallenges, k256Challenges, p256Challenges, type AnyDevice,
} from '../wallet/signer.js';
import { softwarePasskey } from './p256-fixtures.js';
import { land, settle } from './replay.js';
import { AccountSim, type Prepared } from './sim.js';

const VETO = 3600n;
const recovery = new JubjubDevice(81n);
const colour = (n: number) => new Uint8Array(32).fill(n);
// NIGHT plus three other colours.
const COLOURS = [colour(0), colour(0xa1), colour(0xb2), colour(0xc3)];
const SEASON_INBOX = 4n;
const [, A, B] = COLOURS;
const coinsIssued = new WeakMap<AccountSim, number>();

/** A shielded coin whose nonce is unique within `sim`'s account. */
function shieldedCoin(sim: AccountSim) {
  const n = (coinsIssued.get(sim) ?? 0) + 1;
  coinsIssued.set(sim, n);
  return { nonce: colour(n), color: colour(0xd4), value: 3n };
}

const ledgerOf = (state: ChargedState) => readAccountLedger(state);

/** An activated account holding four unshielded colours and four inbox entries. */
async function seasoned() {
  const sim = await AccountSim.create({ initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: VETO });
  for (const c of COLOURS) await sim.call('deposit_unshielded', c, 100n);
  for (let i = 0n; i < SEASON_INBOX; i++) await sim.call('deposit_shielded', shieldedCoin(sim), new Uint8Array(192));
  const l = sim.ledger();
  assert.equal(l.unshielded_balances.size(), BigInt(COLOURS.length));
  assert.equal(l.inbox_count, SEASON_INBOX);
  return sim;
}

interface Deposit { label: string; prepare(sim: AccountSim): Promise<Prepared>; check(before: ChargedState, after: ChargedState): void }

const otherColourDeposit: Deposit = {
  label: 'an unshielded deposit of another colour',
  prepare: sim => sim.prepare('deposit_unshielded', B, 1n),
  check(before, after) {
    assert.equal(ledgerOf(after).unshielded_balances.lookup(B), ledgerOf(before).unshielded_balances.lookup(B) + 1n);
  },
};

const shieldedDeposit: Deposit = {
  label: 'a shielded deposit',
  prepare: sim => sim.prepare('deposit_shielded', shieldedCoin(sim), new Uint8Array(192).fill(7)),
  check(before, after) {
    const from = ledgerOf(before).inbox_count;
    assert.equal(ledgerOf(after).inbox_count, from + 1n);
    assert.deepEqual(ledgerOf(after).inbox.lookup(from), new Uint8Array(192).fill(7));
  },
};

/** Build a deposit on the account's current state and land it there. */
async function landDeposit(sim: AccountSim, deposit: Deposit): Promise<ChargedState> {
  const prepared = await deposit.prepare(sim);
  const after = land(prepared, sim.state);
  deposit.check(sim.state, after);
  return after;
}

function settles(prepared: Prepared, onto: ChargedState): ChargedState {
  const outcome = settle(prepared, onto);
  assert.equal(outcome.kind, 'settled', outcome.kind === 'conflict' ? `${prepared.circuit} conflicts: ${outcome.reason}` : '');
  return (outcome as { state: ChargedState }).state;
}

function conflicts(prepared: Prepared, onto: ChargedState): void {
  assert.equal(settle(prepared, onto).kind, 'conflict');
}

async function enrolDevice(sim: AccountSim, key: AnyDevice) {
  const id = sim.ledger().next_device_id;
  const inner = deviceAtId(key, 0n).entryAt(sim.address, sim.ledger().device_epoch, 0n);
  await sim.authorised('add_device', (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, inner), [inner]);
  return deviceAtId(key, id);
}

async function prepareCancel(sim: AccountSim, device?: Awaited<ReturnType<typeof enrolDevice>>) {
  if (!device || device.arm === 'jubjub') {
    return sim.prepareApproval('recover_cancel', (ctx, d) => jubjubChallenges.recoverCancel(ctx, d.pk), []);
  }
  const ctx = sim.callContext(device);
  const auth = device.arm === 'k256'
    ? device.sign(k256Challenges.recoverCancel(ctx, device.pk), 0n)
    : await device.sign(p256Challenges.recoverCancel(ctx, device.pk), 0n);
  return sim.prepare(`recover_cancel_with_${device.arm}`, ...authArgs(auth));
}

// A thief holding the recovery secret rebuilds each deposit on the chain tip.
const chain = [otherColourDeposit, shieldedDeposit, {
  ...otherColourDeposit, label: 'a deposit of a new colour',
  prepare: (sim: AccountSim) => sim.prepare('deposit_unshielded', colour(0xe5), 1n),
  check(_: ChargedState, after: ChargedState) { assert.equal(ledgerOf(after).unshielded_balances.lookup(colour(0xe5)), 1n); },
}, otherColourDeposit, shieldedDeposit];

for (const arm of ['jubjub', 'k256', 'p256'] as const) {
  test(`a ${arm} recovery cancel built before ${chain.length} chained deposits, one of a new colour, settles after them`, async () => {
    const sim = await seasoned();
    const device = arm === 'jubjub' ? undefined
      : await enrolDevice(sim, arm === 'k256' ? K256Device.generate() : softwarePasskey().device);
    const id = device?.deviceId ?? 0n;
    const successor = JubjubDevice.generate(), successorRecoveryPk = JubjubDevice.generate().pk;
    const submission = sim.recoverSubmitArgs(recovery, successor, successorRecoveryPk, BigInt(sim.now));
    await sim.call('recover_submit', ...submission);
    const before = sim.ledger();
    assert.equal(before.pending_recovery, true);
    const cancel = await prepareCancel(sim, device);
    assert.equal(cancel.circuit, `recover_cancel_with_${arm}`);
    for (const deposit of chain) sim.adopt(await landDeposit(sim, deposit));
    const settled = settles(cancel, sim.state), after = ledgerOf(settled);
    assert.equal(after.pending_recovery, false);
    assert.equal(after.recovery_revision, before.recovery_revision + 1n);
    assert.equal(after.device_nonces.lookup(id), before.device_nonces.lookup(id) + 1n);
    assert.equal(after.round, before.round + BigInt(chain.length) + 1n);
    sim.adopt(settled);
    await assert.rejects(sim.call('recover_submit', ...submission), /stale recovery revision/);
    const stale = sim.recoverSubmitArgs(recovery, successor, successorRecoveryPk, BigInt(sim.now),
      { nonce: before.recovery_revision });
    await assert.rejects(sim.call('recover_submit', ...stale), /stale recovery revision/);
    sim.advanceTime(Number(VETO) + 1);
    await assert.rejects(sim.call('recover_finalise'), /no recovery pending/);
    conflicts(cancel, sim.state);
  });
}

type Revision = 'recovery_revision' | 'view_revision';
interface RevisionCall { label: string; revision: Revision; prepare(sim: AccountSim): Promise<Prepared> }

const revisionCalls: RevisionCall[] = [{
  label: 'recovery session publish',
  revision: 'recovery_revision',
  prepare(sim) {
    const pk = JubjubDevice.generate().pk, session = colour(7), wrap = new Uint8Array(64), phi = [1n, 2n, 0n, 0n] as const;
    return sim.prepareApproval('publish_recovery_session',
      (ctx, d) => jubjubChallenges.publishRecoverySession(ctx, d.pk, pk, session, phi, 2n, wrap), [pk, session, ...phi, 2n, wrap]);
  },
}, {
  label: 'viewing-key rotation',
  revision: 'view_revision',
  prepare(sim) {
    const key = colour(12);
    return sim.prepareApproval('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, key), [key]);
  },
}];

for (const call of revisionCalls) {
  for (const deposit of [otherColourDeposit, shieldedDeposit]) {
    test(`a ${call.label} built before ${deposit.label} settles after it`, async () => {
      const sim = await seasoned();
      const pending = await call.prepare(sim);
      const s0 = sim.state, before = sim.ledger();
      const s2 = settles(pending, await landDeposit(sim, deposit));
      const after = ledgerOf(s2);
      assert.equal(after[call.revision], before[call.revision] + 1n);
      assert.equal(after.round, before.round + 2n);
      deposit.check(s0, s2);
      conflicts(pending, s2);
    });
  }
}

test('unshielded deposits of different colours built on one snapshot land in either order', async () => {
  const sim = await seasoned();
  const s0 = sim.state, before = sim.ledger();
  const first = await sim.prepare('deposit_unshielded', A, 2n), second = await sim.prepare('deposit_unshielded', B, 3n);
  const forward = land(second, land(first, s0)), reverse = land(first, land(second, s0));
  assert.deepEqual(forward.state.encode(), reverse.state.encode());
  const after = ledgerOf(forward);
  assert.equal(after.unshielded_balances.lookup(A), before.unshielded_balances.lookup(A) + 2n);
  assert.equal(after.unshielded_balances.lookup(B), before.unshielded_balances.lookup(B) + 3n);
  assert.equal(after.round, before.round + 2n);
});
