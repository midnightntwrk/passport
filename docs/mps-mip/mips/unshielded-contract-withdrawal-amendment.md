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
| [MIP-0012 §5](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0012-native-asset-custody.md#5-unshielded-custody) | Require positive deposits and add the optional contract-recipient operation in §1 below. |
| [MIP-0013 §§4–5](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0013-account-authorisation.md#4-seam-instantiation) | Add a device gate and its operation-specific signing bytes (§2). |
| [MIP-0030 §§2–3](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0030-ecdsa-account-authorisation.md#2-reference-signing-bytes) | Apply the K256 and P256 profiles to the new operation (§2). A K256 device signs under envelope 0 only (§§2–3). MIP-0030 §2 records both K256 digests for the enrolled envelope selector. Envelope 1 keeps its encoding and identifies read-only grantees. |
| [MIP-0033 §4](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0033-scoped-grants.md#4-ledger-state-and-grant-identity), [§5](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0033-scoped-grants.md#5-scope-semantics), [§6](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0033-scoped-grants.md#6-the-grant-seam), [§9](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0033-scoped-grants.md#9-grantrequest-and-the-redirect-binding), [§11](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0033-scoped-grants.md#11-ecosystem-carriage), [§14](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0033-scoped-grants.md#14-versioning) | Add an explicit permission, scope encoding, grant twin, and feature string (§3). |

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

1. For a device payment, the payer chooses the receiving account. For a grant payment, the grantee
   chooses a destination within the issued scope and signs for that address. The submitting wallet
   resolves the selected address and checks the deployed payee's `spec_version` and deposit ABI.
   The Passport wallet supports a schema-5 payee and MAY support a recognised schema-4 Passport
   payee using its existing deposit circuit. For a non-Passport contract, unsupported schema,
   or missing deposit ABI, it MUST report an unsupported recipient before requesting a payment
   signature or composing either call. This applies to device, pinned-grant, and wildcard-grant
   payments alike. The wallet presents the payer, recipient, unshielded color, and amount for approval.
   NIGHT uses 32 zero bytes. Any other unshielded color follows the same path. The payer circuit MUST require a positive amount and
   a recipient distinct from itself in this inter-account profile.
2. The payer circuit MUST verify §2 or §3 against the actual call. It MUST find the color in its
   mirror, require at least `amount`, debit exactly that amount, and send the same value with
   `sendUnshielded(color, amount, left<ContractAddress, UserAddress>(recipient))`. A successful
   release advances the payer's `round` once through its authorisation gate.
3. A schema-5 receiving account's `deposit_unshielded(color, amount)` MUST independently require
   `amount > 0` before calling `receiveUnshielded`, inserting or updating a mirror entry, or
   advancing `round`. This applies to direct deposits as well as composed payments. For a
   funded positive deposit, receive that color and amount, credit the mirror exactly once
   (initial value zero for an absent color), and increment the receiving account's `round`
   once. Arithmetic MUST reject overflow. Receipt is permissionless, including
   into an account without an active device. It consumes no payee signature, device entry,
   grant, or authorisation nonce. After settlement the payee may spend its credited balance
   under its own authority.
4. The wallet MUST compose the payer's authorised withdrawal and the signed recipient's
   `deposit_unshielded(color, amount)` as two separate root calls in one atomic execution unit.
   A conforming wallet MUST check the selected deposit entry point and its arguments. On the
   grant route the grantee controls transaction construction. Its local check is advisory from
   the grant issuer's perspective because the grantee can omit it. The grant circuit enforces the
   signed immediate address, any issued address pin, and the spending bounds. The signature
   contains no receiving entry point or ultimate beneficiary. This design assumes the
   ledger can balance the first root's output against a receive in the second root at the
   signed address for the same color and amount, independently of the receiving circuit's
   name. #224 must establish that assumption on the pinned stack. An unmatched output, failed receive,
   balance error, or failed authorisation MUST prevent settlement of both calls, including
   their mirrors, rounds, and authorisation state.

The payer, recipient, color, and amount are public transfer data. The mirror is still a lower
bound on actual contract holdings. Unmirrored funds cannot cover a mirror shortfall. The
existing user-address route keeps its ABI, user-address send, domain, and settlement rules.
Shielded coin selection, inbox entries, and viewing keys play no role in this operation.

**Deposit compatibility and contention.** Schema 5 adds the positive-amount guard to the existing
deposit ABI. For a schema-4 payee, the schema-5 payer enforces a positive amount on its
own withdrawal, and the legacy deposit receives and credits that amount. Direct calls to the
schema-4 payee retain its original zero-deposit behaviour. Both schemas advance the round on
a funded deposit, as required by MIP-0012 §4 and §7 (INV-7). Each newly funded color can add a
mirror entry. All receipts also write the payee's shared `round`, including receipts of
different colors. Schemas 4 and 5 read `round` to increment it, so there a receipt of any
color can invalidate a payment prepared against the same round. From schema 10 a receipt
increments `round` without reading it. There, among receipts, only one of the payment's
color, at the payer or the payee, contends with a payment through a pinned read of that
balance. The signed payment counters are `auth_nonce` and the grant nonce. A
deposit advances neither.

**Liveness.** This profile gives no finite bound in blocks or retries under sustained conflicting
writes. A stale attempt must leave no partial payment. Before retrying, resolve the previous
submission's settlement status, refresh the relevant state, and check the signed inputs.
Before proving each attempt, the wallet reads both accounts at one block. If the signer's
authorisation state (the device's epoch, nonce and entry, or the grant), the payer’s mirrored
balance for the signed color or either verifier differs from the prepared state, it MUST stop
that attempt and require a fresh preparation. Otherwise it rebuilds both calls against that
block with the stored approval. Once
conflicting writes cease, a still-valid payment rebuilt against the settled state should be able
to settle under normal inclusion conditions. On node 2.1.0-rc.4, a funded deposit at the payee
ahead of a prepared K256 device payment made that payment `FailFallible`. Both balances,
mirrors, rounds, and payer authorisation state stayed at their post-deposit values. Rebuilding
against the settled state succeeded. On a later local node, a payment approved before a
one-unit credit to the payee settled when both calls were rebuilt with the original approval
([payment receipt](../../../contract/DEPOSIT-FRESHNESS.md#transcript-and-node-evidence)).
Concurrent payer cases remain open. Binding a callable handle would leave these balance reads
in place, and on schemas 4 and 5 the shared `round` write.
[Finalised stale-payment failure](https://github.com/midnightntwrk/passport/blob/f757626077cac3bc975740be0ba78f4494a6090e/contract/evidence/unshielded-contract-payments/localnet-stale.json) ·
[Wallet stale-state check](../../../contract/evidence/unshielded-contract-payments/localnet-stale.json) ·
[Schema-5 deposit circuit](https://github.com/midnightntwrk/passport/blob/6c55fc3bd6bb32783498b7db2f8669dc445be777/contract/contracts/account.compact#L1106-L1113) ·
[MIP-0012 invariants](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/6c5d9f0a5a48067ae7c4fc88189b71c43e77e286/mips/mip-0012-native-asset-custody.md#7-invariants)

**Evidence boundary.** P6 settled 100 mint-funded test tokens on node 2.1.0. The payer went from
1,000 to 900 and the Till received 100. Inside its own `pay_unshielded` circuit, the payer
called `sendUnshielded` and then `till.take_unshielded` through the handle fixed at
construction. That receipt demonstrates a nested contract call. The schema-5 reference wallet
also settled two independent roots on node 2.1.0-rc.4. It placed both complete transcripts
in the same fallible segment. In each payment the payer's actual and mirrored balances
fell by ten raw units of the selected asset and the payee's rose by ten.
The funded two-account run settled all twelve combinations of signing arm, device or grant
authorisation, and asset (NIGHT or the faucet token). Each receipt records the selected
addresses, entry points, segment, and block hash alongside the before-and-after balances.
[Schema-5 settlement evidence](../../../contract/evidence/unshielded-contract-payments/localnet.json)
[P6 payer](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/experiments/cross-contract-calls/contracts/payer.compact) ·
[P6 transaction and balance attestations](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/experiments/cross-contract-calls/evidence/p6-unshielded-value.json)

## 2. What the signer authorises (MIP-0013 and MIP-0030)

Let `H` be SHA-256, `||` raw concatenation, and `pad(w,t)` the exact ASCII tag followed by NUL
bytes to width `w`. Reject overlength tags. For every payment and `issue_grant_v3` challenge,
`D = H(pad(64, tag))`. The identity and scope recipes in §3 specify their own 32-byte tag pads.
The shortened grant mnemonic below is literal. Never construct the tag by truncating an export name.

| Arm | Device tag | Bytes | Grant tag | Bytes |
|---|---|---:|---|---:|
| Jubjub | `midnight:account:auth:v1:withdraw_unshielded_to_contract` | 56 | `midnight:account:grant:auth:v1:withdraw_unshielded_ct` | 53 |
| K256 | `midnight:account:auth:k1:v1:withdraw_unshielded_to_contract` | 59 | `midnight:account:grant:auth:k1:v1:withdraw_unshielded_ct` | 56 |
| P256 | `midnight:account:auth:r1:v1:withdraw_unshielded_to_contract` | 59 | `midnight:account:grant:auth:r1:v1:withdraw_unshielded_ct` | 56 |

`A` is the payer's `kernel.self().bytes`. `P` is the signing public key. `R` is the Jubjub
Schnorr commitment. Compact's `Uint<N>` counts **bits**. In every formula, `LEn(v)` encodes an
unsigned integer in exactly **n bytes**, least significant byte first. Thus `LE1`, `LE8`, and
`LE16` encode `Uint<8>`, `Uint<64>`, and `Uint<128>`, respectively. For example, `LE1(3)`
is hex `03`. Encode each point as `LE32(x) || LE32(y)` using canonical coordinates, and copy
each address or color as its raw 32 bytes. There are no type tags, lengths, or alignment gaps. The contract type is bound by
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
- **K256.** Both payment circuits MUST require envelope 0 and verify ECDSA over `H(h)`
  using the MIP-0030 §2 canonical key, scalar, and signature checks. The wallet MUST
  refuse a different envelope before requesting a payment signature. Grant issuance
  follows the separate device rule in §3.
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
signatures for all six payment routes and all three device arms of `issue_grant_v3`. The K256
device payment vector includes a valid ECDSA signature under envelope 1 as a required
circuit refusal. The K256 issuance vector covers both envelopes. Its envelope-1 signature is
also a required circuit refusal, stated for a device entry stored under envelope 1
(`device_entry_envelope`). A device enrolled under envelope 0 that presents envelope 1 is
refused earlier, as an unknown device entry. The issuance rows are alternative ways to issue the
same pinned P256 grant. They sign with `issue_auth_nonce = 6`, giving `issued_at = 7`. The
payer's P256 device uses `payer.example` for both withdrawal and issuance. The grantee uses
`payee.example`. These fixture origins identify signing credentials independently of the payment
destination. Each row gives its exact preimage and expected digest. Inputs use public test keys.
The Jubjub and K256 grant-spend rows are standalone challenge fixtures with supplied record
values. Only the P256 grantee has corresponding scope and issuance inputs in this file.

The six public test scalars in `common.test_secret_scalars_hex_be` are 32-byte big-endian hex.
Select the device scalar for payment by device or grant issuance, and the grantee scalar for
payment by grant, on the row's signing arm. Each public key is the selected scalar times that
arm's generator. For Jubjub, `G = ecMulGenerator(1)` in the pinned Compact runtime.
`common.jubjub_generator_xy_le` gives its exact `LE32(x) || LE32(y)` coordinates. Each Schnorr
row separately specifies its nonce scalar. To reproduce each of the eight ECDSA signatures,
use the selected scalar and RFC 6979 with HMAC-SHA-256 and no extra entropy. Supply
the 32-byte `verification_digest` as the already-hashed message. Normalise the signature
scalar to `min(s, curve_order - s)` and encode `r_BE32 || s_BE32`. This deterministic
recipe is for reproducing the fixtures. The P256 rows give the exact signed JSON and
authenticator bytes. These are offline signing fixtures for comparison with independent implementations in #224.
[Machine-readable signing vectors](unshielded-contract-signing-vectors.json)

The `device` and `issue_grant_v3` rows predate schema 8. They test the
inner hash with a raw address. To sign for a schema 8 account, use the
[owner domain and ID bindings](per-device-authorisation-amendment.md#schema-8-implementation-in-passport-300).
The `grant` rows still use the account address directly.

## 3. Delegation and versioning (MIP-0033)

**Permission and consent.** Add `midnight:account:withdraw_unshielded_to_contract`, mapped only
to `op_withdraw_unshielded_to_contract: Boolean` and its grant twin. No viewing authority is
required or implied. Carry the feature and bounds in the existing GrantRequest v1 and CAIP-25
`scopedProperties[chain]["midnight:account:grants"]`. Advertise support only for a deployed
payer schema and installed arm that can execute it. The coarse OWS `midnight:unshielded`
connection scope cannot confer it. An unsupported peer rejects the requested feature. Consent
MUST name contract payments and show the color, recipient restriction, caps, and expiry.
The authoriser MUST reject a request combining this permission with a caller restriction as
`invalid_scope` before consent or signing. It MUST NOT offer a caller pin for this permission
or silently drop a requested pin. The authoriser MUST default to a kind-3 pin to the intended Passport payee. A wildcard
requires a separate, explicit choice by the issuer. Its consent text MUST explain the spending
authority in ordinary terms. For example, “The grantee can spend up to this limit on any
contract, including one it controls. It can move the funds on to its own user address.” Show
the actual color and limits alongside that choice. This describes the authority the grant
circuit gives a wildcard holder. The Passport wallet's compatibility check in §1.1 limits
that wallet's payment flow. A different builder can select any contract address within the
grant, subject to §1.4's settlement requirements. The response may narrow a request under
§9 but cannot add this permission.

**Recipient pin.** Wire `bounds.recipient = {"kind":"contract","value":"<64 hex>"}` encodes kind
3 and the actual contract-address bytes. Every schema-5 issuance circuit, including the legacy
issue ABI, MUST reject `recipient_kind == 0` unless the supplied `recipient: Bytes<32>` is
32 zero bytes. When `op_withdraw_unshielded_to_contract` is true, the authoriser MUST
reject kinds 1 and 2 before consent, and every v3 issuance circuit MUST require kind 0
or 3, including for mixed-operation scopes. Check the supplied scope before writing the
grant. Silently zeroing the bytes would change the scope the device signed.

At spend, kind 3 requires equality between the pin and the signed contract address. Kind 0
admits any signed contract address within the grant's operation and spending bounds. A user or
Zswap pin cannot admit this operation, even with equal bytes. A contract pin binds only the first receiving address. The payee can spend or forward funds after receipt. For a
wildcard, assume the grantee can direct the entire permitted amount to itself, subject to the
color, per-call and cumulative caps, and expiry. A recipient kind incompatible with every
requested operation is invalid at issue. In a mixed grant, a nonzero pin refuses every
withdrawal whose recipient type differs from that pin. A wildcard permits each enabled
withdrawal within the remaining bounds.

**Immediate caller.** The withdrawal in §1.4 is a root call and has no immediate *contract*
caller. When `op_withdraw_unshielded_to_contract` is true, every v3 issuance circuit MUST
require the canonical absent `caller` (`is_some = false` and zero address bytes). Derive the
all-zero 32-byte `caller_commit` and include it in the scope digest and record. Reject a present
caller even when the grant also enables other operations, since one caller restriction covers the
whole record. Use a separate grant for operations that need a contract caller. Grants without
the new permission continue to follow MIP-0033 §6.2.1.
[Baseline caller check](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/contract/contracts/account.compact#L1908-L1915)

**Grant identity.** At issue the authoriser derives the map key from the *grantee*. At spend
the payer circuit repeats the derivation, checks membership, and then reads the record. Let
`Q` be the grantee public key encoded as `LE32(x) || LE32(y)`. Use the canonical ASCII client ID
from MIP-0033 §4.4. For a browser this is its normalised origin, including the scheme, with
no path or trailing slash. Append those bytes directly, without padding or a length prefix.

The pinned Passport P256 verifier instantiates `WebAuthn<21>`. It accepts exactly 21 ASCII
bytes for the complete origin, including the scheme, on both device and grant routes. On grant
use it recomputes `origin_hash` from those exact `Bytes<21>`. Clients using this profile must
reject other widths before enrolling a device or issuing a P256 grant. Never pad or truncate
the origin. The general grant-ID recipe below accepts the canonical client ID at its own
length. Both P256 fixture origins satisfy the reference profile.
[Reference profile](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/contract/contracts/account.compact#L7) ·
[P256 grant origin check](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/contract/contracts/account-p256.compact#L325-L326)

```text
origin_hash = H(pad(32, "midnight:account:grant:origin:v1") || ASCII(client_id))
Jubjub id   = H(pad(32, "midnight:account:grant:id:v1")    || A || Q || origin_hash || LE1(slot))
K256 id     = H(pad(32, "midnight:account:grant:id:k1:v1") || A || Q || LE1(envelope) || origin_hash || LE1(slot))
P256 id     = H(pad(32, "midnight:account:grant:id:r1:v1") || A || Q || origin_hash || LE1(slot))
```

**Record and issuance.** Propose Passport `spec_version = 5` for fresh deployments. It follows
schema 4 (signed bootstrap) and extends the 196-byte scope layout by inserting the new Boolean
immediately before `read`. The **stored GrantScope** has five flags (5 bytes), four hashes or
commitments (128), three 128-bit caps (48), and two 64-bit time fields (16). Those declared widths total **197 bytes**.
The four 32-byte fields are `object_commit`, `rp_commit`,
`read_pk_hash`, and `caller_commit`. Grant identity and commitment recipes follow MIP-0033
§§4.3–4.5. Use a fresh salt per issuance.

The **scope signing preimage** is a separate encoding of 310 bytes. It includes the tag, salt,
and plaintext openings for the object and RP commitments. The issue circuit derives the stored
commitments from those same inputs. `issue_grant_v3_with_<arm>` takes the existing issue ABI
with the new flag inserted before `read`. Encode each flag as one byte (0 or 1). Addresses,
hashes, and salt are 32 bytes. Here `recipient` denotes the pin bytes, including zero for a
wildcard.

```text
scope_digest = H(pad(32, "midnight:account:grant:scope:v3") || scope_salt
    || flag(op_withdraw_unshielded) || flag(op_withdraw_shielded)
    || flag(op_withdraw_shielded_to_contract) || flag(op_withdraw_unshielded_to_contract)
    || flag(read) || color || LE1(recipient_kind) || recipient
    || LE16(max_coin_value) || LE16(per_call_cap) || LE16(cap) || LE8(expires_at)
    || rp_id_hash || read_pk_hash || LE8(window_len) || LE16(window_cap) || caller_commit)
```

Use the canonical device issue challenge with operation values `id || scope_digest` in place of
`V` in §2, and the device tag `midnight:account:auth:<marker>v1:issue_grant_v3` (marker empty,
`k1:`, or `r1:`). With `D` computed from this issuance tag and `n` the payer account's
pre-increment `auth_nonce`, the full challenge is `H(preimage)`.

| Issuing device | Preimage | Bytes |
|---|---|---:|
| Jubjub | `D \|\| A \|\| R \|\| P \|\| id \|\| scope_digest \|\| LE8(n) \|\| LE8(t)` | 272 |
| K256 or P256 | `D \|\| A \|\| P \|\| id \|\| scope_digest \|\| LE8(n)` | 200 |

The authoriser MUST return `unsupported_scheme` before signing or issuing any withdrawal
permission to a K256 **grantee** with envelope 1, which is eligible only for read access
under MIP-0033 §3.2. The envelope byte in the grant ID keeps the two credentials distinct.
The issue circuit receives only the resulting ID and cannot inspect its envelope. Every
K256 grant spend MUST therefore enforce envelope 0 even for a directly created record.
A K256 **issuing device** MUST use envelope 0. The wallet and the circuit refuse any other
envelope.

Issuance uses the existing liveness and replacement rules. It MUST store the payer account's
post-increment `auth_nonce` as `issued_at`. For a signature over `n = 6`, the device gate
advances the account nonce to 7 and the new record stores 7, regardless of the issuing device's
own use counter. The grant nonce and spent total start at zero. The new flag counts as a spend
under MIP-0033 §5.1. For any spend grant, require a positive `cap`, `per_call_cap <= cap`,
and `max_coin_value >= per_call_cap`. The reserved window fields must be zero. When constructing
an unshielded-only grant, clients SHOULD fill `max_coin_value` from `per_call_cap` so the user
only chooses the per-call and cumulative limits. Preserve the actual consented value in the
digest and commitment opening, including larger values permitted by §5.1. An unshielded spend
checks the opening and both spending caps. Only a shielded spend checks a selected coin's
value against `max_coin_value`.

**Legacy grants.** Existing deployments continue to use their own schema and verifiers. On
schema 5 the legacy issue ABI and challenge still take their original fields and scope digest,
and MUST write the new permission as false. A client reading an older record treats the missing
flag as false. Baseline issuance can accept a spend grant with kind 0 and nonzero recipient
bytes. Those bytes still enter the object commitment and must be preserved to open it. Wallets
MUST display an existing kind-0 grant as unrestricted within its granted operations, even if the
committed bytes resemble an address. A kind-3 pin can restrict a legacy shielded contract payment.
Enabling unshielded contract payments requires a fresh, explicitly consented issuance. A live record must be revoked before same-ID replacement. The new issuance's
`issued_at` invalidates outstanding spend signatures even if the per-grant nonce restarts. Issue
#224 targets redeployment for the layout change. Installing a verifier on a schema-4 account alone
cannot change its record layout.

**Spend.** Apply the canonical §6.2 gate. Derive the grant ID from the payer, arm, key, envelope
where applicable, origin hash, and slot. Require membership before lookup, active record, current
epoch and revocation generation, and ledger time strictly before nonzero expiry. Require the new
flag and an all-zero `g.scope.caller_commit` on this grant twin. It MUST NOT read
`kernel.caller()` on that path. Open the object commitment over the actual color and recipient
pin, and enforce the pin. Authenticate the spent opening and check both `amount <= per_call_cap` and the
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
| Direct deposit | Call the schema-5 payee directly with amount zero for both an absent and an existing color. Require rejection before receipt, no new mirror key, and no change to balance, round, or authorisation counters. A funded positive deposit for an absent color creates one entry and advances only the receiving round among those counters. |
| Legacy payee | Compose a positive payment from a schema-5 payer to a deployed schema-4 payee. Verify the wallet recognises version 4, selects its deposit ABI, and records the settled credit and round increment. A zero payment must fail at the payer. The direct zero-deposit refusal above applies to schema 5. |
| Concurrent payers | Prepare A→B and C→B from the same B state and submit for the same block. Cover same-color and different-color receipts. Record the actual ordering and which attempts settle or become stale. Rebuild outstanding payments after contention ceases. Verify one debit per payer, both credits exactly once, and B's round +2 after both settle. |
| Deposit ordered first | Test a pending inbound payment and a pending outbound payment in separate cases. In each, order one funded receipt at B ahead of the prepared payment. Record round and balance reads, settlement or refusal, and retries. Once the competing receipt has settled, verify recovery to one payment with no duplicate debit or credit. A refused attempt consumes no authorisation counter. |
| Entry-point selection | A conforming wallet refuses to compose an alternative receive circuit on B. For #224, record the separate ledger result with the same signed B, color, and amount on device and grant routes. On the grant route omit the wallet check in the control. Check actual balances and B's mirror independently. A changed immediate address must fail verification against the original signature or any applicable grant pin. |
| Wildcard issuance | For each schema-5 issuing arm and both issue ABIs, sign an otherwise valid spend scope with kind 0 and one nonzero recipient byte. The circuit must refuse even with a valid signature, leaving the grant map, device entry, account nonce, and round unchanged. With a fresh signature over 32 zero recipient bytes, issuance must succeed. |
| Legacy wildcard display | On a schema-4 account, issue or load a kind-0 spend grant with nonzero recipient bytes. Verify that the wallet displays it as unrestricted within its original operations and can open its commitment with the original bytes. |
| Wildcard consent | Confirm the default shows the intended pinned address. Switching to any contract requires explicit consent showing the self-payment consequence and limits. Verify an unrestricted-recipient grant permits a grantee-controlled payee within those limits, and a pin to B refuses that other payee. |
| Unsupported payee | Select a non-Passport address under a wildcard grant. The Passport wallet must report an unsupported recipient before signing or composing a transaction. Its refusal leaves the grant nonce and spent commitment unchanged. A fresh payment to a supported Passport payee can use the same grant. |
| Caller restriction at issue | Request this operation with a caller pin, alone and in a mixed scope. Expect `invalid_scope` before consent. For each v3 issuing arm, submit an otherwise correctly signed scope with a present caller directly to issuance and require atomic refusal. A permitted scope with the canonical absent caller must issue with zero `caller_commit` and admit the §1.4 root withdrawal. Check separately that an existing caller-pinned grant for an eligible older operation still requires its contract caller. |
| Signing key selection | Reproduce every positive signature. Keep the signed digest and signature fixed and verify with the generator and the other role's key on the same arm. Both must fail. For a grant spend, also substitute the device key when deriving the grant ID or hashing the signing key and require disagreement with the published ID or challenge. |
| Signature and replay | Reuse the signature while changing one of payer, recipient, amount (including a high byte), color, key, nonce, or operation. Cross device/grant and user/contract domains with the same address bytes. Replay after success. For grants also change ID or issuance. Reissue the same ID from a different device with the same local use counter as the original issuer. Verify that the new record takes the later account nonce and refuses an old signature even at the same grant nonce. Supply a stale device entry, wrong K256 envelope, and a P256 assertion for a different RP, origin, or challenge. All refuse. |
| Grant scope refusal | Try missing flag, wrong kind, wrong contract pin, wrong color, bad spent opening, per-call or cumulative cap exceeded by one, widened sum beyond Uint<128>, expiry at the boundary, revoked grant, stale generation, and stale epoch. Each refuses. |
| Contract-payment pin at issuance | Request the new permission together with a user or Zswap withdrawal and a pin of kind 1 or 2. The wallet refuses before consent. Each v3 issuing arm refuses these pins even if the other enabled operation could use them. |
| Grant issuance bounds and envelope | Request an unshielded withdrawal grant for a K256 envelope-1 grantee. Expect `unsupported_scheme` before issuance. A directly created record for that ID still cannot spend. Check that the unshielded-only client default equals the per-call cap, a bound below it fails issuance, and a mixed grant enforces its coin bound on shielded spends. |
| Compatibility and issuance | Run existing user withdrawals and shielded user/contract payments with their original signing vectors. Legacy grants with wildcard or contract pin refuse the new operation. Flip just the new flag in a signed issue request, replay a scope:v2 issue signature on the v3 path, and try to add the feature in the consent response. Each refuses. |

For #224, compare all challenge builders and verifiers with the offline vectors, verify the
installed verifier roster, and record the results by arm and asset alongside both call actions in
the same settled transaction. For the two-root case, retain the wallet's composition trace
showing both roots, the receipt, and before/after custody and mirror balances. Exercise the
missing or mismatched receive and alternate-entry-point controls above. Record the stage and
observed result of each control. If the stack cannot settle this composition or the observed
matching rules differ, revise §1.4 before claiming implementation conformance.

Callable handles can force a receiving entry point, as P6 demonstrates. Its payer stores the
`Till` handle and the raw `ContractAddress` separately, with no in-circuit equality between
them. The schema-5 wallet composes the deposit root for the signed address, but the payer circuit
still cannot verify that a dynamically selected handle targets that address. A future ABI must
establish this binding before requiring on-chain rejection of another value-matched receiving
entry point. Even a verified deposit call leaves the payee in control of onward spending.
If a future ABI introduces the binding, update its signing rules and test the rejection there.
[P6 payer](https://github.com/midnightntwrk/passport/blob/110cdc9620641f7080156ae668a21ab41dec8bca/experiments/cross-contract-calls/contracts/payer.compact)
