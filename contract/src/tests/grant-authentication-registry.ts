// Keyed cross-contract conformance. With PASSPORT_GRANT_PROOF_SERVER the same
// transactions are also proved and applied by ledger-v9 with proof checks on.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import * as rt from '@midnight-ntwrk/compact-runtime';
import * as ledger from '@midnightntwrk/ledger-v9';
import { encodeContractKeyLocation, hashVerifierKey } from '@midnight-ntwrk/midnight-js-types';
import { httpClientProvingProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { nodeZkConfigRegistry } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import * as Account from '../../contracts/managed/account/contract/index.js';
import * as Registry from '../../contracts/managed/probe-grant-authentication/contract/index.js';
import { authenticationModuleProvider, type PreparedGrantAuthentication } from '../wallet/authentication-module.js';
import { AUTHENTICATE, authenticationIdentity, authenticationPolicy, confirmAuthenticationGrant,
  signAuthenticationIssue, signAuthenticationUse, type AuthenticationGrantee, type AuthenticationRequestElement } from '../wallet/authentication-grant.js';
import { authArgs, JubjubDevice, JubjubGrantee, K256Grantee, jubjubChallenges } from '../wallet/signer.js';
import { emptyCoinStore, makeWitnesses } from '../wallet/witnesses.js';
import { bytesToHex, hexToBytes } from '../wallet/hex.js';
import { deriveBootstrapNetwork } from '../wallet/signed-bootstrap.js';

const bytes = (value: number) => new Uint8Array(32).fill(value);
const network = 'undeployed', blockHash = '11'.repeat(32), now = 1800000000;
const at = new Date(now * 1000), ttl = new Date((now + 300) * 1000);
const managed = new URL('../../contracts/managed/', import.meta.url);
const coin = { bytes: bytes(0) };
const N = deriveBootstrapNetwork({ caip2Id: 'midnight:undeployed', genesisHash: bytes(7), anchorHeight: 0n, anchorHash: bytes(7) });

test('both grantee profiles authenticate a resolver update atomically across rotation and relay', async t => {
  const states = new Map<string, rt.ContractState>();
  const modules = new Map<string, rt.Module>();
  let chain = ledger.LedgerState.blank(network);
  const url = process.env.PASSPORT_GRANT_PROOF_SERVER;
  const prover = url ? httpClientProvingProvider(url, await nodeZkConfigRegistry(fileURLToPath(managed))) : undefined;
  function apply(tx: ledger.FinalizedTransaction) {
    const strict = new ledger.WellFormedStrictness();
    strict.enforceBalancing = false; // isolated ledger, no wallet/DUST
    strict.verifyContractProofs = true;
    const verified = tx.wellFormed(chain, strict, at);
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
    apply(ledger.Transaction.fromParts(network, undefined, undefined, ledger.Intent.new(ttl).addDeploy(deploy)).mockProve().bind());
    states.set(deploy.address, rt.ContractState.deserialize(full.serialize()));
    modules.set(deploy.address, module);
    return deploy.address;
  }
  const owner = new JubjubDevice(13n), salt = bytes(3);
  const account = new Account.Contract(makeWitnesses());
  const birth = await account.initialState(rt.createConstructorContext(emptyCoinStore(), coin),
    owner.bootCommitment(salt), bytes(17), new JubjubDevice(19n).pk, new Uint8Array(64), 60n, 0n, bytes(0), N);
  const acc = await deploy('account', Account, birth.currentContractState, ['activate_initial_device_with_jubjub',
    'issue_auth_grant_with_jubjub', 'revoke_grant_with_jubjub', 'authenticate_with_grant_jubjub', 'authenticate_with_grant_k256']);
  const A = hexToBytes(acc), accountRef = { bytes: A };
  const registry = new Registry.Contract({});
  async function register(name: Uint8Array) {
    const birth = await registry.initialState(rt.createConstructorContext(undefined, coin), accountRef, name);
    return deploy('probe-grant-authentication', Registry, birth.currentContractState, Object.keys(Registry.expectedVk));
  }
  const name = bytes(21), otherName = bytes(22);
  const target = await register(name), other = await register(otherName);
  const baseModules: rt.ContractModuleProvider = { resolve: address => modules.has(address) ? async () => modules.get(address)! : undefined };
  const stateProvider = { getContractState: async (_block: string, address: string) => states.get(address) };
  async function execute(address: string, circuitId: string, args: unknown[], prepared: PreparedGrantAuthentication[] = []) {
    const context = rt.createCircuitContext({ circuitId, contractAddress: address, contractState: states.get(address)!,
      coinPublicKeyOrZswapState: coin, privateState: address === acc ? emptyCoinStore() : undefined, parentBlockHash: blockHash, time: now,
      crossContract: { stateProvider, moduleProvider: authenticationModuleProvider(acc, prepared, baseModules) } });
    const impl: rt.ContractInstance = address === acc ? account : registry;
    const result = await impl.provableCircuits[circuitId](context, ...args);
    const trace = result.context.callProofDataTrace;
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
      const tx = ledger.Transaction.fromParts(network).addCalls({ tag: 'first' }, calls, chain.parameters, ttl);
      apply((await tx.prove(prover, chain.parameters.transactionCostModel.runtimeCostModel)).bind());
    }
    for (const [addr, query] of Object.entries(result.context.queryContexts)) {
      if (prover) {
        const state = rt.ContractState.deserialize(chain.index(addr)!.serialize());
        assert.deepEqual(state.data.state.encode(), query.state.state.encode());
        states.set(addr, state);
      } else {
        const copy = rt.ContractState.deserialize(states.get(addr)!.serialize());
        copy.data = query.state;
        states.set(addr, copy);
      }
    }
    return trace;
  }

  await execute(acc, 'activate_initial_device_with_jubjub', [owner.pk, salt]);
  const current = () => Account.ledger(states.get(acc)!.data);
  const registered = (address = target) => Registry.ledger(states.get(address)!.data);
  const client = 'https://registry.example';
  const op = Registry.pureCircuits.operation(), policySalt = bytes(29);
  const bounds = { operation: bytesToHex(op), callers: [target, other].sort(), expires_at: 0 };
  const element: AuthenticationRequestElement = { slot: 1, scope: [AUTHENTICATE], bounds };
  const { count, c0, c1, policy } = authenticationPolicy(A, bounds, policySalt);
  const digest = Account.pureCircuits.derive_auth_grant_scope_digest(accountRef, N, policy, 0n);
  let counter = 0n;
  async function issue(grantee: AuthenticationGrantee) {
    const { id } = authenticationIdentity(A, grantee, client, element.slot);
    const auth = await signAuthenticationIssue(owner, A, id, digest, current().auth_nonce, counter);
    await execute(acc, 'issue_auth_grant_with_jubjub', [id, op, count, c0, c1, 0n, policySalt, ...authArgs(auth)]);
    counter++;
    assert.equal(current().grants.member(id), false);
    const receipt = { grant_id: bytesToHex(id), scope_salt: bytesToHex(policySalt), scope: bounds };
    const prepare = async (caller: string, registeredName: Uint8Array, next: Uint8Array, offset = 0n) => {
      const checked = await confirmAuthenticationGrant(A, current(), grantee, client, element, receipt);
      const record = { ...checked.record, nonce: checked.record.nonce + offset };
      return signAuthenticationUse(A, N, grantee, { ...checked, record }, hexToBytes(caller),
        Registry.pureCircuits.arguments_hash(registeredName, next));
    };
    return { id, prepare };
  }
  const statesBefore = () => [...states.values()].map(s => Buffer.from(s.serialize()));
  const custody = () => {
    const l = current();
    return { balances: [...l.unshielded_balances], inbox: [...l.inbox], encryptionKey: l.enc_key, inboxCount: l.inbox_count };
  };
  const initialCustody = custody();
  for (const grantee of [new JubjubGrantee(31n), new K256Grantee(37n)]) {
    const k256 = grantee.arm === 'k256', { id, prepare } = await issue(grantee);
    const next = bytes(k256 ? 46 : 45), signed = await prepare(target, name, next);
    const args = [k256, id, name, next];
    const before = current().round;
    const trace = await execute(target, 'set_resolver', args, [signed]);
    assert.deepEqual(trace.map(f => [f.contractAddress, f.circuitId]), [[acc, signed.circuit], [target, 'set_resolver']]);
    const encoded = new rt.CompactTypeBytes(32);
    assert.deepEqual(trace[0].input.value, signed.args.flatMap(value => encoded.toValue(value)));
    assert.deepEqual(trace[0].input.alignment, signed.args.flatMap(() => encoded.alignment()));
    assert.equal(current().auth_grants.lookup(id).nonce, 1n);
    assert.equal(current().round, before + 1n);
    assert.deepEqual(registered().owner, accountRef);
    assert.deepEqual(registered().resolver, next);
    assert.deepEqual(custody(), initialCustody);
    t.diagnostic(`${grantee.arm} grant ${bytesToHex(id)}; registry ${target}; resolver ${bytesToHex(next)}; nonce 0 -> 1`);

    const unchanged = statesBefore();
    await assert.rejects(execute(target, 'set_resolver', args, [signed]));
    const zero = bytes(0);
    await assert.rejects(execute(target, 'set_resolver', [k256, id, name, zero], [await prepare(target, name, zero)]), /empty resolver/);
    await assert.rejects(execute(other, 'set_resolver', [k256, id, otherName, next], [await prepare(target, otherName, next)]));
    assert.deepEqual(statesBefore(), unchanged);

    // The named registry is the immediate caller even when reached by a relay.
    const relayed = await prepare(other, otherName, next);
    await execute(target, 'relay', [{ bytes: hexToBytes(other) }, k256, id, otherName, next], [relayed]);
    await execute(other, 'relay', [{ bytes: hexToBytes(target) }, k256, id, name, next], [await prepare(target, name, next)]);
    const last = bytes(71);
    await execute(target, 'set_resolver_twice', [k256, id, name, next, last],
      [await prepare(target, name, next), await prepare(target, name, last, 1n)]);
    assert.equal(current().auth_grants.lookup(id).nonce, 5n);
    assert.deepEqual(registered().resolver, last);
    assert.deepEqual(custody(), initialCustody);
    const old = await prepare(target, name, next);
    const ctx = { contractAddress: A, authNonce: current().auth_nonce };
    const auth = owner.sign(jubjubChallenges.revokeGrant(ctx, owner.pk, id), counter);
    await execute(acc, 'revoke_grant_with_jubjub', [id, ...authArgs(auth)]);
    counter++;
    await assert.rejects(execute(target, 'set_resolver', args, [old]));
  }
  t.diagnostic(prover ? 'in-memory ledger verified all successful contract proofs' : 'compiled runtime execution; proof generation disabled');
});
