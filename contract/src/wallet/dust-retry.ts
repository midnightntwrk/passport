import { ProviderFailedError } from '@midnightntwrk/midnight-js-contracts';
import { Cause, Runtime } from 'effect';

// The pinned node client wraps an RPC refusal in two submission errors and
// Effect.runPromise exposes the original chain on its FiberFailure cause.
function* errorCauses(error: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  while (error != null && !seen.has(error)) {
    seen.add(error);
    yield error;
    if (Runtime.isFiberFailure(error)) {
      const cause = error[Runtime.FiberFailureCauseId];
      if (!Cause.isFailType(cause)) return;
      error = cause.error;
    } else if (typeof error === 'object' && 'cause' in error) {
      error = error.cause;
    } else {
      return;
    }
  }
}

function messageOf(error: unknown): string {
  return typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : String(error);
}

// SDK 6 wraps a provider rejection and may preserve only a sanitized
// message for each inner error. A lost submit reply warrants another read,
// never a blind replay of the transaction.
export function isSubmissionFailure(error: unknown): boolean {
  for (const cause of errorCauses(error)) {
    if (cause instanceof ProviderFailedError && cause.method === 'submitTx') return true;
    if ((cause instanceof Error && cause.name === 'SubmissionError') || /\bSubmissionError\b/.test(messageOf(cause))) return true;
  }
  return false;
}

// A node refusal can arrive with or without the RPC prefix. A DUST hint
// from balancing or transport alone cannot establish a payment's outcome.
const invalidTransaction = /(?:^|\b1010:\s*)Invalid Transaction(?=:|$)(?::\s*Custom error:\s*(\d+)\b)?/i;

function* refusalCauses(error: unknown) {
  let sdkWrapped = false;
  for (const cause of errorCauses(error)) {
    if (cause instanceof ProviderFailedError) sdkWrapped = true;
    // Only SDK 6's sanitized causes get the extra Error prefix. A raw
    // "submitTx: invalid transaction response" leaves inclusion unknown.
    const raw = messageOf(cause);
    const message = sdkWrapped ? raw.replace(/^Error:\s*/, '') : raw;
    yield { cause, message, invalid: invalidTransaction.exec(message) };
  }
}

export function isNodeRefusal(error: unknown): boolean {
  for (const { cause, message, invalid } of refusalCauses(error)) {
    if (typeof cause === 'object' && cause !== null &&
        (('code' in cause && cause.code === 1010) || ('_tag' in cause && cause._tag === 'TransactionInvalidError'))) return true;
    if (invalid || /\b1010:\s*Malformed\b/i.test(message)) return true;
    if (/^Malformed\(|^(?:OutsideTimeToDismiss|DustDoubleSpend|NotNormalized|OutOfDustValidityWindow)(?=\(|$)/i.test(message)) return true;
  }
  return false;
}

// midnight-node runtime-2.1.300, ledger/src/ledger_9/types.rs.
// A fresh balance can rebuild empty, expired or already spent DUST actions.
// Code 238 instead describes a malformed Zswap offer.
const dustRetryCodes = new Set([
  '117', // MalformedError::NotNormalized
  '171', // MalformedError::OutOfDustValidityWindow
  '196', // InvalidError::DustDoubleSpend
]);

export function isDustRace(error: unknown): boolean {
  for (const { message, invalid } of refusalCauses(error)) {
    if (/\b(?:DustDoubleSpend|OutOfDustValidityWindow|could not balance dust|insufficient dust)\b/i.test(message)) return true;
    if (/\bNotNormalized\b/i.test(message) && !/\b(?:Zswap|MalformedZswapErrorCode)\b/i.test(message)) return true;
    if (invalid?.[1] && dustRetryCodes.has(invalid[1])) return true;
  }
  return false;
}

/** Retry after the fee wallet has had time to sync. */
export async function submitWithDustRetry<T>(label: string, fn: () => Promise<T>,
  shouldRetry = isDustRace,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= 3 || !shouldRetry(error)) throw error;
      console.log(`  (${label}: waiting 10s for the DUST wallet before retrying)`);
      await new Promise(resolve => setTimeout(resolve, 10_000));
    }
  }
}
