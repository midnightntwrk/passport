// Exercise the same serialized Ledger 9 boundary as the indexer provider.
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { CostModel, LedgerParameters, Transaction, ZswapChainState } from '@midnightntwrk/ledger-v9';
import {
  LedgerTransaction, type UnprovenTx, type UnboundTx,
  SerializedContractState, SerializedLedgerParameters, SerializedZswapChainState,
  type ContractStateAndParametersRead, type PublicStatesRead,
} from '@midnightntwrk/midnight-js-types';

export function contractRead(state: { serialize(): Uint8Array }): ContractStateAndParametersRead {
  return {
    protocolVersion: 2_000_000,
    contractState: SerializedContractState.fromBytes('v9', state.serialize()),
    ledgerParameters: SerializedLedgerParameters.fromBytes('v9', LedgerParameters.initialParameters().serialize()),
  };
}

export function dataRead(data: ContractState['data']) {
  const state = new ContractState();
  state.data = data;
  return contractRead(state);
}

export function publicRead(state: { serialize(): Uint8Array }, chain = new ZswapChainState()): PublicStatesRead {
  return { ...contractRead(state), zswapChainState: SerializedZswapChainState.fromBytes('v9', chain.serialize()) };
}

// Deployment, maintenance and empty intents need no circuit proofs. Use
// the actual ledger pipeline and fail if a test unexpectedly needs a prover.
export async function simulateProof(handle: UnprovenTx) {
  const tx = handle.deserialize({ v9: Transaction });
  const unexpected = async (): Promise<never> => { throw new Error('unexpected proof request'); };
  const proven = await tx.prove({ check: unexpected, prove: unexpected, lookupKey: unexpected }, CostModel.initialCostModel());
  return LedgerTransaction.seal('v9', 'Unbound', proven);
}

export async function simulateBalance(handle: UnboundTx) {
  return LedgerTransaction.seal('v9', 'Finalized', handle.deserialize({ v9: Transaction }).bind());
}
