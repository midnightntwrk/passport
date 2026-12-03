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
  class PreparedAccount {
    readonly provableCircuits = Object.fromEntries(
      (['authenticate_with_grant_jubjub', 'authenticate_with_grant_k256'] as const).map(circuit =>
        [circuit, async (context: CircuitContext, ...args: Uint8Array[]) => {
          // The runtime copies its context on entry and retains the completed
          // callee frames on return. This also starts at zero on a fresh retry.
          const index = context.callProofDataTrace.filter(frame => frame.contractAddress === address &&
            (frame.circuitId === 'authenticate_with_grant_jubjub' || frame.circuitId === 'authenticate_with_grant_k256')).length;
          const call = calls[index];
          if (!call || call.circuit !== circuit || args.length !== 3 ||
              !call.args.every((value, i) => equalBytes(value, args[i]))) {
            throw new Error('grant authentication differs from the prepared call');
          }
          const contract = new account.Contract(makeWitnesses(call.witness));
          return contract.provableCircuits[circuit](context, ...call.args);
        }]));
  }
  return { resolve: target => target === address
    ? async () => ({ ...account, Contract: PreparedAccount })
    : otherContracts?.resolve(target) };
}
