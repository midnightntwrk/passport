// Live schema 10 regression. Only the local development network is supported.
// Receipt checks run against the indexer and the node. Invalid calls are
// rejected during wallet preflight or circuit construction, before submission.
import { queryContractState } from '../wallet/sdk-state.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ContractState } from '@midnightntwrk/ledger-v9';
import { gitProvenance } from '../../scripts/git-provenance.mjs';
import { compiledAccountContract, deployFaucet, setupWallet } from '../node/setup.js';
import { CONFIG, userAddressBytes } from '../node/wallet.js';
import { CustodyAccount, type TxResult } from '../wallet/account.js';
import { hasLiveGrantIssuer, readAccountLedger } from '../wallet/account-ledger.js';
import { queryTxPosition } from '../wallet/capture.js';
import { pureCircuits, type Ledger } from '../wallet/contract.js';
import { generateEncKeyPair, openInboxEntry, sealInboxEntry } from '../wallet/inbox.js';
import {
  deriveShare, guardianSecretFromPrf, newRecoverySecret, newSessionNonce, reconstruct, sealWrap, split,
} from '../wallet/recovery.js';
import {
  readArtefactSet, recoveryKey, recoveryKeyHash, recoverSubmitArgs, recoverSubmitChallenge, signRecoverSubmit,
} from '../wallet/recovery-gate.js';
import {
  deviceAtId, deviceEnrolmentEntry, JubjubDevice, JubjubGrantee, jubjubChallenges,
  K256Device, k256Challenges, openingOf, originHash, spendScope,
} from '../wallet/signer.js';
import { allCircuits } from '../wallet/wave-deploy.js';
import { serialiseError, writeEvidence } from './evidence.js';
import { softwarePasskey } from './p256-fixtures.js';
import { runScenario, sleep, step, waitForLedger } from './runner.js';

const now = () => BigInt(Math.floor(Date.now() / 1000));
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const windowSeconds = 30n;

async function rpc(method: string, params: unknown[] = []) {
  const response = await fetch(CONFIG.node, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok);
  const body = await response.json();
  assert.equal(body.error, undefined);
  return body.result;
}

async function blockHash(height: number): Promise<string> {
  return (await rpc('chain_getBlockHash', [height])).replace(/^0x/, '');
}

await runScenario('device-recovery-localnet', async () => {
  assert.equal(CONFIG.networkId, 'undeployed');
  const { gitCommit, gitStatus } = gitProvenance(fileURLToPath(new URL('../../', import.meta.url)));
  const zkir = process.env.ZKIR_BIN && execFileSync(process.env.ZKIR_BIN, ['--version'], { encoding: 'utf8' }).trim();
  const ctx = await setupWallet();
  const owner = deviceAtId(JubjubDevice.generate(), 0n);
  const successor = deviceAtId(JubjubDevice.generate(), 0n);
  const birth = newRecoverySecret(), nextRecovery = recoveryKey(newRecoverySecret().field).pk;
  step('deploy the full account and verify every installed key');
  const account = await CustodyAccount.deploy(ctx.providers, compiledAccountContract(), owner, generateEncKeyPair(), {
    recovery: { recoveryPk: recoveryKey(birth.field).pk, wrap: new Uint8Array(64), vetoWindowSeconds: windowSeconds },
  });
  const deployed = await queryContractState(ctx.providers.publicDataProvider, account.address);
  const installed = ContractState.deserialize(deployed.serialize());
  const roster = allCircuits().sort();
  assert.deepEqual([...installed.operations()].sort(), roster);
  assert.equal(installed.maintenanceAuthority.committee.length, 0);
  const verifierHashes: Record<string, string> = {};
  for (const circuit of roster) {
    const key = await ctx.providers.zkConfigProvider.getVerifierKey(circuit);
    assert.deepEqual(Buffer.from(installed.operation(circuit)!.verifierKey), Buffer.from(key), circuit);
    verifierHashes[circuit] = digest(key);
  }
  const initial = readAccountLedger(deployed.data);
  assert.equal(initial.spec_version, 10n);
  assert.deepEqual(initial.recovery_key_hash, recoveryKeyHash(recoveryKey(birth.field).pk));
  console.log('  verified', roster.length, 'installed verifiers at', account.address);

  const receipts: unknown[] = [], refusals: unknown[] = [];
  const blocks = new Map<number, string>();
  async function record(action: string, { txId }: TxResult) {
    const position = await queryTxPosition(txId);
    assert.equal(position.error, undefined);
    assert.equal(position.status, 'SUCCESS', action);
    const tx = position.raw as { hash: string; block: { hash: string; height: number } };
    assert.equal(tx.block.hash.replace(/^0x/, ''), await blockHash(tx.block.height), action);
    blocks.set(tx.block.height, tx.block.hash.replace(/^0x/, ''));
    const blockState = await queryContractState(ctx.providers.publicDataProvider, account.address,
      { type: 'blockHash', blockHash: tx.block.hash });
    assert.ok(blockState, `missing account at height ${tx.block.height}`);
    const state = readAccountLedger(blockState.data);
    receipts.push({ action, txId, hash: tx.hash, block: tx.block, status: position.status,
      deviceNonces: Object.fromEntries(state.device_nonces), pendingRotations: state.pending_rotations.size(),
      round: state.round, epoch: state.device_epoch, recoveryRevision: state.recovery_revision,
      viewRevision: state.view_revision, pending: state.pending_recovery, notBefore: state.pending_not_before,
      inboxCount: state.inbox_count });
    console.log('  verified block', tx.block.height, action);
    return state;
  }
  async function refused(action: string, attempt: () => Promise<unknown>, expected: RegExp) {
    const before = await account.ledgerState();
    await assert.rejects(attempt, error => {
      const reason = JSON.stringify(serialiseError(error).causeChain).match(expected)?.[0];
      assert.ok(reason, `unexpected refusal of ${action}: ${String(error)}`);
      refusals.push({ action, reason, phase: 'client-build', round: before.round });
      console.log('  refused before submission', action, reason);
      return true;
    });
    assert.equal((await account.ledgerState()).round, before.round);
  }

  step('fund the account with local faucet tokens');
  const faucet = await deployFaucet(ctx.walletCtx);
  const recipient = userAddressBytes(ctx.walletCtx), domain = randomBytes(32);
  const color = await faucet.unshieldedColor(domain);
  await record('mint', { txId: await faucet.mintUnshielded(domain, 10n, recipient) });
  await sleep(15_000);
  const funded = await record('deposit', await account.depositUnshielded(color, 10n));
  assert.equal(funded.unshielded_balances.lookup(color), 10n);

  function sign(state: Ledger, secret: bigint, nowUpper = now() + 900n) {
    const ctx = { contractAddress: account.addressBytes, authNonce: state.recovery_revision, snapshot: state };
    const signer = recoveryKey(secret);
    return signRecoverSubmit(signer, successor,
      recoverSubmitChallenge(ctx, signer.pk, successor.pk, nextRecovery, state.device_epoch + 1n, nowUpper),
      { successorRecoveryPk: nextRecovery, expectedEpoch: state.device_epoch,
        expectedNonce: state.recovery_revision, nowUpper });
  }
  const submit = async (approval: ReturnType<typeof sign>) => {
    const result = await account.callTx.recover_submit(...recoverSubmitArgs(approval));
    return { txId: result.public.txId ?? result.public.transactionHash };
  };

  step('viewing-key changes and session publication invalidate earlier signatures');
  const beforeView = sign(funded, birth.field), viewing = generateEncKeyPair();
  const changed = await record('rotate viewing key', await account.rotateEncKey(owner, viewing.publicKey));
  assert.equal(changed.recovery_revision, funded.recovery_revision);
  assert.ok(changed.view_revision > funded.view_revision);
  await refused('previous viewing revision', () => submit(beforeView), /invalid recovery signature|range error/);
  const beforeSession = sign(changed, birth.field);
  const session = newSessionNonce(), recovery = newRecoverySecret();
  const shares = [1, 2, 3].map(index => ({ index, sigma: deriveShare(session, account.addressBytes,
    guardianSecretFromPrf(randomBytes(32))) }));
  const published = await record('publish recovery session', await account.publishRecoverySession(owner, {
    recoveryPk: recoveryKey(recovery.field).pk, sessionNonce: session, phi: split(recovery.field, shares, 1),
    wrap: sealWrap(recovery.bytes, account.addressBytes, viewing.secretKey),
  }));
  assert.ok(published.recovery_revision > changed.recovery_revision);
  assert.deepEqual(published.recovery_key_hash, recoveryKeyHash(recoveryKey(recovery.field).pk));
  await refused('previous recovery session', () => submit(beforeSession), /stale recovery revision/);

  step('co-sign now and retain the original bundle through unrelated owner actions');
  const secret = reconstruct(readArtefactSet(published).phi, [shares[0], shares[2]], 1);
  assert.equal(secret, recovery.field);
  const expired = sign(published, secret, now() - 60n);
  await refused('expired recovery', () => submit(expired), /now bound is in the past/);
  const approval = sign(published, secret);
  const duplicate = new JubjubDevice(owner.sk);
  const inner = deviceEnrolmentEntry(duplicate, account.addressBytes, published.device_epoch);
  const add = owner.sign(jubjubChallenges.addDevice(await account.callContext(owner), owner.pk, inner),
    await account.resolveUseCounter(owner));
  const enrolled = await account.addDeviceWithAuth(inner, add);
  await record('add duplicate credential', enrolled);
  assert.equal(enrolled.deviceId, published.next_device_id);
  const device = deviceAtId(duplicate, enrolled.deviceId);
  const removal = owner.sign(jubjubChallenges.removeDevice(await account.callContext(owner), owner.pk,
    pureCircuits.device_removal_intent(enrolled.deviceId)), await account.resolveUseCounter(owner));
  await record('device withdrawal', await account.withdrawUnshielded(device, color, 1n, recipient));
  const grant = JubjubGrantee.generate(), origin = originHash('https://recovery.example'), salt = randomBytes(32);
  const id = grant.grantId(account.addressBytes, origin, 0n);
  const scope = spendScope({ withdrawUnshielded: true, color, cap: 5n, expiresAt: 0n });
  await record('issue grant', await account.issueGrant(device, id, scope, salt));
  const page = await account.findDeviceIds(duplicate, { maxCounters: 8 });
  assert.deepEqual(page.matches, [
    { deviceId: 0n, highestCounter: 3n, hasIssuedGrants: false },
    { deviceId: enrolled.deviceId, highestCounter: 2n, hasIssuedGrants: true },
  ]);
  const replacement = deviceAtId(K256Device.generate(), enrolled.deviceId);
  const proposed = await record('propose rotation', await account.proposeRotation(device, replacement));
  assert.ok(proposed.pending_rotations.member(enrolled.deviceId));
  const rotated = await record('confirm cross-arm rotation', await account.confirmRotation(replacement));
  assert.ok(rotated.pending_rotations.isEmpty());
  assert.ok(hasLiveGrantIssuer(rotated, id));
  const opening = openingOf(scope, salt, origin, 0n);
  const spent = await record('spend grant after rotation',
    await account.withdrawUnshieldedWithGrant(grant, opening, color, 1n, recipient));
  assert.equal(spent.unshielded_balances.lookup(color), 8n);
  const removed = await record('submit original removal', await account.removeDeviceByIdWithAuth(enrolled.deviceId, removal));
  assert.ok(!removed.devices.member(enrolled.deviceId) && removed.devices.member(0n));
  assert.equal(hasLiveGrantIssuer(removed, id), false);
  await refused('removed issuer', () => account.withdrawUnshieldedWithGrant(grant,
    { ...opening, spentPrev: 1n }, color, 1n, recipient), /grant issuer removed/);

  step('submit the unchanged recovery bundle, veto it and reject replay');
  assert.equal(removed.device_epoch, approval.expected_epoch);
  assert.equal(removed.recovery_revision, approval.expected_nonce);
  assert.equal(removed.view_revision, published.view_revision);
  const pending = await record('submit retained recovery', await submit(approval));
  assert.ok(pending.pending_recovery);
  assert.deepEqual(pending.pending_recovery_key_hash, recoveryKeyHash(nextRecovery));
  assert.deepEqual(pending.recovery_key_hash, published.recovery_key_hash);
  assert.equal(pending.pending_not_before, approval.now_upper + windowSeconds);
  assert.ok(pending.recovery_revision > removed.recovery_revision);
  await refused('early finalisation', () => account.recoverFinalise(), /veto window still open/);
  const vetoed = await record('veto', await account.recoverCancel(owner));
  assert.ok(!vetoed.pending_recovery && vetoed.pending_not_before === 0n);
  assert.equal(vetoed.device_epoch, published.device_epoch);
  assert.ok(vetoed.recovery_revision > pending.recovery_revision);
  assert.deepEqual(vetoed.pending_recovery_key_hash, new Uint8Array(32));
  assert.deepEqual(vetoed.recovery_key_hash, published.recovery_key_hash);
  await refused('replay after veto', () => submit(approval), /stale recovery revision/);

  step('a fresh recovery can finalise after its signed window');
  const fresh = sign(vetoed, secret, now() + 60n);
  const second = await record('submit fresh recovery', await submit(fresh));
  assert.equal(second.pending_not_before, fresh.now_upper + windowSeconds);
  await sleep(Math.max(0, Number(second.pending_not_before + 12n) * 1000 - Date.now()));
  const recovered = await record('finalise', await account.recoverFinalise());
  assert.equal(recovered.device_epoch, published.device_epoch + 1n);
  assert.ok(recovered.recovery_revision > second.recovery_revision);
  assert.deepEqual(recovered.pending_recovery_key_hash, new Uint8Array(32));
  assert.deepEqual(recovered.recovery_key_hash, recoveryKeyHash(nextRecovery));
  assert.equal(recovered.device_count, 1n);
  assert.ok(!recovered.pending_recovery && recovered.grant_issuers.isEmpty());
  assert.deepEqual(recovered.devices.lookup(0n), successor.entryAt(account.addressBytes, recovered.device_epoch, 0n));
  const final = await record('successor withdrawal', await account.withdrawUnshielded(successor, color, 1n, recipient));
  assert.equal(final.unshielded_balances.lookup(color), 7n);

  step('change the viewing key and prove owner inbox appends on all three arms');
  const laptop = await account.addDevice(successor, K256Device.generate());
  await record('enrol k256 for inbox', laptop);
  const passkey = await account.addDevice(successor, softwarePasskey().device);
  await record('enrol software passkey for inbox', passkey);
  // Synthetic descriptions exercise encryption and append only. They claim no funds.
  const sample = { color: new Uint8Array(color), nonce: new Uint8Array(randomBytes(32)), value: 1n };
  const oldEntry = sealInboxEntry(viewing.publicKey, sample);
  const oldContext = await account.callContext(laptop.device);
  const oldApproval = laptop.device.sign(k256Challenges.appendInbox(oldContext, laptop.device.pk, oldEntry),
    await account.resolveUseCounter(laptop.device));
  const freshView = generateEncKeyPair();
  const latest = await record('rotate viewing key before append', await account.rotateEncKey(successor, freshView.publicKey));
  assert.ok(latest.view_revision > oldContext.snapshot.view_revision);
  assert.equal(latest.device_nonces.lookup(laptop.deviceId), oldContext.authNonce);
  await refused('previous inbox viewing revision', () => account.appendInboxWithAuth(oldEntry, oldApproval), /invalid signature/);
  let index = latest.inbox_count;
  for (const signer of [successor, laptop.device, passkey.device]) {
    const entry = sealInboxEntry(freshView.publicKey, sample);
    const stored = await record(`append inbox with ${signer.arm}`,
      await account.appendInbox(signer, entry, freshView.publicKey));
    assert.equal(stored.inbox_count, index + 1n);
    assert.deepEqual(openInboxEntry(freshView.secretKey, stored.inbox.lookup(index)), sample);
    index++;
  }

  const finality = await waitForLedger(async () => {
    const hash = await rpc('chain_getFinalizedHead');
    const height = Number.parseInt((await rpc('chain_getHeader', [hash])).number, 16);
    return { height, hash };
  }, 'all recorded transactions finalised', head => head.height >= Math.max(...blocks.keys()));
  for (const [height, hash] of blocks) assert.equal(await blockHash(height), hash, `finalised block ${height}`);

  const source = (path: string) => readFileSync(new URL(path, import.meta.url));
  const info = JSON.parse(source('../../contracts/managed/account/compiler/contract-info.json').toString());
  writeEvidence({ testId: 'schema-10', name: 'device-recovery-localnet', verdict: 'PASS',
    description: 'Retain recovery across device activity, veto and recover, then append with each owner scheme after a viewing-key change.',
    note: 'Each receipt includes the account state at the indexed transaction block. Its hash matches the local node. Refusals are local.',
    details: { gitCommit, dirty: gitStatus === null ? null : gitStatus !== '', finality,
      account: account.address, genesisHash: await blockHash(0), verifierHashes, receipts, refusals,
      approval: { epoch: approval.expected_epoch, revision: approval.expected_nonce, view: published.view_revision,
        nowUpper: approval.now_upper, windowSeconds }, matches: page.matches,
      compiler: info['compiler-version'], compilerCommit: info['compiler-commit'], language: info['language-version'],
      runtime: info['runtime-version'], zkir, nodejs: process.version,
      finalBalance: final.unshielded_balances.lookup(color), maintenanceCommitteeSize: installed.maintenanceAuthority.committee.length,
      accountSource: digest(source('../../contracts/account.compact')), p256Source: digest(source('../../contracts/account-p256.compact')),
      testSource: digest(source('./device-recovery-localnet.ts')),
      manifest: digest(source('../../contracts/managed/account/compiler/contract-manifest.json')) } });
});
