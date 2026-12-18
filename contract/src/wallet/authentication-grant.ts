// Wallet-side consent, discovery, and signing for MIP-0033 action authentication.
import { jubjub } from '@noble/curves/misc.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import type { ContractState as RuntimeState } from '@midnight-ntwrk/compact-runtime';
import { ContractState } from '@midnightntwrk/ledger-v9';
import { pureCircuits, type Ledger } from './contract.js';
import { hasLiveGrantIssuer, readAccountLedger } from './account-ledger.js';
import { bytesToHex, hexToBytes } from './hex.js';
import { equalBytes } from './webauthn.js';
import { originHash, type EnrolledDevice, type JubjubGrantee, type K256Grantee } from './signer.js';
import { assertBootstrapNetwork, deriveBootstrapNetwork, type BootstrapNetworkConfig } from './signed-bootstrap.js';
import { checkGrantExpiry, type GrantPreflightOptions } from './grant-preflight.js';
import { approvalDomain, type CallContext } from './approval.js';
import { allCircuits } from './wave-deploy.js';
import type { GrantAuthenticationWitness } from './witnesses.js';

export const AUTHENTICATE = 'midnight:account:authenticate' as const;
export type AuthenticationGrantee = JubjubGrantee | K256Grantee;
export type AuthenticationCredential = Pick<JubjubGrantee, 'arm' | 'pk'> | Pick<K256Grantee, 'arm' | 'pk' | 'envelope'>;
export interface AuthenticationScope { operation: string; callers: string[]; expires_at: number }
export interface AuthenticationRequestElement { scope: [typeof AUTHENTICATE]; slot: number; bounds: AuthenticationScope }
export interface AuthenticationGrantReceipt { grant_id: string; scope_salt: string; scope: AuthenticationScope }
export interface AuthenticationNetwork {
  network: BootstrapNetworkConfig;
  /** Read the selected chain, genesis, and requested checkpoint from one trusted adapter.
   * Without a height, the adapter may return its configured checkpoint. */
  observeNetwork(anchorHeight?: bigint): Promise<BootstrapNetworkConfig>;
}
export interface AuthenticationConsent {
  permission: typeof AUTHENTICATE;
  clientId: string;
  chain: string;
  account: string;
  grantee: AuthenticationCredential;
  /** Show with the scope even when no matching device is known locally. */
  keyReuseWarning: string;
  slot: number;
  scope: AuthenticationScope;
}
/** Direct owner action or a GrantRequest element after transport proof,
 * duplicate-member validation, and authoriser sign-in in MIP-0033 §9.4. */
export interface AuthenticationGrantRequest {
  /** The authenticated and normalised origin from the verified MIP-0033 request. */
  clientId: string;
  grantee: AuthenticationCredential;
  element: AuthenticationRequestElement;
  /** Return the exact displayed bounds on approval, optionally attenuated. */
  confirm(consent: AuthenticationConsent): Promise<AuthenticationScope | false> | AuthenticationScope | false;
}

const hex32 = /^[0-9a-f]{64}$/;
const zeroHex = '0'.repeat(64);
function exactMembers(value: unknown, names: string[]) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== names.length || !names.every(k => Object.hasOwn(value, k))) {
    throw new Error('invalid_request: malformed authentication grant object');
  }
}

export function checkAuthenticationScope(scope: AuthenticationScope): void {
  exactMembers(scope, ['operation', 'callers', 'expires_at']);
  if (typeof scope.operation !== 'string' || !Array.isArray(scope.callers) ||
      !Array.from(scope.callers).every(c => typeof c === 'string') || typeof scope.expires_at !== 'number') {
    throw new Error('invalid_request: malformed authentication bounds');
  }
  if (!hex32.test(scope.operation) || scope.operation === zeroHex || !Number.isSafeInteger(scope.expires_at) ||
      scope.expires_at < 0 || scope.callers.length < 1 || scope.callers.length > 2 ||
      !scope.callers.every(c => hex32.test(c) && c !== zeroHex) ||
      (scope.callers.length === 2 && scope.callers[0] >= scope.callers[1])) {
    throw new Error('invalid_scope: invalid operation, audience, or expiry');
  }
}

export function checkAuthenticationRequest(element: AuthenticationRequestElement): void {
  exactMembers(element, ['slot', 'scope', 'bounds']);
  if (!Number.isInteger(element.slot) || element.slot < 0 || element.slot > 255 ||
      !Array.isArray(element.scope) || !element.scope.every(s => typeof s === 'string')) {
    throw new Error('invalid_request: malformed grant slot or scope');
  }
  if (element.scope.length !== 1 || element.scope[0] !== AUTHENTICATE) throw new Error('invalid_scope: authentication requires a dedicated slot');
  checkAuthenticationScope(element.bounds);
}

export function checkAuthenticationApproval(requested: AuthenticationScope, approved: AuthenticationScope): void {
  checkAuthenticationScope(requested);
  checkAuthenticationScope(approved);
  if (requested.operation !== approved.operation || !approved.callers.every(c => requested.callers.includes(c)) ||
      (requested.expires_at !== 0 && (approved.expires_at === 0 || approved.expires_at > requested.expires_at))) {
    throw new Error('invalid_scope: approved bounds exceed the request');
  }
}

/** GrantRequest has one grantee and distinct slots across all its grant kinds. */
function grantSlots(elements: unknown) {
  if (!Array.isArray(elements) || elements.length === 0) throw new Error('invalid_request: expected a nonempty grant element list');
  const slots = new Map<number, AuthenticationRequestElement>();
  const used = new Set<number>();
  for (const element of elements) {
    const hasBounds = element != null && Object.hasOwn(element, 'bounds');
    exactMembers(element, hasBounds ? ['slot', 'scope', 'bounds'] : ['slot', 'scope']);
    if (!Number.isInteger(element.slot) || element.slot < 0 || element.slot > 255 || !Array.isArray(element.scope) ||
        !element.scope.length || !Array.from(element.scope).every(s => typeof s === 'string')) throw new Error('invalid_request: malformed grant element');
    if (used.has(element.slot)) throw new Error('invalid_scope: duplicate grant slot');
    used.add(element.slot);
    if (element.scope.includes(AUTHENTICATE)) {
      checkAuthenticationRequest(element);
      slots.set(element.slot, element);
    }
  }
  return slots;
}

function canonicalGrantChain(chain: string) {
  if (typeof chain !== 'string' || !/^(?:midnight:)?[a-z0-9_-]{1,32}$/.test(chain)) throw new Error('invalid_request: invalid Midnight chain');
  return chain.startsWith('midnight:') ? chain : `midnight:${chain}`;
}

/** MIP-0033 §11.1 carrier for authentication elements and any ordinary
 * sibling elements, which retain their own scope schema and authorisation. */
export function authenticationGrantProperties(chain: string, elements: readonly { slot: number; scope: readonly string[]; bounds?: unknown }[]) {
  if (!grantSlots(elements).size) throw new Error('invalid_scope: no authentication element');
  return { scopedProperties: { [canonicalGrantChain(chain)]: { 'midnight:account:grants': structuredClone(elements) } } };
}

/** Call after checking the original transport proof. Other scope kinds remain
 * with their own handlers and all siblings participate in slot uniqueness. */
export function readAuthenticationGrantElement(properties: Record<string, Record<string, unknown>>, chain: string, slot: number) {
  const canonical = canonicalGrantChain(chain);
  const bare = canonical.slice('midnight:'.length);
  if (!properties || typeof properties !== 'object' || (Object.hasOwn(properties, bare) && Object.hasOwn(properties, canonical))) {
    throw new Error('invalid_request: ambiguous or missing scoped properties');
  }
  const network = properties[canonical] ?? properties[bare];
  const element = grantSlots(network?.['midnight:account:grants']).get(slot);
  if (!element) throw new Error('invalid_scope: requested slot has no authentication permission');
  return structuredClone(element);
}

export interface AuthenticationWireReceipt { grant_id: string; scope_salt: string; scope: string }
function checkReceiptFields(id: string, salt: string) {
  if (typeof id !== 'string' || !hex32.test(id) || typeof salt !== 'string' || !hex32.test(salt)) {
    throw new Error('invalid_request: authentication receipt requires a canonical ID and salt');
  }
}

/** Per-record response parameters. The transport supplies §9.6 session, chain,
 * and transaction fields separately. An authentication response omits view. */
export function encodeAuthenticationReceipt(receipt: AuthenticationGrantReceipt): AuthenticationWireReceipt {
  checkReceiptFields(receipt.grant_id, receipt.scope_salt);
  checkAuthenticationScope(receipt.scope);
  return { grant_id: receipt.grant_id, scope_salt: receipt.scope_salt,
    scope: Buffer.from(JSON.stringify(receipt.scope), 'utf8').toString('base64url') };
}

export function decodeAuthenticationReceipt(record: AuthenticationWireReceipt): AuthenticationGrantReceipt {
  exactMembers(record, ['grant_id', 'scope_salt', 'scope']);
  checkReceiptFields(record.grant_id, record.scope_salt);
  if (typeof record.scope !== 'string' || !/^[A-Za-z0-9_-]+$/.test(record.scope)) throw new Error('invalid_request: malformed scope encoding');
  const raw = Buffer.from(record.scope, 'base64url');
  if (raw.toString('base64url') !== record.scope) throw new Error('invalid_request: noncanonical base64url scope');
  let text: string;
  let scope: AuthenticationScope;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    scope = JSON.parse(text);
  } catch (cause) {
    throw new Error('invalid_request: expected UTF-8 JSON scope', { cause });
  }
  checkAuthenticationScope(scope);
  // This scope has exactly three members and no nested objects. Count the
  // JSON member separators outside strings to catch keys lost by JSON.parse,
  // including escaped spellings. Serialisation order and whitespace are free.
  if (text.replace(/"(?:\\.|[^"\\])*"/g, '').split(':').length !== 4) throw new Error('invalid_request: duplicate scope member');
  return { grant_id: record.grant_id, scope_salt: record.scope_salt, scope };
}

function authenticationOrigin(clientId: string): Uint8Array {
  if (typeof clientId === 'string') {
    if (/^self:[a-z0-9_-]{1,64}$/.test(clientId) || /^mais:[a-z0-9._~-]{1,128}$/.test(clientId)) return originHash(clientId);
    if (clientId.startsWith('rdns:')) {
      const name = clientId.slice(5);
      if (name.length <= 253 && name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return originHash(clientId);
    }
    if (URL.canParse(clientId)) {
      const url = new URL(clientId);
      if (url.origin === clientId && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'))) return originHash(clientId);
    }
  }
  throw new Error('invalid_request: invalid normalised client identity');
}

/** Validate public credentials before deriving their MIP-0033 identity. */
export function authenticationIdentity(account: Uint8Array, credential: AuthenticationCredential, clientId: string, slot: number) {
  if (credential.arm !== 'jubjub' && (credential.arm !== 'k256' || credential.envelope !== 0n)) {
    throw new Error('unsupported_scheme: authentication requires Jubjub or raw k256');
  }
  if (!Number.isInteger(slot) || slot < 0 || slot > 255) throw new Error('invalid_request: invalid grant slot');
  const origin = authenticationOrigin(clientId);
  const field = credential.arm === 'jubjub' ? jubjub.Point.CURVE().p : secp256k1.Point.CURVE().p;
  const { x, y } = credential.pk;
  if (typeof x !== 'bigint' || typeof y !== 'bigint' || x < 0n || x >= field || y < 0n || y >= field) throw new Error('invalid_proof: noncanonical grantee key');
  if (credential.arm === 'k256' && credential.pk.identity !== false) throw new Error('invalid_proof: infinite grantee key');
  try {
    const point = credential.arm === 'jubjub' ? jubjub.Point.fromAffine({ x, y }) : secp256k1.Point.fromAffine({ x, y });
    point.assertValidity();
    if (point.is0() || !point.isTorsionFree()) throw new Error('key outside prime-order subgroup');
  } catch (cause) {
    throw new Error('invalid_proof: invalid grantee public key', { cause });
  }
  const address = { bytes: account };
  const id = credential.arm === 'jubjub' ? pureCircuits.derive_grant_id_with_jubjub(address, credential.pk, origin, BigInt(slot))
    : pureCircuits.derive_grant_id_with_k256(address, credential.pk, 0n, origin, BigInt(slot));
  return { id, origin };
}

export function authenticationPolicy(account: Uint8Array, scope: AuthenticationScope, salt: Uint8Array) {
  checkAuthenticationScope(scope);
  const operation = hexToBytes(scope.operation);
  const count = BigInt(scope.callers.length);
  const c0 = { bytes: hexToBytes(scope.callers[0]) };
  const c1 = { bytes: hexToBytes(scope.callers[1] ?? zeroHex) };
  const policy = pureCircuits.derive_auth_grant_policy({ bytes: account }, salt, operation, count, c0, c1);
  return { operation, count, c0, c1, policy };
}

export async function authenticationCapabilities(state: RuntimeState | null,
  getVerifierKey: (name: string) => Promise<Uint8Array>, configuration: AuthenticationNetwork,
  deploymentNetwork?: BootstrapNetworkConfig) {
  if (!state) throw new Error('account_not_capable: missing Passport account');
  const snapshot = readAccountLedger(state.data);
  const expected = structuredClone(configuration.network);
  deploymentNetwork = structuredClone(deploymentNetwork);
  let network = assertBootstrapNetwork(expected, await configuration.observeNetwork(expected.anchorHeight));
  if (!equalBytes(network, snapshot.network_context)) {
    // Legacy clients may have no record of the genesis anchor used by default.
    // The caller has independently verified the chain, its genesis, and its own checkpoint.
    const deployment = deploymentNetwork ?? { ...expected, anchorHeight: 0n, anchorHash: expected.genesisHash };
    if (deployment.caip2Id !== expected.caip2Id || !equalBytes(deployment.genesisHash, expected.genesisHash)) {
      throw new Error('account_not_capable: deployment network identity mismatch');
    }
    network = deployment.anchorHeight === 0n ? deriveBootstrapNetwork(deployment)
      : assertBootstrapNetwork(deployment, await configuration.observeNetwork(deployment.anchorHeight));
  }
  if (!equalBytes(network, snapshot.network_context)) throw new Error('account_not_capable: deployment network context mismatch');
  const deployed = ContractState.deserialize(state.serialize());
  const authority = deployed.maintenanceAuthority;
  if (authority.committee.length !== 0 || authority.threshold !== 1) {
    throw new Error('account_not_capable: grant authentication requires a retired maintenance authority');
  }
  const installed = new Set(deployed.operations());
  const allowed = new Set(allCircuits());
  // An unexpected operation could write either grant map. Each installed key
  // must match the locally trusted account bundle, including all issuers.
  for (const id of installed) {
    if (typeof id !== 'string' || !allowed.has(id)) throw new Error('account_not_capable: unrecognised account operation');
    const vk = deployed.operation(id)?.verifierKey;
    let expectedKey: Uint8Array;
    try { expectedKey = await getVerifierKey(id); } catch (cause) { throw new Error(`account_not_capable: no trusted verifier for ${id}`, { cause }); }
    if (!vk || !equalBytes(vk, expectedKey)) throw new Error(`account_not_capable: verifier mismatch for ${id}`);
  }
  // Advertise an issuing arm once its coordinated revocation verifiers are live.
  const issuers = (['jubjub', 'k256', 'p256'] as const).filter(arm =>
    ['issue_auth_grant', 'revoke_grant', 'revoke_all_grants'].every(base => installed.has(`${base}_with_${arm}`)));
  const profiles = (['jubjub', 'k256'] as const).filter(a => installed.has(`authenticate_with_grant_${a}`));
  if (!issuers.length || !profiles.length) throw new Error('account_not_capable: incomplete authentication deployment');
  // Use the transport's scheme and envelope spellings when advertising the
  // supported credentials. Each entry here grants the same action permission.
  const granteeSchemes = profiles.map(arm => arm === 'jubjub'
    ? { scheme: 'schnorr_jubjub' as const }
    : { scheme: 'ecdsa_secp256k1_sha256' as const, envelope: 0 as const });
  return { permission: AUTHENTICATE, snapshot, network, chain: expected.caip2Id, issuers, profiles, granteeSchemes };
}

export function signAuthenticationIssue(device: EnrolledDevice, ctx: CallContext, id: Uint8Array, digest: Uint8Array, counter: bigint) {
  const a = approvalDomain(ctx, 'grant', id);
  const nonce = ctx.authNonce;
  switch (device.arm) {
    case 'jubjub': return device.sign((r, g) => pureCircuits.challenge_issue_auth_grant_with_jubjub(a, r, device.pk, id, digest, nonce, g), counter);
    case 'k256': return device.sign(pureCircuits.challenge_issue_auth_grant_with_k256(a, device.pk, id, digest, nonce), counter);
    case 'p256': return device.sign(pureCircuits.challenge_issue_auth_grant_with_p256(a, device.pk, id, digest, nonce), counter);
  }
}

/** Check the grantee's own pending request against a confirmed auth-map record. */
export async function confirmAuthenticationGrant(account: Uint8Array, snapshot: Ledger, grantee: AuthenticationCredential,
  clientId: string, request: AuthenticationRequestElement, receipt: AuthenticationGrantReceipt, timing?: GrantPreflightOptions) {
  checkAuthenticationRequest(request);
  checkAuthenticationApproval(request.bounds, receipt.scope);
  const { id, origin } = authenticationIdentity(account, grantee, clientId, request.slot);
  if (bytesToHex(id) !== receipt.grant_id || typeof receipt.scope_salt !== 'string' || !hex32.test(receipt.scope_salt)) throw new Error('grant_mismatch: grant ID or salt differs');
  const salt = hexToBytes(receipt.scope_salt);
  const { operation, count, c0, c1, policy } = authenticationPolicy(account, receipt.scope, salt);
  if (!snapshot.auth_grants.member(id)) throw new Error('grant_mismatch: authentication grant unconfirmed');
  const record = snapshot.auth_grants.lookup(id);
  if (!record.active || record.epoch !== snapshot.device_epoch || record.gen !== snapshot.grant_generation ||
      !hasLiveGrantIssuer(snapshot, id) ||
      !equalBytes(record.policy, policy) || record.expires_at !== BigInt(receipt.scope.expires_at)) {
    throw new Error('grant_mismatch: live authentication grant does not match approved scope');
  }
  await checkGrantExpiry(record.expires_at, timing);
  return { id, record, operation, opening: { origin_hash: origin, slot: BigInt(request.slot), salt, count, c0, c1 } };
}

/** Prepare the ACC's three public arguments and its private invocation witness
 * separately for the caller's atomic transaction. */
export function signAuthenticationUse(account: Uint8Array, network: Uint8Array, grantee: AuthenticationGrantee,
  checked: Awaited<ReturnType<typeof confirmAuthenticationGrant>>, caller: Uint8Array, argsHash: Uint8Array, batchPosition = 0n) {
  const { id, record, operation, opening } = checked;
  if (!equalBytes(caller, opening.c0.bytes) && (opening.count !== 2n || !equalBytes(caller, opening.c1.bytes))) throw new Error('invalid_scope: caller outside approved audience');
  if (argsHash.length !== 32) throw new Error('invalid_request: argument hash must be 32 bytes');
  const address = { bytes: account };
  if (typeof batchPosition !== 'bigint' || batchPosition < 0n) throw new RangeError('invalid_request: expected a nonnegative grant batch position');
  const nonce = record.nonce + batchPosition;
  if (nonce >= (1n << 64n) - 1n) throw new RangeError('grant_exhausted: authentication nonce cannot advance');
  const fields = [id, record.issued_at, network, { bytes: caller }, operation, argsHash, nonce] as const;
  let witness: GrantAuthenticationWitness;
  if (grantee.arm === 'jubjub') {
    const sig = grantee.sign((r, g) => pureCircuits.challenge_auth_grant_use_with_jubjub(address, r, grantee.pk, ...fields, g));
    witness = { ...sig, opening };
  } else {
    const { arm, pk, sig } = grantee.sign(pureCircuits.challenge_auth_grant_use_with_k256(address, grantee.pk, ...fields));
    witness = { arm, pk, sig, opening };
  }
  return { circuit: `authenticate_with_grant_${grantee.arm}` as const, args: [id, operation, argsHash] as const, witness };
}
