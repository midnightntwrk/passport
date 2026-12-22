// Run from contract with node --import tsx. Use two complete keyed builds.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { allCircuits, planWaves, VERIFIER_BYTE_BUDGET } from '../src/wallet/wave-deploy.ts';

const run = promisify(execFile);
const zkir = process.env.ZKIR_BIN ?? 'zkir-v3';
const [before, after] = process.argv.slice(2);
assert.ok(before && after, 'expected two managed account directories');
const names = allCircuits().sort();
const sha = data => createHash('sha256').update(data).digest('hex');

async function measure(directory) {
  const read = path => readFileSync(resolve(directory, path));
  const manifest = JSON.parse(read('compiler/contract-manifest.json'));
  const { expectedVk } = await import(pathToFileURL(resolve(directory, 'contract/index.js')).href);
  assert.deepEqual(Object.keys(expectedVk).sort(), names);
  const files = new Map();
  function asset(folder, name) {
    const data = read(folder + '/' + name);
    const hash = sha(data);
    assert.equal(hash, manifest[folder][name].hash, name);
    if (folder === 'keys') files.set(name.split('.')[0], data.length);
    return { hash, bytes: data.length };
  }
  async function circuit(name) {
    const ir = JSON.parse(read('zkir/' + name + '.zkir'));
    assert.deepEqual(ir.version, { major: 3, minor: 1 });
    const binary = asset('zkir', name + '.bzkir');
    const vk = asset('keys', name + '.verifier');
    assert.equal(vk.hash, expectedVk[name]);
    const { stdout, stderr } = await run(zkir, ['mock-compile', resolve(directory, 'zkir', name + '.zkir')]);
    const shape = /k=(\d+), rows=(\d+)/.exec(stdout + stderr);
    assert.ok(shape, name);
    return { instructions: ir.instructions.length, rows: +shape[2], k: +shape[1],
      zkirBytes: binary.bytes, verifierBytes: vk.bytes, verifierSha256: vk.hash };
  }
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < names.length) {
      const i = next++;
      results[i] = await circuit(names[i]);
    }
  }));
  const waves = {};
  for (const arm of ['jubjub', 'k256', 'p256']) {
    for (const mode of [0n, 1n]) {
      const plan = planWaves(files, arm, true, mode);
      assert.deepEqual(plan.flatMap(w => w.circuits).sort(), names);
      assert.ok(plan.every(w => w.verifierBytes <= VERIFIER_BYTE_BUDGET));
      waves[arm + '-' + mode] = plan.map(w => w.verifierBytes);
    }
  }
  const totals = {};
  for (const key of ['instructions', 'rows', 'zkirBytes', 'verifierBytes'])
    totals[key] = results.reduce((sum, r) => sum + r[key], 0);
  const toolchain = Object.fromEntries(['compiler-version', 'compiler-commit', 'language-version', 'runtime-version']
    .map(key => [key, manifest[key]]));
  return { toolchain, totals, waves, results };
}

const a = await measure(before), b = await measure(after);
assert.deepEqual(a.toolchain, b.toolchain);
console.log(JSON.stringify({ ...a.toolchain, zkir: (await run(zkir, ['--version'])).stdout.trim(),
  node: process.version, waveBudget: VERIFIER_BYTE_BUDGET, before: { totals: a.totals, waves: a.waves },
  after: { totals: b.totals, waves: b.waves }, circuits: Object.fromEntries(names.map((name, i) =>
    [name, { before: a.results[i], after: b.results[i] }])) }, null, 2));
