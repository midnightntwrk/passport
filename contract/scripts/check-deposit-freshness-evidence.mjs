#!/usr/bin/env node
// Validate the captured receipts against the keyed artifacts used by this checkout.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const contract = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(contract, '..');
const [raceFile = resolve(contract, 'evidence/deposit-freshness/localnet.json'),
  paymentFile = resolve(contract, 'evidence/deposit-freshness/payment-localnet.json')] = process.argv.slice(2);
const evidence = JSON.parse(readFileSync(raceFile));
const manifestBytes = readFileSync(resolve(contract, 'contracts/managed/account/compiler/contract-manifest.json'));
const manifest = JSON.parse(manifestBytes);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const big = value => BigInt(value);
function sourceCommit(commit) {
  execFileSync('git', ['merge-base', '--is-ancestor', commit, 'HEAD'], { cwd: root });
  return commit;
}

assert.equal(evidence.complete, true);
assert.equal(evidence.status, '');
assert.ok(Number.isSafeInteger(evidence.finalizedHeight));
assert.match(evidence.source, /^[0-9a-f]{40}$/);
sourceCommit(evidence.source);
assert.equal(Object.keys(evidence.verifiers).length, 73);
for (const [name, installedHash] of Object.entries(evidence.verifiers)) {
  const filename = `${name}.verifier`;
  const expected = manifest.keys[filename];
  assert.ok(expected, filename);
  const actual = sha(readFileSync(resolve(contract, 'contracts/managed/account/keys', filename)));
  assert.equal(actual, expected.hash, filename);
  assert.equal(installedHash, actual, filename);
}

const expected = {
  'first balance': 'FailFallible',
  'rebuild veto': 'SucceedEntirely',
  'owner independent': 'SucceedEntirely',
  'grant independent': 'SucceedEntirely',
  'veto unshielded': 'SucceedEntirely',
  'veto shielded': 'SucceedEntirely',
  'owner same colour': 'FailFallible',
};
assert.deepEqual(evidence.scenarios.map(row => row.label), Object.keys(expected));
for (const row of evidence.scenarios) {
  assert.equal(row.receipt.status, expected[row.label], row.label);
  assert.ok(row.receipt.blockHash && row.receipt.txHash && row.receipt.blockHeight > 0, row.label);
  assert.ok(row.receipt.blockHeight <= evidence.finalizedHeight, row.label);
  assert.ok(big(row.receipt.fees.paidFees) > 0n, row.label);
  const submitted = evidence.submissions.find(item => item.acknowledged === row.receipt.txId);
  assert.ok(submitted && submitted.stage === row.label, row.label);
  assert.ok(big(submitted.modelFee) > 0n && big(submitted.offeredDust) > 0n, row.label);
  assert.equal(submitted.calls.length, 1, row.label);
  assert.equal(submitted.calls[0].name, row.circuitId ?? 'recover_cancel_with_jubjub', row.label);
  if (row.proofSha256) assert.equal(submitted.calls[0].proofSha256, row.proofSha256, row.label);
  if (row.between) {
    assert.equal(big(row.between.round), big(row.before.round) + 1n, row.label);
    assert.equal(row.between.ownerNonce, row.before.ownerNonce, row.label);
    assert.equal(row.between.grantNonce, row.before.grantNonce, row.label);
    assert.equal(row.between.revision, row.before.revision, row.label);
    assert.equal(row.deposit.status, 'SucceedEntirely', row.label);
    assert.ok(row.deposit.blockHeight <= evidence.finalizedHeight, row.label);
  }
}
for (const label of ['owner independent', 'grant independent', 'veto unshielded', 'veto shielded']) {
  const row = evidence.scenarios.find(item => item.label === label);
  assert.equal(row.preview, 'success', label);
  assert.equal(big(row.after.round), big(row.between.round) + 1n, label);
}
for (const label of ['first balance', 'owner same colour']) {
  const row = evidence.scenarios.find(item => item.label === label);
  assert.deepEqual(row.after, row.between, label);
}
assert.match(evidence.scenarios[0].preview, /ran out of gas budget/);
assert.equal(evidence.scenarios[0].after.pending, true);
assert.equal(evidence.scenarios[1].after.pending, false);
assert.match(evidence.scenarios.at(-1).preview, /mismatch between expected/);

const payment = JSON.parse(readFileSync(paymentFile));
assert.equal(payment.verdict, 'PASS');
const provenance = payment.details.provenance;
assert.equal(provenance.gitStatus, '');
const paymentSource = sourceCommit(provenance.gitCommit);
for (const [file, digest] of Object.entries(provenance.sources)) {
  const original = execFileSync('git', ['show', `${paymentSource}:contract/${file}`], { cwd: root });
  assert.equal(sha(original), digest, file);
}
assert.equal(Object.keys(provenance.deployment.verifierKeySha256).length, 73);
for (const [name, digest] of Object.entries(provenance.deployment.verifierKeySha256)) {
  assert.equal(digest, evidence.verifiers[name], name);
}
const [deployment, credit, transfer] = payment.details.observations;
assert.equal(deployment.payerSchema, '10');
assert.equal(deployment.payeeSchema, '10');
assert.equal(transfer.status, 'SucceedEntirely');
assert.ok(big(transfer.fees.paidFees) > 0n);
assert.deepEqual(transfer.before, credit.afterDeposit);
assert.equal(transfer.segments.length, 1);
assert.deepEqual(transfer.segments[0].calls, [
  { address: deployment.payer, circuit: 'withdraw_unshielded_to_contract_with_k256' },
  { address: deployment.payee, circuit: 'deposit_unshielded' },
]);
for (let index = 0; index < 2; index++) {
  const before = transfer.before[index], after = transfer.after[index];
  const delta = index ? 10n : -10n;
  assert.equal(big(after.balance), big(before.balance) + delta);
  assert.equal(after.balance, after.mirror);
  assert.equal(big(after.round), big(before.round) + 1n);
  assert.equal(big(after.authNonce), big(before.authNonce) + (index ? 0n : 1n));
}
assert.equal(payment.validation.genesis, evidence.genesis);
assert.equal(transfer.blockHeight, payment.validation.paymentBlockHeight);
assert.ok(transfer.blockHeight <= payment.validation.finalizedHeight);
const offline = JSON.parse(readFileSync(resolve(contract, 'evidence/deposit-freshness/offline.json')));
sourceCommit(offline.candidateSource);
sourceCommit(offline.baselineSource);
assert.equal(offline.requiredReferenceCommands.passed, 38);
const tap = readFileSync(resolve(contract, 'evidence/deposit-freshness/offline.tap'), 'utf8');
assert.equal(offline.transcript.tapSha256, sha(tap));
assert.ok(offline.transcript.passed > 0);
assert.equal(offline.transcript.passed, Number(/^# pass (\d+)$/m.exec(tap)?.[1]));
assert.equal(offline.transcript.passed, Number(/^# tests (\d+)$/m.exec(tap)?.[1]));
assert.equal(offline.transcript.failed, 0);
assert.match(tap, /^# fail 0$/m);
assert.match(tap, /^ok \d+ - funded veto after five one-unit deposits$/m);
assert.match(tap, /^ok \d+ - account circuits only increment round and never pin it in a read$/m);

const proofs = JSON.parse(readFileSync(resolve(contract, 'evidence/deposit-freshness/combined-proofs.json')));
assert.equal(proofs.scope,
  'account proof generation only; synthetic tree indices do not establish native Zswap admission');
assert.match(proofs.sourceCommit, /^[0-9a-f]{40}$/);
sourceCommit(proofs.sourceCommit);
assert.equal(proofs.cleanSource, true);
assert.deepEqual(proofs.toolchain, {
  compiler: manifest['compiler-version'], compilerCommit: manifest['compiler-commit'],
  language: manifest['language-version'], runtime: manifest['runtime-version'],
  bundledZkir: JSON.parse(readFileSync(resolve(contract, 'evidence/deposit-freshness/circuits.json'))).zkir,
  node: offline.node,
});
assert.equal(proofs.proofServer, evidence.proofServer);
assert.equal(proofs.completeKeyedManifestSha256, sha(manifestBytes));
const verifierHashes = Object.fromEntries(Object.entries(manifest.keys)
  .filter(([name]) => name.endsWith('.verifier'))
  .map(([name, asset]) => [name.slice(0, -'.verifier'.length), asset.hash]).sort());
assert.equal(Object.keys(verifierHashes).length, 73);
assert.deepEqual(verifierHashes, evidence.verifiers);
assert.equal(proofs.verifierCount, 73);
assert.equal(proofs.verifierRosterSha256, sha(JSON.stringify(verifierHashes)));

const allProofs = [];
let batchIndex = 0;
for (const arm of ['jubjub', 'k256', 'p256']) {
  for (const role of ['grant', 'owner']) {
    const batch = proofs.batches[batchIndex++];
    assert.equal(batch.arm, arm);
    assert.equal(batch.role, role);
    assert.equal(batch.status, 'PASS');
    const expectedProofs = ['', '_to_contract'].flatMap(destination =>
      ['exact', 'change'].map(spend =>
        `withdraw_shielded${destination}_with${role === 'grant' ? '_grant' : ''}_${arm} ${spend}`)).sort();
    assert.deepEqual(batch.proofs, expectedProofs);
    allProofs.push(...expectedProofs);
    assert.match(batch.rawLogSha256, /^[0-9a-f]{64}$/);
    assert.equal(batch.command, role === 'grant' ? 'node --import tsx src/tests/grants-offline.ts'
      : 'node --import tsx --test --test-reporter=tap --test-name-pattern=^withdraw_shielded src/tests/device-ids.ts');
    const start = new Date(batch.startedAt).toISOString(), end = new Date(batch.finishedAt).toISOString();
    assert.equal(start, batch.startedAt);
    assert.equal(end, batch.finishedAt);
    assert.ok(Date.parse(end) >= Date.parse(start));
    assert.equal(batch.wallSecondsApprox, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
  }
}
assert.equal(proofs.batches.length, 6);
assert.equal(proofs.proofCount, 24);
assert.deepEqual(proofs.proofIds, allProofs.sort());
assert.equal(new Set(proofs.proofIds).size, 24);
console.log(`PASS ${evidence.scenarios.length} account races, one two-account payment, ${offline.transcript.passed} offline cases, 24 account proofs, 73 deployed verifier hashes`);
