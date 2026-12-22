import { pureCircuits, type Ledger } from './contract.js';

export interface CallContext {
  contractAddress: Uint8Array;
  /** The enrolment's signing nonce, or the recovery revision for recover_submit. */
  authNonce: bigint;
  /** The same ledger read that supplied the nonce and operation revisions. */
  snapshot: Ledger;
}

export function checkedDeviceId(id: bigint | undefined): bigint {
  if (id === undefined) {
    throw new Error('An explicit device ID is required. Use the device returned by addDevice or deviceAtId, including ID 0');
  }
  if (typeof id !== 'bigint' || id < 0n || id > 0xffffn) throw new RangeError('device id must be a Uint16');
  return id;
}

export function deviceCallContext(contractAddress: Uint8Array, snapshot: Ledger, id: bigint) {
  checkedDeviceId(id);
  if (!snapshot.device_nonces.member(id)) throw new Error('unknown device entry');
  const authNonce = snapshot.device_nonces.lookup(id);
  return { contractAddress, authNonce, snapshot };
}

function grantRevision(state: Ledger, id: Uint8Array): bigint {
  if (!state.grant_issuers.member(id)) return 0n;
  // Each retained issuer link names exactly one record, including after revocation.
  if (state.auth_grants.member(id)) return state.auth_grants.lookup(id).issued_at;
  return state.grants.lookup(id).issued_at;
}

// Mirror the Compact approval domains. No operation signs the account round.
// Use the version of the specific object being changed, including tombstones.
type Binding = [binding?: 'add' | 'all' | 'view' | 'publish' | 'cancel']
  | [binding: 'grant', grantId: Uint8Array, read?: boolean];
export function approvalDomain(ctx: CallContext, ...args: Binding) {
  const [binding, grantId, read] = args;
  const account = { bytes: ctx.contractAddress };
  const s = ctx.snapshot;
  if (!s) throw new Error('A ledger snapshot is required for schema 10 approvals');
  const cursor = binding === 'add' ? s.next_device_id
    : binding === 'all' || binding === 'grant' ? s.grant_generation : 0n;
  const revision = binding === 'grant' ? grantRevision(s, grantId)
    : binding === 'publish' || binding === 'cancel' ? s.recovery_revision : 0n;
  const view = binding === 'view' || binding === 'publish' || read ? s.view_revision : 0n;
  return pureCircuits.device_approval_domain(s.network_context, account, s.device_epoch, cursor, revision, view);
}
