import { ContractState } from '@midnight-ntwrk/compact-runtime';
import type { ContractStateRead, PublicDataProvider } from '@midnightntwrk/midnight-js-types';

/** Decode with the same Ledger 9 runtime as the generated account module.
 * The era of the block alone does not identify the era of a contract state. */
export function decodeContractState(read: ContractStateRead): ContractState {
  if (read.contractState.era !== 'v9') throw new Error('account requires a Ledger 9 contract state');
  return ContractState.deserialize(read.contractState.serialize());
}

export async function queryContractState(provider: Pick<PublicDataProvider, 'queryContractState'>,
  ...args: Parameters<PublicDataProvider['queryContractState']>): Promise<ContractState | null> {
  const read = await provider.queryContractState(...args);
  return read ? decodeContractState(read) : null;
}
