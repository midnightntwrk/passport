import { contractRead } from './sdk-fixtures.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { jubjub } from '@noble/curves/misc.js';
import { ContractState as RuntimeContractState } from '@midnight-ntwrk/compact-runtime';
import { ledger, readAccountLedger } from '../index.js';
import { ContractMaintenanceAuthority, ContractOperation, ContractState as LedgerContractState,
  sampleSigningKey, signatureVerifyingKey } from '@midnightntwrk/ledger-v9';
import { CustodyAccount } from '../wallet/account.js';
import { AccountSim } from './sim.js';
import {
  AUTHENTICATE, authenticationIdentity, authenticationPolicy, checkAuthenticationApproval,
  authenticationGrantProperties, readAuthenticationGrantElement, encodeAuthenticationReceipt, decodeAuthenticationReceipt,
  checkAuthenticationRequest, confirmAuthenticationGrant, signAuthenticationIssue, signAuthenticationUse,
  type AuthenticationRequestElement, type AuthenticationConsent,
} from '../wallet/authentication-grant.js';
import { ledger as generatedLedger, pureCircuits, type Ledger } from '../wallet/contract.js';
import { bytesToHex, hexToBytes } from '../wallet/hex.js';
import { deviceAtId, bytesToBigIntLE, JubjubDevice, JubjubGrantee, K256Device, K256Grantee, K256_ENVELOPE_CONNECTOR, spendScope } from '../wallet/signer.js';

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
  const device = deviceAtId(new K256Device(BigInt(owner.test_secret_scalar)), 0n);
  const U = BigInt(owner.auth_nonce);
  const challenge = pureCircuits.challenge_issue_auth_grant_with_k256(a, device.pk, id, digest, U);
  assert.equal(bytesToHex(challenge), issuance.issuance.challenge);
  // This published vector signs the inner hash directly. The wallet must
  // never silently use that format in place of a schema 10 approval.
  assert.throws(() => signAuthenticationIssue(device,
    { snapshot: null, contractAddress: account, authNonce: U }, id, digest, BigInt(owner.use_counter)), /ledger snapshot/);
  const sig = device.sign(challenge, BigInt(owner.use_counter));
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
    const member = (id: Uint8Array) => bytesToHex(id) === v.grant_id;
    const snapshot = { spec_version: 10n, device_epoch: 2n, grant_generation: 1n,
      auth_grants: { member, lookup: () => record },
      grant_issuers: { member, lookup: () => 4n },
      devices: { member: (id: bigint) => id === 4n },
    } as unknown as Ledger;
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
    const removed = { ...snapshot, devices: { member: () => false } } as unknown as Ledger;
    await assert.rejects(confirmAuthenticationGrant(account, removed, grantee, fixture.client_id, element, receipt, timing), /grant_mismatch/);
  }
});

test('an archived schema 5 account fails before grant or recovery fields are read', () => {
  const state = RuntimeContractState.deserialize(readFileSync(new URL('./vectors/account-schema5.bin', import.meta.url)));
  assert.throws(() => readAccountLedger(state.data), /schema 10/);
});

test('wallet discovery, consent, confirmed receipt and preparation through the account entry points', async t => {
  const config = { caip2Id: fixture.network.id, genesisHash: hexToBytes(fixture.network.genesis),
    anchorHeight: BigInt(fixture.network.anchor_height), anchorHash: hexToBytes(fixture.network.anchor_hash) };
  const trusted = { network: config, observeNetwork: async () => config };
  const sim = await AccountSim.create({ initialRecoveryPk: pureCircuits.compute_public_point_with_jubjub(23n),
    initialWrap: new Uint8Array(64), vetoWindowSeconds: 121n, networkContext: network });
  assert.equal(ledger, generatedLedger);
  const current = { ...ledger(sim.state) };
  assert.equal(current.spec_version, 10n);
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
      return contractRead(deployed);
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
  assert.match(wallet.grantProfile, /draft amendment to MIP-0033 GR-2/);
  const grantee = new K256Grantee(29n);
  const requested: AuthenticationRequestElement = { ...element, bounds: { ...bounds, expires_at: 0 } };
  const request = { clientId: fixture.client_id, grantee, element: requested,
    confirm: (consent: AuthenticationConsent) => {
      assert.equal(consent.account, sim.addressHex);
      assert.equal(consent.clientId, fixture.client_id);
      assert.equal(consent.chain, config.caip2Id);
      assert.equal('sk' in consent.grantee, false);
      assert.ok(consent.keyReuseWarning.includes(wallet.grantProfile));
      assert.match(consent.keyReuseWarning, /both owner and grantee/);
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
  assert.equal(capabilities.grantProfile, wallet.grantProfile);
  assert.deepEqual(capabilities.profiles, ['k256']);
  assert.equal(capabilities.permission, AUTHENTICATE);
  assert.deepEqual(capabilities.granteeSchemes, [{ scheme: 'ecdsa_secp256k1_sha256', envelope: 0 }]);
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, { ...request, confirm: () => false }, trusted), /access_denied/);
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, { ...request, grantee: new JubjubGrantee(29n) }, trusted), /unsupported_scheme/);
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, request, { network: config,
    observeNetwork: async () => ({ ...config, anchorHeight: config.anchorHeight + 1n }) }), /chain\/configuration mismatch/);
  roster.set('issue_grant_v3_with_jubjub', new Uint8Array(1));
  await assert.rejects(wallet.issueAuthenticationGrant(sim.device, request, trusted), /verifier mismatch/);
  roster.set('issue_grant_v3_with_jubjub', fixtureVK);
  const granted = await wallet.issueAuthenticationGrant(sim.device, request, trusted);
  assert.equal(sim.ledger().device_nonces.lookup(0n), 1n);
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
  sim.setCounter('grant_issuance', 4096n);
  sim.setCounter('round', 8192n);
  assert.equal(sim.ledger().round, 8192n);

  // A connector can be enrolled while consent is open. The owner can still
  // issue to that key on the grant envelope, using the latest owner nonce.
  const connector = new K256Device(37n, K256_ENVELOPE_CONNECTOR);
  const connectorAsGrantee = new K256Grantee(37n);
  const sign = t.mock.method(sim.device, 'sign');
  const held = await wallet.issueAuthenticationGrant(sim.device, { ...request, grantee: connectorAsGrantee,
    confirm: async consent => {
      assert.match(consent.keyReuseWarning, /only invalidates grants it issued/);
      await wallet.addDevice(sim.device, connector);
      return consent.scope;
    } }, trusted);
  assert.equal(sign.mock.callCount(), 2, 'the owner signed enrolment and issuance separately');
  sign.mock.restore();
  assert.equal(sim.ledger().grant_issuers.lookup(hexToBytes(held.grant_id)), 0n);

  // The issuer can also hold a grant. Approval still exposes only public data.
  roster.set('authenticate_with_grant_jubjub', fixtureVK);
  const self = await wallet.issueAuthenticationGrant(sim.device, { ...request, grantee: sim.device }, trusted);
  assert.equal(sim.ledger().grant_issuers.lookup(hexToBytes(self.grant_id)), 0n);

  // Payment grants use the same warning and retain their own scope and ID.
  roster.set('withdraw_unshielded_to_contract_with_grant_jubjub', fixtureVK);
  const paymentKey = new JubjubGrantee(sim.device.sk);
  const paymentOrigin = new Uint8Array(32).fill(8);
  const paymentId = paymentKey.grantId(sim.address, paymentOrigin, 0n);
  await wallet.issueGrant(sim.device, { grantee: paymentKey, originHash: paymentOrigin, slot: 0n,
    confirm: consent => {
      assert.match(consent.keyReuseWarning, /both owner and grantee/);
      assert.equal(consent.grantId, bytesToHex(paymentId));
      assert.ok(consent.keyReuseWarning.includes(wallet.grantProfile));
      return true;
    } }, spendScope({ withdrawUnshieldedToContract: true, recipientKind: 0n,
    color: new Uint8Array(32), cap: 20n, expiresAt: 0n }), new Uint8Array(32).fill(10));
  assert.equal(sim.ledger().grant_issuers.lookup(paymentId), 0n);
  assert.equal(sim.ledger().grants.member(paymentId), true);

  const otherKey = JubjubDevice.generate();
  const { deviceId, device: other } = await wallet.addDevice(sim.device, otherKey);
  // @ts-expect-error A raw credential must fail before consent, even on an untyped client.
  await assert.rejects(wallet.issueAuthenticationGrant(otherKey, { ...request,
    confirm: () => assert.fail('unbound issuer reached consent') }, trusted), /explicit device ID/);
  await wallet.rotateEncKey(other, new Uint8Array(32).fill(5));
  assert.deepEqual(sim.ledger().devices.lookup(deviceId), other.entryAt(sim.address, sim.ledger().device_epoch, 1n));
  const fresh = newWallet();
  // A grants to B's key, and B issues a different grant. Removing B must
  // preserve A's grant and disable B's, including on a fresh connection.
  const otherAsGrantee = new JubjubGrantee(otherKey.sk);
  const fromInitial = await fresh.issueAuthenticationGrant(sim.device, { ...request, grantee: otherAsGrantee }, trusted);
  assert.equal(sim.ledger().grant_issuers.lookup(hexToBytes(fromInitial.grant_id)), 0n);
  assert.deepEqual((await fresh.findDeviceIds(otherKey, { maxCounters: 4 })).matches,
    [{ deviceId, highestCounter: 1n, hasIssuedGrants: false }]);
  const novel = new JubjubGrantee(43n);
  const receipt = await fresh.issueAuthenticationGrant(other, { ...request, grantee: novel }, trusted);
  assert.deepEqual((await fresh.findDeviceIds(otherKey, { maxCounters: 4 })).matches,
    [{ deviceId, highestCounter: 2n, hasIssuedGrants: true }]);
  const id = hexToBytes(receipt.grant_id);
  const record = sim.ledger().auth_grants.lookup(id);
  assert.equal(record.issued_at, sim.ledger().grant_issuance);
  assert.ok(record.issued_at > 4096n);
  assert.equal(sim.ledger().grant_issuers.lookup(id), deviceId);
  const prepare = () => fresh.prepareGrantAuthentication(novel, fixture.client_id, requested, receipt,
    hexToBytes(scope.caller1), argsHash, trusted);
  await prepare();
  await fresh.removeDeviceById(sim.device, deviceId);
  await assert.rejects(prepare(), /grant_mismatch/);
  const useFromInitial = () => fresh.prepareGrantAuthentication(otherAsGrantee, fixture.client_id, requested,
    fromInitial, hexToBytes(scope.caller1), argsHash, trusted);
  await useFromInitial();
  await fresh.revokeGrant(sim.device, hexToBytes(fromInitial.grant_id));
  await assert.rejects(useFromInitial(), /grant_mismatch/);
  const reissued = await fresh.issueAuthenticationGrant(sim.device, { ...request, grantee: novel }, trusted);
  assert.equal(reissued.grant_id, receipt.grant_id);
  assert.equal(sim.ledger().grant_issuers.lookup(id), 0n);
});
