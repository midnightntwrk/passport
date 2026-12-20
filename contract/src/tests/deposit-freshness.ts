// Prepare once, then replay exactly the captured reads, writes, effects and
// ledger-assigned budget. No second circuit evaluation until an explicit rebuild.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCallContext, createCircuitContext, type CircuitResults } from '@midnight-ntwrk/compact-runtime';
import { ChargedState, LedgerParameters, partitionTranscripts, PreTranscript, QueryContext, StateValue } from '@midnightntwrk/ledger-v9';
import { Contract, pureCircuits } from '../wallet/contract.js';
import { signAuthenticationIssue, signAuthenticationUse } from '../wallet/authentication-grant.js';
import { bytesToHex } from '../wallet/hex.js';
import {
  authArgs, deviceAtId, grantAuthArgs, JubjubDevice, JubjubGrantee, K256Device, K256Grantee,
  jubjubChallenges, k256Challenges, p256Challenges, jubjubGrantChallenges, k256GrantChallenges, p256GrantChallenges,
  openingOf, originHash, scopeArgs, scopeDigest, spendScope, type AnyDevice, type AnyGrantee, type EnrolledDevice,
} from '../wallet/signer.js';
import { makeWitnesses, type GrantAuthenticationWitness } from '../wallet/witnesses.js';
import { softwarePasskey, TEST_ORIGIN } from './p256-fixtures.js';
import { AccountSim } from './sim.js';

const bytes = (n: number) => new Uint8Array(32).fill(n);
const payerColor = bytes(1), grantColor = bytes(2), otherColor = bytes(3), recipient = bytes(99);
const recovery = new JubjubDevice(81n), successor = new JubjubDevice(82n), nextKey = new JubjubDevice(83n);
const parameters = LedgerParameters.initialParameters();
const staleRead = /mismatch between expected .* and actual .* read/;

async function prepare(sim: AccountSim, circuitId: string, args: readonly unknown[], witness?: GrantAuthenticationWitness) {
  function input() {
    const ctx = createCircuitContext({ circuitId, contractAddress: sim.addressHex, coinPublicKeyOrZswapState: sim.coinPk,
      contractState: sim.state, privateState: sim.privateState, time: sim.now });
    if (witness) {
      // Model the approved immediate caller of the authentication subcall.
      ctx.callContext = createCallContext(circuitId, sim.addressHex, sim.coinPk, sim.state, sim.privateState, sim.now,
        undefined, { tag: 'contract', address: bytesToHex(witness.opening.c0.bytes) });
      ctx.queryContexts[sim.addressHex] = ctx.callContext.currentQueryContext;
    }
    return ctx;
  }
  const circuits = witness ? new Contract(makeWitnesses(witness)).provableCircuits : sim.impure;
  const { context }: CircuitResults = await circuits[circuitId](input(), ...args);
  assert.equal(context.callProofDataTrace.length, 1);
  const [{ initialQueryContext: initial, finalQueryContext: final, publicTranscript }] = context.callProofDataTrace;

  // Use the same partitioning as Compact JS. The simulator's sum of individual
  // query costs differs from the budget of the single assembled transcript.
  let query = new QueryContext(new ChargedState(StateValue.decode(initial.state.state.encode())), sim.addressHex);
  query.block = initial.block;
  query.effects = initial.effects;
  for (const [commitment, index] of final.comIndices) query = query.insertCommitment(commitment, index);
  const [guaranteed, fallible] = partitionTranscripts([new PreTranscript(query, publicTranscript)], parameters)[0];
  assert.ok(Boolean(guaranteed) !== Boolean(fallible), 'expected one complete account transcript');
  const tx = guaranteed ?? fallible;
  const replay = () => {
    const ctx = input();
    return ctx.callContext.currentQueryContext.runTranscript(tx, ctx.costModel).state;
  };
  // Positive control on the original snapshot for every case, including refusals.
  assert.deepEqual(replay().state.encode(), final.state.state.encode());
  return {
    tx,
    settle() {
      const before = sim.ledger().round;
      sim.state = replay();
      assert.equal(sim.ledger().round, before + 1n);
    },
    reject(reason = staleRead) {
      const before = sim.state.state.encode();
      assert.throws(replay, reason);
      assert.deepEqual(sim.state.state.encode(), before);
    },
  };
}

function shielded(n: number) {
  return [{ color: bytes(20 + n), nonce: bytes(40 + n), value: 1n }, new Uint8Array(192).fill(n)];
}

const birth = { initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 5n };
async function account(warm = true) {
  const sim = await AccountSim.create(birth);
  if (warm) {
    for (let i = 1; i <= 12; i++) await sim.call('deposit_unshielded', bytes(i), 7n);
    for (let i = 1; i <= 6; i++) await sim.call('deposit_shielded', ...shielded(i));
  }
  return sim;
}

async function deposits(sim: AccountSim) {
  const before = sim.ledger();
  const credit = await prepare(sim, 'deposit_unshielded', [otherColor, 1n]);
  const append = await prepare(sim, 'deposit_shielded', shielded(Number(before.inbox_count + 1n)));
  credit.settle();
  append.settle();
  const after = sim.ledger();
  assert.equal(after.unshielded_balances.lookup(otherColor), before.unshielded_balances.lookup(otherColor) + 1n);
  assert.equal(after.inbox_count, before.inbox_count + 1n);
  assert.equal(after.recovery_revision, before.recovery_revision);
  assert.equal(after.view_revision, before.view_revision);
  assert.equal(after.grant_issuance, before.grant_issuance);
  assert.equal(after.device_nonces.lookup(0n), before.device_nonces.lookup(0n));
}

async function enrol(sim: AccountSim, key: AnyDevice) {
  const inner = deviceAtId(key, 0n).entryAt(sim.address, 0n, 0n);
  await sim.authorised('add_device', (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, inner), [inner]);
  return deviceAtId(key, 1n);
}

function veto(sim: AccountSim, d: EnrolledDevice) {
  const ctx = sim.callContext(d);
  return d.arm === 'jubjub' ? d.sign(jubjubChallenges.recoverCancel(ctx, d.pk), 0n)
    : d.sign((d.arm === 'k256' ? k256Challenges : p256Challenges).recoverCancel(ctx, d.pk), 0n);
}

function spendGrant(sim: AccountSim, grantee: AnyGrantee) {
  const origin = originHash(TEST_ORIGIN), salt = bytes(31), id = grantee.grantId(sim.address, origin, 0n);
  const scope = spendScope({ withdrawUnshielded: true, color: grantColor, cap: 5n, expiresAt: 0n,
    rpIdHash: grantee.arm === 'p256' ? grantee.policy.rp_id_hash : undefined });
  return {
    id,
    issue(counter: bigint) {
      const signed = sim.device.sign(jubjubChallenges.issueGrant(sim.callContext(), sim.device.pk, id,
        scopeDigest(salt, scope), scope.read), counter);
      return prepare(sim, 'issue_grant_with_jubjub', [id, ...scopeArgs(scope), salt, ...authArgs(signed)]);
    },
    async signSpend() {
      const record = sim.ledger().grants.lookup(id);
      const ctx = { contractAddress: sim.address, grantId: id, issuedAt: record.issued_at, grantNonce: record.nonce };
      const auth = grantee.arm === 'jubjub'
        ? grantee.sign(jubjubGrantChallenges.withdrawUnshielded(ctx, grantee.pk, grantColor, 1n, recipient))
        : await grantee.sign((grantee.arm === 'k256' ? k256GrantChallenges : p256GrantChallenges)
          .withdrawUnshielded(ctx, grantee.pk, grantColor, 1n, recipient));
      const args = grantAuthArgs({ ...openingOf(scope, salt, origin, 0n), spentPrev: record.nonce }, auth);
      return [grantColor, 1n, { bytes: recipient }, ...args];
    },
    async spend() {
      return prepare(sim, `withdraw_unshielded_with_grant_${grantee.arm}`, await this.signSpend());
    },
  };
}

for (const [key, grantee] of [
  [new JubjubDevice(7n), new JubjubGrantee(8n)],
  [new K256Device(7n), new K256Grantee(8n)],
  [softwarePasskey().device, softwarePasskey().grantee],
] as const) {
  test(`${key.arm}: owner and grant withdrawals on different colours survive both deposits`, async () => {
    const sim = await account(), d = await enrol(sim, key), g = spendGrant(sim, grantee);
    const issue = await g.issue(1n);
    await deposits(sim);
    issue.settle();
    const ctx = sim.callContext(d);
    const signed = d.arm === 'jubjub'
      ? d.sign(jubjubChallenges.withdrawUnshielded(ctx, d.pk, payerColor, 1n, recipient), 0n)
      : await d.sign((d.arm === 'k256' ? k256Challenges : p256Challenges).withdrawUnshielded(ctx, d.pk, payerColor, 1n, recipient), 0n);
    const owner = await prepare(sim, `withdraw_unshielded_with_${d.arm}`, [payerColor, 1n, { bytes: recipient }, ...authArgs(signed)]);
    const spend = await g.spend();
    await deposits(sim);
    assert.equal(sim.ledger().device_nonces.lookup(1n), 0n);
    assert.equal(sim.ledger().grants.lookup(g.id).nonce, 0n);
    owner.settle();
    spend.settle();
    const after = sim.ledger();
    assert.equal(after.device_nonces.lookup(0n), 2n);
    assert.equal(after.device_nonces.lookup(1n), 1n);
    assert.equal(after.grants.lookup(g.id).nonce, 1n);
    for (const color of [grantColor, payerColor]) {
      assert.equal(after.unshielded_balances.lookup(color), 6n);
      // Restore both balances so only authorisation state prevents a replay.
      await sim.call('deposit_unshielded', color, 1n);
    }
    owner.reject();
    spend.reject();
  });

  test(`${key.arm}: a prepared veto survives deposits and invalidates a competing finalisation`, async () => {
    const sim = await account(), d = await enrol(sim, key);
    const submit = await prepare(sim, 'recover_submit', sim.recoverSubmitArgs(recovery, successor, nextKey.pk, BigInt(sim.now)));
    await deposits(sim);
    submit.settle();
    const pending = sim.ledger();
    const cancel = await prepare(sim, `recover_cancel_with_${d.arm}`, authArgs(await veto(sim, d)));
    await deposits(sim);
    assert.equal(sim.ledger().pending_recovery, true);
    assert.deepEqual(sim.ledger().pending_recovery_key_hash, pending.pending_recovery_key_hash);
    assert.equal(sim.ledger().pending_not_before, pending.pending_not_before);
    await assert.rejects(prepare(sim, 'recover_finalise', []), /veto window still open/);
    sim.advanceTime(5);
    const finalise = await prepare(sim, 'recover_finalise', []);
    cancel.settle();
    const after = sim.ledger();
    assert.equal(after.pending_recovery, false);
    assert.deepEqual(after.pending_recovery_key_hash, bytes(0));
    assert.deepEqual(after.recovery_key_hash, pending.recovery_key_hash);
    assert.equal(after.recovery_revision, pending.recovery_revision + 1n);
    assert.equal(after.device_nonces.lookup(1n), 1n);
    assert.equal(after.device_epoch, pending.device_epoch);
    finalise.reject();
    cancel.reject();
    submit.reject();
  });
}

for (const key of [new JubjubGrantee(17n), new K256Grantee(17n)]) {
  test(`${key.arm}: authentication grant issue and use survive deposits, reissue rejects the old use`, async () => {
    const sim = await account(), self = { bytes: sim.address }, network = sim.ledger().network_context;
    const opening = { origin_hash: originHash(TEST_ORIGIN), slot: 0n, salt: bytes(7),
      count: 1n, c0: { bytes: bytes(12) }, c1: { bytes: bytes(0) } };
    const { origin_hash, slot, salt, count, c0, c1 } = opening;
    const id = key.grantId(sim.address, origin_hash, slot), operation = bytes(32);
    const policy = pureCircuits.derive_auth_grant_policy(self, salt, operation, count, c0, c1);
    const scope = pureCircuits.derive_auth_grant_scope_digest(self, network, policy, 0n);
    const auth = await signAuthenticationIssue(sim.device, sim.callContext(), id, scope, 0n);
    const issue = await prepare(sim, 'issue_auth_grant_with_jubjub',
      [id, operation, count, c0, c1, 0n, salt, ...authArgs(auth)]);
    await deposits(sim);
    issue.settle();
    const record = sim.ledger().auth_grants.lookup(id);
    const use = signAuthenticationUse(sim.address, network, key, { id, record, operation, opening }, c0.bytes, bytes(9));
    const proof = await prepare(sim, use.circuit, use.args, use.witness);
    await deposits(sim);
    proof.settle();
    assert.equal(sim.ledger().auth_grants.lookup(id).nonce, 1n);
    proof.reject();
    const revoke = sim.device.sign(jubjubChallenges.revokeGrant(sim.callContext(), sim.device.pk, id), 1n);
    const pending = await prepare(sim, 'revoke_grant_with_jubjub', [id, ...authArgs(revoke)]);
    await deposits(sim);
    pending.settle();
    const replacement = spendGrant(sim, key);
    assert.deepEqual(replacement.id, id);
    (await replacement.issue(2n)).settle();
    assert.equal(sim.ledger().grants.lookup(id).issued_at, record.issued_at + 1n);
    pending.reject();
    proof.reject();
  });
}

test('same-colour and inbox races retain their own conflicting reads', async () => {
  const sim = await account(), d = sim.device;
  const args = authArgs(d.sign(jubjubChallenges.withdrawUnshielded(sim.callContext(), d.pk, payerColor, 1n, recipient), 0n));
  const withdrawal = await prepare(sim, 'withdraw_unshielded_with_jubjub', [payerColor, 1n, { bytes: recipient }, ...args]);
  const credit = await prepare(sim, 'deposit_unshielded', [payerColor, 1n]);
  await sim.call('deposit_unshielded', payerColor, 1n);
  withdrawal.reject();
  credit.reject();
  const append = await prepare(sim, 'deposit_shielded', shielded(9));
  const entry = new Uint8Array(192).fill(5);
  const owner = await prepare(sim, 'append_inbox_with_jubjub',
    [entry, ...authArgs(d.sign(jubjubChallenges.appendInbox(sim.callContext(), d.pk, entry), 0n))]);
  await sim.call('deposit_shielded', ...shielded(10));
  append.reject();
  owner.reject();
  assert.equal(sim.ledger().device_nonces.lookup(0n), 0n);
  // Rebuild on the changed balance with the original approval.
  (await prepare(sim, 'withdraw_unshielded_with_jubjub', [payerColor, 1n, { bytes: recipient }, ...args])).settle();
});

for (const deposit of ['balance', 'inbox entry']) {
  test(`first ${deposit} increases the veto write budget without invalidating the signed approval`, async t => {
    const sim = await account(false);
    await sim.recoverSubmit(recovery, successor, nextKey.pk, BigInt(sim.now));
    const args = authArgs(await veto(sim, sim.device));
    const cancel = await prepare(sim, 'recover_cancel_with_jubjub', args);
    if (deposit === 'balance') await sim.call('deposit_unshielded', otherColor, 1n);
    else await sim.call('deposit_shielded', ...shielded(1));
    cancel.reject(/ran out of gas budget/);
    const rebuilt = await prepare(sim, 'recover_cancel_with_jubjub', args);
    const dimensions = ['readTime', 'computeTime', 'bytesWritten', 'bytesDeleted'] as const;
    assert.ok(dimensions.some(key => rebuilt.tx.gas[key] > cancel.tx.gas[key]));
    t.diagnostic(`${deposit} veto budget: ${dimensions.map(key => `${key} ${cancel.tx.gas[key]} -> ${rebuilt.tx.gas[key]}`).join(', ')}`);
    rebuilt.settle();
    assert.equal(sim.ledger().pending_recovery, false);
  });
}

test('finalisation survives deposits but cannot be replayed after an identical new attempt', async () => {
  const sim = await account();
  const upper = BigInt(sim.now + 5);
  const submit = () => sim.recoverSubmit(recovery, successor, nextKey.pk, upper);
  await submit();
  // Evaluate a candidate at the first valid timestamp without advancing the
  // chain. Veto and resubmit at the original signed upper bound.
  const originalTime = sim.now;
  sim.now = Number(upper) + 5;
  const old = await prepare(sim, 'recover_finalise', []);
  sim.now = originalTime + 5;
  await sim.authorised('recover_cancel', (ctx, d) => jubjubChallenges.recoverCancel(ctx, d.pk), []);
  await submit();
  sim.advanceTime(5);
  old.reject();
  const finalise = await prepare(sim, 'recover_finalise', []);
  await deposits(sim);
  finalise.settle();
  assert.equal(sim.ledger().device_epoch, 1n);
  assert.equal(sim.ledger().recovery_revision, 4n);
  assert.equal(sim.ledger().device_nonces.lookup(0n), 0n);
  finalise.reject();
});

test('execution checks counter overflow without pinning a previous value', async () => {
  const sim = await account(), max = (1n << 64n) - 1n;
  sim.setCounter('round', max - 1n);
  const last = await prepare(sim, 'deposit_unshielded', [otherColor, 1n]);
  const excess = await prepare(sim, 'deposit_unshielded', [payerColor, 1n]);
  last.settle();
  excess.reject(/arithmetic overflow/);
  assert.equal(sim.ledger().round, max);
});

test('revision exhaustion cannot wrap a key version or strand pending recovery', async () => {
  const sim = await account(), max = (1n << 64n) - 1n;
  sim.setCounter('view_revision', max);
  await assert.rejects(sim.authorised('rotate_enc_key',
    (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, bytes(7)), [bytes(7)]), /view revision exhausted/);
  sim.setCounter('recovery_revision', max - 1n);
  const submit = () => sim.recoverSubmit(recovery, successor, nextKey.pk, BigInt(sim.now));
  await assert.rejects(submit(), /recovery revision exhausted/);
  sim.setCounter('recovery_revision', max - 2n);
  await submit();
  await sim.authorised('recover_cancel', (ctx, d) => jubjubChallenges.recoverCancel(ctx, d.pk), []);
  assert.equal(sim.ledger().recovery_revision, max);
  assert.equal(sim.ledger().pending_recovery, false);
});

test('activation remains single-use after funding a dormant account', async () => {
  const sim = await AccountSim.createDormant(birth);
  await sim.call('deposit_unshielded', otherColor, 2n);
  for (let i = 1; i <= 6; i++) await sim.call('deposit_shielded', ...shielded(i));
  const activation = await prepare(sim, 'activate_initial_device_with_jubjub', [sim.device.pk, sim.initialDeviceSalt]);
  await sim.call('deposit_unshielded', otherColor, 1n);
  await sim.call('deposit_shielded', ...shielded(7));
  activation.settle();
  assert.equal(sim.ledger().device_nonces.lookup(0n), 0n);
  assert.equal(sim.ledger().inbox_count, 7n);
  activation.reject();
});

test('identical ID, scope, salt and nonce never revive a grant signature across resets', async () => {
  const sim = await account(), grant = spendGrant(sim, new K256Grantee(9n));
  const name = 'withdraw_unshielded_with_grant_k256';
  (await grant.issue(0n)).settle();
  const first = await grant.signSpend();
  const revoke = sim.device.sign(jubjubChallenges.revokeAllGrants(sim.callContext(), sim.device.pk), 1n);
  (await prepare(sim, 'revoke_all_grants_with_jubjub', authArgs(revoke))).settle();
  (await grant.issue(2n)).settle();
  assert.equal(sim.ledger().grants.lookup(grant.id).issued_at, 2n);
  await assert.rejects(prepare(sim, name, first), /invalid.*signature/);
  const second = await grant.signSpend();
  await sim.recoverSubmit(recovery, sim.device, nextKey.pk, BigInt(sim.now));
  sim.advanceTime(5);
  await sim.call('recover_finalise');
  (await grant.issue(0n)).settle();
  assert.equal(sim.ledger().grants.lookup(grant.id).issued_at, 3n);
  for (const approval of [first, second]) await assert.rejects(prepare(sim, name, approval), /invalid.*signature/);
  (await grant.spend()).settle();
  assert.equal(sim.ledger().grants.lookup(grant.id).nonce, 1n);
});

// Kept independent of schema-10-only fields so this exact case can be run
// against #359 with its own reader, signer and simulator as a negative control.
test('funded veto after five one-unit deposits', async t => {
  const sim = await account();
  await sim.recoverSubmit(recovery, successor, nextKey.pk, BigInt(sim.now));
  const cancel = await prepare(sim, 'recover_cancel_with_jubjub', authArgs(await veto(sim, sim.device)));
  const before = sim.ledger();
  for (let i = 0; i < 5; i++) await sim.call('deposit_unshielded', otherColor, 1n);
  const pending = sim.ledger();
  assert.equal(pending.recovery_revision, before.recovery_revision);
  assert.equal(pending.device_nonces.lookup(0n), 0n);
  t.diagnostic(`prepared at ${before.round}, replay at ${pending.round}, budget ${cancel.tx.gas.bytesWritten} bytes`);
  cancel.settle();
  assert.equal(sim.ledger().pending_recovery, false);
  assert.equal(sim.ledger().device_nonces.lookup(0n), 1n);
});
