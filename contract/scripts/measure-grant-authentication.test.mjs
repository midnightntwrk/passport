// Exercise the inventory command with a tiny synthetic keyed manifest. These
// fixtures test capture plumbing, not cryptographic keys or circuit costs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scripts = dirname(fileURLToPath(import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');

for (const schema of [6, 7, 8]) test(`schema ${schema} measurement completes without Git and resolves evidence from contract rather than cwd`, () => {
  const count = { 6: 67, 7: 70, 8: 73 }[schema];
  const temporary = mkdtempSync(join(tmpdir(), 'passport-bootstrap-measure-'));
  const root = join(temporary, 'contract'), managed = join(root, 'contracts/managed/account');
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    for (const file of ['measure-grant-authentication.mjs', 'git-provenance.mjs'])
      copyFileSync(join(scripts, file), join(root, 'scripts', file));
    const { scripts: packageScripts } = JSON.parse(readFileSync(join(scripts, '../package.json'), 'utf8'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: packageScripts }));
    writeFileSync(join(root, 'package-lock.json'), '{}');
    const manifest = { 'runtime-version': 'test-fixture' }, expectedVk = {};
    const add = (directory, name, value) => {
      mkdirSync(join(managed, directory), { recursive: true });
      writeFileSync(join(managed, directory, name), value);
      (manifest[directory] ??= { type: 'directory' })[name] = { type: 'file', size: Buffer.byteLength(value), hash: sha(value) };
    };
    for (const name of ['activate_initial_passkey', 'authenticate_with_grant_jubjub', 'authenticate_with_grant_k256',
      ...(schema === 7 ? ['jubjub', 'k256', 'p256'].map(arm => 'rotate_device_with_' + arm) : []),
      ...(schema === 8 ? ['jubjub', 'k256', 'p256'].flatMap(arm =>
        ['propose_rotation_with_' + arm, 'confirm_rotation_with_' + arm]) : []),
      ...['jubjub', 'k256', 'p256'].map(arm => 'issue_auth_grant_with_' + arm), ...Array.from({ length: 61 }, (_, i) => `fixture_${i}`)]) {
      for (const [directory, extension] of [['zkir', 'zkir'], ['zkir', 'bzkir'], ['keys', 'prover'], ['keys', 'verifier']]) {
        const value = `${name}/${extension}: synthetic fixture\n`;
        add(directory, `${name}.${extension}`, value);
        if (extension === 'verifier') expectedVk[name] = sha(value);
      }
    }
    add('contract', 'index.js', `export const expectedVk = ${JSON.stringify(expectedVk)};\n`);
    mkdirSync(join(managed, 'compiler'));
    writeFileSync(join(managed, 'compiler/contract-info.json'), JSON.stringify({
      'compiler-version': 'test-fixture', 'language-version': 'fixture-language',
    }));
    writeFileSync(join(managed, 'compiler/contract-manifest.json'), JSON.stringify(manifest));
    for (const name of ['account.compact', 'account-p256.compact', 'account-bootstrap.compact', 'account-auth-grants.compact', 'account-auth-grant-use.compact', 'webauthn.compact'])
      writeFileSync(join(root, 'contracts', name), `// synthetic source fixture: ${name}\n`);
    const zkir = join(temporary, 'fixture-zkir');
    writeFileSync(zkir, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "test-fixture"; else echo "k=1, rows=1"; fi\n');
    chmodSync(zkir, 0o755);
    const env = { ...process.env, ZKIR_BIN: zkir };
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
    const scenarios = [
      { command: 'measure:grant-authentication', directory: schema === 6 ? 'evidence/grant-authentication' : `evidence/grant-authentication-schema${schema}` },
      { command: 'measure:grant-authentication', override: 'relative output', directory: 'relative output' },
      { command: 'measure:grant-authentication', override: join(temporary, 'absolute'), directory: join(temporary, 'absolute') },
      { override: 'direct-relative', directory: 'direct-relative' },
    ];
    for (const { command, directory, override } of scenarios) {
      if (override === undefined) delete env.EVIDENCE_DIR;
      else env.EVIDENCE_DIR = override;
      const options = { cwd: temporary, env, encoding: 'utf8', timeout: 30_000 };
      const run = command
        ? spawnSync('npm', ['--prefix', root, 'run', command], options)
        : spawnSync(process.execPath, [join(root, 'scripts/measure-grant-authentication.mjs')], options);
      assert.equal(run.error, undefined);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.ok(run.stdout.includes(`PASS keyed schema-${schema} inventory: ${count} circuits, ${4 * count + 1} manifest entries`));
      const result = JSON.parse(readFileSync(resolve(root, directory, 'circuit-sizes.json'), 'utf8'));
      assert.equal(result.gitCommit, null);
      assert.equal(result.gitStatus, null);
      assert.equal(result.schema, schema);
      assert.equal(result.languageVersion, 'fixture-language');
      assert.equal(result.circuits.length, count);
      assert.equal(result.manifest.verifiedFiles, 4 * count + 1);
      assert.equal(result.sources['contracts/webauthn.compact'], sha(readFileSync(join(root, 'contracts/webauthn.compact'))));
    }
    const historical = ['signed-bootstrap'];
    if (schema >= 7) historical.push('grant-authentication');
    if (schema >= 8) historical.push('grant-authentication-schema7');
    for (const name of historical) {
      const archive = join(root, 'evidence', name);
      mkdirSync(archive);
      writeFileSync(join(archive, 'circuit-sizes.json'), 'historical inventory');
      const refused = spawnSync('npm', ['--prefix', root, 'run', 'measure:grant-authentication'], {
        cwd: temporary, env: { ...env, EVIDENCE_DIR: archive }, encoding: 'utf8',
      });
      assert.equal(refused.status, 1);
      assert.ok(refused.stderr.includes(`${name} inventories are historical`));
      assert.equal(readFileSync(join(archive, 'circuit-sizes.json'), 'utf8'), 'historical inventory');
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
