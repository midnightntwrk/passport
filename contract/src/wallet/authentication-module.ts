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

/** Create one provider per transaction build attempt. Share it across that
 * attempt's sequential top-level calls. A retry starts with a fresh provider. */
export function authenticationModuleProvider(address: string, prepared: readonly PreparedGrantAuthentication[],
  otherContracts?: ContractModuleProvider): ContractModuleProvider {
  const calls = structuredClone(prepared);
  let nextCall = 0;
  let inFlight = false;
  class PreparedAccount {
    readonly provableCircuits = Object.fromEntries(
      (['authenticate_with_grant_jubjub', 'authenticate_with_grant_k256'] as const).map(circuit =>
        [circuit, async (context: CircuitContext, ...args: Uint8Array[]) => {
          if (inFlight) throw new Error('build prepared grant authentication calls sequentially');
          const call = calls[nextCall];
          if (!call || call.circuit !== circuit || args.length !== 3 ||
              !call.args.every((value, i) => equalBytes(value, args[i]))) {
            throw new Error('grant authentication differs from the prepared call');
          }
          inFlight = true;
          try {
            const contract = new account.Contract(makeWitnesses(call.witness));
            const result = await contract.provableCircuits[circuit](context, ...call.args);
            nextCall++;
            return result;
          } finally {
            inFlight = false;
          }
        }]));
  }
  return { resolve: target => target === address
    ? async () => ({ ...account, Contract: PreparedAccount })
    : otherContracts?.resolve(target) };
}
