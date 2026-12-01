import type { GrantRecord, Ledger, ledger } from './contract.js';

type OldRecord = Omit<GrantRecord, 'scope'> & { scope: Omit<GrantRecord['scope'], 'op_withdraw_unshielded_to_contract'> };
type OldLedger = Omit<Ledger, 'grants'> & {
  grants: Omit<Ledger['grants'], 'lookup' | typeof Symbol.iterator> & {
    lookup(key: Uint8Array): OldRecord;
    [Symbol.iterator](): Iterator<[Uint8Array, OldRecord]>;
  };
};
export type Schema4LedgerReader = (state: Parameters<typeof ledger>[0]) => OldLedger;

/** Use the deployed schema's generated decoder. Keep map lookups lazy and preserve all committed openings. */
export function readSchema4Ledger(read: Schema4LedgerReader, state: Parameters<typeof ledger>[0]): Ledger {
  const old = read(state);
  if (old.spec_version !== 4n) throw new Error('schema 4 ledger reader supplied for another deployment');
  const normalize = (record: OldRecord): GrantRecord => ({
    ...record,
    scope: { ...record.scope, op_withdraw_unshielded_to_contract: false },
  });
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
  return Object.create(old, { grants: { enumerable: true, value: grants } });
}
