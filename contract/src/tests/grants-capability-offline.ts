// The client must refuse an old account before asking its device to sign,
// and the externally signed entrypoint must enforce the same schema check.
import { contractRead } from './sdk-fixtures.js';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { CustodyAccount } from '../wallet/account.js';
import { emptyCoinStore, type CoinStorePrivateState } from '../wallet/witnesses.js';
import { deviceAtId, JubjubDevice, readOnlyScope, type Authorisation } from '../wallet/signer.js';
import { AccountSim } from './sim.js';
import { runScenario, step } from './runner.js';

void runScenario('grants-capability-offline', async () => {
  const device = deviceAtId(JubjubDevice.generate(), 0n);
  const bytes = new Uint8Array(32);
  const scope = readOnlyScope({ expiresAt: 0n, readPkHash: Uint8Array.from({ length: 32 }, () => 1) });
  const auth: Authorisation = device.sign(() => bytes, 0n);
  let submissions = 0;
  let ownerArgs: unknown[] = [];
  const account = Object.create(CustodyAccount.prototype) as CustodyAccount;
  let privateState: CoinStorePrivateState = emptyCoinStore();
  let state = ContractState.deserialize(readFileSync(new URL('./vectors/account-schema1.bin', import.meta.url)));
  Object.assign(account, {
    privateStateId: 'capability-test',
    providers: { publicDataProvider: { queryContractState: async () => contractRead(state) }, privateStateProvider: {
      forContract() { return this; },
      get: async () => structuredClone(privateState),
      set: async (_id: string, state: CoinStorePrivateState) => { privateState = structuredClone(state); },
    } },
    handle: { callTx: { issue_grant_with_jubjub: async (...args: unknown[]) => {
      ownerArgs = args;
      submissions++;
      return { public: { txId: 'accepted' } };
    } } },
  });

  step('archived account refused before collecting or submitting an owner signature');
  device.sign = () => assert.fail('unexpected signing prompt');
  await assert.rejects(account.issueGrant(device, bytes, scope, bytes), /schema 10/);
  await assert.rejects(account.issueGrantWithAuth(bytes, scope, bytes, auth), /schema 10/);
  assert.equal(submissions, 0);

  step('schema 10 forwards the enrolment ID on externally signed grants');
  const sim = await AccountSim.create({ initialRecoveryPk: device.pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });
  state = new ContractState();
  state.data = sim.state;
  const { device_id: _id, ...unbound } = auth;
  // @ts-expect-error A raw approval must explicitly select its signing enrolment.
  await assert.rejects(account.issueGrantWithAuth(bytes, scope, bytes, unbound), /explicit device ID/);
  assert.equal(submissions, 0);
  assert.deepEqual(await account.issueGrantWithAuth(bytes, scope, bytes, { ...auth, device_id: 1n }), { txId: 'accepted' });
  assert.deepEqual(ownerArgs.slice(-6), [auth.pk, auth.use_counter, auth.sig_r, auth.sig_s, auth.grind_nonce, 1n]);
  assert.equal(submissions, 1);
});
