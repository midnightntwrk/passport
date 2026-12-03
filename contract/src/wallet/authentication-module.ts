// The reference runtime supplies no private wallet state to a cross-contract
// callee. Bind just the grantee's signed proving inputs to the trusted local
// account module for this transaction. Its generated interface, verifier-key
// fingerprints, and proof circuits still determine what the registry can call.
import type { CircuitContext, ContractModuleProvider } from '@midnight-ntwrk/compact-runtime';
import * as account from '../../contracts/managed/account/contract/index.js';
import { equalBytes } from './webauthn.js';
import { makeWitnesses, type GrantAuthenticationWitness } from './witnesses.js';

export interface PreparedGrantAuthentication {
  circuit: 'authenticate_with_grant_jubjub' | 'authenticate_with_grant_k256';
  args: readonly [Uint8Array, Uint8Array, Uint8Array];
  witness: GrantAuthenticationWitness;
}

/** Bind one ordered batch to its ACC. Create this provider after approval and
 * pass it as crossContract.moduleProvider when building the registry call. */
export function authenticationModuleProvider(address: string, prepared: readonly PreparedGrantAuthentication[],
  otherContracts?: ContractModuleProvider): ContractModuleProvider {
  const calls = structuredClone(prepared);
  const cursors = new WeakMap<object, number>();
  class PreparedAccount {
    readonly provableCircuits = Object.fromEntries(
      (['authenticate_with_grant_jubjub', 'authenticate_with_grant_k256'] as const).map(circuit =>
        [circuit, async (context: CircuitContext, ...args: Uint8Array[]) => {
          const tree = context.queryContexts;
          const index = cursors.get(tree) ?? 0;
          const call = calls[index];
          if (!call || call.circuit !== circuit || args.length !== 3 ||
              !call.args.every((value, i) => equalBytes(value, args[i]))) {
            throw new Error('grant authentication differs from the prepared call');
          }
          const contract = new account.Contract(makeWitnesses(call.witness));
          const result = await contract.provableCircuits[circuit](context, ...call.args);
          cursors.set(tree, index + 1);
          return result;
        }]));
  }
  return { resolve: target => target === address
    ? async () => ({ ...account, Contract: PreparedAccount })
    : otherContracts?.resolve(target) };
}
