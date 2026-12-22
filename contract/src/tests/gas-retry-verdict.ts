// The verdict of the localnet gas-retry scenario: a settled recovery cancel to PASS, PARTIAL or FAIL. No localnet
// imports, so regression tests import it without side effects.
import type { RunningCost } from '@midnightntwrk/ledger-v9';
import { FailFallible, SegmentFail, SucceedEntirely, type FinalizedTxRecord,
  type SegmentStatus } from '@midnightntwrk/midnight-js-types';
import type { Verdict } from './evidence.js';

// Time left on the held intent's TTL below which a deposit is not started and a refusal is not read as evidence.
export const SUBMIT_MARGIN_MS = 90_000;

export type Segment = 'guaranteed' | 'fallible' | 'both';
export type Finalized = Pick<FinalizedTxRecord, 'txId' | 'status' | 'blockHeight' | 'blockHash' | 'fees'>
  & { segments: [number, SegmentStatus][] };
export interface Refusal { nodeRefusal: boolean; customError: string | null; causes: Record<string, unknown>[] }
export interface Attempt {
  identifiers: string[]; hash: string; held: boolean; intentSegment: number; segment: Segment;
  declaredGas: RunningCost; intentTtl: string; submittedAt: string; ttlMarginMs: number;
  submitted?: string; refusal?: Refusal; finalized?: Finalized;
}
export interface RebuildEvent { circuitId: string; attempt: number; transactionId?: string; failedAttempt: number }

/** What the scenario saw once `recoverCancel` settled, after the hold ran to its prediction. */
export interface Outcome {
  predicted: Segment | undefined;
  attempts: Attempt[];
  rebuildEvents: RebuildEvent[];
  rebuilds: number | undefined;
  failure?: { name: string; typed?: string; recorded: boolean };
  nonceBefore: bigint;
  nonceAtFailedBlock: bigint | null | undefined;
  /** The transaction the wallet returned from `recoverCancel`. */
  resultTxId?: string;
  /** The account at the block of that transaction's receipt. */
  atLandedBlock?: { deviceNonce: bigint; pendingRecovery: boolean } | null;
  /** The node's finalised height once the run ended. */
  finalisedHeight?: number | null;
}
export interface Classification {
  verdict: Verdict; errorCode?: string; summary: string;
  firstFailure?: Record<string, unknown>; landing?: Record<string, unknown>;
}

export const inconclusiveSummary = (message: string) => `Inconclusive: ${message}. No gas failure was shown.`;
const inconclusiveResult = (message: string): Classification =>
  ({ verdict: 'FAIL', errorCode: 'inconclusive', summary: inconclusiveSummary(message) });

/**
 * The verdict for a settled cancel. PASS needs all of: a FailFallible record of the held attempt with its segment
 * SegmentFail; a SucceedEntirely receipt for the transaction the wallet returned; the device nonce moved once and no
 * pending recovery at that receipt's block; both receipts at or below the finalised height.
 */
export function classify(o: Outcome): Classification {
  if (o.failure) {
    const last = o.attempts.at(-1);
    const refused = !o.failure.typed && last?.held === true && last.refusal?.nodeRefusal === true
      && o.rebuildEvents.length === 0 && !o.failure.recorded;
    if (!refused) {
      return { verdict: 'FAIL', errorCode: o.failure.typed ?? 'error',
        summary: `The wallet threw ${o.failure.name}; the cancel did not land through the rebuild.` };
    }
    if (last.ttlMarginMs < SUBMIT_MARGIN_MS) {
      return inconclusiveResult(`the node refused the held cancel ${Math.round(last.ttlMarginMs / 1000)} s before its intent TTL`);
    }
    return { verdict: 'PARTIAL', errorCode: 'refused-not-rebuilt',
      summary: `Predicted ${o.predicted}. The node refused the held cancel (custom error ${last.refusal!.customError ?? 'none'}). `
        + `The wallet does not rebuild refusals, so recoverCancel ended with ${o.failure.name} and the recovery is still pending. `
        + 'A refusal of the held cancel is consistent with the cancel sitting in the guaranteed segment on this node. '
        + 'The refusal code is shared by gas failures and read conflicts, so this does not show the cause. See attempts and details.walletFailure.',
      firstFailure: { predicted: o.predicted, seen: 'refused', heldAttempt: true,
        customError: last.refusal!.customError, ttlMarginMs: last.ttlMarginMs } };
  }
  if (o.rebuilds === 0) {
    const held = o.attempts.find(a => a.held);
    return inconclusiveResult(held?.refusal
      ? `the node refused the held cancel (custom error ${held.refusal.customError ?? 'none'}) and the DUST retry landed a fresh build without a rebuild`
      : 'the deposits caused no failure; the cancel landed on its first attempt');
  }

  const failedIndex = o.rebuildEvents[0]?.failedAttempt;
  const failed = failedIndex === undefined ? undefined : o.attempts[failedIndex];
  const recorded = failed?.finalized && failed.finalized.status !== SucceedEntirely ? failed.finalized : undefined;
  const cancelSegment = recorded?.segments.find(([id]) => id === failed!.intentSegment)?.[1];
  const firstFailure = {
    predicted: o.predicted, seen: recorded ? 'recorded' : failed?.refusal ? 'refused' : 'unknown',
    heldAttempt: failed?.held === true,
    recordedIsThisAttempt: recorded ? o.rebuildEvents[0].transactionId === recorded.txId : null,
    status: recorded?.status ?? null,
    cancelSegment: cancelSegment ?? null,
    nonceAtFailedBlock: o.nonceAtFailedBlock ?? null,
  };
  const partial = (errorCode: string, reason: string): Classification => ({ verdict: 'PARTIAL', errorCode, firstFailure,
    summary: `Predicted ${o.predicted}; ${reason}. The cancel landed after ${o.rebuilds} rebuild(s). This shows no gas failure of the held cancel. See details.firstFailure.` });

  if (o.predicted !== 'fallible' || !recorded || !firstFailure.heldAttempt || !firstFailure.recordedIsThisAttempt
    || o.nonceAtFailedBlock !== o.nonceBefore) {
    return partial('unpredicted-failure', `the first failure the wallet rebuilt after was ${firstFailure.seen} on ${firstFailure.heldAttempt ? 'the held' : 'another'} cancel transaction, which does not match the prediction`);
  }
  if (recorded.status !== FailFallible) {
    return partial('failed-not-fallible', `the held cancel was recorded ${recorded.status}, not ${FailFallible}`);
  }
  if (cancelSegment === undefined) {
    return partial('segment-missing', `the record has no segment status for the cancel's intent segment ${failed!.intentSegment}`);
  }
  if (cancelSegment !== SegmentFail) {
    return partial('segment-not-failed', `the record reports the cancel's intent segment as ${cancelSegment}`);
  }

  const receipt = o.resultTxId === undefined ? undefined
    : o.attempts.find(a => a.finalized?.txId === o.resultTxId)?.finalized;
  const landing = {
    resultTxId: o.resultTxId ?? null,
    status: receipt?.status ?? null,
    blockHeight: receipt?.blockHeight ?? null,
    deviceNonce: o.atLandedBlock?.deviceNonce ?? null,
    pendingRecovery: o.atLandedBlock?.pendingRecovery ?? null,
    failedBlockHeight: recorded.blockHeight,
    finalisedHeight: o.finalisedHeight ?? null,
  };
  const unconfirmed = (errorCode: string, reason: string): Classification => ({ verdict: 'PARTIAL', errorCode, firstFailure, landing,
    summary: `The held cancel was recorded ${FailFallible} with its segment ${SegmentFail}, but ${reason}. The rebuild is not shown end to end. See details.landing.` });

  if (receipt?.status !== SucceedEntirely) {
    return unconfirmed('landing-unconfirmed', `no ${SucceedEntirely} receipt matches the transaction the wallet returned`);
  }
  if (o.atLandedBlock?.deviceNonce !== o.nonceBefore + 1n || o.atLandedBlock.pendingRecovery !== false) {
    return unconfirmed('landing-state', `at block ${receipt.blockHeight} the device nonce had not moved once or the recovery was still pending`);
  }
  if (typeof o.finalisedHeight !== 'number' || recorded.blockHeight > o.finalisedHeight || receipt.blockHeight > o.finalisedHeight) {
    return unconfirmed('not-final', `blocks ${recorded.blockHeight} and ${receipt.blockHeight} are not both at or below the finalised height ${o.finalisedHeight ?? 'unknown'}`);
  }
  return { verdict: 'PASS', firstFailure, landing,
    summary: `Predicted fallible. The held cancel was recorded ${FailFallible} with its segment ${SegmentFail} at block ${recorded.blockHeight}, the device nonce unchanged there. ${o.rebuilds} rebuild(s) later the cancel was recorded ${SucceedEntirely} at block ${receipt.blockHeight}, with the device nonce moved once and no recovery pending there. Both blocks are at or below finalised height ${o.finalisedHeight}. Consistent with a gas failure of the held cancel; the node reports no reason.` };
}
