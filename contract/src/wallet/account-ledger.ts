import { StateValue } from '@midnight-ntwrk/compact-runtime';
import { ledger, type GrantRecord, type Ledger } from './contract.js';

type OldRecord = Omit<GrantRecord, 'scope'> & { scope: Omit<GrantRecord['scope'], 'op_withdraw_unshielded_to_contract'>
  & { op_withdraw_unshielded_to_contract?: never } };
type OldLedger = Omit<Ledger, 'grants'> & {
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

/** Read-only view for the current generated getters. Old Compact layouts are either flat
 * or put boot and booted in the second row. Both predate the signed bootstrap cells. */
function commonLedger(state: LedgerState): Ledger {
  const root = (state instanceof StateValue ? state : state.state).asArray();
  if (!root?.length) return ledger(state);
  const firstRow = root[0].asArray();
  // Recovery-era v2 and v3 have ten fields in the first row. In v4 and v5
  // the row already includes boot and booted at indices 10 and 11.
  if (firstRow && firstRow.length !== 10) return ledger(state);
  const fields = firstRow ? firstRow.concat(root[1].asArray()!) : root;
  const common = stateArray(fields.slice(0, 12));
  const later = stateArray([StateValue.newNull(), StateValue.newNull(), ...fields.slice(12)]);
  return ledger(stateArray([common, later]));
}

export function readAccountLedger(state: LedgerState, readers: HistoricalLedgerReaders = {}): Ledger {
  const current = commonLedger(state);
  const version = current.spec_version;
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
