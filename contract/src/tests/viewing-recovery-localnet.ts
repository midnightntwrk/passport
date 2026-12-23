/** Three independent localnet processes exercise current viewing restoration.
 * Public development funding and software/paper guardian fixtures only. */
import { queryContractState } from '../wallet/sdk-state.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { MidnightProvider } from '@midnightntwrk/midnight-js-types';
import { setupWallet, compiledAccountContract, deployFaucet } from '../node/setup.js';
import { CONFIG } from '../node/wallet.js';
import { createFileViewingKeyStore } from '../node/viewing-key-store.js';
import { createFileChangeJournalStore } from '../node/change-journal-store.js';
import { CustodyAccount, type DurableChangesOptions } from '../wallet/account.js';
import { allCircuits } from '../wallet/wave-deploy.js';
import { createSdkChangeAdapter } from '../wallet/sdk-change-adapter.js';
import { createSdkChainRecoveryAdapter } from '../wallet/sdk-chain-recovery.js';
import { deviceAtId, JubjubDevice } from '../wallet/signer.js';
import { generateEncKeyPair, sealInboxEntry } from '../wallet/inbox.js';
import { coinId, emptyCoinStore } from '../wallet/witnesses.js';
import { fieldToBytes, newRecoverySecret } from '../wallet/recovery.js';
import { recoveryKey, recoveryKeyHash } from '../wallet/recovery-gate.js';
import { recoverySession } from './recovery-fixtures.js';
import { viewingSnapshot, reconstructRecoverySecret, ViewingRecoveryError, type GuardianRecoveryInput } from '../wallet/viewing-recovery.js';
import { mintToUser, userCoinPublicKey } from './flow.js';
import { confirmTransaction } from './instrumentation.js';
import { trackWithdrawal, type ViewingStage } from './localnet-stages.js';

const phase = process.argv[2];
const directory = resolve(process.argv[3] ?? '.viewing-recovery-localnet');
const recoveryPath = resolve(directory, 'guardian-recovery-profile.json');
const successorPath = resolve(directory, 'successor-profile.json');
const expectationsPath = resolve(directory, 'private-expectations.json');
const receiptPath = resolve(directory, 'receipt.json');
const publicSeed = '0'.repeat(63) + '1';
const json = (value: unknown) => JSON.stringify(value, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2);
let receipt: any = { scenario: 'viewing-recovery-localnet', steps: [], transactions: [], sources: {} };
// Only the stage and cumulative receipt count are exported on failure.
let stage: ViewingStage = 'setup';
const finaliseStage = (next: ViewingStage<'finalise-spend'>) => { stage = next; };
const save = (path: string, value: unknown) => writeFile(path, json(value), { mode: 0o600 });

async function rpc(method: string, params: unknown[] = []) {
  const response = await fetch(CONFIG.node, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
  assert.ok(response.ok);
  const body: any = await response.json(); assert.equal(body.error, undefined);
  return body.result;
}
function quorum(profile: any): GuardianRecoveryInput {
  return { n: profile.n, t: profile.t, shares: profile.shares.map((share: any) => ({ index: share.index, sigma: BigInt(share.sigma) })) };
}
function recoveryAdapter(networkId: string, providers: any) {
  return createSdkChainRecoveryAdapter({ networkId, nodeUrl: CONFIG.node, indexerUrl: CONFIG.indexer,
    indexerWsUrl: CONFIG.indexerWS, proofServerUrl: CONFIG.proofServer, zkConfigProvider: providers.zkConfigProvider });
}
async function durableOptions(networkId: string, key: Uint8Array): Promise<DurableChangesOptions> {
  const journalStore = await createFileChangeJournalStore({ directory: resolve(directory, 'successor-journal'), encryptionKey: key });
  return { networkId, journalStore, adapter: context => trackWithdrawal(createSdkChangeAdapter({ ...context,
    indexerUrl: CONFIG.indexer, proofServerUrl: CONFIG.proofServer }), finaliseStage) };
}
async function record(txId: string) {
  const confirmed = await confirmTransaction(txId, true);
  const response = await fetch(CONFIG.indexer, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: `query ($offset: TransactionOffset!) {
      transactions(offset: $offset) {
        hash block { height hash }
        ... on RegularTransaction { identifiers transactionResult { status } }
      }
    }`, variables: { offset: { identifier: txId } } }), signal: AbortSignal.timeout(15_000),
  });
  assert.ok(response.ok);
  const result: any = await response.json(); assert.equal(result.errors, undefined);
  const strip = (value: string) => value.replace(/^0x/, '').toLowerCase();
  const row = result.data?.transactions?.find((candidate: any) =>
    candidate.identifiers?.some((id: string) => strip(id) === strip(txId)));
  assert.ok(row, 'receipt query must return the exact requested transaction identifier');
  assert.equal(row.transactionResult.status, 'SUCCESS');
  assert.ok(confirmed.raw && typeof confirmed.raw === 'object' && 'hash' in confirmed.raw);
  assert.ok('nodeBlockHash' in confirmed && typeof confirmed.nodeBlockHash === 'string');
  assert.equal(row.hash, confirmed.raw.hash);
  assert.equal(row.block.height, confirmed.blockHeight);
  assert.equal(strip(row.block.hash), strip(confirmed.nodeBlockHash));
  receipt.transactions.push({ ...confirmed, identifiers: row.identifiers });
}
function trackSubmissions(providers: { midnightProvider: MidnightProvider }) {
  const submissions: Buffer[] = [];
  const original = providers.midnightProvider.submitTx.bind(providers.midnightProvider);
  providers.midnightProvider.submitTx = async tx => {
    submissions.push(Buffer.from(tx.serialize()));
    return original(tx);
  };
  return submissions;
}
const isCode = (code: string) => (error: unknown) => error instanceof ViewingRecoveryError && error.code === code;

async function main() {
  assert.ok(['provision', 'restore', 'finalise-spend'].includes(phase), 'unknown phase');
  assert.equal(CONFIG.networkId, 'undeployed', 'public development network only');
  assert.equal(process.env.WALLET_SEED ?? publicSeed, publicSeed, 'public development funding only');
  for (const endpoint of [CONFIG.node, CONFIG.indexer, CONFIG.indexerWS, CONFIG.proofServer]) {
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname), 'loopback services only');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (phase !== 'provision') receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  receipt.sources[phase] = Object.fromEntries(await Promise.all([
    'src/tests/viewing-recovery-localnet.ts', 'src/wallet/account.ts', 'src/wallet/viewing-recovery.ts',
    'src/node/viewing-key-store.ts', 'src/wallet/chain-recovery.ts', 'src/wallet/sdk-chain-recovery.ts',
  ].map(async path => [path, createHash('sha256').update(await readFile(path)).digest('hex')])));

  if (phase === 'provision') {
    const provisionStage = (next: ViewingStage<'provision'>) => { stage = next; };
    const networkId = String(await rpc('chain_getBlockHash', [0])).replace(/^0x/, '').toLowerCase();
    const ctx = await setupWallet(publicSeed), device = deviceAtId(new JubjubDevice(7n), 0n);
    const enc1 = generateEncKeyPair(), birth = newRecoverySecret();
    provisionStage('deploy-account');
    const account = await CustodyAccount.deploy(ctx.providers, compiledAccountContract(), device, enc1,
      { recovery: { recoveryPk: recoveryKey(birth.bytes).pk, wrap: new Uint8Array(64), vetoWindowSeconds: 10n } });
    birth.bytes.fill(0);
    provisionStage('publish-initial-session');
    const ownerStore = await createFileViewingKeyStore({ directory: resolve(directory, 'owner-vault'), encryptionKey: randomBytes(32) });
    await account.persistViewingKey(enc1.secretKey, { networkId, store: ownerStore });
    const first = recoverySession(account.addressBytes);
    const initial = await account.publishViewingRecoverySession(device, first); await record(initial.txId);
    assert.equal(initial.viewingRecovery.wrap, 'verified-current');
    provisionStage('rotate-viewing-key');
    const enc2 = generateEncKeyPair();
    const rotated = await account.rotateEncKey(device, enc2.publicKey); await record(rotated.txId);
    provisionStage('verify-stale-wrap');
    const stale = await account.viewingRecoveryStatus();
    assert.equal(stale.localKey, 'stale'); assert.equal(stale.wrap, 'known-stale');
    await assert.rejects(account.restoreViewingKey(first.recoverySecret, { networkId, store: ownerStore }), isCode('stale-wrap'));
    first.recoverySecret.fill(0); enc1.secretKey.fill(0);
    await account.persistViewingKey(enc2.secretKey, { networkId, store: ownerStore });
    assert.equal((await account.viewingRecoveryStatus()).wrap, 'known-stale');
    provisionStage('publish-refreshed-session');
    const refreshed = recoverySession(account.addressBytes);
    await assert.rejects(account.publishViewingRecoverySession(device,
      { ...refreshed, shares: refreshed.shares.slice(0, 2) }), isCode('guardians-unavailable'));
    const published = await account.publishViewingRecoverySession(device, refreshed); await record(published.txId);
    assert.equal(published.viewingRecovery.wrap, 'verified-current');

    provisionStage('deploy-faucet');
    const faucet = await deployFaucet(ctx.walletCtx);
    const qualification = createSdkChangeAdapter({ providers: ctx.providers, compiledContract: compiledAccountContract(),
      address: account.address, privateStateId: account.privateStateId, indexerUrl: CONFIG.indexer, proofServerUrl: CONFIG.proofServer });
    const ids: string[] = [];
    for (const value of [600n, 200n]) {
      provisionStage('mint-coin');
      const coin = await mintToUser(ctx, faucet, '0'.repeat(62) + '62', value);
      provisionStage('deposit-coin');
      const deposit = await account.depositShielded(coin, sealInboxEntry(enc2.publicKey, coin));
      provisionStage('qualify-deposit');
      const qualified = await qualification.qualify(coin, [deposit.txId]);
      await account.putCoin({ ...qualified, mtIndex: qualified.mt_index });
      provisionStage('confirm-deposit');
      ids.push(coinId(coin)); await record(deposit.txId);
    }
    provisionStage('verify-deployment');
    const anchor = receipt.transactions.at(-1);
    const state = await queryContractState(ctx.providers.publicDataProvider, account.address,
      { type: 'blockHash', blockHash: anchor.raw.block.hash });
    assert.ok(state, 'deployed account state must exist at the confirmed anchor');
    const verifiers = [];
    for (const circuit of allCircuits().sort()) {
      const generated = await readFile(resolve('contracts/managed/account/keys', `${circuit}.verifier`));
      const installed = state.operation(circuit)?.verifierKey;
      assert.ok(installed, `missing installed verifier: ${circuit}`);
      assert.deepEqual(Buffer.from(installed), generated, `installed verifier differs: ${circuit}`);
      verifiers.push({ circuit, bytes: generated.length,
        sha256: createHash('sha256').update(generated).digest('hex'), identical: true });
    }
    receipt.deployment = { address: account.address, networkId, genesisHash: networkId,
      anchor: { height: anchor.blockHeight, hash: anchor.raw.block.hash }, verifiers };
    provisionStage('save-profiles');
    const vaultKeyHex = randomBytes(32).toString('hex');
    await save(recoveryPath, { address: account.address, networkId, vaultKeyHex, n: refreshed.n, t: refreshed.t,
      shares: [refreshed.shares[0], refreshed.shares[2]] });
    await save(successorPath, { address: account.address, networkId, vaultKeyHex, journalKeyHex: randomBytes(32).toString('hex'), successorScalar: '11' });
    await save(expectationsPath, { originalId: ids[0], siblingId: ids[1], encPublicKeyHex: Buffer.from(enc2.publicKey).toString('hex') });
    refreshed.recoverySecret.fill(0); enc2.secretKey.fill(0);
    receipt.steps.push({ phase, result: 'PASS', staleWrapDetected: true, staleRestorationRefused: true,
      unavailableFullRosterRefused: true, freshSessionPublished: true, guardianProfile: 'indexed paper shares, n=3, t+1=2',
      deposits: 2, expectedValue: '800', originalViewingSecretsAbsentFromRecoveryProfiles: true });
  } else if (phase === 'restore') {
    const restoreStage = (next: ViewingStage<'restore'>) => { stage = next; };
    restoreStage('load-guardian-profile');
    const profile = JSON.parse(await readFile(recoveryPath, 'utf8'));
    const nextProfile = JSON.parse(await readFile(successorPath, 'utf8'));
    const ctx = await setupWallet(publicSeed), submissions = trackSubmissions(ctx.providers);
    const account = await CustodyAccount.connect(ctx.providers, compiledAccountContract(), profile.address, emptyCoinStore(),
      { privateStateId: `recover-${randomUUID()}` });
    const store = await createFileViewingKeyStore({ directory: resolve(directory, 'recovered-vault'), encryptionKey: Buffer.from(profile.vaultKeyHex, 'hex') });
    assert.equal((await account.coinStore()).encSecretKeyHex, null);
    assert.equal(Object.keys((await account.coinStore()).coins).length, 0);
    assert.equal(await store.get({ networkId: profile.networkId, address: profile.address }), null);
    const input = quorum(profile);
    restoreStage('restore-viewing-key');
    await assert.rejects(account.restoreViewingKeyFromGuardians({ ...input, shares: input.shares.slice(0, 1) },
      { networkId: profile.networkId, store }), isCode('guardians-unavailable'));
    const restored = await account.restoreViewingKeyFromGuardians(input, { networkId: profile.networkId, store });
    assert.equal(restored.persisted, true); assert.equal(restored.localKey, 'current'); assert.equal(restored.wrap, 'verified-current');
    restoreStage('reconstruct-holdings');
    const holdings = await account.recoverHoldings(recoveryAdapter(profile.networkId, ctx.providers),
      { networkId: profile.networkId, maxEntries: 4096, maxCoinIndices: 4096, apply: true });
    assert.equal(holdings.coverage.complete, true); assert.equal(holdings.verifiedSubtotal[0].value, 800n);
    assert.equal(holdings.holdings.filter(holding => holding.status === 'live').length, 2);
    assert.equal(submissions.length, 0, 'restoration and reconstruction submit nothing');
    restoreStage('reconstruct-recovery-secret');
    const snapshot = viewingSnapshot(account.address, await account.ledgerState());
    const secret = reconstructRecoverySecret(snapshot, input), reserved = newRecoverySecret();
    try {
      const current = recoveryKey(secret).pk, next = recoveryKey(reserved.bytes).pk;
      restoreStage('recover-submit');
      const submitted = await account.recoverSubmit(secret, new JubjubDevice(BigInt(nextProfile.successorScalar)),
        next, BigInt(Math.floor(Date.now() / 1000) + 60));
      restoreStage('confirm-recovery');
      await record(submitted.txId);
      restoreStage('verify-recovery');
      assert.equal(submissions.length, 1);
      const [publicTx] = submissions;
      // Examine the finalized transaction passed to the node. Private proof inputs include both openings.
      assert.ok(publicTx.includes(Buffer.from(recoveryKeyHash(next))), 'pending commitment in public transaction');
      for (const { x, y } of [current, next]) {
        assert.ok(!publicTx.includes(Buffer.from(fieldToBytes(x))), 'private recovery x in public transaction');
        assert.ok(!publicTx.includes(Buffer.from(fieldToBytes(y))), 'private recovery y in public transaction');
      }
    } finally { secret.fill(0); reserved.bytes.fill(0); }
    assert.equal((await account.viewingRecoveryStatus()).pendingRecovery, true);
    receipt.steps.push({ phase, result: 'PASS', noOriginalInventoryOrViewingSecret: true, insufficientQuorumRefused: true,
      restoredFromGuardianQuorum: true, persistedBeforeSubmission: true, viewingOnlySubmissions: 0, verifiedValue: '800',
      recoveryPending: true, publicCommitmentFound: true, recoveryCoordinatesAbsent: true });
  } else {
    // This process never reads the guardian profile or the consumed recovery
    // secret. It starts with empty private state and loads only the durable key.
    finaliseStage('load-successor');
    const profile = JSON.parse(await readFile(successorPath, 'utf8'));
    const ctx = await setupWallet(publicSeed), successor = deviceAtId(new JubjubDevice(BigInt(profile.successorScalar)), 0n);
    const account = await CustodyAccount.connect(ctx.providers, compiledAccountContract(), profile.address, emptyCoinStore(),
      { privateStateId: `successor-${randomUUID()}`, durableChanges: await durableOptions(profile.networkId, Buffer.from(profile.journalKeyHex, 'hex')) });
    assert.equal((await account.coinStore()).encSecretKeyHex, null);
    const store = await createFileViewingKeyStore({ directory: resolve(directory, 'recovered-vault'), encryptionKey: Buffer.from(profile.vaultKeyHex, 'hex') });
    const loaded = await account.loadViewingKey({ networkId: profile.networkId, store });
    assert.equal(loaded.localKey, 'current'); assert.equal(loaded.persisted, true); assert.equal(loaded.pendingRecovery, true);
    finaliseStage('wait-veto-window');
    const pending = await account.ledgerState();
    const deadline = Number(pending.pending_not_before) * 1000 + 12_000;
    while (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, Math.min(deadline - Date.now(), 10_000)));
    finaliseStage('recover-finalise');
    const finalised = await account.recoverFinalise();
    finaliseStage('confirm-finalise');
    await record(finalised.txId);
    finaliseStage('verify-finalise');
    const status = await account.viewingRecoveryStatus();
    assert.equal(status.localKey, 'current'); assert.equal(status.pendingRecovery, false); assert.equal(status.wrap, 'absent');
    finaliseStage('reconstruct-holdings');
    const holdings = await account.recoverHoldings(recoveryAdapter(profile.networkId, ctx.providers),
      { networkId: profile.networkId, maxEntries: 4096, maxCoinIndices: 4096, apply: true });
    assert.equal(holdings.verifiedSubtotal[0].value, 800n);
    const input = holdings.holdings.find(holding => holding.status === 'live' && holding.coin.value === 600n)!;
    assert.ok(input);
    finaliseStage('withdraw-recovered-coin');
    const spent = await account.withdrawShielded(successor, await userCoinPublicKey(ctx), input.coin.color, 100n, input.id);
    finaliseStage('verify-withdrawal');
    assert.equal(spent.change?.value, 500n);
    assert.ok(spent.capture);
    finaliseStage(spent.capture.recovery.backfill ? 'verify-change-backfill' : 'prepare-change-backfill');
    assert.equal(spent.capture?.stage, 'complete');
    assert.ok(spent.capture.recovery.backfill?.transactionIds[0]);
    finaliseStage('confirm-withdrawal');
    await record(spent.txId);
    finaliseStage('confirm-change-backfill');
    await record(spent.capture.recovery.backfill.transactionIds[0]);
    finaliseStage('verify-after-spend');
    const after = await account.recoverHoldings(recoveryAdapter(profile.networkId, ctx.providers),
      { networkId: profile.networkId, maxEntries: 4096, maxCoinIndices: 4096, apply: true });
    assert.equal(after.verifiedSubtotal[0].value, 700n);
    const expectations = JSON.parse(await readFile(expectationsPath, 'utf8'));
    assert.equal(after.holdings.find(holding => holding.id === expectations.originalId)?.status, 'spent');
    assert.equal(after.holdings.find(holding => holding.id === expectations.siblingId)?.status, 'live');
    finaliseStage('publish-successor-session');
    const fresh = recoverySession(account.addressBytes);
    const published = await account.publishViewingRecoverySession(successor, fresh);
    finaliseStage('confirm-successor-session');
    await record(published.txId);
    finaliseStage('verify-publication');
    assert.equal(published.viewingRecovery.wrap, 'verified-current'); fresh.recoverySecret.fill(0);
    receipt.steps.push({ phase, result: 'PASS', keyReloadedWithoutGuardianMaterial: true,
      emptyPrivateStoreReconstructed: true, finalisationPreservedCurrentViewing: true, consumedBackupReportedAbsent: true,
      successorSpentRecoveredCoin: true, durableChangeBackfilled: true, sameColourSiblingPreserved: true,
      verifiedValue: '700', freshSuccessorSessionPublished: true });
  }
  receipt.status = phase === 'finalise-spend' ? 'PASS' : 'IN_PROGRESS';
  delete receipt.failedPhase;
  delete receipt.failedStage;
  receipt.lastUpdated = new Date().toISOString();
  await save(receiptPath, receipt);
  console.log(`viewing-recovery-localnet ${phase}: PASS`);
}

try { await main(); process.exit(0); }
catch (error) {
  console.error(error); receipt.status = 'FAIL'; receipt.failedPhase = phase;
  receipt.failedStage = stage;
  await save(receiptPath, receipt).catch(() => undefined);
  process.exit(1);
}
