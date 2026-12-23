// Manual localnet scenario, outside every CI lane. Tries to force a gas failure of a recovery cancel: holds the first
// attempt until secondary-wallet deposits make its declared gas fail on replay, then records what the node and the
// wallet rebuild report. A run may end without any gas failure.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ContractCall, ContractState as LedgerState, LedgerParameters, QueryContext as LedgerQuery,
  Transaction, type RunningCost } from '@midnightntwrk/ledger-v9';
import { SucceedEntirely, type FinalizedTx, type MidnightProviders, type UnboundTx } from '@midnightntwrk/midnight-js-types';
import { Cause, Runtime } from 'effect';
import { gitProvenance } from '../../scripts/git-provenance.mjs';
import { compiledAccountContract, connectAccount, deployFaucet, setupWallet } from '../node/setup.js';
import { CONFIG, userAddressBytes } from '../node/wallet.js';
import { CallApprovalConsumed, CallGuardFailed, CallRebuildExhausted, CustodyAccount,
  type RecoverCancelResult } from '../wallet/account.js';
import { readAccountLedger } from '../wallet/account-ledger.js';
import type { Ledger } from '../wallet/contract.js';
import { isNodeRefusal } from '../wallet/dust-retry.js';
import { generateEncKeyPair } from '../wallet/inbox.js';
import { recordedFailure } from '../wallet/rebuild.js';
import { deriveShare, guardianSecretFromPrf, newRecoverySecret, newSessionNonce, sealWrap, split } from '../wallet/recovery.js';
import { recoveryKey, recoveryKeyHash, recoverSubmitArgs, recoverSubmitChallenge,
  signRecoverSubmit } from '../wallet/recovery-gate.js';
import { queryContractState } from '../wallet/sdk-state.js';
import { deviceAtId, JubjubDevice } from '../wallet/signer.js';
import { evidenceDirectory, serialiseError, writeEvidence, type Verdict } from './evidence.js';
import { classify, inconclusiveSummary, SUBMIT_MARGIN_MS, type Attempt, type RebuildEvent, type Segment } from './gas-retry-verdict.js';
import { unboundedGas } from './replay.js';
import { runScenario, sleep, step, waitForLedger } from './runner.js';

const MAX_DEPOSITS = 12;
const FINALITY_TIMEOUT_MS = 120_000;
// The SDK stamps the call intent's TTL when it builds the call, so the held cancel needs a TTL that outlasts the hold.
const HOLD_TTL_SECONDS = Number(process.env.GAS_RETRY_HOLD_TTL_SECONDS ?? '600');
const windowSeconds = 3600n;
const now = () => BigInt(Math.floor(Date.now() / 1000));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const view = (l: Ledger) => ({ deviceNonce: l.device_nonces.lookup(0n), recoveryRevision: l.recovery_revision,
  pendingRecovery: l.pending_recovery, round: l.round, colours: l.unshielded_balances.size(), inboxCount: l.inbox_count });

async function nodeRpc(method: string, params: unknown[]): Promise<any> {
  const response = await fetch(CONFIG.node, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }) });
  return (await response.json()).result;
}

/** The node's finalised height once it covers `height`, or the last height seen when the wait runs out. */
async function finalisedHeightCovering(height: number): Promise<number> {
  const deadline = Date.now() + FINALITY_TIMEOUT_MS;
  for (;;) {
    const header = await nodeRpc('chain_getHeader', [await nodeRpc('chain_getFinalizedHead', [])]);
    const finalised = Number.parseInt(header.number, 16);
    if (finalised >= height || Date.now() > deadline) return finalised;
    await sleep(2_000);
  }
}

type Providers = Pick<MidnightProviders, 'walletProvider' | 'midnightProvider' | 'publicDataProvider'>;
type AnyTransaction = Transaction<any, any, any>;
interface Cancel { call: ContractCall<any>; intentSegment: number; ttl: Date }

export interface Deposit { index: number; colour: string; mintTx: string; txId?: string }

const decode = (handle: UnboundTx | FinalizedTx): AnyTransaction | undefined =>
  handle.era === 'v9' ? handle.deserialize({ v9: Transaction }) as AnyTransaction : undefined;

function cancelCall(tx: AnyTransaction | undefined): Cancel | undefined {
  const calls = [...(tx?.intents ?? [])].flatMap(([intentSegment, intent]) => intent.actions
    .filter((action): action is ContractCall<any> => action instanceof ContractCall)
    .filter(call => (typeof call.entryPoint === 'string' ? call.entryPoint
      : new TextDecoder().decode(call.entryPoint)).startsWith('recover_cancel'))
    .map(call => ({ call, intentSegment, ttl: intent.ttl })));
  assert.ok(calls.length <= 1, 'one cancel per transaction');
  return calls[0];
}

const segmentOf = (call: ContractCall<any>): Segment =>
  call.guaranteedTranscript && call.fallibleTranscript ? 'both' : call.fallibleTranscript ? 'fallible' : 'guaranteed';
const transcriptOf = (call: ContractCall<any>) => call.fallibleTranscript ?? call.guaranteedTranscript!;

/** Replays the held cancel's own transcript on `state` under the chain's runtime cost model. */
function replayCancel(call: ContractCall<any>, state: LedgerState, params: LedgerParameters, gas?: RunningCost): string | undefined {
  const transcript = transcriptOf(call);
  const query = new LedgerQuery(state.data, call.address);
  query.block = { ...query.block, ownAddress: call.address };
  try {
    query.runTranscript({ ...transcript, gas: gas ?? transcript.gas }, params.transactionCostModel.runtimeCostModel);
    return undefined;
  } catch (error) {
    return String(error);
  }
}

/** Name, code, tag and message of each error on `cause` links, unwrapping Effect fiber failures. */
function causeChain(error: unknown, messageLimit = Infinity) {
  const chain: Record<string, unknown>[] = [], seen = new Set<unknown>();
  for (let cause = error; cause != null && !seen.has(cause) && chain.length < 10;) {
    seen.add(cause);
    if (typeof cause !== 'object') {
      chain.push({ value: String(cause).slice(0, messageLimit) });
      break;
    }
    const fields = cause as Record<string, unknown>;
    chain.push({ name: fields.name ?? cause.constructor?.name ?? null, code: fields.code ?? null, tag: fields._tag ?? null,
      method: fields.method ?? null, message: typeof fields.message === 'string' ? fields.message.slice(0, messageLimit) : null });
    if (Runtime.isFiberFailure(cause)) {
      const failure = cause[Runtime.FiberFailureCauseId];
      cause = Cause.isFailType(failure) ? failure.error : undefined;
    } else {
      cause = fields.cause;
    }
  }
  return chain;
}

const customErrorOf = (chain: Record<string, unknown>[]) => chain
  .map(link => /Custom error:\s*(\d+)/.exec(String(link.message ?? link.value ?? ''))?.[1])
  .find(code => code !== undefined) ?? null;

function walletError(error: unknown) {
  if (!(error instanceof CallApprovalConsumed || error instanceof CallGuardFailed || error instanceof CallRebuildExhausted)) return undefined;
  return { name: error.name, circuitId: error.circuitId, transactionIds: error.transactionIds,
    change: error instanceof CallApprovalConsumed ? error.change : undefined,
    attempts: error instanceof CallRebuildExhausted ? error.attempts : undefined,
    guardError: error instanceof CallGuardFailed ? { ...serialiseError(error.guardError), causes: causeChain(error.guardError) } : undefined };
}

async function scenario(): Promise<void> {
  const secondarySeed = process.env.WALLET_SEED_SECONDARY;
  if (!process.env.WALLET_SEED || !secondarySeed) throw new Error('WALLET_SEED and WALLET_SEED_SECONDARY env vars required');
  if (!process.env.EVIDENCE_DIR) throw new Error('EVIDENCE_DIR env var required: a directory outside contract/ for the receipt');
  const contractRoot = fileURLToPath(new URL('../../', import.meta.url));
  const relative = path.relative(contractRoot, evidenceDirectory());
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) throw new Error('EVIDENCE_DIR must be outside contract/');
  if (!Number.isSafeInteger(HOLD_TTL_SECONDS) || HOLD_TTL_SECONDS * 1000 <= SUBMIT_MARGIN_MS) {
    throw new Error(`GAS_RETRY_HOLD_TTL_SECONDS must be a whole number above ${SUBMIT_MARGIN_MS / 1000}`);
  }
  assert.equal(CONFIG.networkId, 'undeployed');
  const { gitCommit, gitStatus } = gitProvenance(contractRoot);
  const ctx = await setupWallet();
  const other = await setupWallet(secondarySeed);

  const attempts: Attempt[] = [], deposits: Deposit[] = [], rebuildEvents: RebuildEvent[] = [];
  const rebuildReads: Promise<unknown>[] = [];
  const prediction: Record<string, unknown> & { segment?: Segment } = { replays: [] as unknown[] };
  const details: Record<string, unknown> = { gitCommit, dirty: gitStatus === null ? null : gitStatus !== '',
    holdTtlSeconds: HOLD_TTL_SECONDS, attempts, deposits, prediction, rebuildEvents };
  let verdict: Verdict = 'FAIL', errorCode: string | undefined, summary: string | undefined;
  const inconclusive = (message: string) => {
    errorCode = 'inconclusive';
    summary = inconclusiveSummary(message);
    return new Error(`inconclusive: ${message}`);
  };
  // The runner reports PASS on any normal return, so a PARTIAL verdict ends the scenario with this error.
  let partial: Error | undefined;
  const notPassed = () => (partial = new Error(`${verdict} ${errorCode}: ${summary}`));
  let hold: ((cancel: Cancel) => Promise<void>) | undefined, heldCommitment: string | undefined, holdError: unknown;
  const config: { ttlSeconds: number } = ctx.providers.config;
  const baseTtlSeconds = config.ttlSeconds;
  const restoreTtl = () => { config.ttlSeconds = baseTtlSeconds; };

  // Installed before deploy so the SDK holds the wrapped seams. Each wrapper returns or rethrows the original.
  const providers: Providers = ctx.providers;
  const balance = providers.walletProvider.balanceTx.bind(providers.walletProvider);
  providers.walletProvider.balanceTx = async (handle, ttl) => {
    const cancel = hold && cancelCall(decode(handle));
    if (!cancel || !hold) return balance(handle, ttl);
    const held = hold;
    hold = undefined;
    heldCommitment = cancel.call.communicationCommitment;
    Object.assign(prediction, { heldIdentifiers: decode(handle)!.identifiers(), heldIntentTtl: cancel.ttl.toISOString() });
    try {
      // Held before balancing: the balanced transaction's own TTL would expire while the deposits land.
      await held(cancel);
    } catch (error) {
      holdError = error;
      throw error;
    } finally {
      restoreTtl();
    }
    // `ttl` was computed before the hold.
    return balance(handle, new Date(Date.now() + baseTtlSeconds * 1000));
  };
  const submit = providers.midnightProvider.submitTx.bind(providers.midnightProvider);
  providers.midnightProvider.submitTx = async handle => {
    const tx = decode(handle), cancel = cancelCall(tx);
    if (!tx || !cancel) return submit(handle);
    const submittedAt = Date.now();
    const attempt: Attempt = { identifiers: tx.identifiers(), hash: tx.transactionHash(),
      held: cancel.call.communicationCommitment === heldCommitment, intentSegment: cancel.intentSegment,
      segment: segmentOf(cancel.call), declaredGas: transcriptOf(cancel.call).gas,
      intentTtl: cancel.ttl.toISOString(), submittedAt: new Date(submittedAt).toISOString(),
      ttlMarginMs: cancel.ttl.getTime() - submittedAt };
    attempts.push(attempt);
    try {
      attempt.submitted = await submit(handle);
      return attempt.submitted;
    } catch (error) {
      // The raw node-client chain; the SDK sanitizes it after this seam.
      attempt.refusal = { nodeRefusal: isNodeRefusal(error), customError: customErrorOf(causeChain(error)),
        causes: causeChain(error, 300) };
      throw error;
    }
  };
  const pdp = providers.publicDataProvider;
  const watch = pdp.watchForTxData.bind(pdp);
  pdp.watchForTxData = async (txId, options) => {
    const data = await watch(txId, options);
    const attempt = attempts.find(a => a.submitted === txId);
    if (attempt) attempt.finalized = { txId: data.txId, status: data.status, segments: [...(data.segmentStatusMap ?? [])],
      blockHeight: data.blockHeight, blockHash: data.blockHash, fees: data.fees };
    return data;
  };

  try {
    step('deploy, fund one colour, publish a recovery session and submit a recovery');
    const owner = deviceAtId(JubjubDevice.generate(), 0n), successor = deviceAtId(JubjubDevice.generate(), 0n);
    const birth = newRecoverySecret(), nextRecovery = recoveryKey(newRecoverySecret().field).pk, encKeys = generateEncKeyPair();
    const account = await CustodyAccount.deploy(ctx.providers, compiledAccountContract(), owner, encKeys, {
      recovery: { recoveryPk: recoveryKey(birth.field).pk, wrap: new Uint8Array(64), vetoWindowSeconds: windowSeconds },
    });
    details.account = account.address;
    const initial = await account.ledgerState();
    assert.equal(initial.spec_version, 10n);
    assert.deepEqual(initial.recovery_key_hash, recoveryKeyHash(recoveryKey(birth.field).pk));
    const faucet = await deployFaucet(ctx.walletCtx);
    const domain = randomBytes(32), color = await faucet.unshieldedColor(domain);
    await faucet.mintUnshielded(domain, 10n, userAddressBytes(ctx.walletCtx));
    await sleep(15_000);
    await account.depositUnshielded(color, 10n);
    const funded = await waitForLedger(() => account.ledgerState(), 'funded', l => l.unshielded_balances.member(color));

    const session = newSessionNonce(), recovery = newRecoverySecret();
    const shares = [1, 2, 3].map(index => ({ index, sigma: deriveShare(session, account.addressBytes,
      guardianSecretFromPrf(randomBytes(32))) }));
    await account.publishRecoverySession(owner, {
      recoveryPk: recoveryKey(recovery.field).pk, sessionNonce: session, phi: split(recovery.field, shares, 1),
      wrap: sealWrap(recovery.bytes, account.addressBytes, encKeys.secretKey),
    });
    const published = await waitForLedger(() => account.ledgerState(), 'session published',
      l => l.recovery_revision > funded.recovery_revision);
    assert.deepEqual(published.recovery_key_hash, recoveryKeyHash(recoveryKey(recovery.field).pk));
    const nowUpper = now() + 900n, signer = recoveryKey(recovery.field);
    const signing = { contractAddress: account.addressBytes, authNonce: published.recovery_revision, snapshot: published };
    const approval = signRecoverSubmit(signer, successor,
      recoverSubmitChallenge(signing, signer.pk, successor.pk, nextRecovery, published.device_epoch + 1n, nowUpper),
      { successorRecoveryPk: nextRecovery, expectedEpoch: published.device_epoch, expectedNonce: published.recovery_revision, nowUpper });
    await account.callTx.recover_submit(...recoverSubmitArgs(approval));
    const pending = await waitForLedger(() => account.ledgerState(), 'recovery pending', l => l.pending_recovery);
    assert.deepEqual(pending.pending_recovery_key_hash, recoveryKeyHash(nextRecovery));
    const nonceBefore = pending.device_nonces.lookup(0n);
    details.before = view(pending);

    step(`mint ${MAX_DEPOSITS} new colours to the secondary wallet`);
    const secondaryAddress = userAddressBytes(other.walletCtx), colours: Uint8Array[] = [];
    for (let i = 1; i <= MAX_DEPOSITS; i++) {
      const mintDomain = randomBytes(32);
      colours.push(await faucet.unshieldedColor(mintDomain));
      deposits.push({ index: i, colour: hex(colours[i - 1]), mintTx: await faucet.mintUnshielded(mintDomain, 1n, secondaryAddress) });
    }
    await sleep(15_000);
    const depositor = await connectAccount(other, account.address);

    const read = async () => {
      const found = await pdp.queryContractState(account.address);
      assert.ok(found, 'account state with ledger parameters');
      assert.equal(found.contractState.era, 'v9');
      assert.equal(found.ledgerParameters.era, 'v9');
      return { state: found.contractState.deserialize({ v9: LedgerState }),
        params: found.ledgerParameters.deserialize({ v9: LedgerParameters }) };
    };
    hold = async ({ call, intentSegment, ttl }) => {
      const base = await read();
      Object.assign(prediction, { segment: segmentOf(call), intentSegment, declaredGas: transcriptOf(call).gas, ledgerParameters: 'chain',
        parametersMatchInitial: hex(base.params.serialize()) === hex(LedgerParameters.initialParameters().serialize()) });
      if (segmentOf(call) === 'both') throw inconclusive('the held cancel spans both segments');
      const baseline = replayCancel(call, base.state, base.params);
      if (baseline) throw inconclusive(`the held cancel does not replay on its build state: ${baseline}`);
      for (const [index, colour] of colours.entries()) {
        if (ttl.getTime() - Date.now() < SUBMIT_MARGIN_MS) {
          throw inconclusive(`${index} deposits did not push the held cancel over its declared gas before its TTL ran short`);
        }
        const { txId } = await depositor.depositUnshielded(colour, 1n);
        deposits[index].txId = txId;
        await waitForLedger(() => account.ledgerState(), `deposit ${index + 1} indexed`, l => l.unshielded_balances.member(colour));
        const { state, params } = await read();
        const declared = replayCancel(call, state, params);
        const unbounded = declared && replayCancel(call, state, params, unboundedGas());
        (prediction.replays as unknown[]).push({ deposit: index + 1, declared: declared ?? 'landed',
          unbounded: declared ? unbounded ?? 'landed' : null });
        if (!declared) continue;
        if (unbounded) throw inconclusive(`deposit ${index + 1} broke a pinned read of the held cancel: ${unbounded}`);
        prediction.forcingDeposits = index + 1;
        console.log(`  predicted: deposit ${index + 1} pushes the held cancel over its declared gas`);
        return;
      }
      throw inconclusive(`${MAX_DEPOSITS} deposits did not push the held cancel over its declared gas`);
    };

    step('veto through the wallet while secondary deposits land under the held first attempt');
    let result: RecoverCancelResult | undefined, failure: unknown;
    config.ttlSeconds = HOLD_TTL_SECONDS;
    try {
      result = await account.recoverCancel(owner, { onRebuild: event => {
        // The last submission before the first rebuild is the one the wallet read as recorded failed.
        rebuildEvents.push({ ...event, failedAttempt: attempts.length - 1 });
        rebuildReads.push(account.ledgerState().then(view, error => ({ error: String(error) })));
      } });
    } catch (error) {
      failure = error;
      details.walletError = walletError(error);
      details.walletFailure = { recorded: recordedFailure(error) ?? null, causes: causeChain(error) };
    } finally {
      restoreTtl();
    }
    details.rebuilds = result?.rebuilds ?? null;
    if (hold) {
      const unheld = inconclusive('no cancel transaction was recognised at the balanceTx seam');
      unheld.cause = failure;
      throw unheld;
    }
    if (holdError) {
      // A DUST retry after a failed hold can land a fresh cancel, so any hold failure ends the run.
      const stopped = errorCode ? new Error(summary) : inconclusive(`the hold failed: ${(holdError as Error)?.message ?? String(holdError)}`);
      stopped.cause = holdError;
      throw stopped;
    }
    const failedIndex = rebuildEvents[0]?.failedAttempt;
    const failedRecord = failedIndex === undefined ? undefined : attempts[failedIndex]?.finalized;
    const recorded = failedRecord && failedRecord.status !== SucceedEntirely ? failedRecord : undefined;
    const afterFailedAttempt: Record<string, unknown> = { attempt: failedIndex ?? null, atRebuild: await Promise.all(rebuildReads) };
    details.afterFailedAttempt = afterFailedAttempt;
    let atBlock: ReturnType<typeof view> | null | undefined;
    if (recorded) {
      const state = await queryContractState(pdp, account.address, { type: 'blockHash', blockHash: recorded.blockHash });
      atBlock = afterFailedAttempt.atBlock = state ? view(readAccountLedger(state.data)) : null;
    }
    // The receipt of the transaction the wallet returned, the account at its block, and finality of both receipts.
    const landed = result && attempts.find(a => a.finalized?.txId === result.txId)?.finalized;
    let atLandedBlock: ReturnType<typeof view> | null | undefined, finalisedHeight: number | null = null;
    if (landed) {
      const state = await queryContractState(pdp, account.address, { type: 'blockHash', blockHash: landed.blockHash });
      atLandedBlock = state ? view(readAccountLedger(state.data)) : null;
      finalisedHeight = await finalisedHeightCovering(Math.max(landed.blockHeight, recorded?.blockHeight ?? 0))
        .catch(error => { details.finalityError = String(error); return null; });
    }
    details.landed = { resultTxId: result?.txId ?? null, receipt: landed ?? null, atBlock: atLandedBlock ?? null, finalisedHeight };

    const typed = (details.walletError as { name: string } | undefined)?.name;
    const outcome = classify({ predicted: prediction.segment, attempts, rebuildEvents, rebuilds: result?.rebuilds,
      failure: failure === undefined ? undefined
        : { name: (failure as Error)?.name ?? 'an error', typed, recorded: recordedFailure(failure) !== undefined },
      nonceBefore, nonceAtFailedBlock: atBlock?.deviceNonce, resultTxId: result?.txId,
      atLandedBlock: atLandedBlock && atLandedBlock.deviceNonce !== undefined
        ? { deviceNonce: atLandedBlock.deviceNonce, pendingRecovery: atLandedBlock.pendingRecovery } : null,
      finalisedHeight });
    if (outcome.firstFailure) details.firstFailure = outcome.firstFailure;
    if (outcome.landing) details.landing = outcome.landing;
    if (outcome.verdict === 'FAIL') {
      errorCode = outcome.errorCode;
      summary = outcome.summary;
      if (failure && outcome.errorCode !== 'inconclusive') throw failure;
      if (!failure) {
        const final = await waitForLedger(() => account.ledgerState(), 'cancel indexed', l => !l.pending_recovery);
        details.after = view(final);
      }
      throw new Error(summary);
    }
    if (failure) {
      const after = await account.ledgerState();
      details.after = view(after);
      assert.ok(after.pending_recovery, 'recovery still pending after the refusal');
      assert.equal(after.device_nonces.lookup(0n), nonceBefore, 'device nonce unchanged after the refusal');
    } else {
      const final = await waitForLedger(() => account.ledgerState(), 'cancel indexed', l => !l.pending_recovery);
      details.after = view(final);
      assert.equal(final.device_nonces.lookup(0n), nonceBefore + 1n, 'device nonce moved once');
      assert.equal(final.recovery_revision, pending.recovery_revision + 1n);
    }
    verdict = outcome.verdict;
    errorCode = outcome.errorCode;
    summary = outcome.summary;
    if (verdict !== 'PASS') throw notPassed();
  } catch (error) {
    if (error !== partial) {
      details.error = serialiseError(error);
      details.errorCauses = causeChain(error);
    }
    summary ??= `Failed before a verdict: ${(error as Error)?.message ?? String(error)}`;
    throw error;
  } finally {
    if (details.account) writeEvidence({ testId: 'gas-retry-localnet', name: 'gas-retry-localnet', fileName: 'gas-retry-localnet.json',
      verdict, errorCode,
      description: 'Try to force a gas failure of a pending recovery cancel with secondary-wallet deposits, then record how the wallet rebuild ends.',
      note: `${summary} Fees and segment results are as the indexer reports them through watchForTxData. The prediction replays the held transcript on indexed state.`,
      details: { ...details, testSource: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex') } });
  }
}

// Imported, the module runs nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runScenario('gas-retry-localnet', scenario);
}
