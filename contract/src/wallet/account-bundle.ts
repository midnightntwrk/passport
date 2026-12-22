// The schema describes the ledger layout. A verifier can change independently of it.
import type { ContractState } from '@midnight-ntwrk/compact-runtime';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from './hex.js';
import { allCircuits } from './wave-deploy.js';

const digest = (bytes: Uint8Array) => bytesToHex(sha256(bytes));

/** Fingerprint the supplied roster, independently of this wallet's circuit list. */
export function accountBundleId(hashes: Readonly<Record<string, string>>): string {
  const ids = Object.keys(hashes).sort();
  if (!ids.length || ids.some(id => typeof hashes[id] !== 'string' || !/^[0-9a-f]{64}$/.test(hashes[id]))) {
    throw new Error('expected a nonempty verifier roster with lowercase SHA-256 digests');
  }
  const pairs = ids.map(id => [id, hashes[id]]);
  return `sha256:${digest(new TextEncoder().encode(JSON.stringify(pairs)))}`;
}

/** Inspect current operations, including verifiers installed after the deployment wave. */
export function accountVerifierHashes(state: ContractState): Record<string, string> {
  return Object.fromEntries(state.operations().map(operation => {
    // Ledger names can be raw bytes. Escape a leading '#' on text names so
    // a binary name and its hex representation never share a fingerprint.
    const id = typeof operation === 'string' ? operation.replace(/^#/, '##') : '#' + bytesToHex(operation);
    const key = state.operation(operation)?.verifierKey;
    if (!key?.length) throw new Error(`account_not_capable: missing deployed verifier for ${id}`);
    return [id, digest(key)];
  }));
}

interface BundleErrorOptions extends ErrorOptions {
  missingCircuitIds?: readonly string[];
  extraCircuitIds?: readonly string[];
  unavailableCircuitIds?: readonly string[];
}

export class AccountBundleError extends Error {
  /** Circuits in the local build but absent on chain. */
  readonly missingCircuitIds: readonly string[];
  /** Circuits installed on chain but absent from the local build. */
  readonly extraCircuitIds: readonly string[];
  /** Local verifier files that could not be loaded for comparison. */
  readonly unavailableCircuitIds: readonly string[];

  constructor(
    readonly requiredBundleId: string,
    readonly localBundleId: string | undefined,
    readonly mismatchedCircuitIds: readonly string[],
    options: BundleErrorOptions = {},
  ) {
    const { missingCircuitIds = [], extraCircuitIds = [], unavailableCircuitIds = [] } = options;
    const details = [`This deployment requires account bundle ${requiredBundleId}.`];
    if (localBundleId) details.push(`Local bundle ${localBundleId}.`);
    if (unavailableCircuitIds.length) details.push(`Could not load local verifiers for ${unavailableCircuitIds.join(', ')}.`);
    if (mismatchedCircuitIds.length) details.push(`Different verifiers for ${mismatchedCircuitIds.join(', ')}.`);
    if (missingCircuitIds.length) details.push(`Missing on chain (${missingCircuitIds.join(', ')}).`);
    if (extraCircuitIds.length) details.push(`Extra on chain (${extraCircuitIds.join(', ')}).`);
    super(details.join(' '), options);
    this.name = 'AccountBundleError';
    this.missingCircuitIds = missingCircuitIds;
    this.extraCircuitIds = extraCircuitIds;
    this.unavailableCircuitIds = unavailableCircuitIds;
  }
}

export async function checkAccountBundle(
  state: ContractState,
  getVerifierKey: (id: string) => Promise<Uint8Array>,
): Promise<void> {
  const deployed = accountVerifierHashes(state);
  const required = accountBundleId(deployed);
  // Only trusted local circuit names may be passed to the key provider.
  const ids = allCircuits().sort();
  const localIds = new Set(ids);
  const missingCircuitIds = ids.filter(id => !Object.hasOwn(deployed, id));
  const extraCircuitIds = Object.keys(deployed).filter(id => !localIds.has(id)).sort();
  const results = await Promise.allSettled(ids.map(async id => {
    const key = await getVerifierKey(id);
    if (!key?.length) throw new Error('empty verifier key');
    return digest(key);
  }));
  const local: Record<string, string> = Object.create(null);
  const unavailableCircuitIds: string[] = [], mismatches: string[] = [];
  for (const [i, result] of results.entries()) {
    const id = ids[i];
    if (result.status === 'rejected') {
      unavailableCircuitIds.push(id);
      continue;
    }
    local[id] = result.value;
    if (Object.hasOwn(deployed, id) && result.value !== deployed[id]) mismatches.push(id);
  }
  if (missingCircuitIds.length || extraCircuitIds.length || mismatches.length || unavailableCircuitIds.length) {
    const failed = results.find(result => result.status === 'rejected');
    throw new AccountBundleError(required, failed ? undefined : accountBundleId(local), mismatches, {
      missingCircuitIds, extraCircuitIds, unavailableCircuitIds, cause: failed?.reason,
    });
  }
}
