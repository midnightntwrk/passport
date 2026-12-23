#!/usr/bin/env node
// Long mode of src/tests/deposit-gas.ts: the default cases once, then each long
// campaign in its own process. One process for all of them exhausts the onchain
// runtime's WASM heap, which never shrinks.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const contract = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const file = 'src/tests/deposit-gas.ts';
const node = (env, args, options = {}) => spawnSync(process.execPath, ['--import', 'tsx', ...args, file],
  { cwd: contract, env: { ...process.env, ...env }, stdio: 'inherit', ...options });

const listing = node({ DEPOSIT_GAS_LONG_CASE: 'count' }, [], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
const count = Number(/^deposit-gas long cases: (\d+)$/m.exec(listing.stdout ?? '')?.[1]);
if (listing.status !== 0 || !Number.isSafeInteger(count) || count < 1) {
  console.error('Could not read the number of long cases');
  process.exit(1);
}

const runs = [{ label: 'default cases', env: {} }];
for (let i = 0; i < count; i++) runs.push({ label: `long case ${i}`, env: { DEPOSIT_GAS_LONG_CASE: String(i) } });
const failed = runs.filter(({ label, env }) => {
  console.log(`# deposit-gas: ${label}`);
  return node(env, ['--test']).status !== 0;
});
for (const { label } of failed) console.error(`deposit-gas ${label} failed`);
console.log(`${runs.length - failed.length}/${runs.length} deposit-gas processes passed`);
process.exit(failed.length ? 1 : 0);
