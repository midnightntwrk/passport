import { StateValue } from '@midnight-ntwrk/compact-runtime';
import { ledger, type Ledger } from './contract.js';

export const ACCOUNT_SCHEMA = 10n;

/** The Compact getters are lazy. Reject a foreign layout before reading a
 * cell that belonged to a different field in a previous account schema. */
export function readAccountLedger(state: Parameters<typeof ledger>[0]): Ledger {
  const rows = (state instanceof StateValue ? state : state.state).asArray();
  if (rows?.length !== 3 || rows[0].asArray()?.length !== 5 ||
      rows[1].asArray()?.length !== 15 || rows[2].asArray()?.length !== 15) {
    throw new Error('account_not_capable: expected a schema 10 account layout');
  }
  const snapshot = ledger(state);
  if (snapshot.spec_version !== ACCOUNT_SCHEMA) {
    throw new Error(`account_not_capable: schema 10 required, found ${snapshot.spec_version}`);
  }
  return snapshot;
}

export function hasLiveGrantIssuer(snapshot: Ledger, id: Uint8Array): boolean {
  return snapshot.spec_version === ACCOUNT_SCHEMA && snapshot.grant_issuers.member(id)
    && snapshot.devices.member(snapshot.grant_issuers.lookup(id));
}
