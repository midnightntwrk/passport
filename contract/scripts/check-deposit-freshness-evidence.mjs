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
const evidence = JSON.parse(readFileSync(resolve(contract, 'evidence/deposit-freshness/localnet.json')));
const manifest = JSON.parse(readFileSync(resolve(contract, 'contracts/managed/account/compiler/contract-manifest.json')));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const big = value => BigInt(value);

assert.equal(evidence.complete, true);
assert.equal(evidence.status, '');
assert.ok(Number.isSafeInteger(evidence.finalizedHeight));
assert.match(evidence.source, /^[0-9a-f]{40}$/);
execFileSync('git', ['merge-base', '--is-ancestor', evidence.source, 'HEAD'], { cwd: root });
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
console.log(`PASS ${evidence.scenarios.length} localnet outcomes, 73 deployed verifier hashes, source ${evidence.source}`);
