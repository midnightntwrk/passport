import { pureCircuits, type GrantRecord } from './contract.js';
import { bytesToHex } from './hex.js';
import {
  originHash, RECIPIENT_ANY, RECIPIENT_CONTRACT_ADDRESS, type PlainScope, type GrantOpening,
  type K256Grantee, type JubjubGrantee, type P256Grantee,
} from './signer.js';
import { equalBytes, WEBAUTHN_ORIGIN_BYTES } from './webauthn.js';

export const CONTRACT_PAYMENT_PERMISSION = 'midnight:account:withdraw_unshielded_to_contract' as const;

type GranteeCredential = Pick<K256Grantee, 'arm' | 'pk' | 'envelope'> |
  Pick<JubjubGrantee, 'arm' | 'pk'> | Pick<P256Grantee, 'arm' | 'pk' | 'policy'>;

/** The public identity and consent handler for issuance of a contract-payment grant. */
export interface ContractPaymentGrantTarget {
  grantee: GranteeCredential;
  originHash: Uint8Array;
  slot: bigint;
  confirm: (consent: {
    permission: typeof CONTRACT_PAYMENT_PERMISSION;
    payer: string;
    grantId: string;
    scope: PlainScope;
    recipientDescription: string;
    /** Show with the scope even when no matching device is known locally. */
    keyReuseWarning: string;
  }) => boolean | Promise<boolean>;
}

export function contractPaymentGrantId(payer: Uint8Array, target: ContractPaymentGrantTarget, scope: PlainScope): Uint8Array {
  const { grantee, originHash: origin, slot } = target;
  const address = { bytes: payer };
  switch (grantee.arm) {
    case 'k256':
      if (grantee.envelope !== 0n) throw new Error('unsupported_scheme: a K256 spend grant requires envelope 0');
      return pureCircuits.derive_grant_id_with_k256(address, grantee.pk, grantee.envelope, origin, slot);
    case 'p256':
      if (grantee.policy.origin.length !== WEBAUTHN_ORIGIN_BYTES ||
          !equalBytes(originHash(new TextDecoder().decode(grantee.policy.origin)), origin) ||
          !equalBytes(grantee.policy.rp_id_hash, scope.rpIdHash)) {
        throw new Error('invalid_scope: P256 grantee origin or RP differs from the requested scope');
      }
      return pureCircuits.derive_grant_id_with_p256(address, grantee.pk, origin, slot);
    case 'jubjub':
      return pureCircuits.derive_grant_id_with_jubjub(address, grantee.pk, origin, slot);
    default:
      throw new Error('unsupported_scheme: unknown grantee credential');
  }
}

export function describeContractGrantRecipient(scope: PlainScope): string {
  if (scope.recipientKind === RECIPIENT_ANY) {
    return 'The grantee can spend up to this limit on any contract, including one it controls. It can move the funds on to its own user address.';
  }
  if (scope.recipientKind === RECIPIENT_CONTRACT_ADDRESS) {
    return `The grantee can pay contract ${bytesToHex(scope.recipient)}. That contract can forward the funds.`;
  }
  throw new Error('invalid_scope: recipient kind incompatible with scope');
}

/** Mirror the public grant checks before asking for a grantee signature. */
export function checkContractGrantPayment(record: GrantRecord, opening: GrantOpening, grantee: GranteeCredential,
  color: Uint8Array, amount: bigint, recipient: Uint8Array) {
  const s = record.scope;
  if (!s.op_withdraw_unshielded_to_contract || s.caller_commit.some(b => b !== 0)) {
    throw new Error('invalid_scope: grant does not admit a root contract payment');
  }
  if (grantee.arm === 'k256' && grantee.envelope !== 0n) throw new Error('unsupported_scheme: K256 spend requires envelope 0');
  if (opening.recipientKind !== RECIPIENT_ANY &&
      (opening.recipientKind !== RECIPIENT_CONTRACT_ADDRESS || !equalBytes(opening.pinnedRecipient, recipient))) {
    throw new Error('invalid_scope: recipient outside grant pin');
  }
  if (amount <= 0n || amount > s.per_call_cap || opening.spentPrev + amount > s.cap) {
    throw new Error('invalid_scope: payment outside grant spending bounds');
  }
  const object = pureCircuits.derive_grant_object_commit(opening.scopeSalt, color, opening.recipientKind,
    opening.pinnedRecipient, opening.maxCoinValue);
  if (!equalBytes(object, s.object_commit) ||
      !equalBytes(pureCircuits.derive_grant_spent_commit(opening.scopeSalt, opening.spentPrev), record.spent_commit)) {
    throw new Error('invalid_scope: opening differs from grant record');
  }
  if (grantee.arm === 'p256' && (!equalBytes(pureCircuits.derive_grant_rp_commit(opening.scopeSalt, grantee.policy.rp_id_hash), s.rp_commit)
      || !equalBytes(originHash(new TextDecoder().decode(grantee.policy.origin)), opening.originHash))) {
    throw new Error('invalid_scope: P256 grantee RP or origin does not match');
  }
}
