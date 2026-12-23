# MIP-0033 local amendment for grantee public-key authentication

**Local amendment.** Passport implemented the original grant-authentication profile in schema 6.
The [selective device removal](#selective-device-removal) follow-up extends MIP-0033 §7.3 to cover
on-chain authentication and spending grants held by the removed device's key. Upstream review
preparation is tracked in [Passport #230](https://github.com/midnightntwrk/passport/issues/230).
[Original amendment](https://github.com/midnightntwrk/passport/pull/231) · [Schema-6 implementation](https://github.com/midnightntwrk/passport/pull/233)

A contract can ask a Passport account custody contract (ACC) to authenticate the holder of a live
grant key for one application action. For example, a name registry can record the owner's ACC,
then ask that account to verify a delegate's signature on a resolver update. The signature covers
the name and new resolver, and the update and grant nonce advance together. The account address
identifies the owner across device and grantee key rotations.

This text amends §§3–14 (including §10 on off-chain sign-in), together with the
Backwards Compatibility Assessment, Security Considerations, and Testing sections of
[MIP-0033 at `7145bf20`](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/7145bf20f76f11224462ae4d16d6096769370311/mips/mip-0033-scoped-grants.md).
It builds on the
[resolver experiment in #218](https://github.com/midnightntwrk/passport/tree/8656d23a22d372400c97649c096fc8b04bc36ce7/experiments/non-payment-grant)
and the
[merged schema-5 reference account at `579ac9c4`](https://github.com/midnightntwrk/passport/tree/579ac9c4b91f77772d5fdd67e3de4e67e2e615b6/contract).
The capitalised requirements below describe the proposal.
[#229](https://github.com/midnightntwrk/passport/issues/229) records implementation and conformance
evidence for schema 6.

## 1. What a successful call establishes

For account A, grant ID I, immediate calling contract C, application operation O, and argument
digest D, a successful call proves that the private key corresponding to I signed this invocation,
and that A currently permits it for C and O. An application MUST obtain A from its own authenticated
resource ownership or registration state. It MUST identify the Passport account by its network and
ACC address across owner device rotation, grantee key rotation, revocation, and account recovery.
A grantee public key and its grant ID identify an authorisation credential under A. A new grantee
key generally produces a new I under MIP-0033 §4.3.

For account-level delegation, the application MAY accept I and the supported grantee arm from the
submitter. The ACC MUST derive I from A, the presented key, arm, envelope where applicable,
normalised origin hash, and slot under MIP-0033 §4.3. It MUST check that I names a live
authentication grant with the required caller and operation policy, and verify the signature for
the application's action. The application chooses O and D from its own action and authenticated
resource state. For an application policy that requires one particular key, the application MUST
establish an expected arm and I from authenticated state or policy. It MAY derive I from the
expected key and MIP-0033 §4.3 fields or retain I from a registration that verified that
derivation. It MUST compare the presented arm and I with the expected values before the
account call. The submitter cannot change which policy applies.

The consumer relies on the verification policy installed at A. A registry that accepts arbitrary ACC
implementations must verify that policy or explicitly trust the owner account to attest the action. A
matching circuit name alone gives no signature guarantee. The consumer MUST select an entry point
for an arm allowed by its policy, construct O and D from the action it will perform, and require
that exact call to A in the same atomic execution as its state change. Success returns unit. The
result concerns this action and this grantee key, with no assertion about the human operator or
the origin of the current request.

**Eligibility for MIP-0033 §10 sign-in.** An action-authentication grant exists only in
`auth_grants[id]`. MIP-0033 §10 requires a live ordinary record in `grants[id]` and checks the
incarnation in the signed message against that record's `issued_at`. The issuance rules below
ensure that while an authentication grant is live, the ordinary slot at the same id is absent,
revoked, or invalidated by epoch or generation. The existing MIP-0033 §10 verifier therefore rejects even
a correctly signed sign-in message for the authentication grant. A relying party MUST use the ordinary
map for MIP-0033 §10. Another live ordinary grant for the same key at a different id retains its own authority.

## 2. Issuing an authentication grant

### Permission and policy

The feature is `midnight:account:authenticate`. This profile dedicates one grant slot to one 32-byte
application operation and an audience of one or two explicitly named immediate contract callers. Each
caller shares the grant nonce, expiry, and revocation. A separate slot can express a different operation
or audience. Issuance confers no custody withdrawal, viewing, device-management, or recovery permission.
The owner must consider the effects exposed by each named contract, including changes to its code after
maintenance.

Use SHA-256 for H. The byte operator `||` concatenates without framing. Contract addresses are
their raw 32 bytes. Fixed-width unsigned integers are little-endian. O is a nonzero,
application-defined identifier. The application publishes its operation identifier and an
unambiguous, domain-separated argument encoding.

**Domain separators.** MIP-0021 assigns contract constructions defined by a numbered MIP to the
`mip-NNNN:` namespace. It requires an ASCII separator of at most 32 bytes ending in `[vN]`, as the
first element of the hashed value. The following are the exact separators for this amendment. Use
the literal bytes in a Compact `Bytes<n>` of the listed width, without a length prefix, NUL
padding, or hashing the separator first. The account address A is a separate field, taken from
`kernel.self()` after deployment. [MIP-0021 convention and encoding at the same upstream revision](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/7145bf20f76f11224462ae4d16d6096769370311/mips/mip-0021-domain-separation.md#the-convention)

| Symbol | Exact ASCII | Bytes |
|---|---|---:|
| POLICY | `mip-0033:grant:auth-policy[v1]` | 30 |
| SCOPE | `mip-0033:grant:auth-scope[v1]` | 29 |
| ISSUE(jubjub) | `mip-0033:grant:issue-auth:jj[v1]` | 32 |
| ISSUE(k256) | `mip-0033:grant:issue-auth:k1[v1]` | 32 |
| ISSUE(p256) | `mip-0033:grant:issue-auth:r1[v1]` | 32 |
| USE(jubjub) | `mip-0033:grant:use-auth:jj[v1]` | 30 |
| USE(k256) | `mip-0033:grant:use-auth:k1[v1]` | 30 |

These new tag names require agreement with upstream MIP-0033 during
[#230](https://github.com/midnightntwrk/passport/issues/230) before their hash bytes are frozen
for upstream adoption or production deployment. The namespace also covers MIP-0033's existing constructions
as they move to MIP-0021 form. Review the complete tag family for collisions. If a name changes,
regenerate the affected vectors and update the reference implementation.

MIP-0033 §14 documents the existing `midnight:account:` compatibility forms. Continue to use
the established grant-ID, origin, and device-entry recipes when deriving those values. For each new
construction above, let `tag` be its exact ASCII bytes and `pad64(tag)` those bytes right-padded
with zeros to 64 bytes. Implementations MUST reject a signature made after replacing `tag` with
`SHA-256(tag)`, `pad64(tag)`, or `SHA-256(pad64(tag))` anywhere in its derivation. A conformance
test changes one prefix, keeps the other fields fixed, and recomputes the enclosing hashes before
signing. The application-specific resolver bytes in the worked example reproduce the existing #218 fixture.

The authentication-capable ACC MUST seal a 32-byte deployment context N at construction, for either
bootstrap mode. Derive N from the configured chain ID, genesis hash, and fixed checkpoint using the exact
`D_NET` recipe in
[the bootstrap amendment §3.1](mip-0013-temporary-jubjub-bootstrap-amendment.md#31-network-context). An
implementation may reuse an existing sealed field only if it contains that same verified N. The wallet
MUST check the configured chain and anchor independently and compare N with the ACC before requesting
owner or grantee signatures. An account reads N from its own state at issue and use. Distinct contexts
separate signatures across deployments at the same address. A cloned network with the same N, address,
credential, and record state can reproduce the challenge. The signer still needs a trusted chain
selection.

For one caller, `count = 1`, C0 is its nonzero address and C1 is 32 zero bytes. For two, `count = 2` and
both are nonzero, strictly increasing in unsigned lexicographic byte order. Issuance MUST reject every
other representation. Draw a fresh secret 32-byte scope salt S from a cryptographically secure random
source for every issue, including reissue (MIP-0033 §4.2).

```text
policy       = H(POLICY || A || S || O || u8(count) || C0 || C1)        // 191 input bytes
scope_digest = H(SCOPE || A || N || policy || u64(expires_at))      // 133 input bytes
```

### Owner authorisation and state

Add `issue_auth_grant_with_<device_arm>(id, O, count, C0, C1, expires_at, S, …device_auth)`. The
argument types follow the byte widths above. The grantee and authoriser MUST first derive id from the
intended key under MIP-0033 §4.3 and verify the key under MIP-0033 §3.3. For a Jubjub key, apply the subgroup check in
the first verification step of this amendment's §3. The authoriser MUST refuse a grantee key it knows
to be enrolled as a device of the same account (MIP-0033 §3.2, GR-2). The issuer accepts the opaque id. Issuance alone
establishes neither the scheme nor possession of a valid key. The use circuit enforces both.

The issuing circuit MUST assert that O differs from 32 zero bytes before accepting the policy. It
derives the policy and scope digest from the approved fields. Let U be the pre-call owner
`auth_nonce`, K the owner's public key, and R the Jubjub owner's announcement. Encode points as
in the existing owner `issue_grant` challenge. For the schema-6 rolling-entry device profile, hash
the following bytes to obtain the owner challenge for the installed arm.

```text
jubjub: ISSUE(jubjub) || A || R || K || id || scope_digest || u64(U) || u64(grind_nonce)
k256:   ISSUE(k256)   || A || K || id || scope_digest || u64(U)
p256:   ISSUE(p256)   || A || K || id || scope_digest || u64(U)
```

The Jubjub owner preimage is 272 bytes. Both ECDSA owner preimages are 200 bytes. Retain the owner arm's signature
and envelope checks and apply its normal device state transition exactly once. The k256 fixture includes
a signed issuance. The Jubjub and P-256 fixtures publish the full preimage and challenge for each arm.
Both arms issue authentication grants in the [reference lifecycle test](../../../contract/src/tests/auth-grant-lifecycle.ts).
[Signed k256 issuance](grant-authentication-issuance-vector.json) · [Jubjub and P-256 owner challenges](grant-authentication-hashcheck/owner-hash-vectors.json)

These issuance vectors predate schema 8 and exercise the inner challenge
using the raw account address. For a schema 8 owner signature apply the
[owner domain and ID bindings](per-device-authorisation-amendment.md#schema-8-implementation-in-passport-300)
before grinding or signing. Grant authentication itself keeps its own domain.

Add `auth_grants: Map<Bytes<32>, AuthGrant>` to the ACC. Each entry holds the following fields.

| Field | Type | Value at issue |
|---|---|---|
| `epoch`, `gen` | `Uint<32>` each | The current `device_epoch` and `grant_generation`, respectively |
| `issued_at` | `Uint<64>` | The owner's `auth_nonce` after the device seam advances it |
| `nonce` | `Uint<64>` | Zero |
| `active` | `Boolean` | True |
| `expires_at` | `Uint<64>` | The approved expiry |
| `policy` | `Bytes<32>` | The commitment computed from the approved operation, audience, and salt |

Both grant kinds retain the MIP-0033 §4.3 identity. A record *occupies* its id when it is present,
active, and matches both the current epoch and generation. As in MIP-0033 §7.1, expiry prevents use
but does not free an occupied id. For **every** issuance on an extended account, the circuit MUST
test occupancy in both maps at that id and abort if either is occupied. Guard each lookup with the
corresponding membership test. This applies to every existing ordinary issuer as well as each new
authentication issuer. Every installed issuance verifier must enforce this rule, including those
available through a legacy ABI.

After those checks and the owner signature succeed, authentication issuance writes the new record
only to `auth_grants[id]`. Ordinary issuance writes only to `grants[id]` with its existing field
values and scope rules. The occupancy reads, device transition, and selected map write MUST settle
atomically. Concurrent issuance at the same id can therefore create at most one occupied record.
A stale entry may remain in the other map. Every reissue, including a switch between grant kinds,
requires fresh owner consent and a fresh scope salt.

For the lifetime of account A, an issuer MUST NOT reuse an `issued_at` previously assigned to the
same grant id in either map. Each issuance takes the owner's post-increment `auth_nonce`. This
account-wide counter MUST NOT decrease, reset, or wrap. This rule applies across recovery, changes
to epoch or generation, and clearing either map. Reissue starts the new record's grant nonce at zero.
The signed `issued_at` distinguishes the new record from earlier issuances even at grant nonce zero.
Implementations MUST reject counter exhaustion before any wrap could reactivate an old credential or signature.

The existing device-authorised `revoke_grant_with_<device_arm>` keeps its signed id and dispatches
to the occupying record in either map. It marks that record inactive, including when it has expired.
An inert ordinary entry MUST NOT shadow an occupying authentication entry or vice versa. If neither
map has an occupying entry, the existing MIP-0033 §7.1 ordinary revocation rules apply to the ordinary
map. An authentication grant that no longer occupies its id requires no revocation before reissue. Revocation uses one
device transition. Revoke-all advances the shared generation once, and recovery finalisation advances
the shared epoch. Clients and circuits MUST use the current epoch and generation when evaluating grant liveness,
regardless of whether either map is cleared. The owner's local roster records the grant kind together with the id, incarnation, and
approved scope so that clients can find the authoritative record.

### Request, consent, and discovery

In a GrantRequest v1 element this feature MUST be the sole scope string for its slot.
The authoriser MUST reject an all-zero operation with `invalid_scope` before requesting consent. Its required
`bounds` object contains exactly `operation` (64 lowercase hex digits), `callers` (one or two addresses,
same hex form in canonical order), and `expires_at` (the base MIP's whole-second timestamp, with explicit
0 for never). Other elements may request different scopes in distinct slots. Advertising a coarse wallet
connection scope grants no authentication permission. Carry this element under the existing CAIP-25
scoped properties. Existing request proofs cover the exact transported request bytes.

The authoriser MUST show the verified client identity, selected chain and account, grantee key or
verifiable fingerprint and arm, operation, full caller addresses, and expiry. Show the operation bytes
alongside any trusted human-readable label. The owner may remove an audience member or shorten validity
with explicit consent. Adding or replacing a caller or operation requires a new request. Return the
approved authentication scope as a `scope` object containing exactly `operation`, `callers`, and
`expires_at` using the above field encodings. Encode each response object as specified in MIP-0033 §9.6.
Return the id and salt by the existing response mechanism and omit a view seal for this element. The
grantee checks attenuation, recomputes id and policy, and confirms the corresponding live on-chain
authentication record before use. Pending responses require chain confirmation.

For MIP-0033 §9.4 step 8, each authentication element uses the owner challenge for
`issue_auth_grant_with_<device_arm>` under the deployed device profile. This amendment's §2 gives
the schema-6 encoding. For
MIP-0033 §9.7, the returned operation MUST equal the requested operation, the approved audience MUST be a
nonempty subset of the requested audience, and approved expiry MUST be at most the requested expiry when
0 is treated as infinity. The on-chain expiry MUST exactly equal the approved expiry. Read
`auth_grants[id]`, `device_epoch`, and `grant_generation` at the same chain state. Check membership, active status, current epoch and generation, expiry, and
the policy opening under A, the returned audience, operation, and salt. An ordinary record at the same id
cannot satisfy this return check. Apply the base MIP's mismatch handling. The owner's sign-in to the authoriser (MIP-0033 §9.4 step 6) still precedes consent.
Silent reconnect (MIP-0033 §9.8) may rediscover
the approved live authentication grant. Rediscovery cannot
establish a MIP-0033 §10 session or return a view seal for that element. Issuing, replacing, or broadening an
authentication permission always requires owner consent.

For example, the resolver vector uses the following request element. The approved response encodes the
three approved bounds as its per-record scope object.

```json
{
  "slot": 1,
  "scope": ["midnight:account:authenticate"],
  "bounds": {
    "operation": "72656769737472793a7365745f7265736f6c7665723a76310000000000000000",
    "callers": [
      "6666666666666666666666666666666666666666666666666666666666666666",
      "7777777777777777777777777777777777777777777777777777777777777777"
    ],
    "expires_at": 1800000000
  }
}
```

An account advertises the feature per installed grantee arm. Clients MUST verify the account layout,
sealed context, applicable issuer, and authentication verifier roster before signing. Use
`account_not_capable` for a missing account capability, `unsupported_scheme` for an unavailable grantee
profile, including k1 envelope 1, and `invalid_scope` for semantically invalid permissions or bounds.
Malformed objects, duplicate or unknown members, and wrong JSON types follow the existing
`invalid_request` rule. An older peer may reject the unfamiliar feature. The client MUST surface that
refusal. Direct owner issuance must apply the same consent and policy rules.

## 3. Contract call and signing bytes

The public cross-contract ABI for each supported grantee arm is

```text
authenticate_with_grant_jubjub(grant_id: Bytes<32>, operation: Bytes<32>, args_hash: Bytes<32>): []
authenticate_with_grant_k256  (grant_id: Bytes<32>, operation: Bytes<32>, args_hash: Bytes<32>): []
```

The called ACC obtains the grantee key, origin hash, slot, policy openings, and signature as private
proving inputs. The caller and callee MUST agree on target, entry point, and all three public arguments
in the ledger-verified call relationship. A relayer or prover may supply the private inputs. The
grantee's secret signing scalar MUST stay outside proving. A verifier MUST constrain each opening, key,
and signature. Private inputs for Jubjub include R, s, and grind_nonce. For k256 they include r and s.

1. Require normal activated-account grant use. Read A from `kernel.self()`. Require `kernel.caller()` to
   contain a contract address and take C directly from it. Direct and user-address calls abort. Verify
   key admissibility per MIP-0033 §3.3. Apply the Jubjub point check below independently to the
   public key `pk` and the signature announcement `R`. The k256 verifier MUST require a finite,
   on-curve public key with canonical coordinates and derive id with envelope fixed to 0. The Jubjub verifier
   uses the arm-specific identity tag and no envelope byte. Derive id with MIP-0033 §4.3 and
   require exact equality with `grant_id`. Assert `auth_grants.member(id)` for that derived id.
   If absent, abort. Only after membership succeeds, read `g = auth_grants.lookup(id)`.
2. Require `g.active`, `g.epoch == device_epoch`, and `g.gen == grant_generation`. At nonzero
   `g.expires_at`, require `kernel.blockTimeLessThan(g.expires_at)`. Zero skips the time query.
   Assert that the supplied operation differs from 32 zero bytes. Recompute the policy commitment
   from A, that operation, the salt, and the canonical audience encoding in this amendment's §2.
   Require it to equal `g.policy`. The immediate caller C MUST equal C0, or C1 when `count = 2`.
3. Construct and verify the challenge below. An implementation MUST reject malformed coordinates,
   points, signatures, and out-of-range scalars in its proof relation. For the selective-removal
   profile, the verifier MUST derive K from A, the curve, and the canonical `pk` validated in step 1
   and used for both the grant id and this signature. It MUST check the [removal cutoff](#selective-device-removal)
   for that K before consuming the grant. On success increment only `g.nonce` and the account's
   ordinary `round`, once each and with checked arithmetic. The authentication call writes the nonce
   back to `auth_grants[id]` and preserves every other field of
   that record. Ordinary grants, balances, device state, and recovery state retain their values. A
   failed call or failed consuming action commits neither transition. Both actions MUST occupy the
   same atomic segment.
4. The public call relationship, entry point, id, operation, and argument digest can link uses. The
   map name and membership reveal the grant kind. The id, epoch, generation, issuance, nonce, active
   status, expiry, and policy commitment are public record data. The set of all authorised
   callers and the plaintext operation are hidden at issuance by the salted policy commitment. Use
   reveals the immediate caller and O. The ACC MUST keep the grantee key, origin, slot, salt,
   other caller, raw application arguments, and signature out of its public call and write-back. Knowing a candidate public key and likely
   origin lets an observer enumerate the 256 slots and compare candidate ids. Low-entropy application
   arguments may also be recoverable by guessing D. The consumer's own registration and action
   disclosures may reveal more.

### Jubjub point check

For each P, interpret its two 32-byte little-endian coordinates as unsigned integers. Require
`x < q` and `y < q` before field conversion, where `q = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001`.
Require the Jubjub equation `y² − x² = 1 + d·x²·y²` over Fq, where `d = −10240/10241`,
and reject the identity `(0,1)`. In Compact the same identity is `ecMulGenerator(0 as JubjubScalar)`.
The proof MUST bind those exact coordinates to the point used in the signature equation and to its
serialisation in every applicable hash (grant ID for pk, signing challenge for both).

The following proof relation enforces prime-order membership. Supply a private point Q on the same
curve, enforce its curve equation, double it three times, and constrain both output coordinates to
equal the original `(x,y)`. For each doubling of `(u,v)` to `(u′,v′)`, set `t = d·u²·v²`
and constrain `(1+t)·u′ = 2uv` and `(1−t)·v′ = v²+u²`, with both denominators nonzero in Fq.
The full curve has order `8·r_J`, where
`r_J = 0x0e7db4ea6533afa906673b0101343b00a6682093ccc81082d0970e5ed6f72cb7`. The image of
multiplication by eight is exactly its prime-order subgroup. For a valid P a prover can obtain
Q as `[8⁻¹ mod r_J]P`.

An implementation MAY reuse a checked point-construction gadget that enforces this relation or an
equivalent one. The Midnight circuits 7.2.4 gadget assigns a cofactor root and equates both
coordinates of the resulting point to its inputs. In #229, inspect the emitted constraints for both
pk and R and exercise each input independently. Host decoding and the test `[8]P ≠ (0,1)` alone cannot establish this property.
[Coordinate equality](https://github.com/midnightntwrk/midnight-zk/blob/cfa6250fda094bc62ddd2050c001024052624173/circuits/src/ecc/native/edwards_chip.rs#L786-L800) · [Cofactor-root assignment](https://github.com/midnightntwrk/midnight-zk/blob/cfa6250fda094bc62ddd2050c001024052624173/circuits/src/ecc/native/edwards_chip.rs#L841-L855)

An independent full-curve check can start at `(0,1)`, scan the bits of the integer `r_J` from
most to least significant, double for each bit and add P for each set bit. The final point must
equal `(0,1)`. This check uses integer bits without scalar reduction. Implementations MUST NOT
use `ecMul(P,r_J)` as the subgroup test. Reducing that scalar modulo `r_J` yields zero and
makes the identity test vacuous. Compact 0.35.0
(`debb05f94`) refused a bare `r_J as JubjubScalar` literal at its unsigned-integer width check.
With an intervening `as Field` cast, the generated pure circuit passed the integer to runtime
0.20.0, which returned the identity for `ecMul(G,r_J)`. An operation on an already decoded
subgroup point does not test the original coordinates.

### Challenge

Let `pk` and Jubjub announcement R each denote affine `x || y`, 32 bytes per coordinate, little-endian
and canonical. Encode a Jubjub signature as `R.x || R.y || u256(s)`.
Let I be the MIP-0033 §4.3 grant id, D the application's 32-byte argument hash, and `issued_at`
and `nonce` the counters read from `auth_grants[I]`. The grantee reads N, A, policy, and both counters before
signing. The caller address signed is the contract that will call the ACC on this route. Re-read state
and sign again if the counters or issuance change.

```text
k1: preimage = USE(k256)   || A || pk || I || u64(issued_at) || N || C || O || D || u64(nonce)
v1: preimage = USE(jubjub) || A || R || pk || I || u64(issued_at) || N || C || O || D || u64(nonce) || u64(grind_nonce)
h = H(preimage)
```

For Jubjub the circuit MUST compute `h` from these fields and derive `c` from `h` in-circuit.
It MUST NOT accept a witness-supplied challenge. The `challenge` in the published vectors is an
expected output of the hash step.

| Grantee profile | Preimage width | Verification |
|---|---|---|
| MIP-0033 `schnorr_jubjub` (v1) | 374 bytes | Use the MIP-0033 §6.2 ground Schnorr challenge. Decode c as the unsigned little-endian integer represented by h and require `c < r_J`, canonical prime-order nonidentity pk and R, and canonical response `s < r_J`. Verify `[s]G = R + [c]pk`. Sign with fresh secret nonce r, R = [r]G, and `s = (r + c·sk) mod r_J`, grinding the unsigned 64-bit suffix for an admissible c. |
| MIP-0033 `ecdsa_secp256k1_sha256` (k1), envelope 0 | 302 bytes | The fixed zero envelope byte is included in I. Verify ECDSA over `H(h)` as specified by MIP-0033 §§3.1, 3.3, and 6.2. Interpret the signing digest big-endian. Accept both high-S and low-S canonical scalars and convert each wire scalar from its 32-byte little-endian encoding. |

This first profile defines the two entry points above. Envelope 1 retains its read-only rule.
P-256/WebAuthn authentication would need a specified RP/origin binding for this operation, a bounded
assertion profile, and its own vectors. The owner device arm is independent of the grantee arm.
[Authentication signing vectors](grant-authentication-signing-vectors.json)

### Testing the published vectors

The signed issuance fixture starts at owner device nonce 256. It issues a Jubjub grant with
`issued_at = 257` and grant nonce 0. The Jubjub use vector exercises that grant at nonce 2.
The k1 use vector starts from an independent synthetic account history in which issuance 257 went to
the k1 key. Its low-S and high-S signatures cover the same challenge. The private scalars and salts
in these examples are test values.

Each entry in `jubjub_refusals` and `k1_refusals` replaces one input in that profile's positive
vector. Decode `replacement_le` as an eight-byte `grind_nonce`, a 32-byte scalar, or affine
`x || y` according to `field`. For a k1 key also apply the `identity` flag. The runner checks
where verification fails. Changing the Jubjub grind nonce to 1 exercises the range check on
the *derived* challenge. Other cases exercise scalar bounds, noncanonical coordinates, off-curve
points, and the identity. The `operation_refusals` entries exercise the nonzero 32-byte operation rule.

The Jubjub subgroup checks cover both pk and R. Three doublings of a cofactor root recover both
coordinates of each valid point and fail the same comparison on mixed-order inputs. A separate
group-arithmetic check evaluates `[s]G = R + [c]pk` with the mixed-order public key from the refusal
case and a fixed test scalar of two. The equality holds. The signature verifier rejects that same
key at the subgroup check. For admissible points it derives its challenge from the signed fields.

The runner checks the three alternate separator encodings in §2 for all seven new tags.
For both grantee use tags and the k256 owner issue, policy, and scope tags, it signs the alternate
challenge and checks that canonical verification rejects the signature. For the Jubjub and P-256
owner issue tags, it checks that each substitution changes the published challenge bytes.

The runner models the base MIP-0033 §10 ordinary-map predicate on hand-built ledger snapshots,
assuming a valid sign-in message and signature. It checks the ordinary record's active flag, epoch,
generation, and `scope.expires_at`, then compares `grants[id].issued_at` with the signed incarnation.
The model reads only `grants[id]`. The schema-6 lifecycle test also signs base §10 messages and
evaluates the ordinary-map rule on state produced by the compiled issuers, revocation, and recovery.
It exercises cross-map exclusivity through all three owner arms and both ordinary issuer ABIs.
[Reference lifecycle test](../../../contract/src/tests/auth-grant-lifecycle.ts)

The Compact 0.35.0 pure circuits reproduce nine hashes from typed inputs. These cover policy, scope,
all three owner challenges, and both use challenges for each of two caller addresses. The runner compares
the results with the published vectors and the checked-in output. The reference implementation
records its contract, wallet, and resolver checks by execution layer. [Reference conformance](../../../contract/GRANT-AUTHENTICATION.md#reproduction)
[Compact harness](grant-authentication-hashcheck/harness.compact) · [Expected output](grant-authentication-hashcheck/expected.txt)

To reproduce both checks, use Node 22 and make Compact 0.35.0 available through the `compact`
toolchain manager. Both runners locate the contract dependencies relative to their source files.
The following commands run from `contract/`.

```sh
npm ci
node ../docs/mps-mip/mips/grant-authentication-vectors.mjs | cmp - ../docs/mps-mip/mips/grant-authentication-signing-vectors.json
node ../docs/mps-mip/mips/grant-authentication-hashcheck/verify.mjs
```

## 4. Worked resolver call

A registry verifies registration authority and stores the owner ACC address for each name on its
network. For a resolver update it reads that ACC from the name record. The submitter supplies a
grant ID and an arm that the registry supports. The registry constructs O and D from its own
circuits and requires the account call and resolver write in one atomic execution. Here `pad32`
right-pads the fixture's application strings with zero bytes to 32 bytes.

```text
owner = registered_owner[registered_name_32]
O = pad32("registry:set_resolver:v1")
D = H(pad32("registry:set_resolver:args:v1") || registered_name_32 || new_resolver_32)
owner.authenticate_with_grant_<arm>(presented_grant_id, O, D)
resolver[registered_name_32] = new_resolver_32
```

The registry MUST require a registered owner, select only a supported authentication arm, and
call that recorded owner ACC. The ACC derives the grant ID from the signing key and checks the
live grant, operation, caller, and signature under §3. After grantee key rotation, the owner
issues a grant for the new key and revokes the old grant. The name retains its recorded owner ACC.
In-place account recovery also retains that address. Recovery invalidates old grants, so the
owner issues a fresh grant before a delegate acts again.

This generic resolver operation permits a valid delegate to sign updates for any name registered
to that owner ACC in the registry. Including the name in D binds each signed update to that name.
To grant authority over one name, an application needs an owner-approved, name-specific operation
or an authenticated name-specific policy. A registry that requires a particular grantee key can
retain an expected arm and grant ID, then update that binding through its owner-authorised flow.

Changing either the name or resolver changes the digest checked by the ACC. Allowing the invoker to pass
a precomputed digest that the registry never checks would let it apply a signature to a different
update. Likewise a general-purpose forwarding circuit at a listed address can lend its identity to
another application. The grant owner must trust the actual circuits at each listed address.

For `parent → registry → ACC`, the grantee signs the registry address and the registry must be listed.
For `registry → parent → ACC`, the grantee signs the parent address and the parent must be listed. A
signature for one route fails on the other even if both are members. If distinct downstream actions can
reach the ACC through the same immediate caller, that caller MUST bind the destination and all
action-defining fields in O and D as appropriate.

The experiment applied resolver updates on an in-memory ledger using Compact 0.36.1, a one-slot Jubjub
fixture, and fee balancing disabled. It used a public audience, passed signature fields through the
registry, and verified a fixture-specific challenge. It demonstrates caller composition and atomic nonce
progression. The [amendment's hash harness](grant-authentication-hashcheck/harness.compact) checks the
owner and grantee challenge bytes under Compact 0.35.0, the compiler pinned for the reference account.
The schema-6 resolver fixture invokes the reference ACC with both grantee arms. Its run instructions
identify the execution layer and whether proofs were verified. [Schema-6 fixture](../../../contract/GRANT-AUTHENTICATION.md#reproduction)

<a name="5-compatibility-and-conformance-for-229"></a>

## 5. Schema-6 compatibility and conformance

Deploy the separate authentication map, sealed context, and coordinated issuance and revocation
verifiers together on a fresh reference account based on the merged schema-5 layout above.
Schema 5 includes `op_withdraw_unshielded_to_contract` in the grant scope and v3 grant issuers
for Jubjub, k256, and P-256. Every ordinary issuance path, including those v3 and legacy entry
points, MUST enforce the cross-map occupancy rule in this amendment's §2. Ordinary grant IDs,
spending challenges, owner issue/revoke signing bytes, and stored spend scopes retain their
encodings. The new layout requires
updated verifiers behind the existing owner ABIs. The reference account assigns schema 6 to this
layout and verifies the installed feature and profiles before advertising them. Existing deployments and saved grants require no reinterpretation or
implicit migration.

Apply these changes to the base MIP's combined conformance profile.

- **MIP-0033 §12 AUTH-1 and §13 GR-1/2.** Admit the two authentication entry points in this amendment's §3. Each verifies the key
  against its live record and policy in `auth_grants`. Only the device seam may issue that record. No application can turn an authentication result into a grant withdrawal.
- **GR-3/4/7/13/16.** Authentication uses the existing id, issuance, and per-grant nonce. Its signed
  fields and committed policy replace the asset arguments for this operation. Grant use increments the
  nonce and round. The issuer binds the approved operation, audience, deployment, and expiry through the
  authentication issue digest.
- **GR-15/19.** The legacy caller commitment continues to govern spending. Authentication always checks
  the actual immediate caller against the opened audience in its dedicated record. The exercised caller, O, and D have the disclosure boundary in this amendment's §3.

| Case | Required observation |
|---|---|
| Independent signing | Recompute the owner scope digest and signed issuance, and both grantee preimages and signatures from the vectors. Verify them against the compiled entry points and with an independent signer. Flip the owner-approved operation, caller, expiry, or deployment and require rejection. Reject padded and prehashed variants of the new separators. Verify every installed issuer against its specified tag. |
| Consumer and credential | For each supported grantee profile, issue a grant, execute a resolver change, and trace the nonce and round. With two live, correctly scoped grants to distinct keys under the same owner ACC, an account-level consumer accepts either valid signature and advances only the used grant's nonce. A consumer bound to the first key rejects the second grant until its authenticated binding changes. Mutate a key, arm, origin, or slot while keeping the presented ID and signature fixed, and require refusal. A valid grant from another ACC must fail against this resource's recorded owner. Exercise malformed keys and announcements, including small- and mixed-order Jubjub, invalid signature scalars, and both valid k1 S forms. Request k1 envelope 1 and verify the authoriser refuses. Issue an opaque envelope-1 id directly and confirm the k256 authentication verifier rejects it. |
| Account identity and rotation | Record the network and owner ACC for a resource. After grantee key rotation, retire the old grant, issue a new grant to a different key, and verify that the account-level consumer accepts the new grant without changing the resource's owner record. After in-place recovery, require fresh issuance and a fresh signature while retaining the same owner record. A key-bound consumer requires an authenticated update of its expected arm and ID before accepting a different key. |
| Caller and payload | Exercise one- and two-member audiences, both immediate callers, and both relay directions. Refuse direct/user calls, an unlisted child of a listed parent, a signature for the other listed address, changed operation/name/resolver, and a substituted policy opening. Reject a zero operation in a request, in direct owner issuance, and at use. Reject empty, duplicate, or unsorted audiences and a nonzero padded caller. |
| Replay and lifecycle | Replay the consumed signature, compose two calls at successive nonces, and contend for the same nonce. At most one call using the same nonce can settle. Refuse at the expiry second and admit immediately before it under controlled ledger time. Exercise zero expiry. Reissue the same id after slot revocation, revoke-all, and recovery. In each case require a greater `issued_at`, a new grant nonce of zero, and rejection of the earlier nonce-zero signature for the same action and caller. Cover switches between grant kinds and both retained and cleared stale records. Require issuance at exhausted `auth_nonce` to abort atomically. Test differing N. |
| Off-chain sign-in | Run an unchanged MIP-0033 §10 verifier against an otherwise valid sign-in message for a live authentication grant. Require refusal with the ordinary slot absent, revoked, and stale by epoch or generation. After revoke and ordinary reissue at the same id, a fresh ordinary sign-in must pass and a message naming the earlier issuance must fail. Retain the old authentication tombstone during the test. |
| Cross-map exclusivity | Try both issuance orders at one id through every installed owner issuer, including all schema-5 v3 arms and legacy ordinary ABIs. Reject replacement of an occupying record, including after expiry. Race ordinary and authentication issuance from one pre-state and verify that at most one settles. Revoke the occupying record with a stale entry in the opposite map, then reissue the other kind with a fresh incarnation. Confirm failed issuance and revocation have no partial state effects. |
| Atomicity and authority | Force the registry action to fail after a valid ACC check. Compare pre/post registry state, grant nonce, round, and custody state on failure. On success verify the one application update plus the two specified ACC increments. Refuse authentication on a spending or read-only grant, and refuse withdrawal with an authentication grant. Revoke the authentication grant and successfully issue an ordinary grant at the same id. Authentication must then fail with either an old or a fresh signature. |
| Disclosure and deployment | Inspect call transcripts and issued records for the stated public fields. Report enforcing layers for each case, installed verifier roster, circuit sizes, and reproducible test commands. Record which paths settle on a node and which run only in the simulator, prover, or in-memory ledger. |

## Selective device removal

**Alternative proposal.** [Passport #300](https://github.com/midnightntwrk/passport/pull/300)
uses the [issuing enrolment](per-device-authorisation-amendment.md#4-grants-reissue-and-removal)
to decide which grants become unusable. The proposal below uses the holder's
key. It describes a separate design from schemas 7 and 8.

These requirements extend the schema-6 profile. Once removal commits, the ACC MUST refuse attempts
by the removed device's key to authenticate actions or spend funds through any earlier grant.
A grant held by another key retains its scope and issuance even if the removed device authorised
it. An independent grantee or its prover needs an opening for the ACC's current history
before its first use and a refreshed opening whenever that history commitment changes. For suspected compromise, the owner's client MUST still call
`revoke_all_grants_with_<device_arm>` in the same transaction or immediately after removal. Advancing the shared
generation invalidates independent grantees' grants in both maps. [Base MIP-0033 §7.3](mip-xxxx-scoped-grants.md#73-recovery-and-device-removal)

Define the private credential identity K as (ACC address, underlying curve, canonical public key).
Removal derives K from the authenticated target device record. Before any cutoff lookup,
each grant-use verifier MUST validate the public key under its arm's rules and derive K from
the canonical coordinates of that same point. The circuit MUST bind those coordinates to
the grant id and the signature verification. The verifier MUST reject out-of-range coordinates
before any field reduction could turn them into a different accepted encoding.
All supported wire formats for the same valid point yield the same K. Envelope, credential policy, rolling counter, origin, and slot are
outside K. Removing a k256 device therefore also blocks grants held by the same key under either envelope.
P-256 participates through ordinary WebAuthn spending grants. Action authentication supports
Jubjub and k256. Each arm retains its existing key, signature, envelope, and origin requirements.
[Private device registry proposal, credential identity](https://github.com/midnightntwrk/passport/blob/5e998bcfa531de63d76d44aa750f1d89dfb67327/docs/mps-mip/amendments/mip-0013-private-device-registry.md#L56-L81)

| Transition | Required effect |
|---|---|
| Remove K | Every installed removal path MUST prove K belongs to the exact device the owner authorised for removal and retire all its owner-device entries under the complete-removal rule. In the same atomic transition, set `last_removed_at[K]` to the **post-increment** lifetime owner `auth_nonce` of that removal and commit the updated history. Only K's cutoff changes. A failed removal commits neither change. |
| Authenticate or spend | For the record selected by the call, the ACC MUST prove either authenticated absence of a cutoff for K, or `g.issued_at > last_removed_at[K]`. Use the state at this call, including earlier transitions in the same atomic segment. Apply this check to `auth_grants[id]` in this amendment's §3 step 3, and to `grants[id]` at base MIP-0033 §6.2 step 3 using the canonical point validated in its step 1. A refused use MUST leave the grant nonce, account round, balances, spent commitments, and consuming contract state unchanged and produce no transfer. |
| Re-enrol or delegate again | Re-enrolment MUST preserve the cutoff. A fresh signature cannot revive a pre-removal grant. After removal, the owner may explicitly issue a fresh grant with a later `issued_at`, subject to GR-2. A blocked record that still occupies its id under §2 requires explicit slot revocation before reissue at that id. The opaque-id issuers can apply the existing occupancy rule. |

Every installed grant-authorised withdrawal entry point MUST enforce the cutoff, including legacy
grant entry points, shielded and unshielded funds, and payments to users and contracts. A wallet preflight or refusal
by a recipient cannot enforce the spending rule for a direct call. [Base grant seam](mip-xxxx-scoped-grants.md#62-seam-chip-ordered-steps)

The cutoff is a logical value. For each proved removal the verifier MUST authenticate an exact update of the
current history, preserving every other key's cutoff. At use it MUST authenticate the lookup,
including absence, against the current history. A wallet roster, list of known grant ids, or caller-supplied removal value is
insufficient. Removing the same key again advances its cutoff. Implementations MUST retain each cutoff across
re-enrolment, recovery, and migration, except when every grant incarnation in either map that
the cutoff could block is already permanently invalid. Only then MAY they discard that cutoff.
For example, recovery finalisation can permit pruning when its checked, non-wrapping epoch
advance makes all earlier grants permanently unusable. Re-enrolment alone preserves the cutoff. An application continues to store the network and owner ACC
address as its resource identity.

### Private removal history and grantee inputs

A fresh ACC MUST initialise its removal history to an authenticated empty state. It MUST use
an account-specific hiding commitment from initialisation onwards. There is no publicly derivable
empty-history commitment or default absence opening. The commitment,
public calls, and write-backs MUST hide the removed key, its lookup path, and any stable identifier
that links different grants to the same key.

**Grantee private inputs (base MIP-0033 §6.5).** For every authentication or ordinary spend,
including an unshielded withdrawal, the grantee or its prover MUST supply one of the following
openings for the grantee's canonical identity K in the proving witness.

- If K has no recorded removal, supply a proof of absence.
- If K has a recorded removal, supply its latest `Uint<64>` cutoff and a membership proof
  authenticating that value.

**First use.** Even when no device has ever been removed, an independent grantee cannot derive
its absence opening from the public account state and grant receipt alone. Before its first
authentication or spend, the grantee or its prover MUST obtain the private opening, or the
private material to derive it, for the current commitment.

The circuit derives K from the verified grantee key and binds the opening to the history
commitment read from the ACC at this call. The opening supplements the private inputs for the
chosen operation. [Base MIP-0033 §6.5](mip-xxxx-scoped-grants.md#65-grantee-private-state-and-coin-selection)

**After a removal.** Each change to the commitment on ACC A makes openings and in-flight proofs
bound to the old commitment unusable against the new state. This affects every grantee on A,
including an independent dApp delegate whose grant record and nonce are unchanged. Its next use
must wait until it can obtain or derive an opening for the current commitment and build a new
proof. An existing signature can be reused if all its signed inputs still match and the grant
is otherwise eligible. An unrelated ACC B has its own commitment. A removal on A does not
invalidate an opening against B's current history.

**Witness delivery.** This amendment specifies how the ACC checks an opening. How independent
grantees obtain one remains open. A concrete profile MUST specify how grantees or their provers
obtain the first opening, discover history updates, and refresh their openings without receiving
the private device roster. It MUST identify whose availability they depend on and how they can
resume after delayed or withheld delivery. End-to-end conformance for independent grantees is
blocked from first use, including on an account with an empty history, until the delivery profile
demonstrates both initial provisioning and refresh. A fixture can supply openings to test the
cutoff predicate. The private-registry prototype addresses owner-device membership.
[Witness delivery #236](https://github.com/midnightntwrk/passport/issues/236) ·
[Complete device removal #192](https://github.com/midnightntwrk/passport/issues/192) ·
[Registry and witness availability](https://github.com/midnightntwrk/passport/blob/5e998bcfa531de63d76d44aa750f1d89dfb67327/docs/mps-mip/amendments/mip-0013-private-device-registry.md#L337-L364)

### Ordinary sign-in and viewing access

The cutoff takes effect in the ACC. A base §10 relying party can still verify a **new** off-chain
sign-in while the ordinary record appears live by its public fields. To end that authority when
removing a device, the owner's client MUST explicitly revoke its affected ordinary grant IDs, or
call `revoke_all_grants_with_<device_arm>` if it cannot establish the complete set. Until that revocation
settles, the client MUST surface the remaining sign-in authority. Existing sessions follow the relying
party's session policy. [Base MIP-0033 §10](mip-xxxx-scoped-grants.md#10-sign-in)

A delegated viewing secret can still decrypt data encrypted to its key. When removing a grantee
with read access, the owner's client MUST rotate the encryption key under base §8,
re-encrypt live holdings, and re-seal to eligible remaining readers or mark them for reconnection.
Material already read remains with the recipient. For grant confirmation, silent reconnect, and
delivery of a fresh view seal, the client MUST check the signing grantee's cutoff against the same
account state used for its other eligibility checks. The X25519 key used to deliver a view seal
has a separate role. [Base MIP-0033 §8](mip-xxxx-scoped-grants.md#8-read-scope-delegation) ·
[Silent reconnect](mip-xxxx-scoped-grants.md#98-silent-reconnect)

### Deployment and compatibility

Schema 6 deletes one opaque rolling entry when a device is
removed. Its spending and authentication verifiers have no removal-cutoff check. A client requiring selective
removal MUST recognise a versioned account layout and the coordinated set of enforcing device,
authentication, ordinary spending, and recovery verifiers before advertising or accepting this guarantee. Every installed
path to those transitions MUST enforce the profile. For the reference deployment, the maintenance
authority MUST be retired so the verified set cannot subsequently be replaced. A client MUST return
`account_not_capable` for a schema-6 account when this guarantee is required. A deployment with
a retired maintenance authority requires a fresh ACC to install new verifiers. Moving a resource to
that address requires the application's authenticated change of owner. An in-place migration, where
supported, MUST preserve proven complete removal history or atomically invalidate all pre-migration
grants before enabling the profile. Initialising empty history while retaining usable legacy
grants would admit grants to previously removed keys.

The revised verifiers require the private history opening on every grant use. A wallet supporting
independent delegates needs the delivery and refresh profile described above. Grant ids,
authentication policies, spend scopes, and grantee signing bytes retain their existing encodings. Owner
issuance, revocation, and removal MUST use the deployed device-authorisation profile. An ACC
adopting the private registry in #198 MUST use its versioned owner challenges, binding the grant
operation arguments, current registry commitment, epoch, owner nonce, and acting credential policy.
Removal also binds the target, successor registry commitment, and successor count. A concrete profile MUST publish its owner
encodings and vectors before claiming interoperability. The schema-6 owner vectors and resolver
evidence cover the rolling-entry profile.
[Private-registry owner challenges](https://github.com/midnightntwrk/passport/blob/5e998bcfa531de63d76d44aa750f1d89dfb67327/docs/mps-mip/amendments/mip-0013-private-device-registry.md#L164-L190) ·
[Schema-6 removal](https://github.com/midnightntwrk/passport/blob/9aed517f898c54e9e53dc4297548d6bb54d41d9b/contract/contracts/account.compact#L1119-L1126) ·
[Selective-removal conformance cases](grant-authentication-device-removal-conformance.md)
