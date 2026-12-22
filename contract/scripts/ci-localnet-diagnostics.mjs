// Only these fixed test stages may leave the private signed-bootstrap fixture.
// The failure note, proof inputs, account address, and transaction IDs stay private.
const bootstrapStages = new Set([
  'deployment',
  'mint non-native custody fixture',
  'deposit_unshielded after approval',
  'recover_submit before activation',
  'activate_initial_passkey from retained approval',
  'recover_cancel_with_p256',
  'add K256 publisher',
  'publish_recovery_session_with_p256',
  'publish_recovery_session_with_k256',
  'remove K256 publisher',
  'rotate_enc_key_with_p256',
  'withdraw_unshielded_with_p256',
  'add_device_with_p256',
  'withdraw_unshielded_with_jubjub',
  'remove_device_with_p256',
]);

export function signedBootstrapFailureCheckpoint(report) {
  if (report?.testId !== 'signed-bootstrap' || report.verdict !== 'FAIL') return null;
  const details = report.details;
  return {
    stage: bootstrapStages.has(details?.stage) ? details.stage : 'unknown',
    completedProofs: Array.isArray(details?.samples) ? details.samples.length : 0,
    settledTransactions: Array.isArray(details?.transactions) ? details.transactions.length : 0,
    ciProverRestarts: Number.isSafeInteger(details?.ciProverRestarts) && details.ciProverRestarts >= 0
      ? details.ciProverRestarts : 0,
  };
}

// The recovery fixture retains its full private receipt until CI cleanup.
// Publish only a stage selected from this literal set and the number of
// transactions that the fixture already confirmed on chain.
const viewingPhases = new Set(['provision', 'restore', 'finalise-spend']);
const viewingFinaliseStages = new Set([
  'load-successor',
  'wait-veto-window',
  'recover-finalise',
  'confirm-finalise',
  'verify-finalise',
  'reconstruct-holdings',
  'withdraw-recovered-coin',
  'verify-withdrawal',
  'confirm-withdrawal',
  'confirm-change-backfill',
  'verify-after-spend',
  'publish-successor-session',
  'confirm-successor-session',
  'verify-publication',
]);

export function viewingRecoveryFailureCheckpoint(report, expectedPhase) {
  if (!viewingPhases.has(expectedPhase) || report?.scenario !== 'viewing-recovery-localnet'
    || report.status !== 'FAIL' || report.failedPhase !== expectedPhase) return null;
  const transactions = report.transactions;
  return {
    stage: expectedPhase === 'finalise-spend' && viewingFinaliseStages.has(report.failedStage)
      ? report.failedStage : 'unknown',
    settledTransactions: Array.isArray(transactions) && transactions.length <= 10 ? transactions.length : 0,
  };
}
