// Local development network only. Hold an actual SDK proof, then balance
// *after* the intervening transaction so the two calls never race on DUST.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { ContractState as CompactState } from '@midnight-ntwrk/compact-runtime';
import { createUnprovenCallTx } from '@midnightntwrk/midnight-js-contracts';
import { ContractCall, ContractState, LedgerParameters, QueryContext, Transaction } from '@midnightntwrk/ledger-v9';
import { SucceedEntirely, type FinalizedTx, type UnboundTx } from '@midnightntwrk/midnight-js-types';
import { compiledAccountContract, deployFaucet, setupWallet } from '../node/setup.js';
import { CONFIG, userAddressBytes } from '../node/wallet.js';
import { CustodyAccount } from '../wallet/account.js';
import { readAccountLedger } from '../wallet/account-ledger.js';
import { isNodeRefusal } from '../wallet/dust-retry.js';
import { generateEncKeyPair, sealInboxEntry } from '../wallet/inbox.js';
import { newRecoverySecret } from '../wallet/recovery.js';
import { recoveryKey } from '../wallet/recovery-gate.js';
import { queryContractState } from '../wallet/sdk-state.js';
import {
  authArgs, deviceAtId, grantAuthArgs, JubjubDevice, JubjubGrantee, jubjubChallenges,
  jubjubGrantChallenges, openingOf, originHash, spendScope,
} from '../wallet/signer.js';
import { allCircuits } from '../wallet/wave-deploy.js';
import { mintToUser } from './flow.js';
import { assertNodeIndexerConsistent, nodeBlockHash } from './instrumentation.js';
import { runScenario, sleep, step } from './runner.js';

const hex = (x: Uint8Array) => Buffer.from(x).toString('hex');
const hash = (x: Uint8Array) => createHash('sha256').update(x).digest('hex');
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const now = () => BigInt(Math.floor(Date.now() / 1000));

await runScenario('deposit-freshness-localnet', async () => {
  assert.equal(CONFIG.networkId, 'undeployed');
  const { block } = await assertNodeIndexerConsistent('height hash ledgerParameters');
  const params = LedgerParameters.deserialize(Buffer.from(block.ledgerParameters.replace(/^0x/, ''), 'hex'));
  const ctx = await setupWallet(), p = ctx.providers, compiled = compiledAccountContract();
  const owner = deviceAtId(JubjubDevice.generate(), 0n), keys = generateEncKeyPair(), birth = newRecoverySecret();
  const scenarios: Record<string, unknown>[] = [], submissions: Record<string, unknown>[] = [];
  const evidence = { source: git('rev-parse', 'HEAD'), status: git('status', '--porcelain'),
    started: new Date(), genesis: await nodeBlockHash(0), ledgerParametersSha256: hash(params.serialize()),
    proofServer: await (await fetch(CONFIG.proofServer + '/version')).text(),
    account: '', verifiers: {} as Record<string, string>, scenarios, submissions, complete: false };
  function save() {
    writeFileSync(process.env.FRESHNESS_OUTPUT ?? 'freshness-partial.json',
      JSON.stringify(evidence, (_, x) => typeof x === 'bigint' ? x.toString() : x, 2) + '\n');
  }
  let stage = 'deploy';
  const submit = p.midnightProvider.submitTx.bind(p.midnightProvider);
  p.midnightProvider.submitTx = async (handle: FinalizedTx) => {
    const tx = handle.deserialize({ v9: Transaction });
    const spent = [...tx.intents!.values()].flatMap(i => i.dustActions?.spends ?? [])
      .reduce((sum, s) => sum + s.vFee, 0n);
    const row: Record<string, unknown> = { stage, bytes: tx.serialize().length, sha256: hash(tx.serialize()),
      modelFee: tx.fees(params, true), offeredDust: spent, identifiers: tx.identifiers() };
    const calls = [...tx.intents!.values()].flatMap(i => i.actions).filter(a => a instanceof ContractCall);
    if (calls.length) row.calls = calls.map(a => ({ name: a.entryPoint, proofSha256: hash(a.proof.serialize()),
      budget: (a.fallibleTranscript ?? a.guaranteedTranscript)?.gas }));
    submissions.push(row);
    try {
      const id = await submit(handle);
      row.acknowledged = id;
      return id;
    } catch (error) {
      row.result = isNodeRefusal(error) ? 'refused' : 'unknown';
      throw error;
    } finally { save(); }
  };
  const account = await CustodyAccount.deploy(p, compiled, owner, keys, {
    recovery: { recoveryPk: recoveryKey(birth.field).pk, wrap: new Uint8Array(64), vetoWindowSeconds: 60n },
  });
  evidence.account = account.address;
  const chain = async (blockHash?: string) => {
    const read = await queryContractState(p.publicDataProvider, account.address,
      blockHash ? { type: 'blockHash', blockHash } : undefined);
    assert.ok(read);
    return ContractState.deserialize(read.serialize());
  };
  const deployed = await chain();
  assert.equal(deployed.maintenanceAuthority.committee.length, 0);
  assert.deepEqual([...deployed.operations()].sort(), allCircuits().sort());
  for (const id of allCircuits().sort()) {
    const vk = deployed.operation(id)!.verifierKey!;
    assert.deepEqual(Buffer.from(vk), Buffer.from(await p.zkConfigProvider.getVerifierKey(id)), id);
    evidence.verifiers[id] = hash(vk);
  }
  save();
  stage = 'fund';
  const faucet = await deployFaucet(ctx.walletCtx), recipient = userAddressBytes(ctx.walletCtx);
  const domains = [randomBytes(32), randomBytes(32), randomBytes(32)];
  const colors = await Promise.all(domains.map(d => faucet.unshieldedColor(d)));
  const [color, other] = colors;
  Object.assign(evidence, { colors: colors.map(hex) });
  const grantee = JubjubGrantee.generate(), origin = originHash('https://local.example');
  const id = grantee.grantId(account.addressBytes, origin, 0n), salt = randomBytes(32);
  const scope = spendScope({ withdrawUnshielded: true, color, cap: 10n, expiresAt: 0n });
  async function state(blockHash?: string) {
    const cs = await chain(blockHash);
    // Ledger and Compact have distinct WASM heaps, even for the same era.
    const l = readAccountLedger(CompactState.deserialize(cs.serialize()).data);
    const balances = colors.map(c => l.unshielded_balances.member(c) ? l.unshielded_balances.lookup(c) : 0n);
    const actual = colors.map(c => [...cs.balance].find(([t]) => t.tag === 'unshielded' && t.raw === hex(c))?.[1] ?? 0n);
    assert.deepEqual(actual, balances);
    return { round: l.round, ownerNonce: l.device_nonces.lookup(0n), grantNonce: l.grants.member(id) ? l.grants.lookup(id).nonce : null,
      epoch: l.device_epoch, pending: l.pending_recovery, notBefore: l.pending_not_before, revision: l.recovery_revision,
      inbox: l.inbox_count, balances, stateSha256: hash(cs.serialize()) };
  }
  async function confirm(txId: string) {
    const receipt = await p.publicDataProvider.watchForTxData(txId);
    const { status, txHash, blockHeight, blockHash, fees } = receipt;
    assert.equal((await nodeBlockHash(blockHeight))?.replace(/^0x/, ''), blockHash.replace(/^0x/, ''));
    return { txId, status, txHash, blockHeight, blockHash, fees };
  }
  async function race(label: string, circuitId: string, args: unknown[],
    intervene: () => Promise<{ txId: string }>, expected: 'success' | 'conflict' | 'growth') {
    step(label);
    stage = label;
    const before = await state();
    const row: Record<string, unknown> = { label, circuitId, before };
    scenarios.push(row);
    const call = await createUnprovenCallTx(p, { compiledContract: compiled, circuitId,
      contractAddress: account.address, privateStateId: account.privateStateId, args } as any);
    const start = performance.now();
    const proof: UnboundTx = await p.proofProvider.proveTx(call.private.unprovenTx);
    const proved = proof.deserialize({ v9: Transaction });
    const actions = [...proved.intents!.values()].flatMap(i => i.actions);
    assert.equal(actions.length, 1);
    const action = actions[0];
    assert.ok(action instanceof ContractCall && action.entryPoint === circuitId);
    const transcript = (action.fallibleTranscript ?? action.guaranteedTranscript)!;
    Object.assign(row, { proofSha256: hash(action.proof.serialize()), proofMs: Math.round(performance.now() - start), preparedSha256: hash(proved.serialize()),
      gas: transcript.gas, segment: action.fallibleTranscript ? 'fallible' : 'guaranteed' });
    const replay = (cs: ContractState) => new QueryContext(cs.data, account.address).runTranscript(transcript, params.transactionCostModel.runtimeCostModel);
    replay(await chain());
    save();
    stage = label + ' deposit';
    const deposit = await confirm((await intervene()).txId);
    assert.equal(deposit.status, SucceedEntirely);
    const between = await state(deposit.blockHash);
    assert.equal(between.round, before.round + 1n);
    for (const k of ['ownerNonce', 'grantNonce', 'epoch', 'pending', 'revision', 'notBefore'] as const)
      assert.equal(between[k], before[k]);
    let preview = 'success';
    try { replay(await chain(deposit.blockHash)); } catch (error) { preview = String(error); }
    Object.assign(row, { deposit, between, preview });
    save();
    stage = label;
    // Send the original proof even when the diagnostic replay failed.
    await sleep(5_000);
    const balanced: FinalizedTx = await p.walletProvider.balanceTx(proof);
    const tx = balanced.deserialize({ v9: Transaction });
    assert.ok([...tx.intents!.values()].some(i => i.actions.some(a =>
      a instanceof ContractCall && a.entryPoint === circuitId && hash(a.proof.serialize()) === hash(action.proof.serialize()))));
    let txId: string | undefined;
    try { txId = await p.midnightProvider.submitTx(balanced); }
    catch (error) {
      if (!isNodeRefusal(error)) throw error;
      row.refused = String(error);
    }
    const receipt = txId ? await confirm(txId) : null;
    const after = await state(receipt?.blockHash);
    Object.assign(row, { receipt, after });
    save();
    console.log(label, preview, receipt?.status ?? row.refused);
    if (expected === 'success') {
      assert.equal(preview, 'success');
      assert.equal(receipt?.status, SucceedEntirely);
      assert.equal(after.round, between.round + 1n);
      const grant = circuitId.includes('_grant_'), veto = circuitId.startsWith('recover_cancel');
      assert.equal(after.ownerNonce, between.ownerNonce + (grant ? 0n : 1n));
      assert.equal(after.grantNonce, grant ? between.grantNonce! + 1n : between.grantNonce);
      assert.equal(after.balances[0], between.balances[0] - (veto ? 0n : 1n));
      assert.equal(after.revision, between.revision + (veto ? 1n : 0n));
      assert.equal(after.pending, false);
    } else {
      assert.match(preview, expected === 'conflict' ? /mismatch between expected/ : /ran out of gas budget/);
      assert.notEqual(receipt?.status, SucceedEntirely);
      assert.deepEqual(after, between);
    }
  }

  for (const d of domains) await faucet.mintUnshielded(d, 100n, recipient);
  await sleep(15_000);
  const credit = (c: Uint8Array) => account.depositUnshielded(c, 1n);
  const submitRecovery = () => account.recoverSubmit(birth.field, JubjubDevice.generate(),
    recoveryKey(newRecoverySecret().field).pk, now() + 300n);
  const veto = async () => authArgs(owner.sign(jubjubChallenges.recoverCancel(await account.callContext(owner), owner.pk),
    await account.resolveUseCounter(owner)));
  await submitRecovery();
  const cancel = 'recover_cancel_with_jubjub';
  const approval = await veto();
  await race('first balance', cancel, approval, () => credit(other), 'growth');
  stage = 'rebuild veto';
  await sleep(10_000);
  const rebuilt = await account.callTx[cancel](...approval);
  const receipt = await confirm(rebuilt.public.txId);
  assert.equal(receipt.status, SucceedEntirely);
  const after = await state(receipt.blockHash);
  assert.equal(after.pending, false);
  scenarios.push({ label: stage, receipt, after });
  stage = 'warm';
  for (const c of colors) await account.depositUnshielded(c, 10n);
  const shield = async () => {
    const coin = await mintToUser(ctx, faucet, randomBytes(32).toString('hex'), 1n);
    return () => account.depositShielded(coin, sealInboxEntry(keys.publicKey, coin));
  };
  for (let i = 0; i < 6; i++) await (await shield())();
  await account.issueGrant(owner, id, scope, salt);
  const withdraw = async () => [color, 1n, { bytes: recipient }, ...authArgs(owner.sign(
    jubjubChallenges.withdrawUnshielded(await account.callContext(owner), owner.pk, color, 1n, recipient),
    await account.resolveUseCounter(owner)))];
  const ownerCall = 'withdraw_unshielded_with_jubjub';
  await race('owner independent', ownerCall, await withdraw(), () => credit(other), 'success');
  const grant = grantee.sign(jubjubGrantChallenges.withdrawUnshielded(await account.grantContext(id), grantee.pk, color, 1n, recipient));
  await race('grant independent', 'withdraw_unshielded_with_grant_jubjub',
    [color, 1n, { bytes: recipient }, ...grantAuthArgs(openingOf(scope, salt, origin, 0n), grant)], () => credit(other), 'success');
  await submitRecovery();
  await race('veto unshielded', cancel, await veto(), () => credit(other), 'success');
  const inboxDeposit = await shield();
  await submitRecovery();
  await race('veto shielded', cancel, await veto(), inboxDeposit, 'success');
  await race('owner same colour', ownerCall, await withdraw(), () => credit(color), 'conflict');
  const finalized = await fetch(CONFIG.node, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'chain_getFinalizedHead', params: [], id: 1 }) });
  const finalizedHead = (await finalized.json()).result;
  const header = await fetch(CONFIG.node, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'chain_getHeader', params: [finalizedHead], id: 1 }) });
  const finalizedHeight = Number.parseInt((await header.json()).result.number, 16);
  assert.ok(scenarios.every(row => !row.receipt || (row.receipt as { blockHeight: number }).blockHeight <= finalizedHeight));
  Object.assign(evidence, { finalizedHead, finalizedHeight });
  evidence.complete = true;
  save();
});
