// Uses real ledger state/VK decoding and the SDK submission pipeline. Provider
// transport/proving seams are mocks; these checks do not establish finality.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CompiledContract } from '@midnight-ntwrk/compact-js';
import test from 'node:test';
import { ChargedState, CompactTypeUnsignedInteger, ContractState as RuntimeContractState, StateValue, createConstructorContext } from '@midnight-ntwrk/compact-runtime';
import { setNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import {
  ContractDeploy, ContractMaintenanceAuthority, ContractOperation, ContractState, Intent,
  sampleSigningKey, signatureVerifyingKey, sampleEncryptionPublicKey, MaintenanceUpdate, ReplaceAuthority, VerifierKeyInsert,
} from '@midnightntwrk/ledger-v9';
import { allCircuits, armCircuits, deployAccountInWaves, planWaves, resumeAccountInWaves, VERIFIER_BYTE_BUDGET, type WaveDeploymentCheckpoint } from '../wallet/wave-deploy.js';
import { Contract, pureCircuits } from '../wallet/contract.js';
import { emptyCoinStore, makeWitnesses } from '../wallet/witnesses.js';
import { CustodyAccount } from '../wallet/account.js';
import { generateEncKeyPair } from '../wallet/inbox.js';
import { deriveBootstrapNetwork } from '../wallet/signed-bootstrap.js';
import { JubjubDevice } from '../wallet/signer.js';

setNetworkId('undeployed');
const immediate = { observationTimeoutMs: 0, pollIntervalMs: 1 };
const shortObservation = { observationTimeoutMs: 20, pollIntervalMs: 1 };
// Allow delayed-visibility fixtures to tolerate timer scheduling under CI load.
const observationGrace = { observationTimeoutMs: 1_000, pollIntervalMs: 1 };
const verifier = new Uint8Array(readFileSync(new URL('../../contracts/managed/control/keys/deposit_public.verifier', import.meta.url)));
const otherVerifier = new Uint8Array(readFileSync(new URL('../../contracts/managed/control/keys/spend_public.verifier', import.meta.url)));
function operation(bytes = verifier) {
  const result = new ContractOperation(); result.verifierKey = bytes; return result;
}
async function fixture(bootstrapMode = 1n, historicalSignedFirst = false, schema = 6n) {
  const key = sampleSigningKey();
  const birth = await new Contract(makeWitnesses()).initialState(
    createConstructorContext(emptyCoinStore(), { bytes: new Uint8Array(32) }),
    new Uint8Array(32).fill(1), generateEncKeyPair().publicKey, pureCircuits.compute_public_point_with_jubjub(1n),
    new Uint8Array(64), 60n, bootstrapMode, new Uint8Array(32).fill(Number(bootstrapMode)), new Uint8Array(32).fill(1),
  );
  if (schema === 4n || schema === 5n) {
    // Both original layouts stored the same empty birth maps and two rows
    // split at 12. Restore those rows and their schema cell for the checkpoint.
    const cells = birth.currentContractState.data.state.asArray()!.flatMap(row => row.asArray()!).slice(0, -2);
    const uint32 = new CompactTypeUnsignedInteger(0xffff_ffffn, 4);
    cells[5] = StateValue.newCell({ alignment: uint32.alignment(), value: uint32.toValue(schema) });
    const row = (values: StateValue[]) => values.reduce((a, v) => a.arrayPush(v), StateValue.newArray());
    birth.currentContractState.data = new ChargedState(row([row(cells.slice(0, 12)), row(cells.slice(12))]));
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
  let live: ContractState | undefined = ContractState.deserialize(initial.serialize());
  let storedKey: typeof key | undefined = key;
  const submitted: any[] = [];
  let submit = async (_payload: any): Promise<string> => { throw new Error('unexpected submission'); };
  const providers = {
    zkConfigProvider: { getVerifierKey: async () => verifier },
    publicDataProvider: { queryContractState: async () => live,
      watchForTxData: async (_id: string) => ({ version: 'v9', status: 'SucceedEntirely' }) },
    privateStateProvider: { getSigningKey: async () => storedKey, setContractAddress: async () => {} },
    proofProvider: { supportedEras: ['v9'], proveTx: async (payload: any) => payload },
    walletProvider: { supportedEras: ['v9'], balanceTx: async (payload: any) => payload },
    midnightProvider: { supportedEras: ['v9'], submitTx: async (payload: any) => { submitted.push(payload); return submit(payload); } },
  };
  return { checkpoint, providers, key, initial, submitted, setSubmit: (fn: typeof submit) => { submit = fn; },
    live: () => live!, setLive: (value: ContractState | undefined) => { live = value; },
    setKey: (value: typeof key | undefined) => { storedKey = value; } };
}

for (const schema of [4n, 5n]) test(`B11: schema ${schema} resumes with its original roster and matching keys`, async () => {
  const f = await fixture(1n, true, schema);
  const original = allCircuits(schema);
  assert.equal(original.length, schema === 4n ? 53 : 62);
  assert.ok(!original.some(name => /auth_grant|authenticate_with_grant/.test(name)));
  assert.equal(original.includes('issue_grant_v3_with_p256'), schema === 5n);
  for (const name of original) f.live().setOperation(name, operation());
  f.live().maintenanceAuthority = new ContractMaintenanceAuthority([], 1, 6n);
  const requested: string[] = [];
  const providers = { ...f.providers, zkConfigProvider: { getVerifierKey: async (name: string) => {
    requested.push(name); return verifier;
  } } };
  assert.equal(await resumeAccountInWaves(providers, f.checkpoint, immediate), f.checkpoint.address);
  assert.deepEqual(new Set(requested), new Set(original));
  assert.equal(f.submitted.length, 0);
  f.live().setOperation('authenticate_with_grant_jubjub', operation());
  await assert.rejects(() => resumeAccountInWaves(providers, f.checkpoint, immediate), /unexpected deployed verifier/);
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
  f.providers.publicDataProvider.queryContractState = async () => ++reads < 3 ? undefined : f.live();
  assert.equal(await resumeAccountInWaves(f.providers, f.checkpoint, observationGrace), f.checkpoint.address);
  assert.equal(f.submitted.length, 0);
  assert.ok(reads >= 3);
});

for (const outcome of ['accepted', 'duplicate rejection', 'duplicate failed status'] as const) {
  test(`B11: resume observes indexed deployment after ${outcome}`, async () => {
    const f = await fixture(); completeDeployment(f);
    let afterSubmitReads = 0;
    f.providers.publicDataProvider.queryContractState = async () =>
      !f.submitted.length || ++afterSubmitReads < 3 ? undefined : f.live();
    f.setSubmit(async payload => {
      const actions = [...payload.tx.intents.values()].flatMap((intent: any) => intent.actions);
      assert.equal(actions.length, 1); assert.ok(actions[0] instanceof ContractDeploy);
      assert.equal(String(actions[0].address), f.checkpoint.address, 'reuses the original deployment identity');
      if (outcome === 'duplicate rejection') throw new Error('SubmissionError: contract already exists');
      return 'deployment-test';
    });
    if (outcome === 'duplicate failed status') {
      f.providers.publicDataProvider.watchForTxData = async () => ({ version: 'v9', status: 'FailEntirely' });
    }
    assert.equal(await resumeAccountInWaves(f.providers, f.checkpoint, observationGrace), f.checkpoint.address);
    assert.equal(f.submitted.length, 1, 'no blind duplicate/dust retry');
    assert.ok(afterSubmitReads >= 3);
  });
}

test('B11: an unobserved failed submission retains its original error', async () => {
  const f = await fixture(); f.setLive(undefined);
  const refusal = new Error('SubmissionError: fee budget exhausted');
  f.setSubmit(async () => { throw refusal; });
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint, immediate), error => error === refusal);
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
  f.providers.publicDataProvider.queryContractState = async () => f.submitted.length ? f.live() : undefined;
  f.setSubmit(async () => { throw new Error('SubmissionError: contract already exists'); });
  await assert.rejects(() => resumeAccountInWaves(f.providers, f.checkpoint, immediate), /unexpected deployed verifier/);
  assert.equal(f.submitted.length, 1);
});


// The constructor, verifier loading, deployment identity, and SDK submission
// pipeline are real. This transport records when private persistence occurs.
function deploymentFixture(mode = 0n, { ignoreRetirement = false } = {}) {
  const managed = new URL('../../contracts/managed/account/', import.meta.url);
  const compiled = CompiledContract.make('account', Contract).pipe(
    CompiledContract.withWitnesses(makeWitnesses()), CompiledContract.withCompiledFileAssets(fileURLToPath(managed)));
  const events: string[] = [], submissions: any[] = [];
  const existingKey = sampleSigningKey(), existingState = { preserved: true };
  const keys = new Map([['existing-account', existingKey]]);
  const states = new Map<string, unknown>([['deployment-test-state', existingState]]);
  let live: ContractState | undefined;
  const providers: any = {
    zkConfigProvider: { getVerifierKey: async (id: string) => new Uint8Array(readFileSync(new URL(`keys/${id}.verifier`, managed))) },
    privateStateProvider: {
      setContractAddress: async () => { events.push('scope'); },
      setSigningKey: async (address: string, key: typeof existingKey) => { events.push('key'); keys.set(address, key); },
      set: async (id: string, value: unknown) => { events.push('state'); states.set(id, value); },
    },
    proofProvider: { supportedEras: ['v9'], proveTx: async (payload: any) => payload },
    walletProvider: { supportedEras: ['v9'], getCoinPublicKey: () => '00'.repeat(32),
      getEncryptionPublicKey: () => sampleEncryptionPublicKey(), balanceTx: async (payload: any) => payload },
    publicDataProvider: {
      queryContractState: async () => live,
      watchForTxData: async () => { events.push('accepted'); return { version: 'v9', status: 'SucceedEntirely' }; },
    },
    midnightProvider: { supportedEras: ['v9'], submitTx: async (payload: any) => {
      events.push('submit'); submissions.push(payload);
      for (const intent of payload.tx.intents.values()) for (const action of intent.actions) {
        if (action instanceof ContractDeploy) live = action.initialState;
        else {
          assert.ok(action instanceof MaintenanceUpdate); assert.ok(live);
          assert.equal(action.counter, live.maintenanceAuthority.counter);
          const before = live.maintenanceAuthority;
          live.maintenanceAuthority = new ContractMaintenanceAuthority(before.committee, before.threshold, before.counter + 1n);
          for (const update of action.updates) {
            if (update instanceof VerifierKeyInsert) {
              // The versioned wrapper exposes untagged VK payloads; the state
              // setter takes the tagged artefact, as the actual ledger does.
              assert.equal(typeof update.operation, 'string');
              live.setOperation(update.operation, operation(new Uint8Array(readFileSync(new URL(`keys/${update.operation}.verifier`, managed)))));
            } else {
              assert.ok(update instanceof ReplaceAuthority);
              if (!ignoreRetirement) live.maintenanceAuthority = update.authority;
            }
          }
        }
      }
      return 'deployment-test';
    } },
  };
  const options = { firstArm: 'p256' as const, privateStateId: 'deployment-test-state', initialPrivateState: emptyCoinStore(),
    args: [new Uint8Array(32).fill(1), generateEncKeyPair().publicKey, pureCircuits.compute_public_point_with_jubjub(1n),
      new Uint8Array(64), 60n, mode, new Uint8Array(32).fill(Number(mode)), new Uint8Array(32).fill(1)] };
  return { providers, compiled, options, events, keys, states, existingKey, existingState, submissions, live: () => live };
}

for (const explicitAnchor of [false, true]) test(`grant discovery restores the ${explicitAnchor ? 'explicit' : 'default genesis'} deployment anchor`, async () => {
  const f = deploymentFixture();
  const { publicDataProvider, privateStateProvider, zkConfigProvider } = f.providers;
  const blockHash = (height: number) => new Uint8Array(32).fill(height + 1);
  const configuration = (height: number) => ({ caip2Id: 'midnight:undeployed',
    genesisHash: blockHash(0), anchorHeight: BigInt(height), anchorHash: blockHash(height) });
  const expected = configuration(explicitAnchor ? 3 : 0);
  const walletCheckpoint = configuration(8);
  const trusted = { network: walletCheckpoint, observeNetwork: async (height = walletCheckpoint.anchorHeight) => configuration(Number(height)) };
  publicDataProvider.queryBlock = async ({ blockHeight }: { blockHeight: number }) =>
    ({ height: blockHeight, hash: Buffer.from(blockHash(blockHeight)).toString('hex') });
  publicDataProvider.watchForDeployTxData = async () => ({ version: 'v9' });
  publicDataProvider.queryContractState = async () => f.live() && RuntimeContractState.deserialize(f.live()!.serialize());
  publicDataProvider.queryDeployContractState = publicDataProvider.queryContractState;
  privateStateProvider.get = async (id: string) => f.states.get(id);
  privateStateProvider.getSigningKey = async (address: string) => f.keys.get(address);
  zkConfigProvider.getVerifierKeys = async (ids: string[]) => Promise.all(ids.map(async id => [id, await zkConfigProvider.getVerifierKey(id)]));
  const deployed = (await CustodyAccount.deployDormant(f.providers, f.compiled, JubjubDevice.generate(), generateEncKeyPair(),
    explicitAnchor ? { network: expected } : undefined)).finish();
  const reconnect = (restore: boolean) => CustodyAccount.connect(f.providers, f.compiled, deployed.address, emptyCoinStore(),
    restore ? { privateStateId: deployed.privateStateId } : {});
  const restored = await reconnect(true), fresh = await reconnect(false);
  for (const account of [deployed, restored]) {
    assert.deepEqual(account.deploymentNetwork, expected);
    account.deploymentNetwork!.anchorHash.fill(0);
    assert.deepEqual(account.deploymentNetwork, expected);
    assert.deepEqual((await account.authenticationGrantCapabilities(trusted)).network, deriveBootstrapNetwork(expected));
  }
  assert.equal(fresh.deploymentNetwork, undefined);
  if (explicitAnchor) {
    await assert.rejects(fresh.authenticationGrantCapabilities(trusted), /deployment network context mismatch/);
    const publicNetwork = deployed.deploymentNetwork!;
    const secondDevice = await CustodyAccount.connect(f.providers, f.compiled, deployed.address, undefined,
      { deploymentNetwork: publicNetwork });
    publicNetwork.anchorHash.fill(0);
    assert.deepEqual(secondDevice.deploymentNetwork, expected);
    const coin = { nonce: blockHash(1), color: blockHash(2), value: 1n, mtIndex: 7n };
    await secondDevice.putCoin(coin);
    const before = await secondDevice.coinStore();
    await assert.rejects(CustodyAccount.connect(f.providers, f.compiled, deployed.address, undefined,
      { privateStateId: secondDevice.privateStateId, deploymentNetwork: walletCheckpoint }), /deployment network context mismatch/);
    assert.deepEqual(await secondDevice.coinStore(), before);
    const reopened = await CustodyAccount.connect(f.providers, f.compiled, deployed.address, undefined,
      { privateStateId: secondDevice.privateStateId });
    assert.deepEqual((await reopened.authenticationGrantCapabilities(trusted)).network, deriveBootstrapNetwork(expected));
    assert.deepEqual(await reopened.coinStore(), before);
    // The account provider sees the expected checkpoint. The trusted wallet observer sees
    // a different block there despite a matching CAIP-2 ID and genesis.
    await assert.rejects(restored.authenticationGrantCapabilities({ network: walletCheckpoint,
      observeNetwork: async height => height === walletCheckpoint.anchorHeight ? walletCheckpoint
        : { ...expected, anchorHash: blockHash(11) } }), /chain\/configuration mismatch/);
    const stored = structuredClone(await privateStateProvider.get(deployed.privateStateId));
    stored.deploymentNetwork.anchorHash = '12'.repeat(32);
    f.states.set(deployed.privateStateId, stored);
    await assert.rejects(reconnect(true), /deployment network context mismatch/);
  } else {
    assert.deepEqual((await fresh.authenticationGrantCapabilities(trusted)).network, deriveBootstrapNetwork(expected));
  }
  assert.deepEqual((await fresh.authenticationGrantCapabilities({ network: expected, observeNetwork: async () => expected })).network,
    deriveBootstrapNetwork(expected));
  const otherChain = { ...walletCheckpoint, caip2Id: 'midnight:preview' };
  await assert.rejects(restored.authenticationGrantCapabilities({ network: otherChain, observeNetwork: async () => otherChain }),
    /deployment network identity mismatch/);
  await assert.rejects(restored.authenticationGrantCapabilities({ network: walletCheckpoint,
    observeNetwork: async () => ({ ...walletCheckpoint, anchorHash: blockHash(9) }) }), /chain\/configuration mismatch/);
});

for (const failure of ['refused status', 'thrown rejection'] as const) test(`non-checkpointed wave 1 ${failure} leaves retained data unchanged`, async () => {
  const f = deploymentFixture();
  if (failure === 'refused status') {
    f.providers.midnightProvider.submitTx = async (payload: any) => {
      f.events.push('submit'); f.submissions.push(payload); return 'deployment-test';
    };
    f.providers.publicDataProvider.watchForTxData = async () => ({ version: 'v9', status: 'FailEntirely' });
  } else {
    f.providers.midnightProvider.submitTx = async () => { f.events.push('submit'); throw new Error('transport refused deployment'); };
  }
  await assert.rejects(() => deployAccountInWaves(f.providers, f.compiled, f.options), /wave-1 deploy failed|transport refused deployment/);
  assert.deepEqual(f.events, ['submit']);
  assert.equal(f.live(), undefined);
  assert.deepEqual([...f.keys], [['existing-account', f.existingKey]]);
  assert.deepEqual([...f.states], [['deployment-test-state', f.existingState]]);
});

test('non-checkpointed deployment persists after wave 1 acceptance and before maintenance', async () => {
  const f = deploymentFixture();
  const address = await deployAccountInWaves(f.providers, f.compiled, f.options);
  assert.deepEqual(f.events.slice(0, 6), ['submit', 'accepted', 'scope', 'key', 'state', 'submit']);
  assert.equal(f.keys.get('existing-account'), f.existingKey);
  assert.ok(f.keys.has(address));
  assert.notEqual(f.states.get(f.options.privateStateId), f.existingState);
  assert.deepEqual(f.live()!.operations().sort(), allCircuits().sort());
  assert.equal(f.live()!.maintenanceAuthority.committee.length, 0);
  assert.equal(f.live()!.maintenanceAuthority.threshold, 1);
});

test('deployment rejects an advanced counter and complete roster if the authority remains live', async () => {
  const f = deploymentFixture(0n, { ignoreRetirement: true });
  await assert.rejects(deployAccountInWaves(f.providers, f.compiled, f.options),
    /maintenance authority retirement was not observed/);
  assert.deepEqual(f.live()!.operations().sort(), allCircuits().sort());
  assert.ok(f.live()!.maintenanceAuthority.counter > 0n);
  assert.equal(f.live()!.maintenanceAuthority.committee.length, 1);
});

test('checkpointed deployment persists recovery material before its pre-submission interruption', async () => {
  const f = deploymentFixture(1n), interruption = new Error('checkpoint saved; interrupted before submit');
  let checkpoint: WaveDeploymentCheckpoint | undefined;
  await assert.rejects(() => deployAccountInWaves(f.providers, f.compiled, { ...f.options,
    onPrepared: async value => {
      checkpoint = value; f.events.push('prepared');
      assert.ok(f.keys.has(value.address));
      assert.notEqual(f.states.get(value.privateStateId), f.existingState);
      throw interruption;
    },
  }), error => error === interruption);
  assert.ok(checkpoint);
  assert.deepEqual(f.events, ['scope', 'key', 'state', 'prepared']);
  assert.equal(f.submissions.length, 0);
  assert.ok(f.keys.has(checkpoint.address));
  assert.equal(f.keys.get('existing-account'), f.existingKey);
});
