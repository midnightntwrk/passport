# Independent authorisation counters for Passport devices

**Local amendment draft for review · 2026/12/18**

A phone should be able to approve removal of a laptop once. If the laptop rotates
its key before the removal executes, the phone's signature should still authorise
removal of that enrolment. The prover may have to rebuild the transaction.

| Event | Phone A | Laptop B | Grant C issued by A |
|---|---:|---:|---:|
| A signs removal of B at nonce 42 | 42 | 17 | 8 |
| B proposes a replacement | 42 | 18 | 8 |
| B's new credential confirms | 42 | 19 | 8 |
| C spends within its allowance | 42 | 19 | 9 |
| The original approval from A executes | 43 | Removed | 9 |

The numbers are the next nonces. Signing alone changes no ledger state. C stays
live even if its holder uses B's key or hardware. Every grant **issued by B**
becomes unusable at removal, including grants B issued after A signed.

The same rule protects a pending grant revocation. Suppose A approves
revoking grant issuance 75 by B. B can rotate and the grantee can
spend before execution. A's approval still revokes issuance 75. If another
owner has already revoked it and issued a replacement as issuance 81,
A's approval cannot revoke issuance 81.

## Schema 8 implementation in Passport #300

[Passport #300](https://github.com/midnightntwrk/passport/pull/300) implements
the examples above for fresh schema 8 accounts. The earlier
[schema 7 revision](https://github.com/midnightntwrk/passport/blob/661fb9f6c9b1cf74b70b70f8c37a584027c91fe4/contract/src/tests/device-ids.ts#L173-L230)
still required a new signature after rotation. No existing account acquires
these rules through a wallet update.

**Grant profile status.** The schema 8 wallet implements the same-account
key reuse rule proposed in §4. This departs from the refusal required by
[accepted MIP-0033 §3.2 and GR-2](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0033-scoped-grants.md#L289-L293).
The wallet exposes the draft status through `account.grantProfile` and its
consent warnings. Upstream adoption remains open. An authoriser following
the accepted text must still refuse a known device key on that account.

The [contract](../../../contract/contracts/account.compact) stores
`device_nonces[id]` alongside each rolling device commitment. Activation,
enrolment and recovery start each new ID at zero. A successful owner call
increments only that enrolment's signing nonce. Removal deletes its nonce.
The opaque entry retains its separate private `use_counter`. Recovery
changes the epoch even when it restores the same key.

An owner approval has no general time limit. To invalidate a retained
approval, a different operation from the same ID must consume its nonce
first, the ID must be removed, or recovery must complete. Changes to the
specific versions signed below also invalidate it. Expiry of the outer
transaction alone leaves a signature available for a rebuilt transaction.

**Two-step rotation.** Each arm exposes two circuits. The current and
replacement credentials can use different arms. The replacement client
only needs to send the inner entry to the proposing client.

1. `propose_rotation_with_<arm>` verifies the current owner against
   `devices[id]`. That owner signs the replacement's inner entry. The circuit
   rolls the current entry normally and stores `bind_device_entry(id, inner)`
   in `pending_rotations[id]`. A new proposal overwrites the previous one.
   A signed inner entry of 32 zero bytes cancels an existing proposal.
2. `confirm_rotation_with_<arm>` requires a live ID and a pending entry.
   The replacement opens the pending commitment for the account, current
   epoch, ID, key and scheme policy at private counter zero. Its signature
   covers the stored ID-bound entry. The circuit applies the arm's weak-key
   and signature checks, installs the successor at private counter one
   and deletes the proposal. The ID, issuer links, live count and allocation
   cursor stay the same.

The two challenges have distinct operation tags and include the signing
domain, ID and live enrolment nonce described below. Each successful step,
including cancellation, consumes one nonce. The current credential keeps
all owner rights until confirmation. A pending entry authorises only
confirmation. Removal deletes the target's proposal. Recovery finalisation
clears the entire pending map, including proposals made during the veto window.
Both kinds of grant survive confirmation, even if someone issued them with
a stolen key. Apply the compromise procedure in §6.

**Addition** accepts the new inner entry on approval by an existing owner.
It does not prove possession of the added key. The authorising owner survives.
Test the added credential before relying on it as a backup.

The [schema 8 wallet](../../../contract/README.md#recovering-a-lost-device-id)
can recover a lost ID from a credential. It checks every live ID against a
bounded range of private counters and reports all matches. Each result
includes the highest matching counter in the range and whether a retained
grant names the ID as issuer. Individually revoked grants retain their
issuer links. Reissue can replace a link, and revoke-all and recovery clear
the index. Neither a bounded search nor the current index gives a complete
history. The proposed encoding in §2 uses the public nonce for each entry.

The [wallet](../../../contract/src/wallet/approval.ts) and contract put
`device_approval_domain(network_context, account, device_epoch, cursor, revision, view)`
in the existing owner challenge's address slot. The domain is the Compact
persistent hash of the 32-byte padded tag `passport:device:domain:v8`,
the 32-byte network context, the account address, two unsigned 32-bit
integers (epoch and cursor), then two unsigned 64-bit integers (revision and
view). The operation hash includes the caller's signing nonce. The existing
`bind_device_challenge` wraps the result for nonzero IDs before Jubjub
grinding, k1 envelope hashing or WebAuthn. ID 0 uses the operation hash
directly and includes the same schema 8 domain.

Schema 8 retains the following three schema 7 encodings, including their
`v7` tags. Only the inner approval domain was versioned to `v8`.
For each row compute Compact `persistentHash` over the tuple in order.
Each tag is ASCII right-padded with zeroes to 32 bytes, `id` is a
little-endian `Uint<16>`, and `inner` is exactly 32 bytes.

| Helper | Tuple | ID 0 |
|---|---|---|
| `bind_device_entry` | `("passport:device:entry:v7", id, inner)` | Return the inner entry unchanged |
| `bind_device_challenge` | `("passport:device:approval:v7", id, inner)` | Return the inner challenge unchanged |
| `device_removal_intent` | `("passport:device:remove:v7", id)` | Hash the tuple, including zero |

Activation and recovery install the directly derived entry at ID 0. The
identity mapping preserves that representation. Every other ID wraps
the entry and challenge, so enrolling the same credential twice still
produces distinct commitments and signatures. For target ID 0, removal
always signs the hashed intent. The [schema 8 known-answer vectors](schema-8-device-signing-vectors.json)
cover the viewing domain and all three helpers at IDs 0 and 4660.

| Operation | Cursor | Revision | View |
|---|---|---|---|
| Remove by ID, withdraw | 0 | 0 | 0 |
| Owner inbox append | 0 | 0 | Viewing revision |
| Propose, cancel or confirm rotation of caller's ID | 0 | 0 | 0 |
| Add device | Next device ID | 0 | 0 |
| Issue ordinary grant, including caller-bound | Grant generation | Prior issuance round | Viewing revision for read access, otherwise 0 |
| Issue authentication grant or revoke either kind | Grant generation | Prior issuance round | 0 |
| Revoke all | Grant generation | 0 | 0 |
| Rotate encryption key | 0 | 0 | Viewing revision |
| Publish recovery session | 0 | Recovery revision | Viewing revision |
| Cancel pending recovery | 0 | Recovery revision | 0 |

The prior issuance round is `issued_at` for the ID across both grant kinds,
including a revoked record. It is zero before issuance in the current epoch
and generation. Issuance and revision updates use the post-call round.
Recovery submission uses the same domain with only the viewing revision
set, and the recovery revision in its own nonce field. Bootstrap uses its
own fixed initial nonce. Grant use still binds the real account address,
the issuance round and the grant's own nonce.

The current contract keeps these fields but no longer reads `round`.
Issuance takes the next value of an account-wide issuance serial, and a
revision update adds one to that revision
([design](../../../contract/DEPOSIT-FRESHNESS.md#invariants-and-design-before-implementation)).

The [runtime tests](../../../contract/src/tests/device-ids.ts) and
[wallet test](../../../contract/src/tests/device-reconnection.ts) cover
concurrent removal. A stale proof or transaction may still need rebuilding.
The sections below propose a further change to a single counter, validated
credential descriptors and a flat signing format. The draft vectors cover
that proposed format. Use the schema 8 contract and
[cross-implementation tests](../../../contract/src/tests/crossimpl-offline.ts)
for this PR's signing bytes.

## Standards affected

The following changes apply together. The capitalised requirements govern this
proposal only. Unchanged requirements carry over from the linked texts at
[upstream `4aa830b`](https://github.com/midnightntwrk/midnight-improvement-proposals/tree/4aa830bf8105d6f0cfbaf70a95be265a55438989).

| Accepted text | Proposed amendment |
|---|---|
| [MIP-0012 §§3–4, 7–8](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0012-native-asset-custody.md) | Retype `round` as a `Counter` that no circuit reads. Distinguish signature freshness from ledger ordering. Preserve INV-7. |
| [MIP-0013 §§1, 3–10](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0013-account-authorisation.md) | Replace the device set and shared `auth_nonce` with enrolments. Revise AUTH-2, AUTH-3, AUTH-7, AUTH-8 and AUTH-9. |
| [MIP-0030 §§1–4](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0030-ecdsa-account-authorisation.md) | Use the same enrolment and nonce rules for k1 and r1. Replace the device signing preimages. Admit a k1 device under envelope 0 only. MIP-0030 §2 records both k1 digests for the enrolled envelope selector. Envelope 1 keeps its encoding and identifies read-only grantees. |
| [MIP-0033 §§3–4, 6–7, 9–10, 12–14](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0033-scoped-grants.md) | Separate issuer and holder, permit same-account key reuse, and distinguish successive issues of a grant. |
| [MIP-0022 §§2, 5–6, 8–10](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0022-account-recovery.md) | Give recovery its own revision. Bind cancellation to one pending attempt and preserve atomic retirement. |

**Upstream handling.** All five texts are Accepted at this revision.
Under [MIP-0001](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0001-mip-process.md) and their versioning clauses,
prepare successor text with `Replaces` for MIP-0012, MIP-0013 and MIP-0033,
an explicit revision of MIP-0030, and the companion recovery changes to
MIP-0022. Coordinate numbering with the editors before freezing signing
bytes. The existing standards and their test vectors remain the reference
for earlier deployments.

## 1. Which state an approval consumes

**MIP-0012 §4 and MIP-0013 AUTH-2.** A transferable approval MUST bind
the freshness value of the authority that signs it. The contract MUST
validate that value against the live pre-state and consume it atomically
with the authorised action. Any failed check leaves the entire state unchanged.

| Authority or action | Freshness signed | Effect on success |
|---|---|---|
| Owner acting through enrolment `i` | Device epoch, `i`, and `devices[i].nonce` | Advance that enrolment's nonce once. Apply the requested operation. |
| Grantee | Grant ID, `issued_at`, and that record's `nonce` | Advance only this grant's nonce and apply its permitted effects. |
| Recovery submission | Post-recovery epoch, recovery revision, and viewing-key revision | Mark the attempt pending and update the recovery revision. |
| First activation | The one-time boot commitment and the selected bootstrap mode's requirements | Consume the commitment. Install the first enrolment. |
| Recovery finalisation | The verified pending record and elapsed veto window | Retire the old epoch. Install its authorised successor. |

Every successful state-changing call also advances `round: Counter` by
exactly one, including each call within a composed transaction. This retains
INV-7. The advance MUST NOT read `round`, and no call reads it. Record
versions come from the issuance serial and the revision counters. A
signer MUST NOT sign the current account round as a general condition.
Unrelated activity would invalidate the approval again.

**MIP-0012 §§3 and 4.** The accepted text types `round` as `Uint<64>`
and names it the replay anchor and the freshness element of the gate.
Replace both statements:

- §3 declares `round: Counter`. It is a consistency post-condition for
  observers. It is not a replay anchor.
- The freshness element of §4 is contract state that the gated call
  reads and advances, and that no deposit or inbox append writes. The
  table above lists it for each authority. `round` is not a freshness
  element: an increment that does not read it pins nothing.

A read-and-write increment of `round` pins the transaction to the
value read, so any permissionless deposit invalidates every pending
authorised transaction. A `Counter` occupies the same 64-bit cell as a
`Uint<64>`, so the stored layout is unchanged. An implementation that
increments `round` by reading it must change every such circuit, which
changes their verifier keys.

All counters use checked arithmetic. A counter MUST NOT wrap, saturate,
or roll back within its lifetime. A new enrolment or grant issuance starts
its own nonce at zero. If a required increment cannot be represented, the
whole call MUST fail. The contract MUST check each signed freshness value
against the ledger.

## 2. Device state and transitions

**MIP-0013 §§1, 3, 4 and 6.** Replace the shared authorisation counter
and set of rolling entries with these public fields. Keep the other custody
and bootstrap fields.

```text
device_epoch       Uint<32>
next_device_id     Uint<32>
device_count       Uint<32>
devices            Map<Uint<16>, { entry: Bytes<32>, nonce: Uint<64> }>
pending_rotations  Map<Uint<16>, Bytes<32>>
```

An enrolment is identified by network, account, epoch, and ID. The nonce is
the next signing position for this enrolment. It also takes the place of
`use_counter` in the rolling entry. There is no second counter to reset when
a credential changes. An authenticator's own WebAuthn counter remains separate.

**Initialisation.** Deployment starts with empty maps and zero counters.
Both fixed-key activation and signed first-passkey activation install ID 0
at nonce 0, set `device_count = next_device_id = 1`, and consume the boot
commitment once. Preserve the checks and two approvals of §3.2. Its former
`auth_nonce` input to the activation intent is the literal `Uint<64>(0)`,
as required at birth. No mutable account nonce is needed. Activation cannot
restart an epoch or alter a pending recovery.

**Owner gate.** For every device operation, including grant management,
the contract MUST read the live caller by ID and verify the signature in
§3 against the current entry. Only `confirm_rotation` verifies against
the pending credential instead. Both checks MUST use the account's
current epoch and the live record's pre-increment nonce. Success stores the
successor entry at nonce `n + 1` and executes the following changes atomically.

| Operation | Required result |
|---|---|
| Ordinary owner action | Retain the caller's credential. Other enrolments keep their entries and nonces. |
| `add_device` | The signed new ID MUST equal `next_device_id` and fit in 16 bits. Insert the approved credential at nonce 0. Increment the allocation cursor and live count. |
| `propose_rotation` | Retain the current credential. Store or overwrite the replacement digest `C_new` at the caller's ID. A signed zero digest MUST delete an existing proposal and MUST fail if absent. |
| `confirm_rotation` | Require a pending proposal for the caller's ID. Validate the replacement and verify its signature. Install it at the same ID and nonce `n + 1` and delete the proposal. Preserve the count, cursor and issuer links. |
| `remove_device` | Require a live target distinct from the caller and a live count greater than one. Delete the target record and any proposal for it, decrement the count, and apply §4. The target never signs. |

On addition and confirmation the circuit MUST derive the installed entry
from the approved credential, assigned ID, live epoch and required nonce.
This amendment to MIP-0013 §4 requires validation of the scheme, key and
policy. Reject small-order Jubjub keys and the point at infinity on either
ECDSA curve. Addition requires no proof of possession from the added
credential. It leaves the authorising enrolment in place.

The current credential MUST retain its ordinary authority until confirmation.
The pending value is the 32-byte credential digest from §3, independent of
the moving nonce. The proposing client only needs this digest. A proposal
at nonce 17 advances the current credential to 18. Immediate confirmation
uses nonce 18 and installs the replacement at 19. An intervening action by
that ID advances its nonce again, so the replacement must obtain a fresh
challenge. Failure to confirm leaves the current credential usable.
The replacement may use any supported scheme, including one different
from the proposing credential's scheme.

The count MUST equal the size of the live map. IDs 0 through 65,535 are
usable once per epoch. At cursor 65,536 only further additions fail for
that reason. Removal never frees an ID. An enrolment of the same public
key receives a fresh ID. This makes it safe to sign removal of the
**enrolment** without binding its moving entry, key, or counter. Recovery
is the only operation that restarts allocation.

**Conformance changes.** AUTH-3 binds both caller and exact operation.
AUTH-5 retains last-device protection. AUTH-6 and AUTH-11 retain recovery
and bootstrap retirement. AUTH-7 preserves independent key generation and
prohibits derivation of one device key from another. Replace the ban on
re-enrolment in §6 and S11. A user MAY deliberately register a credential
more than once in one account. Each registration has its own authority.
Clients MUST track the roster by epoch and ID. Two registrations of one
key do not provide independent backup keys. AUTH-8 extends independence
to other enrolments' unrelated calls. AUTH-10 still covers every consumed
witness value.

**Replace AUTH-9 for this profile.** The entry rolls on every approved use,
but the public ID and nonce reveal which enrolment acted and link it across
credential changes. Issuer links also identify grants created by that ID.
Clients MUST disclose this trade-off. This profile makes no claim to the
single-use handle privacy of MIP-0013 §9. Equal keys at distinct IDs yield
distinct entries. Possession of a reused key can still authorise every
live registration of that key.

## 3. Device signing bytes

**MIP-0013 §§4–7 and MIP-0030 §§1–3.** Let `H` be SHA-256 over the
concatenated bytes shown below. `u8`, `u16`, `u32`, `u64` and `u128` encode
unsigned integers little-endian at exactly the stated bit width. A point is
its canonical affine `x || y`, each coordinate 32 bytes little-endian.
An address or hash is its raw 32 bytes. Reject out-of-range inputs, unknown
selectors, non-canonical encodings, and extra bytes.

Use the exact ASCII strings below as the first hash input without padding
or length prefixes, following [MIP-0021](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0021-domain-separation.md).
`mip-xxxx` is the draft namespace. Assignment of final MIP numbers requires
regenerating all affected vectors before interoperability testing.

```text
D_CRED  = "mip-xxxx:device:credential[v1]"
D_ENTRY = "mip-xxxx:device:entry[v1]"
D_JJ    = "mip-xxxx:device:jj[v1]"
D_K1    = "mip-xxxx:device:k1[v1]"
D_R1    = "mip-xxxx:device:r1[v1]"
D_REC   = "mip-xxxx:recovery:submit[v1]"
```

Let `N` be the sealed, nonzero 32-byte `network_context` derived under
MIP-0013 §3.2 using `D_NET`, for both boot modes. The separate
`bootstrap_network` stays zero for fixed-key activation and MUST equal
`N` for signed activation. Clients verify `N` against the selected chain.
`A` is the deployed account address from `kernel.self()`.
The credential encoding is one of the following.

| Scheme | Descriptor |
|---|---|
| Jubjub | `u8(0) \|\| pk` |
| k1 (secp256k1) | `u8(1) \|\| pk \|\| u8(envelope)` with envelope 0. Envelope 1 has a defined encoding and MUST be refused for a device |
| r1 (P-256) | `u8(2) \|\| pk \|\| rpIdHash \|\| origin` with a 32-byte RP hash and exactly 21 origin bytes in the bounded profile |

```text
C     = H(D_CRED || N || A || descriptor)
U     = N || A || u32(device_epoch) || u16(caller_id) || u64(n)
entry = H(D_ENTRY || U || C)

Jubjub  h = H(D_JJ || U || C || R || u8(op) || payload || u64(grind_nonce))
k1      h = H(D_K1 || U || C || u8(op) || payload)
r1      h = H(D_R1 || U || C || u8(op) || payload)
```

To install or roll an entry, use the destination ID, nonce, and credential
in the entry recipe. For every approval, use the caller's current `U`,
including at ID 0. The circuit recomputes `C` from the validated key and
policy used to verify the signature. For confirmation, require
`C == pending_rotations[caller_id]`. For all other owner approvals,
require the entry computed from `U` and `C` to match the live entry.
Keys, descriptors, and signatures remain private proof inputs. The
signature binds the credential through `C`. The public entry can still
be tested against a known candidate.

For Jubjub, `R` is the signature commitment. Grind the final `h` and
verify the Schnorr equation under MIP-0013 §5. Threshold devices use the
same challenge under §7. For k1, the verification digest is `H(h)` for
envelope 0 and `H(ASCII("midnight_signed_message:32:") || h)` for
envelope 1. Envelope 1 is for read-only grantees. A device approval under
it MUST be refused before the signature is considered. This narrows
MIP-0030 §2, which records both digests for the enrolled envelope selector.
Where an added or proposed entry is opaque to the circuit, the refusal
applies when the device approves and at activation, and an entry stored
under another envelope never approves.
For r1 use the unpadded base64url of `h` as the WebAuthn
challenge. Preserve MIP-0030's key, scalar, flags, RP, origin, and exact
client-data checks. ECDSA challenges have no `R` or grinding field.

### Operation payloads

The codes are decimal. The bytes in each row follow the operation code
in order. A digest substitutes for fields only when the contract recomputes
it from the values actually consumed. For a rotation proposal this check
takes place at confirmation. The listed optional operations apply
only when installed. Future operations need distinct codes and complete
payload definitions.

| Code | Operation | Payload in order |
|---:|---|---|
| 1 | `withdraw_unshielded` | color, u128(amount), user address |
| 2 | `withdraw_unshielded_to_contract` | color, u128(amount), contract address |
| 3 | `withdraw_shielded` | recipient coin public key, color, u128(amount), qualified coin |
| 4 | `withdraw_shielded_to_contract` | contract address, color, u128(amount), qualified coin |
| 5 | Owner-authorised `append_inbox` | u64(view_revision), 192-byte entry |
| 6 | `rotate_enc_key` | u64(view_revision), new 32-byte encryption key |
| 7 | `add_device` | u16(expected new ID), new credential digest |
| 8 | `propose_rotation` | replacement credential digest or 32 zero bytes to cancel |
| 9 | `remove_device` | u16(target ID) |
| 10 | `issue_grant` | issuance fields below, MIP-0033 §4.5 scope digest, read binding |
| 11 | `issue_grant_v3` | issuance fields, contract-payment scope digest, read binding |
| 12 | `issue_auth_grant` | issuance fields, authentication scope digest |
| 13 | `revoke_grant` | u32(grant_generation), grant ID, u8(kind), u64(issued_at) |
| 14 | `revoke_all_grants` | u32(grant_generation) |
| 15 | `publish_recovery_session` | u64(recovery_revision), u64(view_revision), session fields below |
| 16 | `recover_cancel` | u64(recovery_revision) |
| 17 | `confirm_rotation` | empty, the replacement signs its own `C` in the header |

- Color, each public key for receiving coins, grant ID, and each digest
  are 32 bytes. The qualified coin is the actual `held_coin` witness
  result in order, with 32-byte nonce, color, u128(value), and u64(mt_index).
  Owner append binds the viewing revision under which the entry was
  prepared. After a viewing-key rotation clients must refresh the payload
  for the new key before signing again. The contract cannot authenticate
  the ciphertext. Permissionless deposits are unchanged.
- Issuance fields are `u32(grant_generation) || grant_id || u64(prior)`
  from §4. The read binding is `u64(view_revision)` for a read scope
  and `u64(0)` otherwise. Codes 2 and 11 use the
  [contract-payment extension](unshielded-contract-withdrawal-amendment.md).
  Code 12 uses the [authentication scope](mip-0033-grant-key-authentication-amendment.md#permission-and-policy).
  The owner challenges above replace the corresponding device challenges
  in those extensions.
- The Passport session fields are the new recovery point, 32-byte session
  identifier, four canonical 32-byte little-endian public field elements
  in order, u8(active length), and 64-byte wrap. Inactive elements MUST be
  zero. A different vector bound or layout requires a new profile.

**Concurrency.** The signed target for removal excludes all mutable
attributes of the target enrolment. A grant revocation excludes the
grant's changing spend counter. Both approvals survive an unrelated
owner action. A different action by the **same signer ID** consumes its
nonce and invalidates its other outstanding approvals at that position.
The first valid execution wins. Same-key registrations with equal nonces
cannot substitute for one another because `U` binds the ID.

## 4. Grants, reissue, and removal

**MIP-0033 §§3–4, 6–7 and 12–13.** Apply these rules to both ordinary
(kind 0) and authentication (kind 1) grants. They share one ID namespace.
All grant management requires a live owner approval from §3. A grant
MUST NOT issue or revoke grants, enrol or rotate devices, or manage
recovery. The permitted grantee operations and their signature domains
remain distinct from owner operations.

1. **Issue.** Look up the ID across both maps. Within the current device
   epoch and grant generation, `prior` is the last `issued_at` for that ID,
   including a tombstone or a record whose issuer has been removed. Use
   zero only if there has been no such issuance. Compare this value and
   the generation to the signed values. An active record in the current
   epoch and generation with a live issuer occupies the ID, even when
   expired. Refuse an occupied ID. Check the scope, retire any previous
   record of either kind, and atomically write one new record with the
   caller's ID as issuer, the current epoch and generation, `issued_at`
   set to the next issuance serial, and `nonce = 0`. A batch uses a
   separate call and serial value for each issue.
2. **Use.** In addition to the existing signature, scope, caller, expiry,
   and accounting checks, require a current epoch and generation, an
   active record, and a live issuer ID in that epoch. Advance the grant's
   own nonce once. A grant call never advances any enrolment nonce. Keep
   `issued_at` in the signed challenge. Two devices can both issue at
   nonce 42, so a device nonce alone cannot identify an issuance.
3. **Revoke one.** Verify the signed ID, kind, generation, and
   `issued_at` against the occupying record. Expired records can be
   revoked. Mark the record inactive and retain the issuance number.
   A signature for an old issuance MUST fail against a replacement,
   including when the ID changes kind. Using a grant before a revocation
   executes does not change the approved target.
4. **Revoke all.** Require the signed current generation, then increment
   it. This approval covers all grants in that generation, including any
   issued while the approval was pending. Earlier issuance approvals
   MUST fail after the generation changes. Maps and issuer links may be
   cleared. Within a generation and epoch, pruning MUST preserve `prior`
   even if the implementation stores it separately.
5. **Remove an issuer.** Deleting the enrolment invalidates every grant
   it issued, regardless of its credential at issuance. No grant scan or
   generation bump is required. Rotation preserves the issuer link.
   Re-enrolment under a different ID cannot revive it. Never overwrite
   the shared issuer link while retaining a usable record of the other kind.

**Replace GR-2 and the refusals in §§3.2, 3.3 and 12.** Authorisers MAY
accept a grant key also registered as a device in the same account.
Keep key validation, per-origin and cross-account separation, wallet-provider
restrictions, and authoriser-host restrictions. Wallets MUST explain that
a holder of the same secret may exercise *both* authorities, each through
its own signing path. Giving a dApp an enrolled signing secret would give
it owner authority. No issuance ceremony transfers that secret. A
grant-only signing surface MUST NOT expose arbitrary owner signing.

**Update §§7.3, 9–10, 12, GR-5, GR-6, GR-8, GR-10, GR-12 and GR-15.**
Apply the revised AUTH-9 in §2. The issuer ID and its membership are
public. All readers, including grant discovery, silent reconnect, and
sign-in verifiers, MUST check issuer
liveness as well as the existing predicates. A raw `active` flag alone
is insufficient. Off-chain sign-in continues to bind `issued_at`. A
grant from A to B's key survives B's removal and can be revoked by ID.
This profile selects issuer-based invalidation in place of the alternative
[holder-based removal proposal](mip-0033-grant-key-authentication-amendment.md#selective-device-removal).

Routine removal affects one enrolment. Preserve §7.3's separate client
requirement for suspected compromise to revoke all grants in the same
transaction or immediately afterwards. Review other enrolments separately.
Treat an issuer's removal as revocation of its read grants under §8.
Rotate the viewing key, re-encrypt live holdings, and re-seal to the
remaining readers or mark them for reconnection. Removal alone cannot
erase previously supplied viewing material or end application sessions.

## 5. Recovery, viewing keys, and cancellation

**MIP-0022 §§2, 5, 6 and 8–10, MIP-0013 §8.** Add two public
`Uint<64>` values, both initially zero. `view_revision` counts
encryption-key rotations. `recovery_revision` counts successful session
publications, submissions, cancellations and finalisations. Each such
transition adds one to its revision, with checked arithmetic. Compare
signed revisions with the corresponding live fields. Operations outside
those lists leave the revisions alone. The revisions can stay
unchanged while `round` advances many times.

| Transition | Checks and effects in addition to the existing base rules |
|---|---|
| Rotate viewing key | Verify code 6 and the prior viewing revision. Store the new key and increment `view_revision`. |
| Publish session | Require no pending recovery. Verify code 15 and both revisions. Retain the artefact validation rules. Increment `recovery_revision`. |
| Submit recovery | Require no pending recovery and `block_time <= now_upper <= block_time + lead`, where `lead` is a profile-defined number of seconds (3600 in Passport). Require `recovery_revision < 2^64 - 2` before the increment, so the pending attempt can still be cancelled or finalised. Verify the two signatures below, record the authorised successor and deadline, and increment `recovery_revision`. No device approval is required. |
| Cancel | Require a pending attempt. Any active enrolment can use code 16 with that attempt's revision. Clear the pending record immediately and increment `recovery_revision`. Leave the epoch unchanged. |
| Finalise | Require the pending record and elapsed veto window. Apply the complete reset below and increment `recovery_revision`. |

For §6 step 4 replace the submission challenge with the following bytes.
`P` is the current recovery point, `Q` the successor device point and
`P'` the new recovery point. `R_P` and `R_Q` are the two signature
commitments. All five points use the Jubjub encoding of §3.

```text
h = H(D_REC || N || A || P || R_P || Q || R_Q || P' ||
      u32(device_epoch + 1) || u64(recovery_revision) ||
      u64(view_revision) || u64(now_upper) || u64(grind_nonce))
```

Require both signatures on the same ground challenge and retain the
existing key checks, proof of successor possession, time bound, and veto
window. A cancellation advances the recovery revision by one, so the
cancelled submission and any submission signed over the pending-time
revision cannot land, even with the same recovery key and epoch. A
cancellation for attempt X cannot veto a later attempt Y. Checking the
revision never requires inspecting or validating the pending payload to
cancel it.

**Ordinary activity does not cancel recovery.** A co-signed submission remains
usable through `now_upper` inclusive after spending, grant management, device
enrolment, removal or credential rotation. Submission also requires
`now_upper <= block_time + lead`, so the deadline can run ahead by at most
the profile's lead and cannot defer finalisation further. Each profile fixes
its lead. Passport uses 3600 seconds, which the contract exports as
`RECOVERY_SUBMIT_LEAD_SECONDS()`. In Passport the upper bound holds
only for deployments whose `recover_submit` verifier matches account bundle
`sha256:1078d802f9ce30a1b8300efff009854eda1d3e20cc09e508fea487f4ae51051d`.
Schema 9 and earlier schema 10 deployments do not enforce it. An enrolled
device can still
invalidate an unsubmitted approval by publishing a new session or rotating
the viewing key, even repeatedly. Check the backup again after a viewing-key
change.

Once submission succeeds, ordinary activity and viewing-key changes leave
the pending attempt and its deadline intact. To veto it, a live device must
explicitly cancel that attempt. Clients should monitor pending recovery and
confirm cancellation before `now_upper + veto_window`. At that time anyone
may finalise. If both operations compete, the first to execute wins.
A revision check does not prove that a wrap decrypts to the current viewing
key. Wallets must still check backup continuity under REC-7 and REC-10.

The [schema 8 localnet run](../../../contract/evidence/device-recovery/README.md)
exercised submission after device activity, veto and fresh recovery.

**Atomic finalisation.** Increment the device epoch, clear every prior
enrolment, pending rotation and issuer link, and install only the authorised successor at
ID 0 and nonce 0. Set the live count and next ID to one. Consume any dormant
boot authority, rotate the recovery commitment, clear the published vector
and pending record, and preserve custody and viewing state. Prior grants
fail the epoch check. Include all devices and grants added during the veto
window. Old approvals cannot target the new ID 0 even if it uses the
previous public key. Preserve the guardian protocol, authenticated wrap
format, and REC-11 delegation boundary.

## 6. Compatibility and client behaviour

Reserve a distinct deployment profile, provisionally Passport
`spec_version = 8`. Earlier schemes use their original encoding, including
their shared nonce where applicable. A wallet MUST verify the selected
network, account, profile, and trusted verifier roster before asking for
approval. Reject unknown profiles and mixed old and new device verifiers.
No verifier may try the old preimage as a fallback. Keep historical
vectors, measurement receipts, and deployment keys separate.

Use a fresh deployment. The new entry commitments, public counters,
issuer rules, and recovery challenge cannot be installed by replacing an
individual verifier. Migration requires deliberate enrolment, new grants
and recovery setup, and a custody transfer where appropriate. Clients
MUST NOT reinterpret outstanding signatures or infer an enrolment nonce
from a schema 7 credential counter.

**Dedicated k1 keys.** The party that chooses a k1 device key is responsible
for keeping it dedicated to the account. Any interface that signs a
caller-supplied digest with that key, or hashes and signs caller-chosen bytes
without a prefix, can produce an owner approval. A raw-digest signing API on an
HSM or on a signer shared with other applications is one. The contract cannot
detect it.

**Consent.** Resolve the caller and target from one verified snapshot.
Before signing removal, the wallet MUST show a live enrolment and its ID.
Show which grants it issued and warn that registrations or grants held
under the same key may remain. Never infer a removal target from a matching
public key or hardware label alone. For a single grant revocation show
the grant and issuance being retired.

**Lost enrolment ID.** Save the network, account, epoch and signed
`next_device_id` before submitting an addition. Treat the saved value as
provisional until settlement. If an ID is lost, check the credential against
all live enrolments using each record's nonce. Show every match and its
known issuer links. Never choose among duplicates on the user's behalf.

**Rotation.** Display the account, ID and replacement credential to the
user. Check the pending value against the replacement before prompting for
confirmation. Keep the current credential available until confirmation
settles. If the replacement is unavailable, cancel or overwrite the proposal
with the current credential. Verify a new enrolment can sign before treating
it as a backup.

**Suspected compromise.** Before proposing or confirming a rotation, warn
that it preserves spending and authentication grants, including any issued
with the stolen key. Use a trusted owner to remove the compromised enrolment
and re-add the device with a fresh key. To stop existing grants immediately,
the trusted owner can call `revoke_all_grants` first. This invalidates both
kinds of grant across **all** issuers. Enrolled devices can still issue new
grants. Secure every exposed enrolment and apply §4's account-wide revocation
requirement even if an earlier revocation took place. Use recovery if the
owner has no trusted enrolment left and recovery is available.

**Retries.** Save the signed intent with its network, account, epoch,
caller ID, nonce, and operation-specific versions. On a stale transaction,
first determine whether it settled. If it did not, refresh the ledger
and rebuild with the original signature only if the complete signed
preimage still matches, the signer remains live, and the action is
permitted. Do not silently retarget a new epoch, grant issuance, or
recovery attempt. Changed signed inputs require fresh approval.

**Limits.** Removing the shared nonce also removes the ability to
invalidate another device's outstanding approval by making an unrelated
call. Previously signed approvals can remain usable until their own
nonce or bound conditions change. An owner can invalidate an enrolment's
pending approvals by retiring that enrolment. A live owner can still act
first, including removing another owner. A valid signature does not
guarantee inclusion. A transaction is rebuilt and proven again when a
cell it reads changes before it lands. This proposal guarantees
independence of approvals, so the rebuild reuses the signature. It
limits which cells a third party can use to force a rebuild. It does
not bound the number of rebuilds or the transaction order.

A deposit writes two cells that gated calls read. A color's unshielded
balance forces a rebuild of a same-color withdrawal or payment on
either account. `inbox_count` forces a rebuild of an inbox writer: a
gated append, a grant shielded spend that returns change, and the
receiving leg of a shielded payment to the account
([residual contention](../../../contract/DEPOSIT-FRESHNESS.md#scope-and-residual-contention)).
No circuit of the account contract reads `round`, which a static scan
of its query programs in `test:deposit-freshness` asserts. Offline
replays in `test:deposit-freshness` and `test:deposit-concurrency`
show owner and grant withdrawals of another color, authentication
grant issue and use, recovery session publication, submission,
cancellation and finalisation, and viewing-key rotation settling after
deposits. On a local node, an owner withdrawal, a grant withdrawal
and a recovery cancellation settled after an other-color credit, and a
cancellation settled after a shielded deposit. A same-color credit
failed an owner withdrawal on its stale balance read
([node evidence](../../../contract/DEPOSIT-FRESHNESS.md#transcript-and-node-evidence)).

A deposit that changes the size of the balance map or the inbox can
also move a pending call's storage cost outside the gas it declared.
On the same node, a cancellation prepared on an account holding no
unshielded balance was recorded as `FailFallible` after the account's
first unshielded credit, and was charged. A local replay of the same
proof ran out of gas budget. Rebuilt under the same approval, the
cancellation settled. Under its initial ledger parameters, the
installed ledger builder declares 1.2× the measured read and compute
time, truncated. It declares the bytes
written plus a fifth of any net growth (written minus deleted, rounded
up), and 95% of the bytes deleted (rounded down), as in `gas_heuristic`
in `ledger/src/construct.rs` at tag `ledger-9.1.0.2`. The declared
deletion is a credit, and a credit above what the call actually
deletes is rejected. So a deposit can force a rebuild by lowering what
a pending call deletes as well as by raising what it writes. A call
that deletes at least as much as it writes gets no margin on written
bytes. `test:deposit-gas` asserts this of the recovery cancel and the
owner withdrawal it replays. The cancel's recorded `FailFallible` on
the node places it in the fallible segment. A wallet cannot tell a gas
failure from a read conflict there. A recorded failure carries a failed
status with no reason attached. Midnight JS passes a node refusal on as
a plain error whose only signal is its message text.

This proposal does not bound these rebuilds. The Passport reference
wallet rebuilds a recovery cancel with the same approval after an
attempt the node recorded with a failed status, by default up to
eight times, while the device's epoch, nonce and entry and the
recovery revision are unchanged at the failed receipt's block. If one
of them moved, or that block cannot be read, it stops
without resubmitting and reports which. After that, `pending_recovery`
true means a recovery is pending now and needs a new cancel from an
enrolled device. It rethrows a refused or dropped submission, a
timeout or a connection error unchanged. Each attempt runs inside the
wallet's DUST retry, so one attempt can be built and submitted more
than once. Other calls make one attempt, apart from that DUST retry.
The rebuild loop has run only offline.

In offline replay under the builder's initial parameters, the most
rebuilds of one pending call in any campaign was six on accounts whose
stored 32-byte cells do not end in a zero byte. On a fresh account a
cell that ends in one zero byte lowers the bytes a pending call writes
or deletes by 4, and a campaign that forces one saw seven. In the long
campaign of 4,000 shielded deposits followed by 4,000 of new colors,
the sixth rebuild came at deposit 4,007 of 8,000, and nothing shows it
was the last possible, so no ceiling is shown. At every rebuild the
stale call's declared time fit, and no rebuild was caused by read or
compute time.
The campaigns and their counts are listed in the
[reference implementation's README](../../../contract/README.md#gas-campaigns-offline).

The default of eight caps what a caller pays for. A recorded failure
is charged, so up to nine attempts can each cost a fee. It does
not bound what a depositor can force. At the cap the wallet throws
`CallRebuildExhausted` with the approval unconsumed. A new call reads
the ledger and asks the device to sign again, and the caller can raise
the cap with `maxRebuilds`.

## 7. Conformance and evidence

The [draft vectors](per-device-authorisation-vectors.json) use public
fixtures and literal `mip-xxxx` domains. Run the following from the
Passport root with Node.js 22.

```sh
node docs/mps-mip/mips/per-device-authorisation-vectors.mjs
```

To reproduce the 2026/12/17 comparison, compile the
[Compact harness](per-device-authorisation-hashcheck.compact) in a temporary
directory with its matching runtime.

```sh
compact update
out=$(mktemp -d)
npm install --prefix "$out" --no-save --ignore-scripts --no-audit --no-fund @midnight-ntwrk/compact-runtime@0.22.0
compact compile +0.37.0 --skip-zk docs/mps-mip/mips/per-device-authorisation-hashcheck.compact "$out/hashes"
node docs/mps-mip/mips/per-device-authorisation-vectors.mjs "$out/hashes/contract/index.js"
```

All 19 hashes matched with Node.js 22.22.2, Compact 0.37.0 (`60d8bf030`),
language 0.29.0 and runtime 0.22.0 on macOS arm64. The bundled ZKIR was
3.2.0. The run used `--skip-zk`. For each of four profiles it compared
the credential, entry and removal challenge. The remaining cases covered
rotation proposal, cancellation and confirmation, both grant revocations,
recovery cancellation and recovery submission.

The [checker](per-device-authorisation-vectors.mjs) tests byte encodings
and challenge equality. It does not implement a ledger or establish
signature verification, proof generation, or node admission. The `k1_1`
removal vector pins the envelope-1 encoding and is marked
`device_approval: refuse`. The following
are acceptance cases for a future implementation. In every rejection case
compare the entire state before and after the call, including `round`.

| Case | Required observation |
|---|---|
| A removes B | Use the opening example. Execute the original signed removal after repeated rotations and a withdrawal by B. Reject all later owner actions under B. In the reverse order B's rotation fails. |
| Identical credentials | Give A and B the same key and nonce. Substituting either the caller ID or target ID fails. A surviving ID remains usable. Exercise ID 0 as caller and target. |
| Same signer | Prepare two distinct actions at nonce 42. Either may execute first. The second fails, as does replay of the first. Rotate to a new credential and back. No older approval revives. |
| Lifecycle | Exercise fixed and signed activation, cross-scheme rotation, last-device and self-removal checks, two additions competing for one ID, re-enrolment, and ID exhaustion. A changed allocation requires a new signature. |
| Rotation | Propose from the sole owner and try wrong, weak and unavailable replacements. Retain the old owner's authority. Reject ordinary use by the candidate. Exercise overwrite, cancellation, every arm pair and confirmation replay. Reject stale confirmations after removal or recovery. |
| Grant associations | A issues C to B's key. B issues ordinary and authentication grants before and after rotation. Remove B. C works until explicitly revoked. B's grants fail on-chain and in sign-in checks. C cannot issue grants. |
| Account-wide revocation | Have A and B each issue both grant kinds. A revokes all grants. All four fail. B can issue a fresh grant while enrolled. |
| Pending revocation | A signs revocation of a grant issued by B. Rotate B, use the grant, and execute A's original approval. Exercise both grant kinds. |
| Same grant ID | Have a different owner revoke and reissue while A's revocation is pending. Use equal owner nonces. Test reissue with and without a change of kind. Reject old uses, sign-ins, revocations, and stale issuance approvals. Check revoke-all with pending issues. |
| Recovery | Sign X, spend, add, rotate and remove a device, then submit X unchanged. Cancel X and submit Y. Reject replay of X and the cancellation of X against Y. Test two signers preparing cancellations, session replacement, competing viewing-key changes, and deposits during the veto window. |
| Owner inbox | Sign an append, rotate another device's credential and accept it. Rotate the account viewing key and reject an earlier append without changing state. Accept a freshly sealed and signed entry. |
| Epoch reset | Recover before activation and after adding devices and grants during the window. Reuse the same key and numeric IDs. Reject all prior approvals and grant uses. |
| Signing profiles | Independently reproduce all payloads with Jubjub, k1 envelope 0, and each supported r1 JSON profile. Reject a valid k1 envelope-1 device signature. Vary network, account, epoch, policy, operation, witness, and version individually. Reject legacy signatures in the new profile and vice versa. |
| Boundaries and settlement | Exercise maxima for every counter, rollback, composed calls, and stale transactions on a node. Demonstrate a successful rebuilt removal with the original approval. Record artefact hashes, exact compiler, runtime, bundled ZKIR, verifier sizes, and node receipts. |

Before deployment, validate the generated artefacts against the official
SDK, run the reference suite, and review the disclosure and signing
changes. The [schema 7 regression run](https://github.com/midnightntwrk/passport/actions/runs/50068643927/job/154358173492)
documents the earlier behaviour only.
