#!/usr/bin/env node
// Validate a focused localnet payment receipt before recording finality.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const contract = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(contract, '..');
const [input = resolve(contract, 'evidence/unshielded-contract-payments/localnet-stale.json'),
  output = resolve(contract, 'evidence/deposit-freshness/payment-localnet.json'),
  raceFile = resolve(contract, 'evidence/deposit-freshness/localnet.json')] = process.argv.slice(2);
const payment = JSON.parse(readFileSync(input));
const race = JSON.parse(readFileSync(raceFile));
const manifest = JSON.parse(readFileSync(resolve(contract, 'contracts/managed/account/compiler/contract-manifest.json')));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const strip = value => value.replace(/^0x/, '');
const big = value => BigInt(value);

assert.equal(payment.verdict, 'PASS');
const provenance = payment.details.provenance;
assert.equal(provenance.gitStatus, '');
execFileSync('git', ['merge-base', '--is-ancestor', provenance.gitCommit, 'HEAD'], { cwd: root });
for (const [file, digest] of Object.entries(provenance.sources)) {
  const content = execFileSync('git', ['show', `${provenance.gitCommit}:contract/${file}`], { cwd: root });
  assert.equal(hash(content), digest, file);
}
const verifiers = provenance.deployment.verifierKeySha256;
assert.equal(Object.keys(verifiers).length, 73);
for (const [name, digest] of Object.entries(verifiers)) {
  assert.equal(hash(readFileSync(resolve(contract, 'contracts/managed/account/keys', `${name}.verifier`))), digest, name);
  assert.equal(manifest.keys[`${name}.verifier`].hash, digest, name);
}
const [deployment, credit, transfer] = payment.details.observations;
assert.equal(payment.details.observations.length, 3);
assert.equal(deployment.payerSchema, '10');
assert.equal(deployment.payeeSchema, '10');
assert.equal(transfer.status, 'SucceedEntirely');
assert.ok(big(transfer.fees.paidFees) > 0n);
assert.deepEqual(transfer.before, credit.afterDeposit);
assert.deepEqual(transfer.segments.map(segment => segment.calls), [[
  { address: deployment.payer, circuit: 'withdraw_unshielded_to_contract_with_k256' },
  { address: deployment.payee, circuit: 'deposit_unshielded' },
]]);
for (let index = 0; index < 2; index++) {
  const before = transfer.before[index], after = transfer.after[index];
  assert.equal(big(after.balance), big(before.balance) + (index ? 10n : -10n));
  assert.equal(after.balance, after.mirror);
  assert.equal(big(after.round), big(before.round) + 1n);
  assert.equal(big(after.authNonce), big(before.authNonce) + (index ? 0n : 1n));
}

async function rpc(method, params) {
  const response = await fetch('http://127.0.0.1:9944/', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  assert.ok(response.ok, method);
  const result = await response.json();
  assert.ok('result' in result, method);
  return result.result;
}
async function canonicalBlock(blockHash) {
  const number = Number.parseInt((await rpc('chain_getHeader', [blockHash])).number, 16);
  assert.equal(strip(await rpc('chain_getBlockHash', [number])), strip(blockHash));
  return number;
}
const genesis = await rpc('chain_getBlockHash', [0]);
assert.equal(genesis, race.genesis);
const depositBlockHeight = await canonicalBlock(credit.deposit.blockHash);
const paymentBlockHeight = await canonicalBlock(transfer.blockHash);
assert.equal(paymentBlockHeight, transfer.blockHeight);
assert.ok(depositBlockHeight < paymentBlockHeight);
assert.ok(await canonicalBlock(provenance.deployment.blockHash) < paymentBlockHeight);
const finalizedHead = await rpc('chain_getFinalizedHead', []);
const finalizedHeight = await canonicalBlock(finalizedHead);
assert.ok(paymentBlockHeight <= finalizedHeight);
payment.validation = { genesis, nodeVersion: await rpc('system_version', []), finalizedHead, finalizedHeight,
  depositBlockHeight, paymentBlockHeight, sourceHashesChecked: Object.keys(provenance.sources).length,
  deployedVerifierHashesChecked: Object.keys(verifiers).length };
writeFileSync(output, JSON.stringify(payment, null, 2) + '\n');
console.log(`PASS payment receipt and 73 keys at source ${provenance.gitCommit}, fee ${transfer.fees.paidFees}`);
