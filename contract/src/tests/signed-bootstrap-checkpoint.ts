// Uses real ledger state/VK decoding and the SDK submission pipeline. Provider
// transport/proving seams are mocks; these checks do not establish finality.
import { LedgerTransaction, type FinalizedTx } from '@midnightntwrk/midnight-js-types';
import { ProviderFailedError } from '@midnightntwrk/midnight-js-contracts';
import { contractRead, simulateProof, simulateBalance } from './sdk-fixtures.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CompiledContract } from '@midnightntwrk/compact-js';
import test from 'node:test';
import { ContractState as RuntimeContractState, ChargedState, CompactTypeUnsignedInteger, StateValue, createConstructorContext } from '@midnight-ntwrk/compact-runtime';
import {
  ContractDeploy, ContractMaintenanceAuthority, ContractOperation, ContractState, Intent, Transaction,
  sampleSigningKey, signatureVerifyingKey, sampleEncryptionPublicKey, type SigningKey,
} from '@midnightntwrk/ledger-v9';
import { allCircuits, armCircuits, planWaves, resumeAccountInWaves, VERIFIER_BYTE_BUDGET, type WaveDeploymentCheckpoint } from '../wallet/wave-deploy.js';
import { Contract, pureCircuits } from '../wallet/contract.js';
import { emptyCoinStore, makeWitnesses } from '../wallet/witnesses.js';
import { CustodyAccount } from '../wallet/account.js';
import { AccountBundleError } from '../wallet/account-bundle.js';
import { generateEncKeyPair } from '../wallet/inbox.js';
import { fieldToBytes } from '../wallet/recovery.js';
import { recoveryKeyHash } from '../wallet/recovery-gate.js';
import { readAccountLedger } from '../wallet/account-ledger.js';
import { k256DeviceEnvelopeError as deviceEnvelopeError, k256DeviceReportingEnvelope } from './k256-fixtures.js';
import { TEST_RP, TEST_ORIGIN } from './p256-fixtures.js';
import {
  TemporaryBootstrapKey, createSignedBootstrapRecord, deriveBootstrapNetwork, deserializeSignedBootstrapRecord,
  serializeSignedBootstrapRecord, signedBootCommitment, signedBootstrapPolicy,
} from '../wallet/signed-bootstrap.js';
import { JubjubDevice, K256Device } from '../wallet/signer.js';

const immediate = { observationTimeoutMs: 0, pollIntervalMs: 1 };
const shortObservation = { observationTimeoutMs: 20, pollIntervalMs: 1 };
// Allow delayed-visibility fixtures to tolerate timer scheduling under CI load.
const observationGrace = { observationTimeoutMs: 1_000, pollIntervalMs: 1 };
// These tests compare two distinct serialised verifier keys without proving.
// Use the same committed fixture directory as the grant-authentication tests.
const fixtures = new URL('../../../experiments/redjubjub-wallet-rs/contracts/managed/schnorr-wallet/keys/', import.meta.url);
const verifier = new Uint8Array(readFileSync(new URL('deposit.verifier', fixtures)));
const otherVerifier = new Uint8Array(readFileSync(new URL('withdraw.verifier', fixtures)));
function operation(bytes = verifier) {
  const result = new ContractOperation(); result.verifierKey = bytes; return result;
}
async function fixture(bootstrapMode = 1n, historicalSignedFirst = false, schema = 10n,
  preserveCurrentLayout = false) {
  const key = sampleSigningKey();
  const birth = await new Contract(makeWitnesses()).initialState(
    createConstructorContext(emptyCoinStore(), { bytes: new Uint8Array(32) }),
    new Uint8Array(32).fill(1), new Uint8Array(32), pureCircuits.recovery_key_hash_with_jubjub(pureCircuits.compute_public_point_with_jubjub(1n)),
    new Uint8Array(64), 60n, bootstrapMode, new Uint8Array(32).fill(Number(bootstrapMode)), new Uint8Array(32).fill(1),
  );
  if (schema < 10n) {
    // A legacy layout must be rejected before reading fields at shifted
    // indices. The same-layout fixture checks the version guard separately.
    const cells = birth.currentContractState.data.state.asArray()!.flatMap(row => row.asArray()!);
    const uint32 = new CompactTypeUnsignedInteger(0xffff_ffffn, 4);
    cells[5] = StateValue.newCell({ alignment: uint32.alignment(), value: uint32.toValue(schema) });
    if (schema < 8n) {
      const uint8 = new CompactTypeUnsignedInteger(0xffn, 1);
      if (schema < 7n) cells[8] = StateValue.newCell({ alignment: uint8.alignment(), value: uint8.toValue(0n) });
      const uint64 = new CompactTypeUnsignedInteger(0xffff_ffff_ffff_ffffn, 8);
      cells[9] = StateValue.newCell({ alignment: uint64.alignment(), value: uint64.toValue(0n) });
    }
    const sizes = preserveCurrentLayout ? [5, 15, 15] : schema >= 8n ? [4, 15, 15] :
      schema === 7n ? [1, 15, 15] : schema === 6n ? [14, 15] : [12, 15];
    const row = (values: StateValue[]) => values.reduce((a, v) => a.arrayPush(v), StateValue.newArray());
    birth.currentContractState.data = new ChargedState(row(sizes.map(n => row(cells.splice(0, n)))));
  }
  const initial = new ContractState();
  initial.data = ContractState.deserialize(birth.currentContractState.serialize()).data;
  initial.maintenanceAuthority = new ContractMaintenanceAuthority([signatureVerifyingKey(key)], 1, 0n);
  initial.setOperation('deposit_unshielded', operation());
  if (historicalSignedFirst) initial.setOperation('activate_initial_passkey', operation());
  const deploy = new ContractDeploy(initial);
  const checkpoint: WaveDeploymentCheckpoint = { version: 1, address: String(deploy.address),
    initialState: initial.serialize(), deploymentIntent: Intent.new(new Date(Date.now() + 60000)).addDeploy(deploy).serialize(),
    privateStateId: 'bootstrap-checkpoint-test', firstArm: 'p256', retireAuthority: true };
  return { checkpoint, key, initial, ...transport(initial, key) };
}

function transport(initial?: ContractState, key?: SigningKey) {
  let live = initial && ContractState.deserialize(initial.serialize());
  let storedKey = key;
  const submitted: FinalizedTx[] = [];
  const scopes: string[] = [];
  let submit = async (_payload: FinalizedTx): Promise<string> => { throw new Error('unexpected submission'); };
  const providers = {
    config: { networkId: 'undeployed', ttlSeconds: 60 },
    zkConfigProvider: { getArtifactRuntimeVersion: async () => '0.22.0', getVerifierKey: async () => verifier },
    publicDataProvider: { queryLatestProtocolVersion: async () => 2_000_000,
      queryBlock: async () => ({ height: 0, hash: '01'.repeat(32), protocolVersion: 2_000_000 }),
      queryContractState: async () => live && contractRead(live),
      watchForTxData: async (_id: string) => ({ era: 'v9', tx: submitted.at(-1), status: 'SucceedEntirely' }) },
    privateStateProvider: {
      getSigningKey: async () => storedKey,
      forContract(address: string) { scopes.push(address); return this; },
      async setSigningKey() {}, async set() {},
    },
    proofProvider: { supportedEras: ['v9'], proveTx: simulateProof },
    walletProvider: { supportedEras: ['v9'], balanceTx: simulateBalance,
      getCoinPublicKey: () => '00'.repeat(32), getEncryptionPublicKey: () => sampleEncryptionPublicKey() },
    midnightProvider: { supportedEras: ['v9'], submitTx: async (payload: FinalizedTx) => { submitted.push(payload); return submit(payload); } },
  };
  return { providers, submitted, scopes, setSubmit: (fn: typeof submit) => { submit = fn; },
    live: () => live!, setLive: (value: ContractState | undefined) => { live = value; },
    setKey: (value: typeof key | undefined) => { storedKey = value; } };
}

function deployment(payload: FinalizedTx) {
  const actions = [...payload.deserialize({ v9: Transaction }).intents.values()].flatMap(intent => intent.actions);
  assert.equal(actions.length, 1);
  assert.ok(actions[0] instanceof ContractDeploy);
  return actions[0];
}

for (const schema of [4n, 5n, 6n, 7n, 8n, 9n]) test(`B11: schema ${schema} checkpoint is rejected before submission`, async () => {
  const f = await fixture(1n, true, schema);
  await assert.rejects(resumeAccountInWaves(f.providers, f.checkpoint, immediate),
    /expected a schema 10 account layout/);
  assert.equal(f.submitted.length, 0);
});

test('B11: current-shape checkpoint with old version is rejected before submission', async () => {
  const f = await fixture(1n, true, 9n, true);
  await assert.rejects(resumeAccountInWaves(f.providers, f.checkpoint, immediate),
    /schema 10 required, found 9/);
  assert.equal(f.submitted.length, 0);
});

test('B11: a complete retired deployment resumes without its erased maintenance key', async () => {
  const f = await fixture();
  for (const id of allCircuits()) f.live().setOperation(id, operation());
  f.live().maintenanceAuthority = new ContractMaintenanceAuthority([], 1, 6n);
  // Actual ledger API supplies named operations and raw VKs as expected.
  assert.deepEqual(f.live().operations().sort(), allCircuits().sort());
  assert.deepEqual(f.live().operation('activate_initial_passkey')!.verifierKey, verifier);
  f.setKey(undefined);
  assert.equal(await resumeAccountInWaves(f.providers, f.checkpoint), f.checkpoint.address);
});

test('B11: partial deployment cannot proceed after key loss or premature authority retirement', async () => {
  const f = await fixture(); f.setKey(undefined);
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint), /no usable maintenance/);
  f.setKey(f.key); f.live().maintenanceAuthority = new ContractMaintenanceAuthority([], 1, 1n);
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint), /no usable maintenance/);
  f.setLive(undefined); f.setKey(undefined);
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint, immediate), /missing retained maintenance key/);
});

test('B11: checkpoint identity, installed verifier substitutions and extra operations reject before submission', async () => {
  const f = await fixture();
  await assert.rejects(() => resumeAccountInWaves(f.providers, { ...f.checkpoint, address: '00'.repeat(32) }), /address mismatch/);
  const alteredInitial = ContractState.deserialize(f.checkpoint.initialState);
  alteredInitial.setOperation('activate_initial_passkey', operation());
  await assert.rejects(() => resumeAccountInWaves(f.providers, { ...f.checkpoint, initialState: alteredInitial.serialize() }), /initial state mismatch/);
  f.live().setOperation('activate_initial_passkey', operation(otherVerifier));
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint), /unexpected deployed verifier/);
  f.setLive(ContractState.deserialize(f.initial.serialize()));
  f.live().setOperation('unexpected_takeover', operation());
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint), /unexpected deployed verifier/);
});

test('B11: maintenance identity and configured retirement policy are checked even for complete rosters', async () => {
  const f = await fixture(); f.setKey(sampleSigningKey());
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint), /does not match deployment checkpoint/);
  f.setKey(f.key);
  for (const id of allCircuits()) f.live().setOperation(id, operation());
  f.live().maintenanceAuthority = new ContractMaintenanceAuthority([signatureVerifyingKey(sampleSigningKey())], 1, 3n);
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint), /deployed maintenance authority/);
  f.live().maintenanceAuthority = new ContractMaintenanceAuthority([], 1, 4n);
  await assert.rejects(() => resumeAccountInWaves(f.providers, { ...f.checkpoint, retireAuthority: false }), /unexpected retired/);
});

test('mode-0 wave 1 prioritises usable first-arm operations; mode 1 prioritises signed activation', () => {
  const sizes = new Map(allCircuits().map(id => [id, Math.floor(VERIFIER_BYTE_BUDGET / 9)]));
  for (const arm of ['jubjub', 'k256', 'p256'] as const) {
    const legacy = planWaves(sizes, arm), signed = planWaves(sizes, arm, true, 1n);
    assert.deepEqual(legacy, planWaves(sizes, arm, true, 0n), 'default remains legacy mode');
    assert.equal(legacy[0].circuits.includes('activate_initial_passkey'), false);
    assert.equal(signed[0].circuits[2], 'activate_initial_passkey');
    assert.equal(legacy[0].circuits.includes(`activate_initial_device_with_${arm}`), true);
    assert.equal(signed[0].circuits.some(id => id.startsWith('activate_initial_device_')), false);
    const countUsableArm = (ids: string[]) => ids.filter(id => armCircuits(arm).slice(1).includes(id)).length;
    assert.equal(countUsableArm(legacy[0].circuits), countUsableArm(signed[0].circuits),
      'each mode spends one activation slot and retains the same usable first-arm capacity');
    for (const waves of [legacy, signed]) {
      assert.deepEqual(waves.flatMap(wave => wave.circuits).sort(), allCircuits().sort());
      assert.ok(waves.every(wave => wave.verifierBytes <= VERIFIER_BYTE_BUDGET));
      assert.deepEqual(waves.filter(wave => wave.retiresAuthority), [waves.at(-1)]);
    }
  }
  assert.throws(() => planWaves(sizes, 'p256', true, 2n), /unsupported bootstrap mode/);
});

test('B11: earlier mode-0 checkpoints retain their original intent/address despite revised wave ordering', async () => {
  const f = await fixture(0n, true);
  const before = new Uint8Array(f.checkpoint.deploymentIntent);
  for (const id of allCircuits()) f.live().setOperation(id, operation());
  f.live().maintenanceAuthority = new ContractMaintenanceAuthority([], 1, 6n);
  f.setKey(undefined);
  assert.equal(await resumeAccountInWaves(f.providers, f.checkpoint), f.checkpoint.address);
  assert.deepEqual(f.checkpoint.deploymentIntent, before);
  assert.equal('bootstrapMode' in f.checkpoint, false, 'mode comes from the original constructor state');
});

function completeDeployment(f: Awaited<ReturnType<typeof fixture>>) {
  for (const id of allCircuits()) f.live().setOperation(id, operation());
  f.live().maintenanceAuthority = new ContractMaintenanceAuthority([], 1, 6n);
}

for (const retainedKey of [true, false]) test(`B11: an in-flight deployment becomes visible before another submission (retained key=${retainedKey})`, async () => {
  const f = await fixture(); completeDeployment(f); if (!retainedKey) f.setKey(undefined);
  let reads = 0;
  f.providers.publicDataProvider.queryContractState = async () => ++reads < 3 ? undefined : contractRead(f.live());
  assert.equal(await resumeAccountInWaves(f.providers, f.checkpoint, observationGrace), f.checkpoint.address);
  assert.equal(f.submitted.length, 0);
  assert.ok(reads >= 3);
});

for (const outcome of ['accepted', 'duplicate rejection', 'duplicate failed status'] as const) {
  test(`B11: resume observes indexed deployment after ${outcome}`, async () => {
    const f = await fixture(); completeDeployment(f);
    let afterSubmitReads = 0;
    f.providers.publicDataProvider.queryContractState = async () =>
      !f.submitted.length || ++afterSubmitReads < 3 ? undefined : contractRead(f.live());
    f.setSubmit(async payload => {
      assert.equal(String(deployment(payload).address), f.checkpoint.address, 'reuses the original deployment identity');
      if (outcome === 'duplicate rejection') throw new Error('SubmissionError: contract already exists');
      return 'deployment-test';
    });
    if (outcome === 'duplicate failed status') {
      f.providers.publicDataProvider.watchForTxData = async () => ({ era: 'v9', tx: f.submitted.at(-1), status: 'FailEntirely' });
    }
    assert.equal(await resumeAccountInWaves(f.providers, f.checkpoint, observationGrace), f.checkpoint.address);
    assert.equal(f.submitted.length, 1, 'no blind duplicate/dust retry');
    assert.ok(afterSubmitReads >= 3);
  });
}

test('B11: an unobserved failed submission retains the SDK refusal', async () => {
  const f = await fixture(); f.setLive(undefined);
  const refusal = new Error('SubmissionError: fee budget exhausted');
  f.setSubmit(async () => { throw refusal; });
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint, immediate), error =>
    error instanceof ProviderFailedError && error.method === 'submitTx' && String(error.cause).includes(refusal.message));
  assert.equal(f.submitted.length, 1);
});

test('B11: accepted but unobserved deployment times out without another submission', async () => {
  const f = await fixture(); f.setLive(undefined); f.setSubmit(async () => 'deployment-test');
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint, shortObservation), /not yet observed; retain checkpoint/);
  assert.equal(f.submitted.length, 1);
});

test('B11: a duplicate rejection cannot conceal an unexpected deployed verifier', async () => {
  const f = await fixture(); completeDeployment(f);
  f.live().setOperation('activate_initial_passkey', operation(otherVerifier));
  f.providers.publicDataProvider.queryContractState = async () => f.submitted.length ? contractRead(f.live()) : undefined;
  f.setSubmit(async () => { throw new Error('SubmissionError: contract already exists'); });
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint, immediate), /unexpected deployed verifier/);
  assert.equal(f.submitted.length, 1);
});

// The committed fixture key is sufficient to encode an initial deployment.
// Stop at the transport boundary. Updating the verifier roster needs the actual
// generated keys and is covered by signed-bootstrap-wave.ts.
for (const mode of ['fixed', 'passkey'] as const) for (const supplied of [true, false]) {
  test(`${mode} deployment encodes the ${supplied ? 'supplied' : 'default'} recovery configuration in wave 1`, async () => {
    const managed = new URL('../../contracts/managed/account/', import.meta.url);
    const compiled = CompiledContract.make('account', Contract).pipe(
      CompiledContract.withWitnesses(makeWitnesses()), CompiledContract.withCompiledFileAssets(fileURLToPath(managed)));
    const hash = new Uint8Array(32).fill(1);
    const network = { caip2Id: 'midnight:undeployed', genesisHash: hash, anchorHeight: 0n, anchorHash: hash };
    const recovery = supplied ? { recoveryPk: new JubjubDevice(23n).pk, wrap: new Uint8Array(64).fill(5), vetoWindowSeconds: 77n } : undefined;
    const enc = generateEncKeyPair();
    const f = transport();
    const saved: string[] = [];
    f.setSubmit(async () => { throw new Error('captured deployment'); });
    const deploy = mode === 'fixed'
      ? CustodyAccount.deployDormant(f.providers, compiled, JubjubDevice.generate(), enc, { recovery })
      : CustodyAccount.deployPasskeyDormant(f.providers, compiled, TemporaryBootstrapKey.generate(), enc, {
        recovery, network, rpId: TEST_RP, origin: TEST_ORIGIN, observeNetwork: async () => network,
        verifyDeployment: async () => {}, persist: async record => { saved.push(serializeSignedBootstrapRecord(record)); },
      });
    await assert.rejects(deploy, error => error instanceof ProviderFailedError &&
      error.method === 'submitTx' && String(error.cause).includes('captured deployment'));
    assert.equal(f.submitted.length, 1);
    const [payload] = f.submitted;
    const deployAction = deployment(payload);
    // Only signed bootstrap persists its checkpoint before submission.
    assert.deepEqual(f.scopes, mode === 'passkey' ? [String(deployAction.address)] : []);
    const birth = readAccountLedger(RuntimeContractState.deserialize(deployAction.initialState.serialize()).data);
    assert.equal(birth.bootstrap_mode, mode === 'fixed' ? 0n : 1n);
    assert.equal(birth.veto_window, recovery?.vetoWindowSeconds ?? 259200n);
    assert.deepEqual(birth.recovery_wrap, recovery?.wrap ?? new Uint8Array(64));
    assert.equal(birth.recovery_key_hash.length, 32);
    assert.ok(birth.recovery_key_hash.some(byte => byte !== 0));
    assert.equal(saved.length, mode === 'passkey' ? 1 : 0);
    if (mode === 'passkey') {
      const record = deserializeSignedBootstrapRecord(saved[0]);
      assert.deepEqual(record.birthRecovery, { keyHash: birth.recovery_key_hash, wrap: birth.recovery_wrap, vetoWindowSeconds: birth.veto_window });
      assert.deepEqual(record.boot, birth.boot);
    }
    if (recovery) {
      const { recoveryPk } = recovery;
      const digest = recoveryKeyHash(recoveryPk);
      assert.deepEqual(birth.recovery_key_hash, digest);
      const publicBytes = Buffer.from(payload.serialize());
      assert.ok(publicBytes.includes(Buffer.from(digest)));
      assert.ok(!publicBytes.includes(Buffer.from(fieldToBytes(recoveryPk.x))));
      assert.ok(!publicBytes.includes(Buffer.from(fieldToBytes(recoveryPk.y))));
    }
  });
}

for (const [name, change] of [
  ['matching recovery settings', {}],
  ['another recovery key hash', { keyHash: new Uint8Array(32).fill(41) }],
  ['another recovery wrap', { wrap: new Uint8Array(64).fill(43) }],
  ['another veto window', { vetoWindowSeconds: 0n }],
] as const) test(`B11: passkey deployment resume checks a checkpoint with ${name} before contacting providers`, async () => {
  const chosen = { keyHash: new Uint8Array(32).fill(3), wrap: new Uint8Array(64).fill(5), vetoWindowSeconds: 60n };
  const deployed = { ...chosen, ...change };
  const genesis = new Uint8Array(32).fill(1), config = { caip2Id: 'midnight:undeployed', genesisHash: genesis, anchorHeight: 0n, anchorHash: genesis };
  const key = TemporaryBootstrapKey.generate(), policy = signedBootstrapPolicy(TEST_RP, TEST_ORIGIN), network = deriveBootstrapNetwork(config);
  const boot = signedBootCommitment(network, key.Q, policy, chosen);
  const birth = await new Contract(makeWitnesses()).initialState(createConstructorContext(emptyCoinStore(), { bytes: new Uint8Array(32) }),
    boot, new Uint8Array(32), deployed.keyHash, deployed.wrap, deployed.vetoWindowSeconds, 1n, network, network);
  const address = '07'.repeat(32);
  const record = createSignedBootstrapRecord(network, new Uint8Array(32).fill(7), boot, key.Q, policy, chosen);
  record.deployment = { version: 1, address, initialState: birth.currentContractState.serialize(), deploymentIntent: new Uint8Array(),
    privateStateId: 'birth-recovery-test', firstArm: 'p256', retireAuthority: true };
  const reached = new Error('reached the deployment intent');
  const providers = { get config() { throw reached; }, privateStateProvider: {} };
  await assert.rejects(CustodyAccount.resumePasskeyDeployment(providers, compiledAccount, record, {
    network: config, rpId: TEST_RP, origin: TEST_ORIGIN, observeNetwork: async () => config,
    verifyDeployment: async () => {}, persist: async () => {},
  }, key), name === 'matching recovery settings' ? error => error === reached : /does not match deployment constructor state/);
});

const compiledAccount = CompiledContract.make('account', Contract).pipe(CompiledContract.withWitnesses(makeWitnesses()),
  CompiledContract.withCompiledFileAssets(fileURLToPath(new URL('../../contracts/managed/account/', import.meta.url))));
const reportingEnvelope1 = k256DeviceReportingEnvelope(new K256Device(17n), 1n);
// A device from a build that admitted envelope 1: its own bootCommitment
// derives under that id without a check.
const selfDerivingEnvelope1: K256Device = Object.create(reportingEnvelope1, { bootCommitment: {
  value: (salt: Uint8Array) => pureCircuits.derive_boot_commitment_with_k256(salt, reportingEnvelope1.pk, 1n),
} });

for (const [behaviour, envelope1] of [
  ['reports envelope 1', reportingEnvelope1],
  ['derives its own envelope-1 boot commitment', selfDerivingEnvelope1],
] as const) {
  test(`a k256 device that ${behaviour} is refused before a deployment is submitted`, async () => {
    const recovery = { recoveryPk: new JubjubDevice(23n).pk, wrap: new Uint8Array(64), vetoWindowSeconds: 77n };
    const f = transport();
    f.setSubmit(async () => { throw new Error('captured deployment'); });
    const deploy = (device: K256Device) =>
      CustodyAccount.deployDormant(f.providers, compiledAccount, device, generateEncKeyPair(), { recovery });
    await assert.rejects(deploy(envelope1), deviceEnvelopeError);
    assert.equal(f.submitted.length, 0);
    await assert.rejects(deploy(new K256Device(17n)), error => String((error as Error).cause).includes('captured deployment'));
    assert.equal(f.submitted.length, 1);
  });
}

test('a k256 device that reports envelope 1 is refused before an activation is dispatched', async () => {
  const device = new K256Device(17n), salt = new Uint8Array(32).fill(1), dispatched: unknown[][] = [];
  const callTx = { activate_initial_device_with_k256: async (...args: unknown[]) => { dispatched.push(args); return {}; } };
  const providers = { privateStateProvider: { forContract() { return this; }, get: async () => null } };
  const account: CustodyAccount = Reflect.construct(CustodyAccount,
    ['00'.repeat(32), new Uint8Array(32), providers, 'test', { callTx }]);
  await assert.rejects(account.activateInitialDevice(reportingEnvelope1, salt), deviceEnvelopeError);
  assert.deepEqual(dispatched, []);
  await account.activateInitialDevice(device, salt);
  assert.deepEqual(dispatched, [[device.pk, salt, 0n]]);
});

test('connect refuses an account whose k256 withdrawal verifier differs, before any private state is written', async () => {
  const f = await fixture(), circuit = 'withdraw_unshielded_with_k256';
  completeDeployment(f);
  const tx = await simulateBalance(await simulateProof(
    LedgerTransaction.seal('v9', 'Unproven', Transaction.fromParts('undeployed'))));
  const connect = () => CustodyAccount.connect({ ...f.providers,
    zkConfigProvider: { ...f.providers.zkConfigProvider, getVerifierKeys: async (ids: string[]) => ids.map(id => [id, verifier]) },
    publicDataProvider: { ...f.providers.publicDataProvider, watchForDeployTxData: async () => ({ era: 'v9', tx }),
      queryDeployContractState: async () => contractRead(f.initial) },
  }, compiledAccount, f.checkpoint.address);
  f.live().setOperation(circuit, operation(otherVerifier));
  await assert.rejects(connect(), error => {
    assert.ok(error instanceof AccountBundleError);
    assert.deepEqual(error.mismatchedCircuitIds, [circuit]);
    assert.deepEqual([error.missingCircuitIds, error.extraCircuitIds, error.unavailableCircuitIds], [[], [], []]);
    return true;
  });
  assert.deepEqual(f.scopes, []);
  f.live().setOperation(circuit, operation());
  assert.equal((await connect()).address, f.checkpoint.address);
  assert.deepEqual(f.scopes, [f.checkpoint.address]);
});
