#!/usr/bin/env node
// Public evidence is allowlisted. Private profiles and raw service/fixture logs
// stay in a separate temporary directory and are removed after the run.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signedBootstrapFailureCheckpoint, viewingRecoveryFailureCheckpoint } from './ci-localnet-diagnostics.mjs';

const contract = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const project = process.env.CI_COMPOSE_PROJECT;
assert.match(project ?? '', /^passport-ci-[a-z0-9-]+$/, 'use a unique passport-ci- project');
const compose = ['compose', '-p', project, '-f', resolve(contract, 'infra/docker-compose.ci.yml')];
const children = new Set();
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  interrupted = true;
  for (const child of children) { try { process.kill(-child.pid, signal); } catch {} }
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const commands = [];
let privateDirectory;
let outputDirectory;
let env = { ...process.env, APP__INFRA__SECRET: 'unused-cleanup' };

async function run(label, executable, args, timeoutMs = 120_000) {
  const start = Date.now();
  const log = privateDirectory ? createWriteStream(resolve(privateDirectory, `${label}.log`), { mode: 0o600 }) : null;
  let stdout = '';
  const child = spawn(executable, args, { cwd: contract, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.stdout.on('data', chunk => { log?.write(chunk); if (stdout.length < 4_000_000) stdout += chunk; });
  child.stderr.on('data', chunk => log?.write(chunk));
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, timeoutMs);
  const result = await new Promise(resolve => {
    child.on('error', () => resolve({ code: null, signal: null, spawnError: true }));
    child.on('close', (code, signal) => resolve({ code, signal, spawnError: false }));
  });
  clearTimeout(timer); children.delete(child); log?.end();
  const record = { label, command: [executable, ...args], elapsedMs: Date.now() - start,
    ...result, timedOut, status: result.code === 0 && !timedOut ? 'PASS' : 'FAIL' };
  // Raw TAP and Docker logs can contain witness data. Only copy known markers.
  if (label === 'grant-authentication-proofs') {
    const last = [...stdout.matchAll(/^# registry-proof (\d+) (\d+) (prove|apply|complete)$/gm)].at(-1);
    if (last) record.registry = { transaction: Number(last[1]), calls: Number(last[2]), phase: last[3] };
  }
  if (label.startsWith('shielded-')) {
    const pattern = /^(?:# )?withdrawal-(start|proof) (withdraw_shielded(?:_to_contract)?_with(?:_grant)?_(?:jubjub|k256|p256)) (exact|change)$/gm;
    const last = [...stdout.matchAll(pattern)].at(-1);
    if (last) record.withdrawal = { phase: last[1], circuit: last[2], spend: last[3] };
    const reason = stdout.match(/^(?:# )?withdrawal-failure (http-\d{3}|aborted|transport|provider)$/m);
    if (reason) record.proofFailure = reason[1];
  }
  if (label === 'signed-bootstrap' && record.status === 'FAIL') {
    // The child writes its failure receipt in the private fixture directory.
    // Extract only a fixed stage and counts before that directory is removed.
    try {
      const report = JSON.parse(await readFile(resolve(env.EVIDENCE_DIR, 'signed-bootstrap-conformance.json'), 'utf8'));
      const checkpoint = signedBootstrapFailureCheckpoint(report);
      if (checkpoint) record.bootstrap = checkpoint;
    } catch { /* A missing receipt must not replace the original failure. */ }
  }
  if (label.startsWith('viewing-') && record.status === 'FAIL') {
    try {
      const report = JSON.parse(await readFile(resolve(privateDirectory, 'fixture/receipt.json'), 'utf8'));
      const checkpoint = viewingRecoveryFailureCheckpoint(report, label.slice('viewing-'.length));
      if (checkpoint) record.recovery = checkpoint;
    } catch { /* A missing private receipt must not replace the original failure. */ }
  }
  if (label.startsWith('viewing-') || label === 'signed-bootstrap') {
    record.transactionTtlMs = Number(env.TX_TTL_MS);
  }
  if (record.status === 'FAIL' && env.MIDNIGHT_PROOF_CONTAINER) {
    const state = spawnSync('docker', ['inspect', '--format', '{{.State.OOMKilled}}', env.MIDNIGHT_PROOF_CONTAINER],
      { encoding: 'utf8', timeout: 5_000 });
    if (state.status === 0 && /^(true|false)$/.test(state.stdout.trim())) {
      record.proverOomKilled = state.stdout.trim() === 'true';
    }
  }
  commands.push(record);
  if (outputDirectory) await writeFile(resolve(outputDirectory, 'localnet-commands.json'), JSON.stringify(commands, null, 2));
  console.log(`${label}: ${record.status} (${record.elapsedMs} ms)`);
  assert.equal(record.status, 'PASS', `${label} failed; exit=${result.code}, signal=${result.signal}, timeout=${timedOut}`);
  return stdout;
}
async function cleanup() {
  await run('cleanup', 'docker', [...compose, 'down', '--volumes', '--remove-orphans', '--timeout', '10']);
}
if (process.argv[2] === 'cleanup') {
  const path = resolve(process.env.CI_EVIDENCE_DIR ?? '.', 'localnet/result.json');
  const result = await readFile(path, 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (result?.project === project && result?.ownedProject === true) await cleanup();
  else console.log('No project owned by this run to clean up.');
} else {
  assert.equal(process.argv[2], undefined, 'unexpected argument');
  assert.ok(isAbsolute(process.env.CI_EVIDENCE_DIR ?? ''), 'set an absolute CI_EVIDENCE_DIR');
  outputDirectory = resolve(process.env.CI_EVIDENCE_DIR, 'localnet');
  await mkdir(outputDirectory, { recursive: false });
  privateDirectory = await mkdtemp(resolve(tmpdir(), 'passport-ci-private-'));
  env = { ...env, APP__INFRA__SECRET: randomBytes(32).toString('hex'), MIDNIGHT_NETWORK: 'local',
    WALLET_SEED: '0'.repeat(63) + '1', PROOF_SERVER_URL: 'http://127.0.0.1:6300',
    INDEXER_URL: 'http://localhost:8088/api/v4/graphql', MIDNIGHT_INDEXER_URL: 'http://localhost:8088/api/v4/graphql',
    INDEXER_WS_URL: 'ws://localhost:8088/api/v4/graphql/ws',
    MIDNIGHT_NODE_CONTAINER: `${project}-node-1`, MIDNIGHT_PROOF_CONTAINER: `${project}-proof-server-1` };
  const evidence = { version: 1, status: 'RUNNING', project, startedAt: new Date().toISOString(),
    scope: 'Full keyed build, two native-prover/SDK controls, shielded withdrawal account proof generation, a proof-verified in-memory grant-authentication resolver, three-process JubJub guardian recovery, and signed-bootstrap activation with a software P-256 passkey. No physical browser ceremony, full localnet matrix, or complete wallet-recovery claim.' };
  const save = () => writeFile(resolve(outputDirectory, 'result.json'), JSON.stringify(evidence, null, 2));
  async function jsonPost(url, body) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) });
    assert.ok(response.ok); const bodyResult = await response.json();
    assert.equal(bodyResult.error, undefined); assert.equal(bodyResult.errors, undefined); return bodyResult;
  }
  const rpc = async (method, params = []) => (await jsonPost('http://localhost:9944', { jsonrpc: '2.0', id: 1, method, params })).result;
  async function until(label, probe) {
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline && !interrupted) {
      try { const result = await probe(); if (result) return result; } catch {}
      await delay(2_000);
    }
    throw new Error(`${label} did not become ready within 300 seconds`);
  }
  let ownedProject = false;
  let ownedPrivateState = false;
  try {
    await save();
    const privateState = resolve(contract, 'midnight-level-db');
    const existing = await lstat(privateState).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    assert.equal(existing, null, 'refuse pre-existing midnight-level-db; use a fresh checkout');
    ownedPrivateState = true;
    const volumes = await run('preflight-volumes', 'docker', ['volume', 'ls', '--quiet', '--filter', `label=com.docker.compose.project=${project}`]);
    const containers = await run('preflight-containers', 'docker', [...compose, 'ps', '--all', '--quiet']);
    assert.equal(volumes.trim(), '', 'refuse pre-existing CI volumes');
    assert.equal(containers.trim(), '', 'refuse pre-existing CI containers');
    ownedProject = true;
    evidence.ownedProject = true;
    await save();
    await run('pull-pinned-images', 'docker', [...compose, 'pull'], 600_000);
    // Proof-only tests use an in-memory ledger. Leave the node and indexer
    // stopped until the recovery journey needs them.
    await run('start-prover', 'docker', [...compose, 'up', '-d', 'proof-server']);
    const proverReady = () => until('proof server', async () => {
      // Fixed loopback development service, no credentials, and no redirects.
      const response = await fetch('http://localhost:6300/version', { signal: AbortSignal.timeout(2_000), redirect: 'error' });
      return response.ok ? response.text() : null;
    });
    evidence.proverVersion = await proverReady();
    assert.match(evidence.proverVersion, /\b9\.0\.2\b/);
    async function freshProver(batch) {
      await run(`restart-before-${batch}`, 'docker', [...compose, 'restart', 'proof-server']);
      assert.equal(await proverReady(), evidence.proverVersion);
    }
    evidence.images = [];
    async function recordImage(service) {
      const id = (await run(`identity-${service}`, 'docker', [...compose, 'ps', '--quiet', service])).trim();
      assert.ok(id);
      const info = (await run(`inspect-${service}`, 'docker', ['inspect', '--format',
        '{{json .Config.Image}}|{{json .Image}}', id])).trim().split('|').map(JSON.parse);
      const image = JSON.parse(await run(`image-${service}`, 'docker', ['image', 'inspect', info[1], '--format',
        '{{json .RepoDigests}}']));
      evidence.images.push({ service, configuredImage: info[0], imageId: info[1], repoDigests: image });
    }
    await recordImage('proof-server');
    await save();
    const proverOutput = await run('native-prover-controls', process.execPath,
      ['--import', 'tsx', '--test', '--test-reporter=tap', 'src/tests/change-qualification.ts'], 300_000);
    assert.match(proverOutput, /# tests 2\b/); assert.match(proverOutput, /# pass 2\b/); assert.match(proverOutput, /# fail 0\b/);
    await writeFile(resolve(outputDirectory, 'native-prover-controls.log'), proverOutput);
    // Start a fresh client and prover for each four-proof batch so neither
    // process retains the previous arm's large proving keys and buffers.
    const proofs = [];
    for (const arm of ['jubjub', 'k256', 'p256']) {
      env.PASSPORT_PROVE_WITHDRAWALS = arm;
      for (const role of ['grant', 'owner']) {
        const label = `shielded-${role}-proofs-${arm}`;
        await freshProver(label);
        const grant = role === 'grant';
        const suite = grant ? ['src/tests/grants-offline.ts']
          : ['--test', '--test-reporter=tap', '--test-name-pattern=^withdraw_shielded', 'src/tests/device-ids.ts'];
        const output = await run(label, process.execPath, ['--import', 'tsx', ...suite], arm === 'p256' ? 900_000 : 450_000);
        assert.match(output, grant ? /^\s*[1-9]\d* passed, 0 failed \(6 shielded grant circuits\)\s*$/m : /^# fail 0$/m,
          `missing successful ${label} summary`);
        const batch = Array.from(output.matchAll(/^(?:# )?withdrawal-proof (\w+) (exact|change)$/gm),
          ([, circuit, spend]) => `${circuit} ${spend}`).sort();
        const expected = ['', '_to_contract'].flatMap(dest => ['exact', 'change'].map(spend =>
          `withdraw_shielded${dest}_with${grant ? '_grant' : ''}_${arm} ${spend}`));
        assert.deepEqual(batch, expected.sort(), `missing or duplicate proofs for ${label}`);
        proofs.push(...batch);
      }
    }
    delete env.PASSPORT_PROVE_WITHDRAWALS;
    await writeFile(resolve(outputDirectory, 'shielded-withdrawals.json'), JSON.stringify({
      layer: 'account proof generation only', proofs: proofs.sort(), refusals: 'generated runtime only',
    }, null, 2));
    await freshProver('grant-authentication');
    env.PASSPORT_GRANT_PROOF_SERVER = env.PROOF_SERVER_URL;
    // The schema 9 run (50830303069) hit the old 20-minute limit here.
    const registryProofs = await run('grant-authentication-proofs', process.execPath,
      ['--import', 'tsx', '--test', '--test-reporter=tap', 'src/tests/grant-authentication-registry.ts'], 2_400_000);
    assert.match(registryProofs, /# tests 1\b/);
    assert.match(registryProofs, /# pass 1\b/);
    assert.match(registryProofs, /# fail 0\b/);
    assert.ok(registryProofs.includes('in-memory ledger verified all successful contract proofs'));
    const updates = Array.from(registryProofs.matchAll(/^# grant-action (.+)$/gm), m => JSON.parse(m[1]));
    assert.deepEqual(updates.map(update => update.arm).sort(), ['jubjub', 'k256']);
    for (const update of updates) {
      assert.deepEqual(Object.keys(update).sort(), ['arm', 'account', 'grantId', 'caller', 'action', 'operation',
        'argumentsHash', 'previousResolver', 'resolver', 'nonceBefore', 'nonceAfter', 'roundBefore', 'roundAfter', 'custodyUnchanged'].sort());
      assert.equal(update.custodyUnchanged, true);
      assert.equal(update.action, 'set_resolver');
      assert.equal(update.nonceAfter - update.nonceBefore, 1);
      assert.equal(BigInt(update.roundAfter) - BigInt(update.roundBefore), 1n);
    }
    await writeFile(resolve(outputDirectory, 'grant-authentication.json'),
      JSON.stringify({ status: 'PASS', layer: 'proof-verified in-memory ledger', updates }, null, 2));

    await freshProver('recovery');
    await run('start-node', 'docker', [...compose, 'up', '-d', 'node']);
    evidence.genesisHash = await until('node block production', async () => {
      const head = await rpc('chain_getHeader');
      return Number.parseInt(head.number, 16) >= 2 ? await rpc('chain_getBlockHash', [0]) : null;
    });
    // This indexer can exit when started before block 1 exists.
    await run('start-indexer', 'docker', [...compose, 'up', '-d', 'indexer']);
    evidence.indexedAnchor = await until('matching indexed node head', async () => {
      const data = await jsonPost('http://localhost:8088/api/v4/graphql', { query: '{ block { height hash } }' });
      const block = data.data?.block;
      if (!block || block.height < 2) return null;
      const hash = await rpc('chain_getBlockHash', [block.height]);
      assert.equal(hash.replace(/^0x/, ''), block.hash.replace(/^0x/, '')); return block;
    });
    evidence.nodeVersion = await rpc('system_version');
    evidence.runtimeVersion = await rpc('state_getRuntimeVersion');
    await recordImage('node');
    await recordImage('indexer');
    await save();
    // The SDK fixes an intent's TTL before proving; a slow on-node proof can
    // exhaust the 60-second reference default before fee balancing/submission.
    env = { ...env, TX_TTL_MS: '300000' };
    const fixture = resolve(privateDirectory, 'fixture');
    for (const phase of ['provision', 'restore', 'finalise-spend']) {
      const text = await run(`viewing-${phase}`, process.execPath,
        ['--import', 'tsx', 'src/tests/viewing-recovery-localnet.ts', phase, fixture], 1_800_000);
      assert.ok(text.includes(`viewing-recovery-localnet ${phase}: PASS`));
    }
    const receipt = JSON.parse(await readFile(resolve(fixture, 'receipt.json'), 'utf8'));
    assert.equal(receipt.status, 'PASS'); assert.equal(receipt.steps.length, 3);
    const restore = receipt.steps.find(step => step.phase === 'restore');
    assert.equal(restore?.publicCommitmentFound, true);
    assert.equal(restore?.recoveryCoordinatesAbsent, true);
    assert.equal(receipt.transactions.length, 10); assert.equal(new Set(receipt.transactions.map(t => t.txId)).size, 10);
    assert.equal(receipt.deployment.genesisHash, evidence.genesisHash.replace(/^0x/, ''));
    assert.ok(receipt.deployment.verifiers.length > 0);
    assert.ok(receipt.deployment.verifiers.every(key => key.identical));
    for (const tx of receipt.transactions) {
      assert.equal(tx.status, 'SUCCESS'); assert.ok(tx.identifiers.includes(tx.txId));
      assert.equal(tx.nodeBlockHash.replace(/^0x/, ''), tx.raw.block.hash.replace(/^0x/, ''));
    }
    // The receipt schema contains public identifiers, assertions, and hashes.
    // No other file from the fixture directory is copied to public evidence.
    await writeFile(resolve(outputDirectory, 'receipt.json'), JSON.stringify(receipt, null, 2));
    // The three recovery phases proved on the same server. Release their
    // retained keys and buffers before the independent signed-bootstrap run.
    await freshProver('signed-bootstrap');
    const bootstrapDirectory = resolve(privateDirectory, 'signed-bootstrap');
    env = { ...env, EVIDENCE_DIR: bootstrapDirectory,
      SIGNED_BOOTSTRAP_EXPECTED_GENESIS: evidence.genesisHash,
      CI_BOOTSTRAP_PROVER_RESTART: '1' };
    const bootstrapOutput = await run('signed-bootstrap', process.execPath,
      ['--import', 'tsx', 'src/tests/signed-bootstrap-conformance.ts'], 1_800_000);
    assert.ok(bootstrapOutput.includes('◆ signed bootstrap: fresh proofs and on-node activation: PASS'));
    const bootstrap = JSON.parse(await readFile(resolve(bootstrapDirectory, 'signed-bootstrap-conformance.json'), 'utf8'));
    assert.equal(bootstrap.verdict, 'PASS');
    assert.equal(bootstrap.details.ciProverRestarts, bootstrap.details.transactions.length + 1);
    assert.ok(bootstrap.details.samples.some(sample => /\/activate_initial_passkey(?:\?|$)/.test(sample.keyLocation)));
    for (const arm of ['p256', 'k256']) {
      const label = `publish_recovery_session_with_${arm}`;
      assert.ok(bootstrap.details.samples.some(sample => sample.label === label && sample.keyLocation.split('?')[0].endsWith('/' + label)));
      assert.ok(bootstrap.details.transactions.some(tx => tx.label === label && tx.status === 'SUCCESS'));
    }
    assert.ok(bootstrap.details.transactions.every(tx => tx.status === 'SUCCESS'));
    // Copy only the public result, never the retained onboarding approval.
    await writeFile(resolve(outputDirectory, 'signed-bootstrap.json'), JSON.stringify(bootstrap, null, 2));
    evidence.status = 'PASS';
  } catch (error) {
    evidence.status = 'FAIL';
    // Do not include child stdout, private JSON, or environment values here.
    evidence.failure = error instanceof Error ? error.message : 'localnet failure';
    process.exitCode = 1;
  } finally {
    if (ownedProject) {
      try { await cleanup(); evidence.cleanup = 'PASS'; }
      catch { evidence.cleanup = 'FAIL'; evidence.status = 'FAIL'; process.exitCode = 1; }
    }
    await rm(privateDirectory, { recursive: true, force: true });
    if (ownedPrivateState) await rm(resolve(contract, 'midnight-level-db'), { recursive: true, force: true });
    evidence.finishedAt = new Date().toISOString();
    await save();
  }
}
