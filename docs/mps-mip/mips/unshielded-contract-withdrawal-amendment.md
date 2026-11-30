# Proposed amendment to MIP-0012, MIP-0013, MIP-0030, and MIP-0033 for unshielded contract payments

**Status.** Local draft for review in Passport #223. The proposed operation lets a device or an
explicitly authorised grantee pay a contract selected at signing time. The receiving account
claims and credits the payment in the same transaction. Implementation and two-account
settlement evidence belong to #224. Reconciliation and upstream submission belong to #225.
[Parent #222](https://github.com/midnightntwrk/passport/issues/222) ·
[Draft #223](https://github.com/midnightntwrk/passport/issues/223) ·
[Implementation #224](https://github.com/midnightntwrk/passport/issues/224) ·
[Upstream #225](https://github.com/midnightntwrk/passport/issues/225)

**Canonical base.** All four documents below are pinned to upstream revision
`6c5d9f0a5a48067ae7c4fc88189b71c43e77e286`. MUST and SHOULD describe the proposed extension.

| Canonical text | Proposed change |
|---|---|
| [MIP-0012 §5](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0012-native-asset-custody.md#5-unshielded-custody) | Replace the final user-only restriction with the optional contract-recipient operation in §1 below. |
| [MIP-0013 §§4–5](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0013-account-authorisation.md#4-seam-instantiation) | Add a device gate and its operation-specific signing bytes (§2). |
| [MIP-0030 §§2–3](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0030-ecdsa-account-authorisation.md#2-reference-signing-bytes) | Apply the K256 and P256 profiles to the new operation (§2). |
| [MIP-0033 §§4–6, 9, 11, 14](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0033-scoped-grants.md) | Add an explicit permission, scope encoding, grant twin, and feature string (§3). |

The Passport baseline in #222 is `110cdc9620641f7080156ae668a21ab41dec8bca`. It supplies the
user-address withdrawal ABIs, permissionless deposit, and schema-4 account that this draft
extends.
[Custody and grant circuits](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/contract/contracts/account.compact) ·
[P256 circuits](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/contract/contracts/account-p256.compact) ·
[Local amendment precedent](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/docs/mps-mip/mips/mip-0013-temporary-jubjub-bootstrap-amendment.md)

## 1. Custody and settlement (MIP-0012)

Add these payer entry points for each supported arm (Jubjub, K256, and P256). Each takes its
authorising arguments in exactly the types and order of the corresponding user-address entry
point in the pinned Passport baseline. The receiving account exposes the existing deposit ABI.

```text
withdraw_unshielded_to_contract_with_<arm>(
    color: Bytes<32>, amount: Uint<128>, recipient: ContractAddress, ...device_auth): []
withdraw_unshielded_to_contract_with_grant_<arm>(
    color: Bytes<32>, amount: Uint<128>, recipient: ContractAddress, ...grant_auth): []
deposit_unshielded(color: Bytes<32>, amount: Uint<128>): []
```

1. The payer chooses a receiving account on the selected network for each payment. The wallet
   resolves its contract address, checks support for the deposit ABI, and presents the payer,
   recipient, unshielded color, and amount for approval. NIGHT uses 32 zero bytes. Any other
   unshielded color follows the same path. The payer circuit MUST require a positive amount and
   a recipient distinct from itself in this inter-account profile.
2. The payer circuit MUST verify §2 or §3 against the actual call. It MUST find the color in its
   mirror, require at least `amount`, debit exactly that amount, and send the same value with
   `sendUnshielded(color, amount, left<ContractAddress, UserAddress>(recipient))`. A successful
   release advances the payer's `round` once through its authorisation gate.
3. At that exact address, `deposit_unshielded(color, amount)` MUST call `receiveUnshielded` with
   those values, credit its mirror once (initial value zero for an absent color), and increment
   its own `round` once. Arithmetic MUST reject overflow. Receipt is permissionless, including
   into an account without an active device. It consumes no payee signature, device entry,
   grant, or authorisation nonce. After settlement the payee may spend its credited balance
   under its own authority.
4. The wallet MUST compose the authorised withdrawal and the signed recipient's
   `deposit_unshielded(color, amount)` in one atomic execution unit. The ledger balances the
   contract-addressed output against a matching receive at that address for that color and
   amount. Any circuit at that address can emit the receive. The raw-address withdrawal ABI
   therefore gives the payer no on-chain guarantee about which entry point runs or whether a
   different entry point credits the payee's mirror. The wallet MUST check the deposit entry
   point and its arguments when composing the payment. In this two-call transaction, an
   unmatched output, failed receive, balance error, or failed authorisation MUST roll back
   both calls, including their mirrors, rounds, and authorisation state.

The payer, recipient, color, and amount are public transfer data. The mirror is still a lower
bound on actual contract holdings. Unmirrored funds cannot cover a mirror shortfall. The
existing user-address route keeps its ABI, user-address send, domain, and settlement rules.
Shielded coin selection, inbox entries, and viewing keys play no role in this operation.

**Evidence boundary.** P6 settled 100 mint-funded test tokens on node 2.1.0. The payer went from
1,000 to 900 and the Till received 100. Its constructor fixed both the Till handle and
destination address. It used an aggregate mirror and `take_unshielded`. Step 2 must demonstrate
per-payment recipient selection, reference account authorisation, and `deposit_unshielded` on the
reference stack.
[P6 payer](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/experiments/cross-contract-calls/contracts/payer.compact) ·
[P6 transaction and balance attestations](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/experiments/cross-contract-calls/evidence/p6-unshielded-value.json)

## 2. What the signer authorises (MIP-0013 and MIP-0030)

Let `H` be SHA-256, `||` raw concatenation, and `pad(w,t)` the exact ASCII tag followed by NUL
bytes to width `w`. Reject overlength tags. For payment operations, `D = H(pad(64, tag))`. The
shortened grant mnemonic below is literal. Never construct the tag by truncating an export name.

| Arm | Device tag | Bytes | Grant tag | Bytes |
|---|---|---:|---|---:|
| Jubjub | `midnight:account:auth:v1:withdraw_unshielded_to_contract` | 56 | `midnight:account:grant:auth:v1:withdraw_unshielded_ct` | 53 |
| K256 | `midnight:account:auth:k1:v1:withdraw_unshielded_to_contract` | 59 | `midnight:account:grant:auth:k1:v1:withdraw_unshielded_ct` | 56 |
| P256 | `midnight:account:auth:r1:v1:withdraw_unshielded_to_contract` | 59 | `midnight:account:grant:auth:r1:v1:withdraw_unshielded_ct` | 56 |

`A` is the payer's `kernel.self().bytes`. `P` is the signing public key. `R` is the Jubjub
Schnorr commitment. Encode each point as canonical `x_LE32 || y_LE32`. Encode addresses and
colors as their raw 32 bytes, and unsigned integers little-endian at the indicated byte width.
There are no type tags, lengths, text encodings, or alignment gaps. The contract type is bound by
the operation domain. The operation bytes in all six cases are exactly

```text
V = color[32] || LE16(amount) || recipient.bytes[32]
```

The circuit recomputes `h = H(preimage)` from its consumed arguments and current state. This
operation consumes no custody witness values. `n` is the pre-increment payer `auth_nonce`. For
grant spends, derive the 32-byte lookup key `id` as in §3. Read the issuance counter
`i = g.issued_at` and the spend nonce `q = g.nonce` from the record at that key.
`t` is the grinding nonce.

| Signed route | Preimage | Bytes |
|---|---|---:|
| Jubjub device | `D \|\| A \|\| R \|\| P \|\| V \|\| LE8(n) \|\| LE8(t)` | 288 |
| K256 or P256 device | `D \|\| A \|\| P \|\| V \|\| LE8(n)` | 216 |
| Jubjub grant | `D \|\| A \|\| R \|\| P \|\| id \|\| LE8(i) \|\| V \|\| LE8(q) \|\| LE8(t)` | 328 |
| K256 or P256 grant | `D \|\| A \|\| P \|\| id \|\| LE8(i) \|\| V \|\| LE8(q)` | 256 |

- **Jubjub.** Apply MIP-0013 §5. The signer chooses a fresh Schnorr nonce scalar, sets `R = rG`,
  and searches `t = 0, 1, …` for the first `c = int_LE(h) < r_J`. Return
  `R, s = (r + c·sk) mod r_J, t`. The verifier MUST reject a challenge outside the subgroup
  scalar range and check key, commitment, and scalar admissibility. It verifies `sG = R + cP`
  over the recomputed challenge. The device use counter opens the active entry. It is separate
  from the signed account nonce.
- **K256.** Follow MIP-0030 §2 for the enrolled envelope. Envelope 0 verifies ECDSA over `H(h)`.
  Device envelope 1 verifies over `H(ASCII("midnight_signed_message:32:") || h)`. Grant spending
  requires envelope 0. Reject other selectors. Enforce canonical key, scalar, and ECDSA
  verification rules.
- **P256.** Use the account's enrolled, bounded WebAuthn profile. Require `webauthn.get`, UP and
  UV, the bound RP and exact origin, and the unpadded base64url of `h` as the challenge. Verify
  ES256 over `H(authenticatorData || H(exact clientDataJSON))` with the MIP-0030 key, scalar, and
  profile checks. Grant verification also binds the RP and origin to the grant under MIP-0033
  §6.2. The WebAuthn sign count supplies no payment freshness.

On device success roll the signer's current-epoch entry from its supplied use counter to the
successor, increment payer `auth_nonce` once, and apply §1. Device count, epoch, and grants are
preserved. A stale entry, nonce, different payer, recipient, amount, color, operation, arm, or
key fails. The legacy user and new contract routes have distinct domains even for identical
destination bytes. Grant signatures additionally bind the issue instance and its nonce. This
proposal uses the pinned MIPs' account-address replay domain. The signing preimages contain no
network discriminator. Wallets must select and verify the intended network before signing.

**Signing vectors.** The linked JSON contains one known-answer challenge and Schnorr or ECDSA
signatures for all six payment routes and all three device arms of `issue_grant_v3`. Both K256
device operations cover envelopes 0 and 1. The issuance rows are alternative ways to issue the
same pinned P256 grant. They sign with `issue_auth_nonce = 6`, giving `issued_at = 7`. The
payer's P256 device uses `payer.example` for both withdrawal and issuance. The grantee uses
`payee.example`. These fixture origins identify signing credentials independently of the payment
destination. Each row gives its exact preimage and expected digest. Inputs use public test keys.
The Schnorr rows specify their nonce scalar for reproducibility. ECDSA signatures are compact
`r_BE32 || s_BE32`, and the P256 rows give the exact signed JSON and authenticator bytes. These
are offline signing fixtures for comparison with independent implementations in #224.
[Machine-readable signing vectors](unshielded-contract-signing-vectors.json)

## 3. Delegation and versioning (MIP-0033)

**Permission and consent.** Add `midnight:account:withdraw_unshielded_to_contract`, mapped only
to `op_withdraw_unshielded_to_contract: Boolean` and its grant twin. No viewing authority is
required or implied. Carry the feature and bounds in the existing GrantRequest v1 and CAIP-25
`scopedProperties[chain]["midnight:account:grants"]`. Advertise support only for a deployed
payer schema and installed arm that can execute it. The coarse OWS `midnight:unshielded`
connection scope cannot confer it. An unsupported peer rejects the requested feature. Consent
MUST name contract payments and show the color, recipient restriction, caps, expiry, and any
caller restriction. The response may narrow a request under §9 but cannot add this permission.

**Recipient pin.** Wire `bounds.recipient = {"kind":"contract","value":"<64 hex>"}` encodes kind
3 and the actual contract-address bytes. At use require kind 3 and equality to the signed
recipient, or kind 0 (wildcard, canonical zero pin bytes) and a signed contract address chosen
for this call. A user or Zswap pin cannot admit this operation, even with equal bytes. A
recipient kind incompatible with every requested operation is invalid at issue. Each twin
enforces its own kind at use in a mixed grant. The optional immediate-caller pin is independent
of the payment destination and is still enforced against `kernel.caller()`.

**Grant identity.** At issue the authoriser derives the map key from the *grantee*. At spend
the payer circuit repeats the derivation, checks membership, and then reads the record. Let
`G` be the grantee public key encoded as `x_LE32 || y_LE32`. Use the canonical ASCII client ID
from MIP-0033 §4.4. For a browser this is its normalised origin, including the scheme, with
no path or trailing slash. Append those bytes directly, without padding or a length prefix.

```text
origin_hash = H(pad(32, "midnight:account:grant:origin:v1") || ASCII(client_id))
Jubjub id   = H(pad(32, "midnight:account:grant:id:v1")    || A || G || origin_hash || u8(slot))
K256 id     = H(pad(32, "midnight:account:grant:id:k1:v1") || A || G || u8(envelope) || origin_hash || u8(slot))
P256 id     = H(pad(32, "midnight:account:grant:id:r1:v1") || A || G || origin_hash || u8(slot))
```

**Record and issuance.** Propose Passport `spec_version = 5` for fresh deployments. It follows
schema 4 (signed bootstrap) and extends the 196-byte scope layout by inserting the new Boolean
immediately before `read` (197 bytes total). Grant identity, object, RP, caller, and spent
commitment recipes use the canonical §4.3–4.5 encodings. Use a fresh salt per issuance. A new
`issue_grant_v3_with_<arm>` takes the existing issue ABI with the same inserted flag and
recomputes the following 310-byte preimage. For flags use exactly one byte, 0 or 1. Addresses,
hashes, and salt are 32 bytes. Here `recipient` denotes the pin bytes, including zero for a
wildcard.

```text
scope_digest = H(pad(32, "midnight:account:grant:scope:v3") || scope_salt
    || flag(op_withdraw_unshielded) || flag(op_withdraw_shielded)
    || flag(op_withdraw_shielded_to_contract) || flag(op_withdraw_unshielded_to_contract)
    || flag(read) || color || u8(recipient_kind) || recipient
    || LE16(max_coin_value) || LE16(per_call_cap) || LE16(cap) || LE8(expires_at)
    || rp_id_hash || read_pk_hash || LE8(window_len) || LE16(window_cap) || caller_commit)
```

Use the canonical device issue challenge with operation values `id || scope_digest` in place of
`V` in §2, and the device tag `midnight:account:auth:<marker>v1:issue_grant_v3` (marker empty,
`k1:`, or `r1:`). The issue circuit MUST derive the digest from the same fields it records.
Issuance uses existing liveness and replacement rules, records the advanced device nonce as
`issued_at`, starts the grant nonce and spent total at zero, and counts the new flag as a spend
under MIP-0033 §5.1. Require a positive cap, `per_call_cap <= cap` and
`max_coin_value >= per_call_cap`. The reserved window fields must be zero. The shielded
coin-value bound is checked for consistent scope at issue. An unshielded spend has no input coin
to select.

**Legacy grants.** Existing deployments continue to use their own schema and verifiers. On
schema 5 the legacy issue ABI and challenge still take their original fields and scope digest,
and MUST write the new permission as false. A client reading an older record treats the missing
flag as false. A wildcard broadens the choice of recipient within an explicitly granted
operation. A kind-3 pin can restrict a legacy shielded contract payment. Neither grants
unshielded contract spending. Only a fresh, explicitly consented issuance can enable contract
payments. A live record must be revoked before same-ID replacement. The new issuance's
`issued_at` invalidates outstanding spend signatures even if the per-grant nonce restarts. Step
2 targets redeployment for the layout change. Installing a verifier on a schema-4 account alone
cannot change its record layout.

**Spend.** Apply the canonical §6.2 gate. Derive the grant ID from the payer, arm, key, envelope
where applicable, origin hash, and slot. Require membership before lookup, active record, current
epoch and revocation generation, and ledger time strictly before nonzero expiry. Require the new
flag and caller restriction, open the object commitment over the actual color and recipient pin,
and enforce the pin. Authenticate the spent opening and check both `amount <= per_call_cap` and the
widened `spent_prev + amount <= cap` before narrowing. On success write the successor spent
commitment and increment only this record's nonce once. Both account rounds advance as in §1.
The payer's device entries, `auth_nonce`, and all other grants are preserved. On failure every
payment and grant write rolls back.

## 4. Acceptance cases for implementation review

Use independently deployed payer A and payee B. For a recipient-selection control, repeat from
the same A to another compatible address without redeploying A. Read settled ledger balances and
both mirrors by color before and after each case. Snapshot both rounds, the payer's device entry
and nonce, and the grant record including its nonce and spent commitment. All refusal rows
require equality to the pre-call snapshots, even when the refusal occurs after proof
construction.

| Case | Procedure and expected result |
|---|---|
| Device receipt and onward spend | Exercise Jubjub, K256, and P256 and cover NIGHT and a non-native color. Starting with A=100 and B=0 of the chosen color, send 30. Expect 70 and 30 in actual custody and mirrors, other colors untouched, both rounds +1, only A's signing device rolled, and A's nonce +1. B then spends 10 under its own authority, leaving 20. |
| Delegated receipt | Exercise all three grant arms with the explicit flag. A kind-3 pin to B permits A→B and refuses A→C. A new explicit wildcard permits either contract with a fresh signature. At exact per-call and cumulative limits accept, advance only the selected grant's nonce and spent commitment, and credit B without its signature. |
| Settlement refusal | Try missing receive, receive-only without funding, wrong payee, different color or amount, and a payee that aborts. Try an absent payer color, insufficient mirror, insufficient actual holdings, and credit overflow. Include zero amount and self destination. No payment half or authorisation write may settle. |
| Entry-point selection | Give the wallet an alternative entry point on B that emits the same receive. The wallet must refuse to compose it as a Passport payment. In a separately assembled control, record whether that circuit settles and what happens to B's mirror. The raw-address profile permits the ledger to accept a value-matched receive through this alternative. |
| Signature and replay | Reuse the signature while changing one of payer, recipient, amount (including a high byte), color, key, nonce, or operation. Cross device/grant and user/contract domains with the same address bytes. Replay after success. For grants also change ID or issuance and retry an old signature after same-ID reissue. Supply a stale device entry, wrong K256 envelope, and a P256 assertion for a different RP, origin, or challenge. All refuse. |
| Grant scope refusal | Try missing flag, wrong kind, wrong contract pin, wrong color, unsatisfied caller pin, bad spent opening, per-call or cumulative cap exceeded by one, widened sum beyond Uint<128>, expiry at the boundary, revoked grant, stale generation, and stale epoch. Each refuses. |
| Compatibility and issuance | Run existing user withdrawals and shielded user/contract payments with their original signing vectors. Legacy grants with wildcard or contract pin refuse the new operation. Flip just the new flag in a signed issue request, replay a scope:v2 issue signature on the v3 path, and try to add the feature in the consent response. Each refuses. |

For #224, compare all challenge builders and verifiers with the offline vectors, verify the
installed verifier roster, and record the results by arm and asset alongside both call actions in
the same settled transaction. Demonstrate rejection of a mismatched deposit on the pinned stack,
including a composition where one action fails. An open question for #224 is whether the
pinned stack supports a payer-selected callable handle that the circuit can bind to the signed
address to enforce the deposit entry point. If #224 proposes this guarantee, update the ABI,
signing rules, and acceptance cases. Demonstrate on-chain rejection of an alternate entry
point. If funding or toolchain support prevents a case, identify the missing evidence by case. Review of this draft and those settlement results are separate milestones.
