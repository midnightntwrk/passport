import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { bootstrapProgressFile, bootstrapStages, viewingStages } from '../src/tests/localnet-stages.ts';

// Successful receipts include public localnet identifiers. On failure, keep
// the error note, approval, journal and raw fixture data out of the upload.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

function bootstrapCheckpoint(progress) {
  return {
    stage: bootstrapStages.includes(progress.stage) ? progress.stage : 'unknown',
    completedProofs: count(progress.completedProofs),
    settledTransactions: count(progress.settledTransactions),
    ciProverRestarts: count(progress.ciProverRestarts),
  };
}

export function signedBootstrapFailureCheckpoint(report) {
  if (report?.testId !== 'signed-bootstrap' || report.verdict !== 'FAIL') return null;
  const details = report.details;
  return bootstrapCheckpoint({
    stage: details?.stage,
    completedProofs: Array.isArray(details?.samples) ? details.samples.length : 0,
    settledTransactions: Array.isArray(details?.transactions) ? details.transactions.length : 0,
    ciProverRestarts: details?.ciProverRestarts,
  });
}

export function viewingRecoveryFailureCheckpoint(report, expectedPhase) {
  if (!Object.hasOwn(viewingStages, expectedPhase) || report?.scenario !== 'viewing-recovery-localnet'
    || report.status !== 'FAIL' || report.failedPhase !== expectedPhase) return null;
  const transactions = report.transactions;
  return {
    stage: viewingStages[expectedPhase].includes(report.failedStage) ? report.failedStage : 'unknown',
    settledTransactions: Array.isArray(transactions) && transactions.length <= 10 ? transactions.length : null,
  };
}

async function readPrivateJson(file) {
  // A missing or interrupted write must not obscure the command failure.
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch { return null; }
}

// Use the same private paths when launching the fixtures and reading their receipts.
export function localnetFixturePaths(privateDirectory) {
  const bootstrapDirectory = resolve(privateDirectory, 'signed-bootstrap');
  const fixture = resolve(privateDirectory, 'fixture');
  return {
    bootstrapDirectory, fixture,
    bootstrapReceipt: resolve(bootstrapDirectory, 'signed-bootstrap-conformance.json'),
    recoveryReceipt: resolve(fixture, 'receipt.json'),
  };
}

async function attachCheckpoint(record, privateDirectory) {
  if (record.label === 'signed-bootstrap') {
    const { bootstrapDirectory, bootstrapReceipt } = localnetFixturePaths(privateDirectory);
    const receipt = await readPrivateJson(bootstrapReceipt);
    const failure = signedBootstrapFailureCheckpoint(receipt);
    if (failure) record.bootstrap = failure;
    else if (!receipt) {
      const progress = await readPrivateJson(resolve(bootstrapDirectory, bootstrapProgressFile));
      if (progress) record.bootstrap = bootstrapCheckpoint(progress);
    }
  } else if (record.label.startsWith('viewing-')) {
    const receipt = await readPrivateJson(localnetFixturePaths(privateDirectory).recoveryReceipt);
    const failure = viewingRecoveryFailureCheckpoint(receipt, record.label.slice('viewing-'.length));
    if (failure) record.recovery = failure;
  }
}

// Record the failure before throwing so cleanup cannot erase its checkpoint.
export async function finishLocalnetCommand(record, commands, privateDirectory, outputDirectory) {
  if (record.status === 'FAIL') await attachCheckpoint(record, privateDirectory);
  commands.push(record);
  if (outputDirectory) await writeFile(resolve(outputDirectory, 'localnet-commands.json'), JSON.stringify(commands, null, 2));
  assert.equal(record.status, 'PASS',
    `${record.label} failed; exit=${record.code}, signal=${record.signal}, timeout=${record.timedOut}`);
}
