import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DurableTransactionAdapter } from '../wallet/change-journal.js';

// Shared by the TypeScript fixtures and the runner, which runs before npm ci.
// Only fixed operation names are suitable for public failure diagnostics.
export const bootstrapStages = [
  'setup',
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
] as const;
export type BootstrapStage = typeof bootstrapStages[number];

export const bootstrapProgressFile = 'signed-bootstrap-progress.json';

// A killed child cannot write its FAIL receipt. Keep the last complete
// snapshot readable even if the child is killed during the next write.
export function writeBootstrapProgress(directory: string, stage: BootstrapStage,
  completedProofs: number, settledTransactions: number, ciProverRestarts: number) {
  const file = join(directory, bootstrapProgressFile);
  writeFileSync(file + '.tmp', JSON.stringify({ stage, completedProofs, settledTransactions, ciProverRestarts }),
    { mode: 0o600 });
  renameSync(file + '.tmp', file);
}

export const viewingStages = {
  provision: [
    'setup', 'deploy-account', 'publish-initial-session', 'rotate-viewing-key', 'verify-stale-wrap',
    'publish-refreshed-session', 'deploy-faucet', 'mint-coin', 'deposit-coin', 'qualify-deposit',
    'confirm-deposit', 'verify-deployment', 'save-profiles',
  ],
  restore: [
    'setup', 'load-guardian-profile', 'restore-viewing-key', 'reconstruct-holdings',
    'reconstruct-recovery-secret', 'recover-submit', 'confirm-recovery', 'verify-recovery',
  ],
  'finalise-spend': [
    'setup',
    'load-successor',
    'wait-veto-window',
    'recover-finalise',
    'confirm-finalise',
    'verify-finalise',
    'reconstruct-holdings',
    'withdraw-recovered-coin',
    'submit-withdrawal',
    'qualify-withdrawal-change',
    'prepare-change-backfill',
    'submit-change-backfill',
    'verify-withdrawal',
    'verify-change-backfill',
    'confirm-withdrawal',
    'confirm-change-backfill',
    'verify-after-spend',
    'publish-successor-session',
    'confirm-successor-session',
    'verify-publication',
  ],
} as const;
export type ViewingStage<P extends keyof typeof viewingStages = keyof typeof viewingStages> =
  typeof viewingStages[P][number];

// withdrawShielded drives both transactions. Observe the adapter boundaries
// without exposing arguments, signed transactions or journal contents.
export function trackWithdrawal(sdk: DurableTransactionAdapter,
  mark: (stage: ViewingStage<'finalise-spend'>) => void): DurableTransactionAdapter {
  return {
    ...sdk,
    async prepare(name, args) {
      const backfill = name.startsWith('append_inbox_');
      mark(backfill ? 'prepare-change-backfill' : 'withdraw-recovered-coin');
      const transaction = await sdk.prepare(name, args);
      return { ...transaction, async submit() {
        mark(backfill ? 'submit-change-backfill' : 'submit-withdrawal');
        return transaction.submit();
      } };
    },
    async qualify(change, ids) {
      mark('qualify-withdrawal-change');
      const qualified = await sdk.qualify(change, ids);
      // Sealing and signing happen before the append reaches prepare().
      mark('prepare-change-backfill');
      return qualified;
    },
  };
}
