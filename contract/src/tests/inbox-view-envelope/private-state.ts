// A fresh, scoped, memory-only test client. Implements the full SDK interface
// so attach/call paths cannot silently fall back to the funding wallet's DB.
import { strict as assert } from 'node:assert';
import type { PrivateStateProvider } from '@midnightntwrk/midnight-js-types';
import type { CoinStorePrivateState } from '../../wallet/witnesses.js';

export function freshPrivateState(expectedAddress: string): PrivateStateProvider<string, CoinStorePrivateState> {
  const states = new Map<string, CoinStorePrivateState>();
  const keys = new Map<string, Parameters<PrivateStateProvider['setSigningKey']>[1]>();
  const noExport = async (): Promise<never> => { throw new Error('import/export is outside the fresh-client experiment'); };
  return {
    forContract(contractAddress) {
      assert.equal(contractAddress, expectedAddress);
      return {
        contractAddress,
        get: async id => structuredClone(states.get(id) ?? null),
        set: async (id, value) => { states.set(id, structuredClone(value)); },
        remove: async id => { states.delete(id); },
        clear: async () => { states.clear(); },
        exportPrivateStates: noExport, importPrivateStates: noExport,
      };
    },
    clearAll: noExport,
    getSigningKey: async id => keys.get(id) ?? null,
    setSigningKey: async (id, value) => { keys.set(id, value); },
    removeSigningKey: async id => { keys.delete(id); },
    clearSigningKeys: async () => { keys.clear(); },
    exportSigningKeys: noExport, importSigningKeys: noExport,
  };
}
