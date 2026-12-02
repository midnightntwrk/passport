function isLegacyDustRace(error: unknown): boolean {
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? error.message ?? error
    : error;
  return /SubmissionError|Invalid Transaction|DustDoubleSpend|NotNormalized/.test(String(message));
}

/** Retry after the fee wallet has had time to sync. */
export async function submitWithDustRetry<T>(label: string, fn: () => Promise<T>,
  shouldRetry = isLegacyDustRace,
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
