import { FailEntirely, FailFallible } from '@midnightntwrk/midnight-js-types';
import { CONTRACTS_ERROR_CODES, hasErrorCode } from '@midnightntwrk/midnight-js-utils';
import { submitWithDustRetry } from './dust-retry.js';

/**
 * Which ledger state the approval was signed over has moved since signing.
 * `'revision'`: the device's approval is unconsumed but the recovery
 * revision moved under it, so it can never verify again.
 */
export type ApprovalChange = 'epoch' | 'removed' | 'nonce' | 'entry' | 'revision';

const CHANGE_TEXT: Record<ApprovalChange, string> = {
  epoch: 'device epoch changed',
  removed: 'device was removed',
  nonce: 'device nonce changed',
  entry: 'device entry changed',
  revision: 'recovery revision changed',
};

/**
 * Every attempt was recorded with a failed status, and the approval was
 * still unconsumed after the last one.
 */
export class CallRebuildExhausted extends Error {
  constructor(
    readonly circuitId: string,
    readonly attempts: number,
    readonly transactionIds: readonly string[],
    cause: unknown,
  ) {
    super(`${circuitId} failed ${attempts} attempts (recorded as failed)`, { cause });
    this.name = 'CallRebuildExhausted';
  }
}

/**
 * After a failed attempt the state the approval was signed over had moved
 * (`change`), so nothing was resubmitted. The call may have landed, except
 * for `'revision'`: the approval is unconsumed but can no longer verify.
 */
export class CallApprovalConsumed extends Error {
  constructor(
    readonly circuitId: string,
    readonly change: ApprovalChange,
    readonly transactionIds: readonly string[],
    cause: unknown,
  ) {
    super(`${circuitId}: ${CHANGE_TEXT[change]} on chain after a failed attempt; not resubmitted`, { cause });
    this.name = 'CallApprovalConsumed';
  }
}

/**
 * The ledger at the failed attempt's block could not be read (`guardError`):
 * the read threw, or the receipt names no block. Nothing was resubmitted.
 * `cause` is the failed attempt's error.
 */
export class CallGuardFailed extends Error {
  constructor(
    readonly circuitId: string,
    readonly transactionIds: readonly string[],
    readonly guardError: unknown,
    cause: unknown,
  ) {
    super(`${circuitId}: ledger read at the failed attempt's block failed; not resubmitted`, { cause });
    this.name = 'CallGuardFailed';
  }
}

export interface RebuildOptions {
  /** Rebuilds after the first attempt. */
  maxRebuilds?: number;
  /** Called before each rebuild; `attempt` counts rebuilds from 1. Its errors and rejections are ignored. */
  onRebuild?(event: { circuitId: string; attempt: number; transactionId?: string }): void;
}

/** The block of a failed attempt's receipt. */
export interface FailedBlock { blockHash: string; blockHeight: number }

/** Validated options; `fallbackBound` applies when `maxRebuilds` is unset. Throws RangeError. */
export function rebuildSettings(options: RebuildOptions, fallbackBound = 3): { maxRebuilds: number } {
  const maxRebuilds = options.maxRebuilds ?? fallbackBound;
  if (!Number.isSafeInteger(maxRebuilds) || maxRebuilds < 0) {
    throw new RangeError('maxRebuilds must be a non-negative integer');
  }
  return { maxRebuilds };
}

/**
 * The node recorded this attempt as `FailEntirely` or `FailFallible`: a
 * `TxFailedError`, matched by its registered code so any package copy counts.
 * Relies on `callTx` rejecting with that error unwrapped. Anything else
 * returns undefined and is never rebuilt: a refusal, and a record with any
 * other status, whose outcome is unknown.
 */
export function recordedFailure(error: unknown): { transactionId?: string } & Partial<FailedBlock> | undefined {
  if (!hasErrorCode(error, CONTRACTS_ERROR_CODES.TX_FAILED)) return undefined;
  const record = 'record' in error ? error.record : undefined;
  if (typeof record !== 'object' || record === null || !('status' in record)) return undefined;
  if (record.status !== FailEntirely && record.status !== FailFallible) return undefined;
  return {
    ...('txId' in record && typeof record.txId === 'string' ? { transactionId: record.txId } : {}),
    ...('blockHash' in record && typeof record.blockHash === 'string' ? { blockHash: record.blockHash } : {}),
    ...('blockHeight' in record && typeof record.blockHeight === 'number' ? { blockHeight: record.blockHeight } : {}),
  };
}

/**
 * Re-run `invoke` after each attempt the node recorded as failed, while
 * `approvalChange` reports nothing moved, up to `maxRebuilds` times
 * (default 3). `approvalChange` gets the failed receipt's block and must
 * read state there: a latest read can lag behind the receipt. `invoke` runs
 * inside the DUST retry. Any other error is rethrown unchanged.
 */
export async function submitWithRebuild<T>(
  circuitId: string,
  invoke: () => Promise<T>,
  approvalChange: (failedAt: FailedBlock) => Promise<ApprovalChange | undefined>,
  options: RebuildOptions = {},
): Promise<{ result: T; rebuilds: number }> {
  const { maxRebuilds } = rebuildSettings(options);
  const transactionIds: string[] = [];
  for (let rebuilds = 0; ; rebuilds++) {
    try {
      return { result: await submitWithDustRetry(circuitId, invoke), rebuilds };
    } catch (error) {
      const failed = recordedFailure(error);
      if (!failed) throw error;
      if (failed.transactionId) transactionIds.push(failed.transactionId);
      let change: ApprovalChange | undefined;
      try {
        const { blockHash, blockHeight } = failed;
        if (blockHash === undefined || blockHeight === undefined) throw new Error('the failed receipt names no block');
        change = await approvalChange({ blockHash, blockHeight });
      } catch (guardError) {
        throw new CallGuardFailed(circuitId, [...transactionIds], guardError, error);
      }
      if (change) throw new CallApprovalConsumed(circuitId, change, [...transactionIds], error);
      if (rebuilds >= maxRebuilds) throw new CallRebuildExhausted(circuitId, rebuilds + 1, [...transactionIds], error);
      // An observer must not cost the call.
      try {
        const returned: unknown = options.onRebuild?.({ circuitId, attempt: rebuilds + 1, transactionId: failed.transactionId });
        Promise.resolve(returned).catch(() => {});
      } catch {
        // Ignored.
      }
    }
  }
}
