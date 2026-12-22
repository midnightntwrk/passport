import assert from 'node:assert/strict';
import test from 'node:test';
import { signedBootstrapFailureCheckpoint, viewingRecoveryFailureCheckpoint } from './ci-localnet-diagnostics.mjs';

test('signed-bootstrap failure exports only a fixed stage and counts', () => {
  const report = {
    testId: 'signed-bootstrap', verdict: 'FAIL', note: 'private witness and response body',
    details: {
      stage: 'recover_cancel_with_p256', account: 'private account address', ciProverRestarts: 5,
      samples: [{ label: 'private operation', keyLocation: 'private path', proofBytes: 42 }],
      transactions: [{ label: 'private operation', txId: 'private transaction ID', status: 'SUCCESS' }],
    },
  };
  assert.deepEqual(signedBootstrapFailureCheckpoint(report), {
    stage: 'recover_cancel_with_p256', completedProofs: 1, settledTransactions: 1, ciProverRestarts: 5,
  });
  const publicText = JSON.stringify(signedBootstrapFailureCheckpoint(report));
  for (const privateText of ['private witness', 'private account', 'private path', 'private transaction']) {
    assert.equal(publicText.includes(privateText), false);
  }
});

test('unrecognised stages and malformed reports cannot supply public text', () => {
  assert.deepEqual(signedBootstrapFailureCheckpoint({
    testId: 'signed-bootstrap', verdict: 'FAIL', details: { stage: 'secret value', samples: 'secret', transactions: {} },
  }), { stage: 'unknown', completedProofs: 0, settledTransactions: 0, ciProverRestarts: 0 });
  assert.equal(signedBootstrapFailureCheckpoint({ testId: 'signed-bootstrap', verdict: 'PASS' }), null);
  assert.equal(signedBootstrapFailureCheckpoint(null), null);
});

test('viewing recovery failure exports only its known stage and bounded settled count', () => {
  const report = {
    scenario: 'viewing-recovery-localnet', status: 'FAIL', failedPhase: 'finalise-spend',
    failedStage: 'confirm-change-backfill', error: 'private guardian secret and provider response',
    deployment: { address: 'private account address' },
    transactions: Array.from({ length: 8 }, (_, index) => ({ txId: `private transaction ${index}` })),
  };
  const checkpoint = viewingRecoveryFailureCheckpoint(report, 'finalise-spend');
  assert.deepEqual(checkpoint, { stage: 'confirm-change-backfill', settledTransactions: 8 });
  const publicText = JSON.stringify(checkpoint);
  for (const privateText of ['private guardian', 'private account', 'private transaction', 'provider response']) {
    assert.equal(publicText.includes(privateText), false);
  }
});

test('viewing recovery checkpoint rejects mismatched phases and unrecognised stages', () => {
  const report = { scenario: 'viewing-recovery-localnet', status: 'FAIL', failedPhase: 'finalise-spend',
    failedStage: 'secret from provider', transactions: Array(11).fill({ txId: 'private transaction' }) };
  assert.deepEqual(viewingRecoveryFailureCheckpoint(report, 'finalise-spend'),
    { stage: 'unknown', settledTransactions: 0 });
  assert.equal(viewingRecoveryFailureCheckpoint(report, 'restore'), null);
  assert.equal(viewingRecoveryFailureCheckpoint(report, 'private phase'), null);
  assert.equal(viewingRecoveryFailureCheckpoint({ ...report, status: 'PASS' }, 'finalise-spend'), null);
  assert.equal(viewingRecoveryFailureCheckpoint(null, 'finalise-spend'), null);
  assert.deepEqual(viewingRecoveryFailureCheckpoint({ ...report, failedPhase: 'restore', transactions: Array(6).fill(null) }, 'restore'),
    { stage: 'unknown', settledTransactions: 6 });
});
