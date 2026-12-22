// Keyed cross-contract conformance. With PASSPORT_GRANT_PROOF_SERVER the same
// transactions are also proved and applied by ledger-v9 with proof checks on.
import { contractRead } from './sdk-fixtures.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import * as rt from '@midnight-ntwrk/compact-runtime';
import * as ledger from '@midnightntwrk/ledger-v9';
import { encodeContractKeyLocation, hashVerifierKey } from '@midnightntwrk/midnight-js-types';
import { httpClientProvingProvider } from '@midnightntwrk/midnight-js-http-client-proof-provider';
import { nodeZkConfigRegistry } from '@midnightntwrk/midnight-js-node-zk-config-provider';
import * as Account from '../../contracts/managed/account/contract/index.js';
import * as Registry from '../../contracts/managed/probe-grant-authentication/contract/index.js';
import { CustodyAccount } from '../wallet/account.js';
import { authenticationModuleProvider, type PreparedGrantAuthentication } from '../wallet/authentication-module.js';
import { AUTHENTICATE, authenticationIdentity, authenticationPolicy, signAuthenticationIssue,
  type AuthenticationGrantee, type AuthenticationRequestElement } from '../wallet/authentication-grant.js';
import { deviceAtId, authArgs, JubjubDevice, JubjubGrantee, K256Grantee, jubjubChallenges } from '../wallet/signer.js';
import { emptyCoinStore, makeWitnesses } from '../wallet/witnesses.js';
import { bytesToHex, hexToBytes } from '../wallet/hex.js';
import { recoveryKeyHash, recoverSubmitArgs, recoverSubmitChallenge, signRecoverSubmit } from '../wallet/recovery-gate.js';
import { deriveBootstrapNetwork } from '../wallet/signed-bootstrap.js';

const bytes = (value: number) => new Uint8Array(32).fill(value);
const network = 'undeployed', blockHash = '11'.repeat(32);
const managed = new URL('../../contracts/managed/', import.meta.url);
const coin = { bytes: bytes(0) };
const configuration = { caip2Id: 'midnight:undeployed', genesisHash: bytes(7), anchorHeight: 0n, anchorHash: bytes(7) };
const N = deriveBootstrapNetwork(configuration);

// Ledger v9 starts several provider requests for one transaction. Two K256
// calls can otherwise load two k=18 proving keys and prove both concurrently.
// Only queue the provider work. The ledger still proves and applies one batch.
function serialProvider(provider: ledger.ProvingProvider): ledger.ProvingProvider {
  let ready = Promise.resolve();
  function enqueue<T>(request: () => Promise<T>): Promise<T> {
    const result = ready.then(request);
    ready = result.then(() => undefined, () => undefined);
    return result;
  }
  return {
    check: (...args) => enqueue(() => provider.check(...args)),
    lookupKey: (...args) => enqueue(() => provider.lookupKey(...args)),
    prove: (...args) => enqueue(() => provider.prove(...args)),
  };
}

test('both grantee profiles authenticate a resolver update atomically across rotation and relay', async t => {
  let now = 1800000000;
  const ttl = () => new Date((now + 300) * 1000);
  const states = new Map<string, rt.ContractState>();
  const modules = new Map<string, rt.Module>();
  let chain = ledger.LedgerState.blank(network);
  let provedCalls = 0, provedTransactions = 0;
  const url = process.env.PASSPORT_GRANT_PROOF_SERVER;
  const prover = url ? serialProvider(httpClientProvingProvider(url, await nodeZkConfigRegistry(fileURLToPath(managed)))) : undefined;
  function apply(tx: ledger.FinalizedTransaction | ReturnType<ledger.UnprovenTransaction['bind']>) {
    const strict = new ledger.WellFormedStrictness();
    strict.enforceBalancing = false; // isolated ledger, no wallet/DUST
    strict.verifyContractProofs = true;
    const verified = tx.wellFormed(chain, strict, new Date(now * 1000));
    const [next, result] = chain.apply(verified, new ledger.TransactionContext(chain, {
      secondsSinceEpoch: BigInt(now), secondsSinceEpochErr: 0, parentBlockHash: blockHash, lastBlockTime: BigInt(now - 1),
    }));
    assert.equal(result.type, 'success', JSON.stringify(result, (_, v) => typeof v === 'bigint' ? v.toString() : v));
    chain = next;
  }
  async function deploy(directory: string, module: rt.Module, state: rt.ContractState, circuits: string[]) {
    const full = new ledger.ContractState();
    full.data = ledger.ContractState.deserialize(state.serialize()).data;
    for (const id of circuits) {
      const operation = new ledger.ContractOperation();
      const vk = await readFile(new URL(directory + '/keys/' + id + '.verifier', managed));
      operation.verifierKey = vk; full.setOperation(id, operation);
    }
    const deploy = new ledger.ContractDeploy(full);
    apply(ledger.Transaction.fromParts(network, undefined, undefined, ledger.Intent.new(ttl()).addDeploy(deploy)).bind());
    states.set(deploy.address, rt.ContractState.deserialize(full.serialize()));
    modules.set(deploy.address, module);
    return deploy.address;
  }
  const salt = bytes(3), recovery = new JubjubDevice(19n);
  const account = new Account.Contract(makeWitnesses());
  const trustedNetwork = { network: configuration, observeNetwork: async () => configuration };
  const providers = {
    publicDataProvider: { queryContractState: async (address: string) => states.has(address) ? contractRead(states.get(address)!) : null },
    zkConfigProvider: { getVerifierKey: (id: string) => readFile(new URL('account/keys/' + id + '.verifier', managed)) },
  };
  async function passport(owner: JubjubDevice) {
    const birth = await account.initialState(rt.createConstructorContext(emptyCoinStore(), coin),
      owner.bootCommitment(salt), bytes(17), recoveryKeyHash(recovery.pk), new Uint8Array(64), 60n, 0n, bytes(0), N);
    const address = await deploy('account', Account, birth.currentContractState, ['activate_initial_device_with_jubjub',
      'issue_auth_grant_with_jubjub', 'revoke_grant_with_jubjub', 'revoke_all_grants_with_jubjub', 'authenticate_with_grant_jubjub',
      'authenticate_with_grant_k256', 'recover_submit', 'recover_finalise']);
    const wallet: CustodyAccount = Reflect.construct(CustodyAccount, [address, hexToBytes(address), providers, 'registry-test', {}]);
    const capabilities = await wallet.authenticationGrantCapabilities(trustedNetwork);
    assert.deepEqual(capabilities.issuers, ['jubjub']);
    assert.deepEqual(capabilities.profiles, ['jubjub', 'k256']);
    return { address, owner: deviceAtId(owner, 0n), wallet, counter: 0n };
  }
  const primary = await passport(new JubjubDevice(13n));
  const acc = primary.address, A = hexToBytes(acc), accountRef = { bytes: A };
  const registry = new Registry.Contract({});
  async function register(name: Uint8Array) {
    const birth = await registry.initialState(rt.createConstructorContext(undefined, coin), accountRef, name);
    return deploy('probe-grant-authentication', Registry, birth.currentContractState, Object.keys(Registry.expectedVk));
  }
  const name = bytes(21), otherName = bytes(22);
  const target = await register(name), other = await register(otherName);
  const unlistedName = bytes(24), unlisted = await register(unlistedName);
  const baseModules: rt.ContractModuleProvider = { resolve: address => modules.has(address) ? async () => modules.get(address)! : undefined };
  type RegistryCall = { address: string; circuitId: string; args: unknown[] };
  async function executeBatch(roots: RegistryCall[], prepared: PreparedGrantAuthentication[]) {
    const staged = new Map<string, rt.ContractState>();
    const stateAt = (address: string) => staged.get(address) ?? states.get(address);
    const stateProvider = { getContractState: async (_block: string, address: string) => stateAt(address) };
    const moduleProvider = authenticationModuleProvider(acc, prepared, baseModules);
    const trace: rt.CallProofDataTrace = [];
    for (const { address, circuitId, args } of roots) {
      const isAccount = modules.get(address) === Account;
      const context = rt.createCircuitContext({ circuitId, contractAddress: address, contractState: stateAt(address)!,
        coinPublicKeyOrZswapState: coin, privateState: isAccount ? emptyCoinStore() : undefined, parentBlockHash: blockHash, time: now,
        crossContract: { stateProvider, moduleProvider } });
      const impl: rt.ContractInstance = isAccount ? account : registry;
      const result = await impl.provableCircuits[circuitId](context, ...args);
      trace.push(...result.context.callProofDataTrace);
      for (const [addr, query] of Object.entries(result.context.queryContexts)) {
        const copy = rt.ContractState.deserialize(stateAt(addr)!.serialize());
        copy.data = query.state;
        staged.set(addr, copy);
      }
    }
    if (prover) {
      const calls = trace.map(frame => {
        const snapshot = new rt.ContractState();
        snapshot.data = frame.initialQueryContext.state;
        const query = new ledger.QueryContext(ledger.ContractState.deserialize(snapshot.serialize()).data, frame.contractAddress);
        query.block = frame.initialQueryContext.block;
        const op = chain.index(frame.contractAddress)!.operation(frame.circuitId)!;
        const location = encodeContractKeyLocation({ contractAddress: frame.contractAddress, circuitId: frame.circuitId,
          verifierKeyHash: hashVerifierKey(op.verifierKey!) });
        return new ledger.PrePartitionContractCall(frame.contractAddress, frame.circuitId, op,
          new ledger.PreTranscript(query, frame.publicTranscript, frame.commCommData?.commComm),
          frame.privateTranscriptOutputs, frame.input, frame.output, frame.commCommData?.commCommRand ?? ledger.communicationCommitmentRandomness(), location);
      });
      const tx = ledger.Transaction.fromParts(network).addCalls({ tag: 'first' }, calls, chain.parameters, ttl());
      // Only these fixed markers and counts may be copied to public diagnostics.
      const progress = (phase: 'prove' | 'apply' | 'complete') =>
        console.log(`registry-proof ${provedTransactions + 1} ${calls.length} ${phase}`);
      progress('prove');
      const proven = await tx.prove(prover, chain.parameters.transactionCostModel.runtimeCostModel);
      progress('apply');
      apply(proven.bind());
      progress('complete');
      provedCalls += calls.length;
      provedTransactions++;
    }
    for (const [addr, expected] of staged) {
      if (prover) {
        const state = rt.ContractState.deserialize(chain.index(addr)!.serialize());
        assert.deepEqual(state.data.state.encode(), expected.data.state.encode());
        states.set(addr, state);
      } else {
        states.set(addr, expected);
      }
    }
    return trace;
  }
  function execute(address: string, circuitId: string, args: unknown[], prepared: PreparedGrantAuthentication[] = []) {
    return executeBatch([{ address, circuitId, args }], prepared);
  }

  await execute(acc, 'activate_initial_device_with_jubjub', [primary.owner.pk, salt]);
  const current = (address = acc) => Account.ledger(states.get(address)!.data);
  const registered = (address = target) => Registry.ledger(states.get(address)!.data);
  const client = 'https://registry.example';
  const op = Registry.pureCircuits.operation();
  async function issue(grantee: AuthenticationGrantee, issuer = primary, scopeOperation = op, slot = 1) {
    const bounds = { operation: bytesToHex(scopeOperation), callers: [target, other].sort(), expires_at: 0 };
    const element: AuthenticationRequestElement = { slot, scope: [AUTHENTICATE], bounds };
    const A = hexToBytes(issuer.address);
    const { id } = authenticationIdentity(A, grantee, client, element.slot);
    const policySalt = new Uint8Array(randomBytes(32));
    const { count, c0, c1, policy } = authenticationPolicy(A, bounds, policySalt);
    const digest = Account.pureCircuits.derive_auth_grant_scope_digest({ bytes: A }, N, policy, 0n);
    const snapshot = current(issuer.address);
    const auth = await signAuthenticationIssue(issuer.owner, { contractAddress: A, snapshot,
      authNonce: snapshot.device_nonces.lookup(issuer.owner.deviceId) }, id, digest, issuer.counter);
    await execute(issuer.address, 'issue_auth_grant_with_jubjub', [id, scopeOperation, count, c0, c1, 0n, policySalt, ...authArgs(auth)]);
    issuer.counter++;
    assert.equal(current(issuer.address).grants.member(id), false);
    const receipt = { grant_id: bytesToHex(id), scope_salt: bytesToHex(policySalt), scope: bounds };
    const prepareDigest = (caller: string, argsHash: Uint8Array, batchPosition = 0n) =>
      issuer.wallet.prepareGrantAuthentication(grantee, client, element, receipt, hexToBytes(caller), argsHash,
        trustedNetwork, undefined, batchPosition);
    const prepare = (caller: string, registeredName: Uint8Array, next: Uint8Array, batchPosition = 0n) =>
      prepareDigest(caller, Registry.pureCircuits.arguments_hash(registeredName, next), batchPosition);
    return { id, prepare, prepareDigest };
  }
  const statesBefore = () => [...states.values()].map(s => Buffer.from(s.serialize()));
  const custody = () => {
    const l = current();
    return { assets: [...ledger.ContractState.deserialize(states.get(acc)!.serialize()).balance],
      balances: [...l.unshielded_balances], inbox: [...l.inbox], encryptionKey: l.enc_key, inboxCount: l.inbox_count };
  };
  const initialCustody = custody();
  const first = new JubjubGrantee(31n), replacement = new K256Grantee(37n);
  const delegates = [{ grantee: first, grant: await issue(first) }, { grantee: replacement, grant: await issue(replacement) }];
  for (const { grantee, grant: { id, prepare } } of delegates) {
    const k256 = grantee.arm === 'k256';
    const otherId = delegates.find(d => d.grantee !== grantee)!.grant.id;
    const otherRecord = current().auth_grants.lookup(otherId);
    const next = bytes(k256 ? 46 : 45), signed = await prepare(target, name, next);
    const args = [k256, id, name, next];
    // A second signature for this nonce authorises different resolver bytes.
    const competingNext = bytes(92);
    const competing = await prepare(target, name, competingNext);
    const before = current();
    const nonceBefore = before.auth_grants.lookup(id).nonce;
    const custodyBefore = custody();
    const previousResolver = registered().resolver;
    const trace = await execute(target, 'set_resolver', args, [signed]);
    assert.deepEqual(trace.map(f => [f.contractAddress, f.circuitId]), [[acc, signed.circuit], [target, 'set_resolver']]);
    const encoded = new rt.CompactTypeBytes(32);
    assert.deepEqual(trace[0].input.value, signed.args.flatMap(value => encoded.toValue(value)));
    assert.deepEqual(trace[0].input.alignment, signed.args.flatMap(() => encoded.alignment()));
    const after = current();
    const nonceAfter = after.auth_grants.lookup(id).nonce;
    const custodyUnchanged = isDeepStrictEqual(custodyBefore, custody());
    assert.equal(nonceBefore, 0n);
    assert.equal(nonceAfter, nonceBefore + 1n);
    assert.equal(after.round, before.round + 1n);
    assert.deepEqual(registered().owner, accountRef);
    assert.deepEqual(registered().resolver, next);
    assert.deepEqual(custodyBefore, initialCustody);
    assert.ok(custodyUnchanged, 'resolver update changed account custody');
    t.diagnostic('grant-action ' + JSON.stringify({
      arm: grantee.arm, account: acc, grantId: bytesToHex(id), caller: target,
      action: 'set_resolver', operation: bytesToHex(op), argumentsHash: bytesToHex(signed.args[2]),
      previousResolver: bytesToHex(previousResolver), resolver: bytesToHex(registered().resolver),
      nonceBefore: Number(nonceBefore), nonceAfter: Number(nonceAfter),
      roundBefore: before.round.toString(), roundAfter: after.round.toString(), custodyUnchanged,
    }));

    const unchanged = statesBefore();
    await assert.rejects(execute(target, 'set_resolver', args, [signed]));
    await assert.rejects(execute(target, 'set_resolver', [k256, id, name, competingNext], [competing]));
    await assert.rejects(execute(target, 'set_resolver', [k256, id, otherName, next], [signed]), /unknown name/);
    // The top-level relay is listed, its child is not. The child calls the ACC.
    await assert.rejects(execute(target, 'relay', [{ bytes: hexToBytes(unlisted) }, k256, id, unlistedName, next],
      [await prepare(target, unlistedName, next)]), /outside authentication audience/);
    const zero = bytes(0);
    await assert.rejects(execute(target, 'set_resolver', [k256, id, name, zero], [await prepare(target, name, zero)]), /empty resolver/);
    await assert.rejects(execute(other, 'set_resolver', [k256, id, otherName, next], [await prepare(target, otherName, next)]));
    assert.deepEqual(statesBefore(), unchanged);

    // The named registry is the immediate caller even when reached by a relay.
    const relayed = await prepare(other, otherName, next);
    await execute(target, 'relay', [{ bytes: hexToBytes(other) }, k256, id, otherName, next], [relayed]);
    await execute(other, 'relay', [{ bytes: hexToBytes(target) }, k256, id, name, next], [await prepare(target, name, next)]);
    const last = bytes(71);
    // Jubjub repeats identical arguments, while k256 signs two different resolver values.
    const firstResolver = k256 ? next : last;
    await execute(target, 'set_resolver_twice', [k256, id, name, firstResolver, last],
      [await prepare(target, name, firstResolver), await prepare(target, name, last, 1n)]);
    assert.equal(current().auth_grants.lookup(id).nonce, 5n);
    assert.deepEqual(registered().resolver, last);

    // Each root starts with an empty runtime trace. The transaction's provider
    // must still use the next witness, including for identical public arguments.
    const root = (resolver: Uint8Array) => ({ address: target, circuitId: 'set_resolver', args: [k256, id, name, resolver] });
    const roots = [root(firstResolver), root(last)];
    const batch = [await prepare(target, name, firstResolver), await prepare(target, name, last, 1n)];
    const beforeBatch = statesBefore();
    // Replaying the JubJub witness under the next nonce changes the
    // challenge. It may still be in range, in which case the signature fails.
    await assert.rejects(executeBatch(roots, [batch[0], batch[0]]),
      k256 ? /prepared call/ : /invalid authentication (challenge scalar|signature)/);
    assert.deepEqual(statesBefore(), beforeBatch);
    const roundBeforeBatch = current().round;
    const batchTrace = await executeBatch(roots, batch);
    assert.deepEqual(batchTrace.map(frame => frame.circuitId), [signed.circuit, 'set_resolver', signed.circuit, 'set_resolver']);
    assert.equal(current().auth_grants.lookup(id).nonce, 7n);
    assert.equal(current().round, roundBeforeBatch + 2n);
    assert.deepEqual(registered().resolver, last);
    assert.deepEqual(custody(), initialCustody);
    const old = await prepare(target, name, next);
    const ctx = { contractAddress: A, snapshot: current(), authNonce: current().device_nonces.lookup(0n) };
    assert.deepEqual(current().auth_grants.lookup(otherId), otherRecord);
    const auth = primary.owner.sign(jubjubChallenges.revokeGrant(ctx, primary.owner.pk, id), primary.counter);
    await execute(acc, 'revoke_grant_with_jubjub', [id, ...authArgs(auth)]);
    primary.counter++;
    await assert.rejects(execute(target, 'set_resolver', args, [old]));
  }
  // This grantee has a valid grant from a different ACC for the same registry.
  // The resolver always selects the ACC recorded at registration.
  const foreign = await passport(new JubjubDevice(23n));
  await execute(foreign.address, 'activate_initial_device_with_jubjub', [foreign.owner.pk, salt]);
  const foreignGrant = await issue(first, foreign), next = bytes(83);
  const foreignSig = await foreignGrant.prepare(target, name, next);
  const unchanged = statesBefore();
  await assert.rejects(execute(target, 'set_resolver', [false, foreignGrant.id, name, next], [foreignSig]),
    /identity|grant id|unknown authentication grant/i);
  assert.deepEqual(statesBefore(), unchanged);

  // Recovery retires delegations but preserves the owner ACC in the name record.
  const before = await issue(replacement), old = await before.prepare(target, name, next);
  const successor = new JubjubDevice(41n), successorRecovery = new JubjubDevice(43n);
  const state = current(), nowUpper = BigInt(now + 1);
  const challenge = recoverSubmitChallenge({ contractAddress: A, snapshot: state, authNonce: state.recovery_revision }, recovery.pk,
    successor.pk, successorRecovery.pk, state.device_epoch + 1n, nowUpper);
  const signatures = signRecoverSubmit(recovery, successor, challenge, { successorRecoveryPk: successorRecovery.pk,
    expectedEpoch: state.device_epoch, expectedNonce: state.recovery_revision, nowUpper });
  await execute(acc, 'recover_submit', recoverSubmitArgs(signatures));
  now += 65;
  await execute(acc, 'recover_finalise', []);
  const update = [true, before.id, name, next];
  await assert.rejects(execute(target, 'set_resolver', update, [old]));
  primary.owner = deviceAtId(successor, 0n);
  primary.counter = 0n;
  const recovered = await issue(replacement);
  assert.deepEqual(recovered.id, before.id);
  await assert.rejects(execute(target, 'set_resolver', update, [old]));
  await execute(target, 'set_resolver', update, [await recovered.prepare(target, name, next)]);
  assert.deepEqual(registered().owner, accountRef);
  assert.deepEqual(registered().resolver, next);
  assert.equal(current().auth_grants.lookup(recovered.id).nonce, 1n);
  assert.deepEqual(custody(), initialCustody);
  // This name now opts into a particular delegate. Each change of binding
  // requires owner consent for its exact revision, name, target arm, and id.
  const nextDelegate = await issue(first);
  const originalPin = { use_k256: true, id: recovered.id };
  const newPin = { use_k256: false, id: nextDelegate.id };
  const controller = new JubjubGrantee(47n);
  async function approveBinding(pin: typeof newPin, slot: number) {
    const op = Registry.pureCircuits.binding_operation(name, registered().binding_revision, pin);
    return issue(controller, primary, op, slot);
  }
  const bind = async (authorization: Awaited<ReturnType<typeof issue>>, pin: typeof newPin) => {
    const hash = Registry.pureCircuits.binding_arguments(name, registered().delegate_binding, pin);
    const prepared = await authorization.prepareDigest(target, hash);
    await execute(target, 'set_delegate_binding', [authorization.id, pin], [prepared]);
  };
  const initialBinding = await approveBinding(originalPin, 2);
  await bind(initialBinding, originalPin);
  assert.deepEqual(registered().delegate_binding.value, originalPin);
  const afterBinding = statesBefore();
  const nextAction = await nextDelegate.prepare(target, name, bytes(91));
  await assert.rejects(execute(target, 'set_resolver', [false, nextDelegate.id, name, bytes(91)], [nextAction]), /differs from binding/);
  await assert.rejects(execute(target, 'set_resolver', [false, recovered.id, name, next], []), /differs from binding/);
  await assert.rejects(() => bind(initialBinding, newPin), /prepared call|policy mismatch/);
  assert.deepEqual(statesBefore(), afterBinding);
  // Bypass the adapter's argument comparison to exercise the ACC policy gate:
  // an authentic grantee cannot recast its original one-target grant as another.
  const wrongHash = Registry.pureCircuits.binding_arguments(name, registered().delegate_binding, newPin);
  const wrong = await initialBinding.prepareDigest(target, wrongHash);
  const wrongOperation = Registry.pureCircuits.binding_operation(name, registered().binding_revision, newPin);
  await assert.rejects(execute(target, 'set_delegate_binding', [initialBinding.id, newPin],
    [{ ...wrong, args: [initialBinding.id, wrongOperation, wrongHash] }]), /policy mismatch/);
  assert.deepEqual(statesBefore(), afterBinding);
  const rebinding = await approveBinding(newPin, 3);
  await bind(rebinding, newPin);
  assert.equal(registered().binding_revision, 2n);
  await assert.rejects(() => bind(initialBinding, originalPin), /prepared call|policy mismatch/);
  await assert.rejects(execute(target, 'set_resolver', [true, recovered.id, name, next],
    [await recovered.prepare(target, name, next)]), /differs from binding/);
  await execute(target, 'set_resolver', [false, nextDelegate.id, name, bytes(91)], [nextAction]);
  assert.deepEqual(registered().resolver, bytes(91));
  assert.deepEqual(registered().delegate_binding.value, newPin);
  assert.deepEqual(registered().owner, accountRef);
  assert.deepEqual(custody(), initialCustody);
  t.diagnostic(prover ? `in-memory ledger verified all successful contract proofs (${provedCalls} calls, ${provedTransactions} transactions)`
    : 'compiled runtime execution; proof generation disabled');
});
