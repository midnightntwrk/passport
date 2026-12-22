// Exercise both generated circuits and actual ledger-v9 transaction assembly. The fixture
// supplies account snapshots, verifier keys, and simulated proving, balancing, and submission.
import { contractRead, simulateProof, simulateBalance } from './sdk-fixtures.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ContractState as RuntimeState, createCircuitContext } from '@midnight-ntwrk/compact-runtime';
import { ContractState, ContractOperation, LedgerParameters, ContractCall, ContractCallPrototype,
  Intent, PreTranscript, QueryContext, Transaction, communicationCommitmentRandomness, decodeRawTokenType, partitionTranscripts } from '@midnightntwrk/ledger-v9';
import { EraInvariantViolationError, ProviderFailedError } from '@midnightntwrk/midnight-js-contracts';
import { LEDGER_STATE_TAGS, LEDGER_TRANSACTION_TAGS } from '@midnightntwrk/midnight-js-protocol/version';
import { LedgerTransaction, SerializedLedgerParameters, encodeContractKeyLocation, hashVerifierKey,
  type UnprovenTx, type UnboundTx, type FinalizedTx } from '@midnightntwrk/midnight-js-types';
import { Effect } from 'effect';
import { AccountSim } from './sim.js';
import { readAccountLedger } from '../wallet/account-ledger.js';
import { JubjubDevice, JubjubGrantee, authArgs, grantAuthArgs, jubjubChallenges, jubjubGrantChallenges,
  scopeArgs, scopeDigest, spendScope, openingOf, originHash, type GrantOpening } from '../wallet/signer.js';
import { CustodyAccount } from '../wallet/account.js';
import { emptyCoinStore } from '../wallet/witnesses.js';
import { ContractPaymentFailed, ContractPaymentOutcomeUnknown, ContractPaymentStaleState, prepareContractPayment } from '../wallet/unshielded-contract-payment.js';

const receive = 'deposit_unshielded';
const managed = process.env.PASSPORT_PAYMENT_ARTIFACTS ?? fileURLToPath(new URL('../../contracts/managed/account/', import.meta.url));

// Only the offline suite uses stand-ins for the ledger codec and key comparisons.
// The keyed suite and direct runs must load the generated account verifiers.
const fixtures = new URL('../../../experiments/redjubjub-wallet-rs/contracts/managed/schnorr-wallet/keys/', import.meta.url);
const fixtureKeys = new Map([
  [receive, 'deposit.verifier'],
  ['withdraw_unshielded_to_contract_with_jubjub', 'withdraw.verifier'],
  ['withdraw_unshielded_to_contract_with_grant_jubjub', 'register_owner.verifier'],
]);
function getVerifierKey(id: string) {
  if (process.env.npm_lifecycle_event !== 'test:unshielded-contract-offline') {
    return readFile(join(managed, 'keys', id + '.verifier'));
  }
  const file = fixtureKeys.get(id);
  assert.ok(file, `unexpected payment verifier request: ${id}`);
  return readFile(new URL(file, fixtures));
}

async function exerciseWalletPayment(t: TestContext, route: 'device' | 'grant') {
  const send = route === 'device' ? 'withdraw_unshielded_to_contract_with_jubjub' : 'withdraw_unshielded_to_contract_with_grant_jubjub';
  const birth = { initialRecoveryPk: JubjubDevice.generate().pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n };
  const payer = await AccountSim.create(birth);
  const payee = await AccountSim.createDormant(birth);
  // An asymmetric color and a value spanning 64 bits catch byte reversal and
  // narrowing even if the same mistake affects both roots.
  const amount = route === 'device' ? 20n : (1n << 65n) + 258n;
  const color = route === 'device' ? new Uint8Array(32) : Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const raw = decodeRawTokenType(color);
  const funding = amount + 40n;
  await payer.call(receive, color, funding);
  const grantee = JubjubGrantee.generate();
  let opening: GrantOpening;
  if (route === 'grant') {
    const origin = originHash('https://grant.example'), salt = new Uint8Array(32).fill(9);
    const id = grantee.grantId(payer.address, origin, 0n);
    const scope = spendScope({ withdrawUnshieldedToContract: true, color, recipient: payee.address, cap: amount, expiresAt: 0n });
    await payer.authorised('issue_grant_v3', (ctx, device) => jubjubChallenges.issueGrantV3(ctx, device.pk, id, scopeDigest(salt, scope), scope.read),
      [id, ...scopeArgs(scope), salt]);
    opening = openingOf(scope, salt, origin, 0n);
  }
  const states = new Map<string, RuntimeState>();
  for (const [sim, circuitId] of [[payer, send], [payee, receive]] as const) {
    const data = new RuntimeState();
    data.data = sim.state;
    const state = ContractState.deserialize(data.serialize());
    if (sim === payer) state.balance = new Map([[{ tag: 'unshielded', raw }, funding]]);
    const operation = new ContractOperation();
    operation.verifierKey = await getVerifierKey(circuitId);
    state.setOperation(circuitId, operation);
    states.set(sim.addressHex, RuntimeState.deserialize(state.serialize()));
  }
  const blockHash = '11'.repeat(32);
  async function receivingAction(paymentColor: Uint8Array, paymentAmount: bigint) {
    const state = states.get(payee.addressHex)!;
    const operation = ContractState.deserialize(state.serialize()).operation(receive)!;
    const context = createCircuitContext({ circuitId: receive, contractAddress: payee.addressHex,
      contractState: state, coinPublicKeyOrZswapState: { bytes: new Uint8Array(32) },
      privateState: emptyCoinStore(), time: Math.floor(Date.now() / 1000), parentBlockHash: blockHash });
    const result = await payee.impure.deposit_unshielded(context, paymentColor, paymentAmount);
    const [frame] = result.context.callProofDataTrace;
    const query = new QueryContext(ContractState.deserialize(state.serialize()).data, payee.addressHex);
    query.block = frame.initialQueryContext.block;
    const [[guaranteed, fallible]] = partitionTranscripts(
      [new PreTranscript(query, frame.publicTranscript)], LedgerParameters.initialParameters());
    const prototype = new ContractCallPrototype(payee.addressHex, receive, operation, undefined, fallible ?? guaranteed,
      frame.privateTranscriptOutputs, frame.input, frame.output, communicationCommitmentRandomness(),
      encodeContractKeyLocation({ contractAddress: payee.addressHex, circuitId: receive,
        verifierKeyHash: hashVerifierKey(operation.verifierKey!) }));
    return Intent.new(new Date(Date.now() + 60_000)).addCall(prototype).actions[0];
  }
  const order: string[] = [];
  let finalId: string, finalTx: FinalizedTx;
  const ack = '33'.repeat(32);
  const stateReads: [string, string][] = [];
  let indexedBlock = 0;
  const indexedHash = () => indexedBlock.toString(16).padStart(64, '0');
  let failure: 'none' | 'acknowledgement' | 'observation' = 'none';
  let missingLocalReceiveKey = false;
  const providers = {
    config: { networkId: 'undeployed', ttlSeconds: 60 },
    zkConfigProvider: { getArtifactRuntimeVersion: async () => '0.22.0', getVerifierKey: (id: string) => {
      if (missingLocalReceiveKey && id === receive) throw new Error('key file missing');
      return getVerifierKey(id);
    } },
    publicDataProvider: {
      queryLatestProtocolVersion: async () => 2_000_000,
      queryBlock: async () => { indexedBlock++; return { hash: indexedHash(), protocolVersion: 2_000_000 }; },
      queryContractState: async (address: string, block: unknown) => {
        assert.deepEqual(block, { type: 'blockHash', blockHash: indexedHash() });
        stateReads.push([address, indexedHash()]);
        return states.has(address) ? contractRead(states.get(address)!) : null;
      },
      watchForTxData: async (id: string) => {
        assert.equal(id, ack);
        if (failure === 'observation') throw new Error('indexer disconnected while reporting DustDoubleSpend');
        return { era: 'v9', tx: finalTx, status: 'SucceedEntirely', txId: ack };
      },
    },
    proofProvider: { supportedEras: ['v9'],
      proveTx: async (handle: UnprovenTx) => {
        const tx = handle.deserialize({ v9: Transaction });
        order.push('prove');
        assert.equal(tx.intents.size, 1);
        const [[segment, intent]] = tx.intents;
        assert.ok(segment > 0, 'both roots must occupy one fallible segment');
        assert.equal(intent.guaranteedUnshieldedOffer, undefined);
        assert.equal(intent.fallibleUnshieldedOffer, undefined);
        assert.deepEqual(intent.actions.map(action => {
          assert.ok(action instanceof ContractCall);
          assert.equal(action.guaranteedTranscript, undefined);
          assert.ok(action.fallibleTranscript, 'root must execute in the payment segment');
          // Replay the exact submitted transcript on the indexed state. A
          // reused pre-deposit receive would miss the intervening credit.
          const state = states.get(action.address)!;
          const before = readAccountLedger(state.data);
          const ctx = createCircuitContext({ circuitId: String(action.entryPoint), contractAddress: action.address,
            contractState: state, coinPublicKeyOrZswapState: { bytes: new Uint8Array(32) },
            privateState: emptyCoinStore(), time: Math.floor(Date.now() / 1000), parentBlockHash: indexedHash() });
          const after = readAccountLedger(ctx.callContext.currentQueryContext.runTranscript(
            action.fallibleTranscript, ctx.costModel).state);
          const balance = before.unshielded_balances.member(color) ? before.unshielded_balances.lookup(color) : 0n;
          assert.equal(after.unshielded_balances.lookup(color), balance + (action.entryPoint === send ? -amount : amount));
          assert.equal(after.round, before.round + 1n);
          if (action.entryPoint === send) {
            assert.equal(after.device_nonces.lookup(0n), before.device_nonces.lookup(0n) + (route === 'device' ? 1n : 0n));
            if (route === 'grant') {
              const id = grantee.grantId(payer.address, opening.originHash, opening.slot);
              assert.equal(after.grants.lookup(id).nonce, before.grants.lookup(id).nonce + 1n);
            }
          }
          const effects = action.fallibleTranscript.effects;
          assert.deepEqual(effects.claimedContractCalls, []);
          const token = { tag: 'unshielded', raw };
          if (action.entryPoint === send) {
            assert.deepEqual([...effects.unshieldedInputs], []);
            assert.deepEqual([...effects.unshieldedOutputs], [[token, amount]]);
            assert.deepEqual([...effects.claimedUnshieldedSpends], [[[token, { tag: 'contract', address: payee.addressHex }], amount]]);
          } else {
            assert.deepEqual([...effects.unshieldedInputs], [[token, amount]]);
            assert.deepEqual([...effects.unshieldedOutputs], []);
            assert.deepEqual([...effects.claimedUnshieldedSpends], []);
          }
          return [action.address, action.entryPoint];
        }), [[payer.addressHex, send], [payee.addressHex, receive]]);
        for (const s of new Set([0, segment])) {
          for (const [token, delta] of tx.imbalances(s, 0n)) {
            assert.equal(delta, 0n, `unbalanced ${JSON.stringify(token)} in segment ${s}`);
          }
        }
        const beforeAccounts = [payer, payee].map(account => account.state.state.encode());
        const beforeAuthNonce = payer.ledger().device_nonces.lookup(0n);
        const grantId = route === 'grant' ? grantee.grantId(payer.address, opening!.originHash, opening!.slot) : undefined;
        const beforeGrantNonce = grantId ? payer.ledger().grants.lookup(grantId).nonce : undefined;
        const withoutReceipt = Transaction.deserialize('signature', 'pre-proof', 'pre-binding', tx.serialize());
        const incompleteIntents = withoutReceipt.intents!;
        const incompleteIntent = incompleteIntents.get(segment)!;
        incompleteIntent.actions = incompleteIntent.actions.slice(0, 1);
        incompleteIntents.set(segment, incompleteIntent);
        withoutReceipt.intents = incompleteIntents;
        const missingDelta = [...withoutReceipt.imbalances(segment, 0n)]
          .find(([token]) => token.tag === 'unshielded' && token.raw === raw)?.[1];
        assert.equal(missingDelta, amount, 'withdrawal without a receive must have an unshielded imbalance');
        for (const mismatch of ['amount', 'color'] as const) {
          const altered = Transaction.deserialize('signature', 'pre-proof', 'pre-binding', tx.serialize());
          const alteredIntents = altered.intents!;
          const alteredIntent = alteredIntents.get(segment)!;
          const receivingColor = mismatch === 'color' ? Uint8Array.from(color, (value, i) => i === 0 ? value ^ 1 : value) : color;
          alteredIntent.actions = [alteredIntent.actions[0],
            await receivingAction(receivingColor, mismatch === 'amount' ? amount + 1n : amount)];
          alteredIntents.set(segment, alteredIntent);
          altered.intents = alteredIntents;
          const imbalances = [...altered.imbalances(segment, 0n)];
          const delta = imbalances
            .find(([token]) => token.tag === 'unshielded' && token.raw === raw)?.[1];
          assert.equal(delta, mismatch === 'amount' ? -1n : amount, `different receive ${mismatch} must leave an unshielded imbalance`);
          if (mismatch === 'color') {
            const receivedRaw = decodeRawTokenType(receivingColor);
            assert.equal(imbalances.find(([token]) => token.tag === 'unshielded' && token.raw === receivedRaw)?.[1],
              -amount, 'the other color cannot fund the signed withdrawal');
          }
        }
        assert.deepEqual([payer, payee].map(account => account.state.state.encode()), beforeAccounts);
        assert.equal(payer.ledger().device_nonces.lookup(0n), beforeAuthNonce);
        if (grantId) assert.equal(payer.ledger().grants.lookup(grantId).nonce, beforeGrantNonce);
        // Ledger 9 only mock-proves built-ins. After checking both real
        // calls above, simulate transport with a no-op intent for its ID.
        return simulateProof(LedgerTransaction.seal('v9', 'Unproven',
          Transaction.fromParts('undeployed', undefined, undefined, Intent.new(new Date(Date.now() + 60_000)))));
      } },
    walletProvider: { supportedEras: ['v9'], balanceTx: async (handle: UnboundTx) => {
      order.push('balance');
      finalTx = await simulateBalance(handle);
      [finalId] = finalTx.deserialize({ v9: Transaction }).identifiers();
      return finalTx;
    } },
    midnightProvider: { supportedEras: ['v9'], submitTx: async () => {
      order.push('submit');
      if (failure === 'acknowledgement') throw new Error('lost acknowledgement');
      return ack;
    } },
  };
  const account = Object.assign(Object.create(CustodyAccount.prototype), { providers, counters: new Map(),
    address: payer.addressHex, addressBytes: payer.address }) as CustodyAccount;
  const payFromWallet = (paymentColor = color, value = amount, recipient = payee.address, from = account) => route === 'device'
    ? from.withdrawUnshieldedToContract(payer.device, paymentColor, value, recipient)
    : from.withdrawUnshieldedToContractWithGrant(grantee, opening!, paymentColor, value, recipient);
  await t.test('the standalone payment helper uses the schema 10 account executable', async () => {
    const prepared = await prepareContractPayment(providers as any, payer.addressHex, payee.address, color, amount, send);
    let args: unknown[];
    if (route === 'device') {
      args = authArgs(payer.device.sign(jubjubChallenges.withdrawUnshieldedToContract(payer.callContext(),
        payer.device.pk, color, amount, payee.address), 0n));
    } else {
      const grantId = grantee.grantId(payer.address, opening.originHash, opening.slot);
      const record = prepared.payerLedger.grants.lookup(grantId);
      const signature = grantee.sign(jubjubGrantChallenges.withdrawUnshieldedToContract({
        contractAddress: payer.address, grantId, issuedAt: record.issued_at, grantNonce: record.nonce,
      }, grantee.pk, color, amount, payee.address));
      args = grantAuthArgs(opening, signature);
    }
    assert.deepEqual(await prepared.submit(args), { txId: ack });
    assert.deepEqual(order, ['prove', 'balance', 'submit']);
  });
  order.length = 0;
  stateReads.length = 0;
  indexedBlock = 0;
  assert.deepEqual(await payFromWallet(), { txId: ack });
  // Both routes sign the pinned snapshot and recheck their authority before proving.
  assert.deepEqual(stateReads, [1, 2].flatMap(block =>
    [payer, payee].map(sim => [sim.addressHex, block.toString().padStart(64, '0')])));
  assert.deepEqual(order, ['prove', 'balance', 'submit']);

  await t.test('self payments and unfunded amounts are refused before approval', async t => {
    const signer = t.mock.method(route === 'device' ? payer.device : grantee, 'sign');
    const block = t.mock.method(providers.publicDataProvider, 'queryBlock');
    order.length = 0;
    const alias = Object.assign(Object.create(account), { address: '0x' + payer.addressHex.toUpperCase() });
    await assert.rejects(() => payFromWallet(color, amount, payer.address, alias), /self payment/);
    assert.equal(block.mock.callCount(), 0);
    await assert.rejects(() => payFromWallet(new Uint8Array(32).fill(0xf0)), /no balance for color/);
    await assert.rejects(() => payFromWallet(color, funding + 1n), /insufficient balance/);
    assert.equal(signer.mock.callCount(), 0);
    assert.deepEqual(order, []);
  });

  const supportedPayee = states.get(payee.addressHex)!;
  await t.test('a matching deposit verifier cannot override a retired recipient version', async t => {
    // Keep the schema 10 layout and verifier identical, changing only the advertised version.
    const retired = RuntimeState.deserialize(supportedPayee.serialize());
    const original = payee.state;
    payee.setCounter('spec_version', 6n);
    retired.data = payee.state;
    payee.state = original;
    states.set(payee.addressHex, retired);
    const signer = t.mock.method(route === 'device' ? payer.device : grantee, 'sign');
    order.length = 0;
    try {
      await assert.rejects(payFromWallet, /unsupported_recipient: schema 10 required/);
      assert.equal(signer.mock.callCount(), 0);
      assert.deepEqual(order, []);
    } finally {
      states.set(payee.addressHex, supportedPayee);
    }
  });

  for (const capability of ['missing deposit operation', 'unrecognised deposit verifier'] as const) {
    await t.test(`${capability} is refused before approval or submission`, async t => {
      const payeeFixture = new RuntimeState();
      payeeFixture.data = supportedPayee.data;
      const state = ContractState.deserialize(payeeFixture.serialize());
      if (capability === 'unrecognised deposit verifier') {
        const operation = new ContractOperation();
        operation.verifierKey = await getVerifierKey(send);
        state.setOperation(receive, operation);
      }
      states.set(payee.addressHex, RuntimeState.deserialize(state.serialize()));
      const snapshot = () => [payer, payee].map(sim => states.get(sim.addressHex)!.serialize());
      const before = snapshot();
      const signer = t.mock.method(route === 'device' ? payer.device : grantee, 'sign');
      order.length = 0;
      await assert.rejects(payFromWallet, /unsupported_recipient/);
      assert.equal(signer.mock.callCount(), 0);
      assert.deepEqual(order, []);
      assert.deepEqual(snapshot(), before);
      states.set(payee.addressHex, supportedPayee);
    });
  }
  await t.test('missing local deposit key is reported before signing or submission', async t => {
    const signer = t.mock.method(route === 'device' ? payer.device : grantee, 'sign');
    const before = [payer, payee].map(sim => states.get(sim.addressHex)!.serialize());
    missingLocalReceiveKey = true;
    order.length = 0;
    try {
      await assert.rejects(payFromWallet, /unsupported_recipient: local verifier key unavailable/);
    } finally {
      missingLocalReceiveKey = false;
    }
    assert.equal(signer.mock.callCount(), 0);
    assert.deepEqual(order, []);
    assert.deepEqual([payer, payee].map(sim => states.get(sim.addressHex)!.serialize()), before);
  });
  for (const side of ['payer', 'payee'] as const) {
    await t.test(`ledger 8 parameters on the ${side} alone stop the payment before approval`, async t => {
      const old = side === 'payer' ? payer : payee;
      const ledgerParameters = SerializedLedgerParameters.fromBytes('v8', Buffer.from(`${LEDGER_STATE_TAGS.LedgerParameters.v8}:`));
      const query = providers.publicDataProvider.queryContractState;
      t.mock.method(providers.publicDataProvider, 'queryContractState', async (address, block) => {
        const state = await query(address, block);
        return address === old.addressHex ? { ...state, ledgerParameters } : state;
      });
      const signer = t.mock.method(route === 'device' ? payer.device : grantee, 'sign');
      order.length = 0;
      await assert.rejects(payFromWallet, /contract payment requires Ledger 9 parameters/);
      assert.equal(signer.mock.callCount(), 0);
      assert.deepEqual(order, []);
    });
  }
  await t.test('the SDK rejects a balanced ledger 8 transaction before calling the payment provider', async t => {
    // A real handle with only its header exercises the SDK's era check before any decoding.
    const otherEra = LedgerTransaction.fromBytes('v8', 'Finalized', Buffer.from(`${LEDGER_TRANSACTION_TAGS.v8.Finalized}:`));
    t.mock.method(providers.walletProvider, 'balanceTx', async () => otherEra);
    const submission = t.mock.method(providers.midnightProvider, 'submitTx');
    await assert.rejects(payFromWallet, (error: unknown) => error instanceof EraInvariantViolationError
      && error.method === 'balanceTx' && error.expected === 'v9' && error.received === 'v8');
    assert.equal(submission.mock.callCount(), 0);
  });
  for (const message of ['submitTx: invalid transaction response', 'transport: DustDoubleSpend']) {
    await t.test(`an ambiguous response preserves the ID without resubmitting (${message})`, async t => {
      const submission = t.mock.method(providers.midnightProvider, 'submitTx', async () => { throw new Error(message); });
      const observe = t.mock.method(providers.publicDataProvider, 'watchForTxData');
      await assert.rejects(payFromWallet, (error: unknown) => {
        assert.ok(error instanceof ContractPaymentOutcomeUnknown);
        assert.deepEqual(error.transactionIds, [finalId]);
        return true;
      });
      assert.equal(submission.mock.callCount(), 1);
      assert.equal(observe.mock.callCount(), 0);
    });
  }
  await t.test('a definite node refusal reaches the caller without an indexer lookup or retry', async t => {
    // The pinned node client carries the RPC error through Effect's FiberFailure.
    const rpc = Object.assign(new Error('1010: Invalid Transaction: Malformed(FeeCalculation(OutsideTimeToDismiss))'),
      { code: 1010 });
    const refusal = await Effect.runPromise(Effect.fail(new Error('Transaction submission error', { cause: rpc })))
      .catch((error: unknown) => error);
    const submission = t.mock.method(providers.midnightProvider, 'submitTx', async () => { throw refusal; });
    const observe = t.mock.method(providers.publicDataProvider, 'watchForTxData');
    await assert.rejects(payFromWallet, (error: unknown) =>
      error instanceof ProviderFailedError && error.method === 'submitTx' && String(error.cause).includes('Transaction submission error'));
    assert.equal(submission.mock.callCount(), 1);
    assert.equal(observe.mock.callCount(), 0);
  });
  await t.test('DUST retries use one approval and only an acknowledged transaction is observed', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const signer = t.mock.method(route === 'device' ? payer.device : grantee, 'sign');
    const observe = t.mock.method(providers.publicDataProvider, 'watchForTxData');
    const balance = t.mock.method(providers.walletProvider, 'balanceTx');
    const submit = t.mock.method(providers.midnightProvider, 'submitTx');
    const failedAttempt = new Promise<void>(resolve => {
      if (route === 'device') balance.mock.mockImplementationOnce(async () => {
        resolve();
        throw new Error('Insufficient Funds: could not balance dust');
      });
      else submit.mock.mockImplementationOnce(async () => {
        resolve();
        throw new Error('1010: Invalid Transaction: Malformed(DustDoubleSpend)');
      });
    });
    const pending = payFromWallet();
    await failedAttempt;
    await new Promise<void>(resolve => setImmediate(resolve)); // let the rejected attempt install its timer
    t.mock.timers.tick(10_000);
    assert.deepEqual(await pending, { txId: ack });
    assert.equal(signer.mock.callCount(), 1);
    assert.equal(balance.mock.callCount(), 2);
    assert.equal(submit.mock.callCount(), route === 'device' ? 1 : 2);
    assert.equal(observe.mock.callCount(), 1);
  });
  for (const status of ['FailFallible', 'FailEntirely'] as const) {
    await t.test(`a finalised ${status} receipt carries the transaction ID and status`, async t => {
      t.mock.method(providers.publicDataProvider, 'watchForTxData', async () => ({ era: 'v9', tx: finalTx, status, txId: ack }));
      const submission = t.mock.method(providers.midnightProvider, 'submitTx');
      await assert.rejects(payFromWallet, (error: unknown) =>
        error instanceof ContractPaymentFailed && error.status === status && error.txId === ack);
      assert.equal(submission.mock.callCount(), 1);
    });
  }
  for (const stage of ['approval', 'DUST retry'] as const) {
    for (const change of ['payer round', 'payee credit', 'payer balance', 'payer unavailable', 'payee unavailable',
      'payer verifier', 'payee verifier', 'payer and local verifier', 'payee and local verifier'] as const) {
      const rebuild = change === 'payer round' || change === 'payee credit';
      await t.test(`${change} during ${stage} ${rebuild ? 'rebuilds with one approval' : 'stops the proof'}`, async t => {
        const sim = change.startsWith('payee') ? payee : payer;
        const original = states.get(sim.addressHex)!;
        let updated: RuntimeState | null = RuntimeState.deserialize(original.serialize());
        let staleReason: string | undefined;
        if (change.endsWith(' unavailable')) {
          updated = null;
          staleReason = 'account unavailable';
        } else if (change.endsWith('verifier')) {
          const state = ContractState.deserialize(original.serialize());
          const swapped = new ContractOperation();
          const circuit = sim === payer ? send : receive;
          const replacement = sim === payer ? receive : send;
          swapped.verifierKey = await getVerifierKey(replacement);
          state.setOperation(circuit, swapped);
          updated = RuntimeState.deserialize(state.serialize());
          if (change.endsWith('and local verifier')) {
            // A matching local update passes the capability check at both
            // blocks. Approval still belongs to the original verifier.
            t.mock.method(providers.zkConfigProvider, 'getVerifierKey', (id: string) =>
              getVerifierKey(id === circuit && states.get(sim.addressHex) === updated ? replacement : id));
            staleReason = 'payment verifier changed';
          }
        } else {
          const before = sim.state;
          const otherColor = new Uint8Array(32).fill(0xef);
          if (change === 'payer balance') {
            staleReason = 'payer balance changed';
            // Competing blocks can have the same round and different balances.
            await sim.call(receive, otherColor, 1n);
            const alternative = RuntimeState.deserialize(original.serialize());
            alternative.data = sim.state;
            states.set(sim.addressHex, alternative);
            sim.state = before;
          }
          await sim.call(receive, change === 'payer round' ? otherColor : color, 1n);
          updated.data = sim.state;
          sim.state = before;
        }
        const signer = t.mock.method(route === 'device' ? payer.device : grantee, 'sign');
        const query = providers.publicDataProvider.queryBlock;
        let reads = 0;
        t.mock.method(providers.publicDataProvider, 'queryBlock', async () => {
          if (++reads === (stage === 'approval' ? 2 : 3)) {
            if (updated) states.set(sim.addressHex, updated);
            else states.delete(sim.addressHex);
          }
          return query();
        });
        order.length = 0;
        try {
          let retry: Promise<void> | undefined;
          if (stage === 'DUST retry') {
            t.mock.timers.enable({ apis: ['setTimeout'] });
            const balance = t.mock.method(providers.walletProvider, 'balanceTx');
            retry = new Promise<void>(resolve => balance.mock.mockImplementationOnce(async () => {
              resolve();
              throw new Error('Insufficient Funds: could not balance dust');
            }));
          }
          const result = rebuild ? payFromWallet() : assert.rejects(payFromWallet, staleReason
            ? (error: unknown) => error instanceof ContractPaymentStaleState &&
              error.message === `Contract payment state changed: ${staleReason}. Prepare a new payment.`
            : /missing or unrecognised/);
          if (retry) {
            await retry;
            await new Promise<void>(resolve => setImmediate(resolve));
            t.mock.timers.tick(10_000);
          }
          assert.deepEqual(await result, rebuild ? { txId: ack } : undefined);
          assert.equal(signer.mock.callCount(), 1);
          assert.deepEqual(order, [...(retry ? ['prove'] : []), ...(rebuild ? ['prove', 'balance', 'submit'] : [])]);
        } finally {
          states.set(sim.addressHex, original);
        }
      });
    }
  }
  if (route === 'grant') {
    await t.test('revocation during a DUST wait prevents the approved payment retry', async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const signer = t.mock.method(grantee, 'sign');
      const balance = t.mock.method(providers.walletProvider, 'balanceTx');
      const failedAttempt = new Promise<void>(resolve => balance.mock.mockImplementationOnce(async () => {
        resolve();
        throw new Error('Insufficient Funds: could not balance dust');
      }));
      order.length = 0;
      const pending = assert.rejects(payFromWallet, /grant revoked/);
      await failedAttempt;
      const id = grantee.grantId(payer.address, opening.originHash, opening.slot);
      await payer.authorised('revoke_grant', (ctx, owner) => jubjubChallenges.revokeGrant(ctx, owner.pk, id), [id]);
      const revoked = RuntimeState.deserialize(states.get(payer.addressHex)!.serialize());
      revoked.data = payer.state;
      states.set(payer.addressHex, revoked);
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(10_000);
      await pending;
      assert.equal(signer.mock.callCount(), 1);
      assert.equal(balance.mock.callCount(), 1);
      assert.deepEqual(order, ['prove']);
    });
    return;
  }
  for (const lost of ['acknowledgement', 'observation'] as const) {
    failure = lost;
    order.length = 0;
    const pay = await prepareContractPayment(providers as any, payer.addressHex, payee.address, color, amount, send);
    const auth = payer.device.sign(jubjubChallenges.withdrawUnshieldedToContract(payer.callContext(), payer.device.pk,
      color, amount, payee.address), 0n);
    await assert.rejects(() => pay.submit(authArgs(auth)), (error: unknown) => {
      assert.ok(error instanceof ContractPaymentOutcomeUnknown);
      assert.deepEqual(error.transactionIds, lost === 'acknowledgement' ? [finalId] : [finalId, ack]);
      return true;
    });
    await assert.rejects(() => pay.submit(authArgs(auth)), /already used/);
    assert.deepEqual(order, ['prove', 'balance', 'submit']);
  }

  // A different device advances only its own entry and signing position.
  const other = await payer.enrolDevice();
  const pinned = states.get(payer.addressHex)!;
  pinned.data = payer.state;
  const before = payer.ledger();
  const newKey = new Uint8Array(32).fill(7);
  await payer.authorised('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, newKey), [newKey], other);
  const after = payer.ledger();
  assert.equal(after.device_nonces.lookup(other.deviceId), before.device_nonces.lookup(other.deviceId) + 1n);
  assert.equal(after.device_nonces.lookup(0n), before.device_nonces.lookup(0n));
  const approvedEntry = payer.device.entryAt(payer.address, before.device_epoch, 1n);
  assert.deepEqual(before.devices.lookup(0n), approvedEntry);
  assert.deepEqual(after.devices.lookup(0n), approvedEntry);
  pinned.data = payer.state;
  await t.test('a changed device auth nonce under the approved entry stops the next proof', async t => {
    const signer = t.mock.method(payer.device, 'sign');
    const kept = payer.state;
    payer.setCounter('device_nonce', after.device_nonces.lookup(0n) + 1n);
    const moved = payer.ledger();
    assert.equal(moved.device_nonces.lookup(0n), after.device_nonces.lookup(0n) + 1n);
    assert.deepEqual(moved.devices.lookup(0n), approvedEntry);
    const changed = RuntimeState.deserialize(pinned.serialize());
    changed.data = payer.state;
    payer.state = kept;
    const query = providers.publicDataProvider.queryContractState;
    let payerReads = 0;
    t.mock.method(providers.publicDataProvider, 'queryContractState', async (address, block) => {
      const state = await query(address, block);
      if (address === payer.addressHex && ++payerReads > 1) return contractRead(changed);
      return state;
    });
    order.length = 0;
    await assert.rejects(payFromWallet, /device authorisation changed/);
    assert.deepEqual(order, []);
    assert.equal(signer.mock.callCount(), 1);
  });
  // Only a subsequent approval by the payer should trip the device check.
  pinned.data = payer.state;
  const nextKey = new Uint8Array(32).fill(8);
  await payer.authorised('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, nextKey), [nextKey]);
  assert.equal(payer.ledger().device_nonces.lookup(0n), after.device_nonces.lookup(0n) + 1n);
  for (const stage of ['approval', 'DUST retry'] as const) {
    await t.test(`a changed device auth nonce during ${stage} stops the next proof`, async t => {
      const signer = t.mock.method(payer.device, 'sign');
      const changed = RuntimeState.deserialize(pinned.serialize());
      changed.data = payer.state;
      const query = providers.publicDataProvider.queryContractState;
      let payerReads = 0;
      t.mock.method(providers.publicDataProvider, 'queryContractState', async (address, block) => {
        const state = await query(address, block);
        if (address === payer.addressHex && ++payerReads > (stage === 'approval' ? 1 : 2)) return contractRead(changed);
        return state;
      });
      order.length = 0;
      if (stage === 'DUST retry') {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const balance = t.mock.method(providers.walletProvider, 'balanceTx');
        const failed = new Promise<void>(resolve => balance.mock.mockImplementationOnce(async () => {
          resolve();
          throw new Error('Insufficient Funds: could not balance dust');
        }));
        const pending = assert.rejects(payFromWallet, /device authorisation changed/);
        await failed;
        await new Promise<void>(resolve => setImmediate(resolve));
        t.mock.timers.tick(10_000);
        await pending;
        assert.deepEqual(order, ['prove']);
      } else {
        await assert.rejects(payFromWallet, /device authorisation changed/);
        assert.deepEqual(order, []);
      }
      assert.equal(signer.mock.callCount(), 1);
    });
  }
}

test('a device NIGHT payment builds matching roots in one fallible intent', t => exerciseWalletPayment(t, 'device'));
test('a pinned grant pays the full non-native amount in one fallible intent', t => exerciseWalletPayment(t, 'grant'));
