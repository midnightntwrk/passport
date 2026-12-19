// The schema describes the ledger layout. A verifier can change independently of it.
import type { ContractState } from '@midnight-ntwrk/compact-runtime';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from './hex.js';
import { allCircuits } from './wave-deploy.js';

const digest = (bytes: Uint8Array) => bytesToHex(sha256(bytes));

/** Fingerprint a keyed build's expectedVk or a deployment receipt's verifierHashes. */
export function accountBundleId(hashes: Readonly<Record<string, string>>): string {
  const ids = allCircuits().sort();
  if (Object.keys(hashes).length !== ids.length ||
      ids.some(id => !Object.hasOwn(hashes, id) || typeof hashes[id] !== 'string' || !/^[0-9a-f]{64}$/.test(hashes[id]))) {
    throw new Error('expected the complete account verifier roster with lowercase SHA-256 digests');
  }
  const pairs = ids.map(id => [id, hashes[id]]);
  return `sha256:${digest(new TextEncoder().encode(JSON.stringify(pairs)))}`;
}

/** Inspect current operations, including verifiers installed after the deployment wave. */
export function accountVerifierHashes(state: ContractState): Record<string, string> {
  const ids = new Set(allCircuits());
  for (const id of state.operations()) {
    if (typeof id !== 'string' || !ids.has(id)) {
      throw new Error(`account_not_capable: unexpected deployed operation ${String(id)}`);
    }
  }
  const hashes: Record<string, string> = {};
  for (const id of ids) {
    const key = state.operation(id)?.verifierKey;
    if (!key?.length) throw new Error(`account_not_capable: missing deployed verifier for ${id}`);
    hashes[id] = digest(key);
  }
  return hashes;
}

export class AccountBundleError extends Error {
  constructor(
    readonly requiredBundleId: string,
    readonly localBundleId: string | undefined,
    readonly mismatchedCircuitIds: readonly string[],
    options?: ErrorOptions,
  ) {
    const detail = localBundleId
      ? `Local bundle ${localBundleId} differs on ${mismatchedCircuitIds.join(', ')}.`
      : `Could not load the local verifier for ${mismatchedCircuitIds[0]}.`;
    super(`This deployment requires account bundle ${requiredBundleId}. ${detail}`, options);
    this.name = 'AccountBundleError';
  }
}

export async function checkAccountBundle(
  state: ContractState,
  getVerifierKey: (id: string) => Promise<Uint8Array>,
): Promise<void> {
  const deployed = accountVerifierHashes(state);
  const required = accountBundleId(deployed);
  const ids = Object.keys(deployed).sort();
  const local = Object.fromEntries(await Promise.all(ids.map(async id => {
    try {
      const key = await getVerifierKey(id);
      if (!key?.length) throw new Error('empty verifier key');
      return [id, digest(key)] as const;
    } catch (cause) {
      throw new AccountBundleError(required, undefined, [id], { cause });
    }
  })));
  const mismatches = ids.filter(id => local[id] !== deployed[id]);
  if (mismatches.length) throw new AccountBundleError(required, accountBundleId(local), mismatches);
}
