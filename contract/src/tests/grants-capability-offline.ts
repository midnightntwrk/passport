// The client must refuse an old account before asking its device to sign,
// and the externally signed entrypoint must enforce the same schema check.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { CustodyAccount } from '../wallet/account.js';
import { emptyCoinStore, type CoinStorePrivateState } from '../wallet/witnesses.js';
import { JubjubDevice, readOnlyScope, type Authorisation } from '../wallet/signer.js';
import { runScenario, step } from './runner.js';

void runScenario('grants-capability-offline', async () => {
  const device = JubjubDevice.generate();
  const bytes = new Uint8Array(32);
  const scope = readOnlyScope({ expiresAt: 0n, readPkHash: Uint8Array.from({ length: 32 }, () => 1) });
  const auth: Authorisation = device.sign(() => bytes, 0n);
  let signingContexts = 0, submissions = 0;
  let ownerArgs: unknown[] = [];
  const account = Object.create(CustodyAccount.prototype) as CustodyAccount;
  let privateState: CoinStorePrivateState = emptyCoinStore();
  const schema1 = ContractState.deserialize(readFileSync(new URL('./vectors/account-schema1.bin', import.meta.url)));
  Object.assign(account, {
    privateStateId: 'capability-test',
    providers: { publicDataProvider: { queryContractState: async () => schema1 }, privateStateProvider: {
      get: async () => structuredClone(privateState),
      set: async (_id: string, state: CoinStorePrivateState) => { privateState = structuredClone(state); },
    } },
    callContext: async () => { signingContexts++; throw new Error('unexpected signing context'); },
    handle: { callTx: { issue_grant_with_jubjub: async (...args: unknown[]) => {
      ownerArgs = args;
      submissions++;
      return { public: { txId: 'accepted' } };
    } } },
  });

  step('the archived schema-1 account exposes custody state and refuses scoped grants');
  assert.equal((await account.ledgerState()).unshielded_balances.lookup(new Uint8Array(32).fill(10)), 91n);
  await assert.rejects(() => account.issueGrant(device, bytes, scope, bytes), /scoped grants require spec_version >= 3/);
  await assert.rejects(() => account.issueGrantWithAuth(bytes, scope, bytes, auth), /scoped grants require spec_version >= 3/);

  step('v2 and missing schema refuse before signing or submission');
  for (const version of [2n, undefined]) {
    Object.assign(account, { ledgerState: async () => ({ spec_version: version }) });
    await assert.rejects(() => account.issueGrant(device, bytes, scope, bytes), /account_not_capable/);
    await assert.rejects(() => account.issueGrantWithAuth(bytes, scope, bytes, auth), /account_not_capable/);
  }
  assert.equal(signingContexts, 0);
  assert.equal(submissions, 0);

  step('schemas 3 through 7 permit externally signed grants');
  for (const version of [3n, 4n, 5n, 6n, 7n]) {
    Object.assign(account, { deviceAbi: version, ledgerState: async () => ({ spec_version: version }) });
    assert.deepEqual(await account.issueGrantWithAuth(bytes, scope, bytes, auth), { txId: 'accepted' });
    const trailing = [auth.pk, auth.use_counter, auth.sig_r, auth.sig_s, auth.grind_nonce];
    if (version === 7n) trailing.push(0n);
    assert.deepEqual(ownerArgs.slice(-trailing.length), trailing);
  }
  assert.equal(submissions, 5);
});
