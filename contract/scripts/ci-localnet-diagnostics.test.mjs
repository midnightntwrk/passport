import assert from 'node:assert/strict';
import test from 'node:test';
import { signedBootstrapFailureCheckpoint } from './ci-localnet-diagnostics.mjs';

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
