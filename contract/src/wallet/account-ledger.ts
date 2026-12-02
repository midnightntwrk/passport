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

export function readAccountLedger(state: LedgerState, { schema3Ledger, schema4Ledger }: HistoricalLedgerReaders = {}): Ledger {
  const current = ledger(state);
  // spec_version is at [0, 5] in all three supported generated layouts.
  const version = current.spec_version;
  if ((schema3Ledger && version !== 3n) || (schema4Ledger && version !== 4n)) {
    throw new Error(`account_not_capable: supplied ledger reader does not match schema ${version}`);
  }
  const read = schema3Ledger ?? schema4Ledger;
  if (!read) {
    if (version === 5n) return current;
    if (version === 4n) {
      // Only the map value changed. Membership, size, and the other ledger fields share their layout.
      const requireReader = (): never => {
        throw new Error('account_not_capable: schema 4 grant records require options.schema4Ledger');
      };
      current.grants = { ...current.grants, lookup: requireReader, [Symbol.iterator]: requireReader };
      return current;
    }
    if (version === 3n) throw new Error('account_not_capable: schema 3 requires options.schema3Ledger');
    throw new Error(`account_not_capable: unsupported account schema ${version}`);
  }
  const old = read(state);
  if (old.spec_version !== version || ('bootstrap_mode' in old) !== (version === 4n) ||
      ('bootstrap_network' in old) !== (version === 4n)) {
    throw new Error('account_not_capable: historical reader layout does not match the deployed schema');
  }
  const normalize = (record: OldRecord): GrantRecord => {
    if ('op_withdraw_unshielded_to_contract' in record.scope) {
      throw new Error('account_not_capable: expected a historical grant scope');
    }
    return { ...record, scope: { ...record.scope, op_withdraw_unshielded_to_contract: false } };
  };
  const grants: Ledger['grants'] = {
    isEmpty: () => old.grants.isEmpty(),
    size: () => old.grants.size(),
    member: key => old.grants.member(key),
    lookup: key => normalize(old.grants.lookup(key)),
    *[Symbol.iterator]() {
      for (const [key, record] of old.grants) yield [key, normalize(record)];
    },
  };
  // All other generated getters retain the same on-demand state access.
  const result: Ledger = Object.create(old, { grants: { enumerable: true, value: grants } });
  if (version === 3n) {
    const unavailable = { get: () => { throw new Error('account_not_capable: schema 3 has no signed bootstrap configuration'); } };
    Object.defineProperties(result, { bootstrap_mode: unavailable, bootstrap_network: unavailable });
  }
  return result;
}
