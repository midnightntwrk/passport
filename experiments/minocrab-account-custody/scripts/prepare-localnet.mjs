// The native port implements the historical 52-circuit ABI. Its client must
// use the same wallet, package lock and contract as the comparison oracle.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const { commit } = JSON.parse(readFileSync(join(root, 'reference/provenance.json'), 'utf8'));
if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Expected a pinned Passport commit');
const artifacts = join(root, 'artifacts');
const client = join(artifacts, 'contract');
const marker = '.passport-revision';
if (!existsSync(client)) {
    const archive = execFileSync('git', ['archive', '--format=tar', commit, 'contract'], {
        cwd: join(root, '../..'), maxBuffer: 16 * 1024 * 1024,
    });
    mkdirSync(artifacts, { recursive: true });
    const stage = mkdtempSync(join(artifacts, 'passport-'));
    execFileSync('tar', ['-xf', '-', '-C', stage], { input: archive });
    writeFileSync(join(stage, 'contract', marker), commit + '\n');
    renameSync(join(stage, 'contract'), client);
    rmdirSync(stage);
}
if (readFileSync(join(client, marker), 'utf8').trim() !== commit) {
    throw new Error('Different localnet client in artifacts/contract. Move it aside and retry.');
}
console.log('Using Passport', commit, 'in', client);
