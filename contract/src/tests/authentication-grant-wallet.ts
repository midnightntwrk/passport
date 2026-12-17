import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { jubjub } from '@noble/curves/misc.js';
import { ChargedState, CompactTypeUnsignedInteger, ContractState as RuntimeContractState, StateValue } from '@midnight-ntwrk/compact-runtime';
import { ledger, readAccountLedger, viewingSnapshot } from '../index.js';
import { ContractMaintenanceAuthority, ContractOperation, ContractState as LedgerContractState,
  sampleSigningKey, signatureVerifyingKey } from '@midnightntwrk/ledger-v9';
import { CustodyAccount } from '../wallet/account.js';
import { AccountSim } from './sim.js';
import {
  AUTHENTICATE, authenticationIdentity, authenticationPolicy, checkAuthenticationApproval,
  authenticationGrantProperties, readAuthenticationGrantElement, encodeAuthenticationReceipt, decodeAuthenticationReceipt,
  checkAuthenticationRequest, confirmAuthenticationGrant, signAuthenticationIssue, signAuthenticationUse, authenticationCapabilities,
  type AuthenticationRequestElement, type AuthenticationConsent,
} from '../wallet/authentication-grant.js';
import { ledger as generatedLedger, pureCircuits, type Ledger } from '../wallet/contract.js';
import { bytesToHex, hexToBytes } from '../wallet/hex.js';
import { bytesToBigIntLE, JubjubDevice, JubjubGrantee, K256Device, K256Grantee, K256_ENVELOPE_CONNECTOR } from '../wallet/signer.js';

function vector(name: string) {
  return JSON.parse(readFileSync(new URL(`../../../docs/mps-mip/mips/${name}.json`, import.meta.url), 'utf8'));
}
const issuance = vector('grant-authentication-issuance-vector');
const { vectors, fixture } = vector('grant-authentication-signing-vectors');
const { scope, owner } = issuance;
const account = hexToBytes(issuance.self);
const network = hexToBytes(issuance.network.deployment_tag);
const salt = hexToBytes(scope.scope_salt);
const bounds = { operation: scope.operation, callers: [scope.caller0, scope.caller1], expires_at: scope.expires_at };
const element: AuthenticationRequestElement = { slot: fixture.slot, scope: [AUTHENTICATE], bounds };
const scalar = (hex: string) => bytesToBigIntLE(hexToBytes(hex));
const pk = (hex: string) => ({ x: scalar(hex.slice(0, 64)), y: scalar(hex.slice(64)) });
const timing = { nowSeconds: () => 1n, readNodeHeadTimeSeconds: async () => 1n, admissionMarginSeconds: 0n, proveAndBalanceSeconds: 0n };

test('authentication consent accepts a subset and rejects widening, noncanonical bounds, and mixed permissions', () => {
  checkAuthenticationRequest(element);
  checkAuthenticationApproval(bounds, { ...bounds, callers: [scope.caller1], expires_at: 8 });
  checkAuthenticationApproval({ ...bounds, expires_at: 0 }, bounds);
  for (const change of [
    { operation: '00'.repeat(32) }, { callers: [scope.caller1, scope.caller0] }, { callers: [scope.caller0, scope.caller0] },
    { callers: [] }, { callers: ['00'.repeat(32)] }, { operation: 'AB'.repeat(32) }, { expires_at: 1.5 },
    { expires_at: 0 }, { operation: '42'.repeat(32) }, { callers: ['01'.repeat(32)] },
  ]) assert.throws(() => checkAuthenticationApproval(bounds, { ...bounds, ...change }), /invalid_scope/);
  assert.throws(() => checkAuthenticationRequest({ ...element, bounds: { ...bounds, other: 1 } } as any), /invalid_request/);
  assert.throws(() => checkAuthenticationRequest({ ...element, scope: [AUTHENTICATE, 'midnight:account:read'] } as any), /invalid_scope/);
});

test('CAIP-25 carriage preserves siblings and validates all slots under the selected chain', () => {
  const read = { slot: 2, scope: ['midnight:account:read'] };
  const { scopedProperties } = authenticationGrantProperties('undeployed', [read, element]);
  assert.deepEqual(scopedProperties, { 'midnight:undeployed': { 'midnight:account:grants': [read, element] } });
  assert.deepEqual(readAuthenticationGrantElement(scopedProperties, 'undeployed', 1), element);
  assert.deepEqual(readAuthenticationGrantElement({ undeployed: scopedProperties['midnight:undeployed'] }, 'midnight:undeployed', 1), element);
  assert.throws(() => readAuthenticationGrantElement(scopedProperties, 'undeployed', read.slot), /invalid_scope/);
  assert.throws(() => authenticationGrantProperties('undeployed', [{ ...read, slot: element.slot }, element]), /duplicate grant slot/);
  assert.throws(() => readAuthenticationGrantElement({ undeployed: { 'midnight:account:grants': [element, element] } }, 'undeployed', 1), /duplicate grant slot/);
  assert.throws(() => readAuthenticationGrantElement({ ...scopedProperties, undeployed: {} }, 'undeployed', 1), /ambiguous/);
  assert.throws(() => readAuthenticationGrantElement(scopedProperties, 'midnight:mainnet', 1), /invalid_request/);
});

test('an authentication wire receipt has three parameters, with a strict unpadded base64url scope', () => {
  const approved = { grant_id: issuance.grantee.grant_id, scope_salt: scope.scope_salt, scope: bounds };
  const wire = encodeAuthenticationReceipt(approved);
  assert.deepEqual(decodeAuthenticationReceipt(wire), approved);
  const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
  const reordered = JSON.stringify({ callers: bounds.callers, expires_at: bounds.expires_at, operation: bounds.operation }, null, 1);
  assert.deepEqual(decodeAuthenticationReceipt({ ...wire, scope: encode(reordered) }), approved);
  const duplicate = JSON.stringify(bounds).replace('{', '{"\\u006fperation":0,');
  for (const scope of [encode(duplicate), encode('[]'), wire.scope + '=', Buffer.from([0xff]).toString('base64url')]) {
    assert.throws(() => decodeAuthenticationReceipt({ ...wire, scope }), /invalid_request/);
  }
  assert.throws(() => decodeAuthenticationReceipt({ ...wire, view: '' } as any), /invalid_request/);
});

test('authentication wallet checks grantee admissibility and reproduces both grant identities', () => {
  for (const v of vectors) {
    const grantee = v.arm === 'v1' ? new JubjubGrantee(1n) : new K256Grantee(1n);
    const { id, origin } = authenticationIdentity(account, grantee, fixture.client_id, fixture.slot);
    assert.equal(bytesToHex(id), v.grant_id);
    assert.equal(bytesToHex(origin), fixture.origin_hash);
    assert.throws(() => authenticationIdentity(account, grantee, fixture.client_id + '/', fixture.slot), /invalid_request/);
  }
  const { p } = jubjub.Point.CURVE();
  const mixed = jubjub.Point.fromAffine(new JubjubGrantee(1n).pk).add(jubjub.Point.fromAffine({ x: 0n, y: p - 1n })).toAffine();
  for (const point of [mixed, { x: 0n, y: 1n }, { x: 0n, y: p }, { x: 0n, y: 9n }]) {
    assert.throws(() => authenticationIdentity(account, { arm: 'jubjub', pk: point }, fixture.client_id, 1), /invalid_proof/);
  }
  assert.throws(() => authenticationIdentity(account, new K256Grantee(1n, 1n), fixture.client_id, 1), /unsupported_scheme/);
  for (const point of [{ x: 0n, y: 0n, identity: true }, { x: 0n, y: 9n, identity: false }]) {
    assert.throws(() => authenticationIdentity(account, { arm: 'k256', pk: point, envelope: 0n }, fixture.client_id, 1), /invalid_proof/);
  }
});

test('account issuance matches the published policy, scope, three owner challenges and k256 signature', async () => {
  const { policy } = authenticationPolicy(account, bounds, salt);
  assert.equal(bytesToHex(policy), scope.auth_policy);
  const a = { bytes: account };
  const digest = pureCircuits.derive_auth_grant_scope_digest(a, network, policy, BigInt(bounds.expires_at));
  assert.equal(bytesToHex(digest), scope.scope_digest);
  const id = hexToBytes(issuance.grantee.grant_id);
  const device = new K256Device(BigInt(owner.test_secret_scalar));
  const U = BigInt(owner.auth_nonce);
  const challenge = pureCircuits.challenge_issue_auth_grant_with_k256(a, device.pk, id, digest, U);
  assert.equal(bytesToHex(challenge), issuance.issuance.challenge);
  const sig = await signAuthenticationIssue(device, account, id, digest, U, BigInt(owner.use_counter));
  assert.equal(sig.arm, 'k256');
  if (sig.arm !== 'k256') assert.fail('wrong signing arm');
  assert.equal(sig.sig.r, scalar(issuance.issuance.r_le));
  assert.equal(sig.sig.s, scalar(issuance.issuance.s_le));
  for (const v of vector('grant-authentication-hashcheck/owner-hash-vectors').vectors) {
    const key = pk(v.owner_pk_xy_le);
    const result = v.arm === 'v1'
      ? pureCircuits.challenge_issue_auth_grant_with_jubjub(a, pk(v.R_xy_le), key, id, digest, U, BigInt(v.grind_nonce))
      : pureCircuits.challenge_issue_auth_grant_with_p256(a, { ...key, identity: false }, id, digest, U);
    assert.equal(bytesToHex(result), v.challenge);
  }
});

test('response must open the live auth map; both use arms reproduce the publication', async () => {
  for (const v of vectors) {
    const grantee = v.arm === 'v1' ? new JubjubGrantee(1n) : new K256Grantee(1n);
    const receipt = { scope: bounds, grant_id: v.grant_id, scope_salt: scope.scope_salt };
    const record = { active: true, epoch: 2n, gen: 1n, policy: hexToBytes(scope.auth_policy),
      expires_at: BigInt(bounds.expires_at), issued_at: BigInt(fixture.issued_at), nonce: BigInt(fixture.nonce) };
    const snapshot = { device_epoch: 2n, grant_generation: 1n, auth_grants: {
      member: (id: Uint8Array) => bytesToHex(id) === v.grant_id, lookup: () => record,
    } } as unknown as Ledger;
    const checked = await confirmAuthenticationGrant(account, snapshot, grantee, fixture.client_id, element, receipt, timing);
    const caller = hexToBytes(fixture.immediate_caller), argsHash = hexToBytes(fixture.args_hash);
    const invocation = signAuthenticationUse(account, network, grantee, checked, caller, argsHash);
    assert.equal(invocation.circuit, `authenticate_with_grant_${grantee.arm}`);
    assert.deepEqual(invocation.args, [hexToBytes(v.grant_id), hexToBytes(bounds.operation), argsHash]);
    if (invocation.witness.arm === 'k256') {
      assert.equal(invocation.witness.sig.r, scalar(v.r_le));
      assert.equal(invocation.witness.sig.s, scalar(v.s_le));
    } else {
      const result = pureCircuits.challenge_auth_grant_use_with_jubjub({ bytes: account }, pk(v.R_xy_le), grantee.pk, checked.id,
        record.issued_at, network, { bytes: caller }, checked.operation, argsHash, record.nonce, BigInt(v.grind_nonce));
      assert.equal(bytesToHex(result), v.challenge);
    }
    assert.throws(() => signAuthenticationUse(account, network, grantee, checked, new Uint8Array(32), argsHash), /outside approved audience/);
    assert.throws(() => signAuthenticationUse(account, network, grantee, checked, caller, argsHash, -1n), /batch position/);
    const lastNonce = (1n << 64n) - 1n;
    assert.throws(() => signAuthenticationUse(account, network, grantee, checked, caller, argsHash, lastNonce - record.nonce), /grant_exhausted/);
    await assert.rejects(confirmAuthenticationGrant(account, snapshot, grantee, fixture.client_id, element, { ...receipt, scope_salt: '00'.repeat(32) }, timing), /grant_mismatch/);
    await assert.rejects(confirmAuthenticationGrant(account, snapshot, grantee, fixture.client_id, element, { ...receipt, scope: { ...bounds, expires_at: 9 } }, timing), /grant_mismatch/);
    for (const change of [{ active: false }, { epoch: 0n }, { gen: 0n }]) {
      const stale = { ...snapshot, auth_grants: { ...snapshot.auth_grants, lookup: () => ({ ...record, ...change }) } } as Ledger;
      await assert.rejects(confirmAuthenticationGrant(account, stale, grantee, fixture.client_id, element, receipt, timing), /grant_mismatch/);
    }
    const absent = { ...snapshot, grants: snapshot.auth_grants, auth_grants: { member: () => false } } as unknown as Ledger;
    await assert.rejects(confirmAuthenticationGrant(account, absent, grantee, fixture.client_id, element, receipt, timing), /unconfirmed/);
  }
});

test('schema 5 preserves the v3 contract-payment grant and recovery state and refuses authentication', () => {
  // Serialised by the unmodified schema-5 account at ec5f0479, after activation
  // and issue_grant_v3_with_jubjub for id 09..09, cap 45, never expiring.
  const state = RuntimeContractState.deserialize(readFileSync(new URL('./vectors/account-schema5.bin', import.meta.url)));
  const legacy = readAccountLedger(state.data);
  assert.equal(legacy.spec_version, 5n);
  assert.equal(legacy.booted, true);
  assert.equal(legacy.bootstrap_mode, 0n);
  assert.equal(legacy.veto_window, 123n);
  assert.equal(legacy.grant_generation, 0n);
  const snapshot = viewingSnapshot(issuance.self, legacy);
  assert.equal(snapshot.recoveryVersion, 1n);
  assert.equal(snapshot.pendingRecovery, false);
  const record = legacy.grants.lookup(new Uint8Array(32).fill(9));
  assert.equal(record.active, true);
  assert.equal(record.scope.op_withdraw_unshielded_to_contract, true);
  assert.equal(record.scope.cap, 45n);
  assert.throws(() => legacy.auth_grants, /account_not_capable/);
  assert.throws(() => legacy.network_context, /account_not_capable/);
});

test('authentication capability checks use the deployed schema roster and still reject foreign verifiers', async () => {
  const config = { caip2Id: fixture.network.id, genesisHash: hexToBytes(fixture.network.genesis),
    anchorHeight: BigInt(fixture.network.anchor_height), anchorHash: hexToBytes(fixture.network.anchor_hash) };
  const trusted = { network: config, observeNetwork: async () => config };
  const sim = await AccountSim.create({ initialRecoveryPk: pureCircuits.compute_public_point_with_jubjub(23n),
    initialWrap: new Uint8Array(64), vetoWindowSeconds: 121n, networkContext: network });
  const fixtureVK = readFileSync(new URL('../../../experiments/redjubjub-wallet-rs/contracts/managed/schnorr-wallet/keys/deposit.verifier', import.meta.url));
  const array = (items: StateValue[]) => items.reduce((a, item) => a.arrayPush(item), StateValue.newArray());
  const schema6State = () => {
    const fields = (sim.state as ChargedState).state.asArray()!.flatMap(row => row.asArray()!);
    const uint32 = new CompactTypeUnsignedInteger(0xffff_ffffn, 4);
    fields[5] = StateValue.newCell({ alignment: uint32.alignment(), value: uint32.toValue(6n) });
    // Schema 7 appended the device index and pending-device ID to the schema 6 ledger.
    fields.splice(-2);
    const state = new RuntimeContractState();
    state.data = new ChargedState(array([array(fields.slice(0, 14)), array(fields.slice(14))]));
    assert.equal(readAccountLedger(state.data).spec_version, 6n);
    return state;
  };
  const withOperations = (state: RuntimeContractState, addDevice: string) => {
    const deployed = LedgerContractState.deserialize(state.serialize());
    deployed.maintenanceAuthority = new ContractMaintenanceAuthority([], 1, 1n);
    for (const id of [addDevice, 'issue_auth_grant_with_jubjub', 'revoke_grant_with_jubjub',
      'revoke_all_grants_with_jubjub', 'authenticate_with_grant_k256']) {
      const op = new ContractOperation(); op.verifierKey = fixtureVK;
      deployed.setOperation(id, op);
    }
    return deployed;
  };
  const getVerifierKey = async (_id: string) => fixtureVK;
  const legacy = withOperations(schema6State(), 'add_device_with_jubjub');
  const capabilities = await authenticationCapabilities(RuntimeContractState.deserialize(legacy.serialize()), getVerifierKey, trusted);
  assert.deepEqual(capabilities.issuers, ['jubjub']);
  assert.deepEqual(capabilities.profiles, ['k256']);
  await assert.rejects(authenticationCapabilities(RuntimeContractState.deserialize(legacy.serialize()),
    async id => id === 'add_device_with_jubjub' ? new Uint8Array(1) : fixtureVK, trusted),
    /verifier mismatch for add_device_with_jubjub/);
  const foreign = new ContractOperation(); foreign.verifierKey = fixtureVK;
  legacy.setOperation('add_device_with_jubjub_target_jubjub', foreign);
  await assert.rejects(authenticationCapabilities(RuntimeContractState.deserialize(legacy.serialize()), getVerifierKey, trusted),
    /unrecognised account operation/);
  const current = new RuntimeContractState(); current.data = sim.state;
  const schema7 = withOperations(current, 'add_device_with_jubjub_target_jubjub');
  schema7.setOperation('add_device_with_jubjub', foreign);
  await assert.rejects(authenticationCapabilities(RuntimeContractState.deserialize(schema7.serialize()), getVerifierKey, trusted),
    /unrecognised account operation/);
});

test('wallet discovery, consent, confirmed receipt and preparation through the account entry points', async t => {
  const config = { caip2Id: fixture.network.id, genesisHash: hexToBytes(fixture.network.genesis),
    anchorHeight: BigInt(fixture.network.anchor_height), anchorHash: hexToBytes(fixture.network.anchor_hash) };
  const trusted = { network: config, observeNetwork: async () => config };
  const sim = await AccountSim.create({ initialRecoveryPk: pureCircuits.compute_public_point_with_jubjub(23n),
    initialWrap: new Uint8Array(64), vetoWindowSeconds: 121n, networkContext: network });
  assert.equal(ledger, generatedLedger);
  const current = { ...ledger(sim.state) };
  assert.equal(current.spec_version, 7n);
  assert.deepEqual(current.network_context, network);
  assert.equal(current.auth_grants.size(), 0n);
  // The serialised verifier must be valid for the ledger codec. Use a committed
  // fixture instead of generating proving keys; the simulator enforces the actual circuits.
  const fixtureVK = readFileSync(new URL('../../../experiments/redjubjub-wallet-rs/contracts/managed/schnorr-wallet/keys/deposit.verifier', import.meta.url));
  const roster = new Map<string, Uint8Array>([
    ['issue_auth_grant_with_jubjub', fixtureVK], ['authenticate_with_grant_k256', fixtureVK],
    ['issue_grant_v3_with_jubjub', fixtureVK], ['revoke_grant_with_jubjub', fixtureVK], ['revoke_all_grants_with_jubjub', fixtureVK],
  ]);
  let authority = new ContractMaintenanceAuthority([signatureVerifyingKey(sampleSigningKey())], 1, 0n);
  const providers = {
    zkConfigProvider: { getVerifierKey: async (id: string) => roster.get(id) },
    publicDataProvider: { queryContractState: async () => {
      const state = new RuntimeContractState();
      state.data = sim.state;
      const deployed = LedgerContractState.deserialize(state.serialize());
      deployed.maintenanceAuthority = authority;
      for (const id of roster.keys()) {
        const op = new ContractOperation(); op.verifierKey = fixtureVK;
        deployed.setOperation(id, op);
      }
      return RuntimeContractState.deserialize(deployed.serialize());
    } },
  };
  const newWallet = (): CustodyAccount => {
    const wallet = Reflect.construct(CustodyAccount, [sim.addressHex, sim.address, providers, 'auth-test', {}]);
    return Object.assign(wallet, { dispatch: async (method: string, ...args: unknown[]) => {
      await sim.call(method, ...args);
      return { public: { txId: 'simulated-issuance' } };
    } });
  };
  const wallet = newWallet();
  const grantee = new K256Grantee(29n);
  const requested: AuthenticationRequestElement = { ...element, bounds: { ...bounds, expires_at: 0 } };
  const request = { clientId: fixture.client_id, grantee, element: requested,
    confirm: (consent: AuthenticationConsent) => {
      assert.equal(consent.account, sim.addressHex);
      assert.equal(consent.clientId, fixture.client_id);
      assert.equal(consent.chain, config.caip2Id);
      assert.equal('sk' in consent.grantee, false);
      return { ...consent.scope, callers: [scope.caller1] };
    } };
  await assert.rejects(wallet.authenticationGrantCapabilities(trusted), /retired maintenance authority/);
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, { ...request,
    confirm: () => assert.fail('a live maintenance authority must be refused before consent') }, trusted), /retired maintenance authority/);
  authority = new ContractMaintenanceAuthority([], 1, 1n);
  roster.delete('revoke_grant_with_jubjub');
  await assert.rejects(wallet.authenticationGrantCapabilities(trusted), /account_not_capable/);
  roster.set('revoke_grant_with_jubjub', fixtureVK);
  const capabilities = await wallet.authenticationGrantCapabilities(trusted);
  assert.deepEqual(capabilities.profiles, ['k256']);
  assert.equal(capabilities.permission, AUTHENTICATE);
  assert.deepEqual(capabilities.granteeSchemes, [{ scheme: 'ecdsa_secp256k1_sha256', envelope: 0 }]);
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, { ...request, confirm: () => false }, trusted), /access_denied/);
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, { ...request, grantee: sim.device }, trusted), /known device key/);
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, { ...request, grantee: new JubjubGrantee(29n) }, trusted), /unsupported_scheme/);
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, request, { network: config,
    observeNetwork: async () => ({ ...config, anchorHeight: config.anchorHeight + 1n }) }), /chain\/configuration mismatch/);
  roster.set('issue_grant_v3_with_jubjub', new Uint8Array(1));
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, request, trusted), /verifier mismatch/);
  roster.set('issue_grant_v3_with_jubjub', fixtureVK);
  const granted = await wallet.issueAuthenticationGrant(sim.device, request, trusted);
  assert.equal(sim.ledger().auth_nonce, 1n);
  assert.equal(sim.ledger().grants.size(), 0n);
  assert.equal(sim.ledger().auth_grants.size(), 1n);
  assert.deepEqual(granted.scope.callers, [scope.caller1]);
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, request, trusted), /grant_occupied/);
  const argsHash = hexToBytes(fixture.args_hash);
  await assert.rejects(wallet.prepareGrantAuthentication(grantee, fixture.client_id, requested, granted,
    hexToBytes(scope.caller0), argsHash, trusted), /outside approved audience/);
  const prepared = await wallet.prepareGrantAuthentication(grantee, fixture.client_id, requested, granted,
    hexToBytes(scope.caller1), argsHash, trusted);
  assert.deepEqual(prepared.args, [hexToBytes(granted.grant_id), hexToBytes(scope.operation), argsHash]);
  assert.equal(prepared.witness.opening.count, 1n);
  assert.equal(prepared.witness.arm, 'k256');
  const previous = sim.ledger().auth_grants.lookup(prepared.args[0]);
  assert.equal(previous.nonce, 0n);
  await wallet.revokeGrant(sim.device, prepared.args[0]);
  const replacement = await wallet.issueAuthenticationGrant(sim.device, request, trusted);
  assert.equal(replacement.grant_id, granted.grant_id);
  assert.notEqual(replacement.scope_salt, granted.scope_salt);
  assert.ok(sim.ledger().auth_grants.lookup(prepared.args[0]).issued_at > previous.issued_at);
  await assert.rejects(wallet.prepareGrantAuthentication(grantee, fixture.client_id, requested, granted,
    hexToBytes(scope.caller1), argsHash, trusted), /grant_mismatch/);

  // Simulate lifetime operations from other devices without advancing these
  // devices' own counters. All subsequent wallet calls execute the real circuits.
  sim.setSchema6Counter('auth_nonce', 8192n);
  assert.equal(sim.ledger().auth_nonce, 8192n);

  // A key can become a device while consent is open. The second ledger read
  // checks the device's connector envelope even when the grantee uses envelope 0.
  const connector = new K256Device(37n, K256_ENVELOPE_CONNECTOR);
  const connectorAsGrantee = new K256Grantee(37n);
  const sign = t.mock.method(sim.device, 'sign');
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, { ...request, grantee: connectorAsGrantee,
    confirm: async consent => {
      await wallet.addDevice(sim.device, connector);
      return consent.scope;
    } }, trusted), /known device key/);

  assert.equal(sign.mock.callCount(), 1, 'the owner signed only the device enrolment');
  sign.mock.restore();

  // The second device has already signed once. A fresh wallet knows neither
  // the enrolment nor its counter and must check the rolling commitments.
  roster.set('authenticate_with_grant_jubjub', fixtureVK);
  const other = JubjubDevice.generate();
  await wallet.addDevice(sim.device, other);
  await wallet.rotateEncKey(other, new Uint8Array(32).fill(5));
  assert.ok(sim.ledger().devices.member(other.entryAt(sim.address, sim.ledger().device_epoch, 1n)));
  const fresh = newWallet();
  for (const enrolled of [other, connectorAsGrantee]) {
    await assert.rejects(fresh.issueAuthenticationGrant(sim.device, { ...request, grantee: enrolled,
      confirm: () => assert.fail('known device keys must be refused before consent') }, trusted), /known device key/);
  }

  // The same fresh wallet can issue to a distinct key at this high account nonce.
  const novel = new JubjubGrantee(43n);
  const receipt = await fresh.issueAuthenticationGrant(sim.device, { ...request, grantee: novel }, trusted);
  const record = sim.ledger().auth_grants.lookup(hexToBytes(receipt.grant_id));
  assert.equal(record.issued_at, sim.ledger().auth_nonce);
  assert.ok(record.issued_at > 4096n);
});
