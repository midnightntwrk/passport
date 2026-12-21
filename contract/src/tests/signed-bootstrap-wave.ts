// Uses real ledger state/VK decoding and the SDK submission pipeline. Provider
// transport/proving seams are mocks; these checks do not establish finality.
import { Effect } from 'effect';
import { ProviderFailedError } from '@midnightntwrk/midnight-js-contracts';
import { contractRead, simulateProof, simulateBalance } from './sdk-fixtures.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CompiledContract } from '@midnightntwrk/compact-js';
import test from 'node:test';
import {
  ContractDeploy, ContractMaintenanceAuthority, ContractOperation, ContractState, Transaction,
  sampleSigningKey, sampleEncryptionPublicKey, MaintenanceUpdate, ReplaceAuthority, VerifierKeyInsert,
} from '@midnightntwrk/ledger-v9';
import { allCircuits, deployAccountInWaves, resumeAccountInWaves, type WaveDeploymentCheckpoint } from '../wallet/wave-deploy.js';
import { Contract, pureCircuits } from '../wallet/contract.js';
import { emptyCoinStore, makeWitnesses } from '../wallet/witnesses.js';
import { CustodyAccount } from '../wallet/account.js';
import { generateEncKeyPair } from '../wallet/inbox.js';
import { deriveBootstrapNetwork } from '../wallet/signed-bootstrap.js';
import { JubjubDevice } from '../wallet/signer.js';

// The constructor, verifier loading, deployment identity, and SDK submission
// pipeline are real. This transport records when private persistence occurs.
function deploymentFixture(mode = 0n) {
  const managed = new URL('../../contracts/managed/account/', import.meta.url);
  const compiled = CompiledContract.make('account', Contract).pipe(
    CompiledContract.withWitnesses(makeWitnesses()), CompiledContract.withCompiledFileAssets(fileURLToPath(managed)));
  const events: string[] = [], scopes: string[] = [], submissions: any[] = [];
  const existingKey = sampleSigningKey(), existingState = { preserved: true };
  const keys = new Map([['existing-account', existingKey]]);
  const states = new Map<string, unknown>([['deployment-test-state', existingState]]);
  let live: ContractState | undefined;
  const providers: any = {
    config: { networkId: 'undeployed', ttlSeconds: 60 },
    zkConfigProvider: { getArtifactRuntimeVersion: async () => '0.22.0', getVerifierKey: async (id: string) => new Uint8Array(readFileSync(new URL(`keys/${id}.verifier`, managed))) },
    privateStateProvider: {
      forContract(address: string) { events.push('scope'); scopes.push(address); return this; },
      getSigningKey: async (address: string) => keys.get(address),
      setSigningKey: async (address: string, key: typeof existingKey) => { events.push('key'); keys.set(address, key); },
      set: async (id: string, value: unknown) => { events.push('state'); states.set(id, value); },
    },
    proofProvider: { supportedEras: ['v9'], proveTx: simulateProof },
    walletProvider: { supportedEras: ['v9'], getCoinPublicKey: () => '00'.repeat(32),
      getEncryptionPublicKey: () => sampleEncryptionPublicKey(), balanceTx: simulateBalance },
    publicDataProvider: {
      queryLatestProtocolVersion: async () => 2_000_000,
      queryBlock: async () => ({ height: 0, hash: '00'.repeat(32), protocolVersion: 2_000_000 }),
      queryContractState: async () => live && contractRead(live),
      watchForTxData: async () => { events.push('accepted'); return { era: 'v9', tx: submissions.at(-1), status: 'SucceedEntirely' }; },
    },
    midnightProvider: { supportedEras: ['v9'], submitTx: async (payload: any) => {
      events.push('submit'); submissions.push(payload);
      for (const intent of payload.deserialize({ v9: Transaction }).intents.values()) for (const action of intent.actions) {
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
              const op = new ContractOperation();
              op.verifierKey = await providers.zkConfigProvider.getVerifierKey(update.operation);
              live.setOperation(update.operation, op);
            }
            else { assert.ok(update instanceof ReplaceAuthority); live.maintenanceAuthority = update.authority; }
          }
        }
      }
      return 'deployment-test';
    } },
  };
  const options = { firstArm: 'p256' as const, privateStateId: 'deployment-test-state', initialPrivateState: emptyCoinStore(),
    args: [new Uint8Array(32).fill(1), new Uint8Array(32), pureCircuits.recovery_key_hash_with_jubjub(pureCircuits.compute_public_point_with_jubjub(1n)),
      new Uint8Array(64), 60n, mode, new Uint8Array(32).fill(Number(mode)), new Uint8Array(32).fill(1)] };
  return { providers, compiled, options, events, scopes, keys, states, existingKey, existingState, submissions, live: () => live };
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
  publicDataProvider.queryBlock = async ({ blockHeight = 0 }: { blockHeight?: number } = {}) =>
    ({ protocolVersion: 2_000_000, height: blockHeight, hash: Buffer.from(blockHash(blockHeight)).toString('hex') });
  publicDataProvider.watchForDeployTxData = async () => ({ era: 'v9', tx: f.submissions[0] });
  publicDataProvider.queryContractState = async () => f.live() && contractRead(f.live()!);
  publicDataProvider.queryDeployContractState = publicDataProvider.queryContractState;
  privateStateProvider.get = async (id: string) => f.states.get(id);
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
    f.providers.publicDataProvider.watchForTxData = async () => ({ era: 'v9', tx: f.submissions.at(-1), status: 'FailEntirely' });
  } else {
    f.providers.midnightProvider.submitTx = async () => { f.events.push('submit'); throw new Error('transport refused deployment'); };
  }
  await assert.rejects(() => deployAccountInWaves(f.providers, f.compiled, f.options), error =>
    failure === 'refused status' ? /wave-1 deploy failed/.test(String(error))
      : error instanceof ProviderFailedError && String(error.cause).includes('transport refused deployment'));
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
  assert.deepEqual(f.scopes, [address]);
  assert.ok(f.keys.has(address));
  assert.notEqual(f.states.get(f.options.privateStateId), f.existingState);
  assert.deepEqual(f.live()!.operations().sort(), allCircuits().sort());
  assert.equal(f.live()!.maintenanceAuthority.committee.length, 0);
});

for (const [stage, outcome] of [
  ['wave 1', 'dust race'], ['resumed maintenance', 'dust race'],
  ['maintenance', 'dust race'], ['maintenance', 'other refusal'], ['maintenance', 'lost reply'],
] as const) {
  test(`wave deployment handles an SDK-wrapped ${outcome} during ${stage}`, async t => {
    const f = deploymentFixture(stage === 'resumed maintenance' ? 1n : 0n);
    const submit = f.providers.midnightProvider.submitTx;
    let checkpoint: WaveDeploymentCheckpoint | undefined;
    if (stage === 'resumed maintenance') {
      // Wave 1 landed but the client lost its reply. Resume from the saved
      // checkpoint and exercise the first maintenance update on that account.
      f.providers.midnightProvider.submitTx = async (payload: any) => {
        await submit(payload);
        throw new Error('wave 1 reply lost');
      };
      await assert.rejects(deployAccountInWaves(f.providers, f.compiled, {
        ...f.options, onPrepared: async value => { checkpoint = value; },
      }), error => error instanceof ProviderFailedError && String(error.cause).includes('wave 1 reply lost'));
      assert.ok(checkpoint);
      assert.equal(f.submissions.length, 1);
    }
    const acceptedBefore = f.submissions.length;
    const delays: number[] = [], schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
      if (delay === 10_000) delays.push(delay);
      return schedule(callback, delay === 10_000 ? 0 : delay, ...args);
    }) as typeof setTimeout);
    let attempts = 0;
    f.providers.midnightProvider.submitTx = async (payload: any) => {
      if (++attempts !== (stage === 'maintenance' ? 2 : 1)) return submit(payload);
      if (stage === 'wave 1') assert.equal(f.live(), undefined);
      else {
        assert.ok(f.live()!.operations().length < allCircuits().length);
        assert.equal(f.live()!.maintenanceAuthority.committee.length, 1);
      }
      if (outcome === 'lost reply') {
        await submit(payload);
        throw new Error('SubmissionError: reply lost');
      }
      const reason = outcome === 'dust race' ? 'DustDoubleSpend' : 'OutsideTimeToDismiss';
      // The wallet SDK rejects with a FiberFailure. Midnight JS then wraps
      // the sanitized cause chain in ProviderFailedError.
      const rpc = new Error(`1010: Invalid Transaction: Malformed(${reason})`);
      return Effect.runPromise(Effect.fail(new Error('SubmissionError: rejected', { cause: rpc })));
    };
    const deploy = () => checkpoint
      ? resumeAccountInWaves(f.providers, checkpoint)
      : deployAccountInWaves(f.providers, f.compiled, f.options);
    if (outcome === 'dust race') {
      const address = await deploy();
      if (checkpoint) assert.equal(address, checkpoint.address);
      assert.deepEqual(delays, [10_000]);
      assert.equal(attempts, f.submissions.length - acceptedBefore + 1);
      assert.deepEqual(f.live()!.operations().sort(), allCircuits().sort());
      assert.equal(f.live()!.maintenanceAuthority.committee.length, 0);
    } else {
      await assert.rejects(deploy, error => error instanceof ProviderFailedError && error.method === 'submitTx'
        && String(error.cause).includes('SubmissionError'));
      assert.deepEqual(delays, []); assert.equal(attempts, 2);
      assert.equal(f.submissions.length, outcome === 'lost reply' ? 2 : 1);
    }
  });
}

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
  assert.deepEqual(f.scopes, [checkpoint.address]);
  assert.ok(f.keys.has(checkpoint.address));
  assert.equal(f.keys.get('existing-account'), f.existingKey);
});
