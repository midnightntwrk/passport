import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapStages, trackWithdrawal, viewingStages, writeBootstrapProgress } from '../src/tests/localnet-stages.ts';
import { finishLocalnetCommand, signedBootstrapFailureCheckpoint, viewingRecoveryFailureCheckpoint } from './ci-localnet-diagnostics.mjs';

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
  assert.equal(signedBootstrapFailureCheckpoint({ testId: 'other', verdict: 'FAIL' }), null);
  for (const ciProverRestarts of ['private text', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const report = { testId: 'signed-bootstrap', verdict: 'FAIL', details: { ciProverRestarts } };
    assert.equal(signedBootstrapFailureCheckpoint(report).ciProverRestarts, 0);
  }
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
    { stage: 'unknown', settledTransactions: null });
  assert.equal(viewingRecoveryFailureCheckpoint({ ...report, transactions: {} }, 'finalise-spend').settledTransactions, null);
  assert.equal(viewingRecoveryFailureCheckpoint({ ...report, transactions: [] }, 'finalise-spend').settledTransactions, 0);
  assert.equal(viewingRecoveryFailureCheckpoint({ ...report, scenario: 'other' }, 'finalise-spend'), null);
  assert.equal(viewingRecoveryFailureCheckpoint(report, 'restore'), null);
  assert.equal(viewingRecoveryFailureCheckpoint(report, 'private phase'), null);
  assert.equal(viewingRecoveryFailureCheckpoint({ ...report, status: 'PASS' }, 'finalise-spend'), null);
  assert.equal(viewingRecoveryFailureCheckpoint(null, 'finalise-spend'), null);
  assert.deepEqual(viewingRecoveryFailureCheckpoint({ ...report, failedPhase: 'restore', transactions: Array(6).fill(null) }, 'restore'),
    { stage: 'unknown', settledTransactions: 6 });
});

test('fixture stage names survive filtering only in their own phase', () => {
  for (const stage of bootstrapStages) {
    const report = { testId: 'signed-bootstrap', verdict: 'FAIL', details: { stage } };
    assert.equal(signedBootstrapFailureCheckpoint(report).stage, stage);
  }
  for (const [failedPhase, stages] of Object.entries(viewingStages)) {
    for (const failedStage of stages) {
      const report = { scenario: 'viewing-recovery-localnet', status: 'FAIL', failedPhase, failedStage };
      assert.equal(viewingRecoveryFailureCheckpoint(report, failedPhase).stage, failedStage);
    }
  }
  const report = { scenario: 'viewing-recovery-localnet', status: 'FAIL', failedPhase: 'restore', failedStage: 'submit-withdrawal' };
  assert.equal(viewingRecoveryFailureCheckpoint(report, 'restore').stage, 'unknown');
});

test('withdrawal, qualification and backfill failures report the active SDK operation', async () => {
  const stages = ['withdraw-recovered-coin', 'submit-withdrawal', 'qualify-withdrawal-change',
    'prepare-change-backfill', 'submit-change-backfill'];
  for (const [failure, expected] of stages.entries()) {
    let current, calls = 0;
    const invoke = () => { if (calls++ === failure) throw new Error('injected failure'); };
    const adapter = trackWithdrawal({
      async prepare() { invoke(); return { submit: invoke }; },
      async qualify() { invoke(); },
    }, stage => { current = stage; });
    await assert.rejects(async () => {
      const spend = await adapter.prepare('withdraw_shielded_with_jubjub', []);
      await spend.submit();
      await adapter.qualify({}, []);
      assert.equal(current, 'prepare-change-backfill');
      const append = await adapter.prepare('append_inbox_with_jubjub', []);
      await append.submit();
    }, /injected failure/);
    assert.equal(current, expected);
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'passport-checkpoint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const privateDir = join(root, 'private'), outputDir = join(root, 'public');
  const bootstrapDir = join(privateDir, 'signed-bootstrap'), recoveryDir = join(privateDir, 'fixture');
  for (const dir of [outputDir, bootstrapDir, recoveryDir]) await mkdir(dir, { recursive: true });
  const bootstrap = join(bootstrapDir, 'signed-bootstrap-conformance.json');
  const recovery = join(recoveryDir, 'receipt.json');
  async function check(label, expected, result = {}) {
    const record = { label, status: 'FAIL', elapsedMs: 42, code: 1, signal: null, timedOut: false, ...result };
    const previous = { label: 'start-prover', status: 'PASS' };
    const records = [previous];
    const published = [previous, { ...record, ...expected }];
    await assert.rejects(finishLocalnetCommand(record, records, privateDir, outputDir), {
      code: 'ERR_ASSERTION', message: new RegExp('^' + label + ' failed'),
    });
    assert.deepEqual(JSON.parse(await readFile(join(outputDir, 'localnet-commands.json'), 'utf8')), published);
  }
  return { bootstrapDir, bootstrap, recovery, check };
}

test('runner writes only the failure checkpoint before throwing, preferring the final receipt', async t => {
  const { bootstrapDir, bootstrap, recovery, check } = await fixture(t);
  writeBootstrapProgress(bootstrapDir, 'setup', 0, 0, 0);
  await writeFile(bootstrap, JSON.stringify({
    testId: 'signed-bootstrap', name: 'conformance', verdict: 'FAIL', note: 'private error',
    details: { stage: 'deployment', samples: [{ keyLocation: 'private path' }], transactions: [], ciProverRestarts: 1 },
  }));
  await check('signed-bootstrap', { bootstrap: { stage: 'deployment', completedProofs: 1, settledTransactions: 0, ciProverRestarts: 1 } });
  await writeFile(recovery, JSON.stringify({
    scenario: 'viewing-recovery-localnet', status: 'FAIL', failedPhase: 'finalise-spend',
    failedStage: 'submit-change-backfill', transactions: Array(7).fill({ txId: 'private tx' }),
  }));
  await check('viewing-finalise-spend', { recovery: { stage: 'submit-change-backfill', settledTransactions: 7 } });
  await check('viewing-restore', {});
});

test('missing or torn receipts preserve the original command failure', async t => {
  const { bootstrap, recovery, check } = await fixture(t);
  for (const [label, file] of [['signed-bootstrap', bootstrap], ['viewing-provision', recovery]]) {
    await check(label, {});
    await writeFile(file, '{"private":');
    await check(label, {});
  }
});

test('progress fallback also filters private text and invalid counters', async t => {
  const { bootstrapDir, check } = await fixture(t);
  await writeFile(join(bootstrapDir, 'signed-bootstrap-progress.json'), JSON.stringify({
    stage: 'private error', completedProofs: 'private text', settledTransactions: 1.5, ciProverRestarts: -1,
  }));
  await check('signed-bootstrap', { bootstrap: { stage: 'unknown', completedProofs: 0, settledTransactions: 0, ciProverRestarts: 0 } });
});

test('SIGKILL leaves a readable bootstrap checkpoint without a final receipt', async t => {
  const { bootstrapDir, bootstrap, check } = await fixture(t);
  const module = new URL('../src/tests/localnet-stages.ts', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { writeBootstrapProgress } from ${JSON.stringify(module.href)};
    writeBootstrapProgress(process.argv[1], 'setup', 0, 0, 0);
    writeBootstrapProgress(process.argv[1], 'publish_recovery_session_with_k256', 6, 7, 8);
    process.kill(process.pid, 'SIGKILL');
  `, bootstrapDir], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const expected = { bootstrap: { stage: 'publish_recovery_session_with_k256', completedProofs: 6, settledTransactions: 7, ciProverRestarts: 8 } };
  const result = { code: null, signal: child.signal, timedOut: true };
  await check('signed-bootstrap', expected, result);
  await writeFile(bootstrap, '{"private":');
  await check('signed-bootstrap', expected, result);
});
