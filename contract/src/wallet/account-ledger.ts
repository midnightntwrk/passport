import { StateValue } from '@midnight-ntwrk/compact-runtime';
import { ledger, type GrantRecord, type Ledger } from './contract.js';

type OldRecord = Omit<GrantRecord, 'scope'> & { scope: Omit<GrantRecord['scope'], 'op_withdraw_unshielded_to_contract'>
  & { op_withdraw_unshielded_to_contract?: never } };
type OldLedger = Omit<Ledger, 'grants' | 'auth_grants' | 'network_context' | 'device_index' | 'pending_device_id'> & {
  grants: Omit<Ledger['grants'], 'lookup' | typeof Symbol.iterator> & {
    lookup(key: Uint8Array): OldRecord;
    [Symbol.iterator](): Iterator<[Uint8Array, OldRecord]>;
  };
};
type LedgerState = Parameters<typeof ledger>[0];
export interface HistoricalLedgerReaders {
  /** The ledger export from the same schema-3 bundle as the connected contract. */
  schema3Ledger?: (state: LedgerState) => Omit<OldLedger, 'bootstrap_mode' | 'bootstrap_network'>
    & { bootstrap_mode?: never; bootstrap_network?: never };
  /** The ledger export from the same schema-4 bundle as the connected contract. */
  schema4Ledger?: (state: LedgerState) => OldLedger;
}

function stateArray(fields: StateValue[]): StateValue {
  return fields.reduce((array, field) => array.arrayPush(field), StateValue.newArray());
}

/** Re-index historical states for the current read-only getters. Compact
 * balances the two rows again when fields are added, even when appended. */
function commonLedger(state: LedgerState): Ledger {
  const root = (state instanceof StateValue ? state : state.state).asArray();
  if (!root?.length) return ledger(state);
  const firstRow = root[0].asArray();
  if (root.length === 3 && firstRow?.length === 1 &&
      root[1].asArray()?.length === 15 && root[2].asArray()?.length === 15) {
    return ledger(state);
  }
  const fields = firstRow ? firstRow.concat(root[1].asArray()!) : [...root];
  // Flat v1/v2 and ten-field first rows (recovery-era v2/v3) both
  // predate the bootstrap configuration. The v4/v5 first row has 12 cells.
  if (!firstRow || firstRow.length === 10) {
    fields.splice(12, 0, StateValue.newNull(), StateValue.newNull());
  }
  return ledger(stateArray([stateArray(fields.slice(0, 1)), stateArray(fields.slice(1, 16)), stateArray(fields.slice(16))]));
}

export function readAccountLedger(state: LedgerState, readers: HistoricalLedgerReaders = {}): Ledger {
  const current = commonLedger(state);
  const version = current.spec_version;
  if (version === 7n) return current;
  const noDeviceIndex = { get: () => { throw new Error(`account_not_capable: schema ${version} has no stable device index`); } };
  Object.defineProperties(current, { device_index: noDeviceIndex, pending_device_id: noDeviceIndex });
  if (version === 6n) return current;
  const noAuthentication = { get: () => { throw new Error(`account_not_capable: schema ${version} does not support grant authentication`); } };
  Object.defineProperties(current, { auth_grants: noAuthentication, network_context: noAuthentication });
  // The grant value encoding is identical in schemas 5 and 6.
  if (version === 5n) return current;
  if (version <= 3n) {
    const unavailable = { get: () => { throw new Error(`account_not_capable: schema ${version} has no signed bootstrap configuration`); } };
    Object.defineProperties(current, { bootstrap_mode: unavailable, bootstrap_network: unavailable });
  }
  const unsupported = (): never => { throw new Error(`account_not_capable: unsupported grant record schema ${version}`); };
  if (version < 2n) {
    // Schema 1 has no grant map.
    Object.defineProperty(current, 'grants', { get: unsupported });
    return current;
  }

  function historicalGrants() {
    const read = version === 3n ? readers.schema3Ledger : version === 4n ? readers.schema4Ledger : undefined;
    if (!read) {
      if (version !== 3n && version !== 4n) return unsupported();
      throw new Error(`account_not_capable: schema ${version} grant records require options.schema${version}Ledger`);
    }
    const old = read(state);
    if (old.spec_version !== version || ('bootstrap_mode' in old) !== (version === 4n) ||
        ('bootstrap_network' in old) !== (version === 4n)) {
      throw new Error('account_not_capable: historical reader layout does not match the deployed schema');
    }
    return old.grants;
  }
  const normalize = (record: OldRecord): GrantRecord => {
    if ('op_withdraw_unshielded_to_contract' in record.scope) {
      throw new Error('account_not_capable: expected a historical grant scope');
    }
    return { ...record, scope: { ...record.scope, op_withdraw_unshielded_to_contract: false } };
  };
  // Size and membership inspect keys only. Decoding a value needs the matching reader.
  current.grants = {
    ...current.grants,
    lookup: key => normalize(historicalGrants().lookup(key)),
    *[Symbol.iterator]() {
      for (const [key, record] of historicalGrants()) yield [key, normalize(record)];
    },
  };
  return current;
}
