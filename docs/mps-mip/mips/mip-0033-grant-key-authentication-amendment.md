# MIP-0033 local amendment for grantee public-key authentication

**Proposed for local review in [Passport #228](https://github.com/midnightntwrk/passport/issues/228).**

A contract can require the holder of a particular grantee key to approve one application action under a
live Passport grant. For example, a name registry can ask the name owner's account custody contract
(ACC) to authenticate the key that signed a resolver update. The signature covers the name and new
resolver, and the update and grant nonce advance together.

This text amends §§3–7, 9–14, and Testing of
[MIP-0033 at `7145bf20`](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/7145bf20f76f11224462ae4d16d6096769370311/mips/mip-0033-scoped-grants.md).
It builds on the
[resolver experiment in #218](https://github.com/midnightntwrk/passport/tree/8656d23a22d372400c97649c096fc8b04bc36ce7/experiments/non-payment-grant)
and the
[schema-4 reference account at `86e4f675`](https://github.com/midnightntwrk/passport/tree/86e4f675599f5cb5b14c119f7ae54b946e16b0fb/contract).
The capitalised requirements below describe the proposal.
[#229](https://github.com/midnightntwrk/passport/issues/229) tracks implementation and conformance
evidence. [#230](https://github.com/midnightntwrk/passport/issues/230) tracks preparation for upstream
review.

## 1. What a successful call establishes

For account A, expected grant ID I, immediate calling contract C, application operation O, and argument
digest D, a successful call proves that the private key corresponding to I signed this invocation, and
that A currently permits it for C and O. The application MUST obtain A and the expected identity from
its own authenticated state or policy. It MUST derive I using MIP-0033 §4.3 from A, the **expected**
public key, arm, envelope where applicable, normalised origin hash, and slot. It MAY retain I from a
registration that verified that same derivation. An id supplied solely by the party requesting the
action proves possession of whichever credential that party chose.

The consumer relies on the verification policy installed at A. A registry that accepts arbitrary ACC
implementations must verify that policy or explicitly trust the owner account to attest the action. A
matching circuit name alone gives no signature guarantee. The consumer MUST select the entry point for
the expected arm, construct O and D from the action it will perform, and require that exact call to A in
the same atomic execution as its state change. Success returns unit. The result concerns this action and
this key, with no assertion about the human operator or the origin of the current request.

**Eligibility for MIP-0033 §10 sign-in.** On an account with this extension, the relying party MUST read
`grants[id]` and `auth_policies[id]` at the same chain state. If the companion exists and its
`issued_at` equals the grant's `issued_at`, the relying party MUST reject sign-in, even with a valid
MIP-0033 §10 signature and a live grant. A companion from an earlier issuance has no effect on the current
grant's eligibility. The verifier MUST also confirm that the current record carries a read or spend
permission recognised for that layout. An all-false record is ineligible even if the companion is
missing. All other MIP-0033 §10 checks still apply to an eligible grant, including equality between the signed
incarnation and the current `issued_at`.

A relying party MUST recognise the account layout before accepting MIP-0033 §10 sign-in. On an extended
account, only a successful state read can establish the presence or absence of a companion. A
verifier that cannot establish eligibility MUST refuse sign-in. A verifier that checks only MIP-0033 §10 liveness
can accept an authentication-only grant on an extended account.

## 2. Issuing an authentication grant

### Permission and policy

The feature is `midnight:account:authenticate`. This profile dedicates one grant slot to one 32-byte
application operation and an audience of one or two explicitly named immediate contract callers. Each
caller shares the grant nonce, expiry, and revocation. A separate slot can express a different operation
or audience. Issuance confers no custody withdrawal, viewing, device-management, or recovery permission.
The owner must consider the effects exposed by each named contract, including changes to its code after
maintenance.

Use SHA-256 for H. The byte operator `||` concatenates without framing. `padN` right-pads the literal
ASCII string with zero bytes to exactly N bytes. All fixed-width unsigned integers below are
little-endian. Contract addresses are their raw 32 bytes. O is a nonzero application-defined identifier.
The application publishes its operation identifier and an unambiguous, domain-separated argument
encoding.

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
policy       = H(pad64("midnight:account:grant:auth:policy:v1") || S || O || u8(count) || C0 || C1)
scope_digest = H(pad64("midnight:account:grant:auth:issue:v1") || N || policy || u64(expires_at))
```

### Owner authorisation and state

Add `issue_auth_grant_with_<device_arm>(id, O, count, C0, C1, expires_at, S, …device_auth)`. The
argument types follow the byte widths above. The grantee and authoriser MUST first derive id from the
intended key under MIP-0033 §4.3 and verify the key under MIP-0033 §3.3. For a Jubjub key, apply the subgroup check in
the first verification step of this amendment’s §3. The authoriser MUST refuse a grantee key it knows
to be enrolled as a device of the same account (MIP-0033 §3.3). The issuer accepts the opaque id. Issuance alone
establishes neither the scheme nor possession of a valid key. The use circuit enforces both.

The issuing circuit MUST assert that O differs from 32 zero bytes before accepting the policy. It
derives the policy and scope digest from the arguments it will record. Run the ordinary device issuance seam for
the installed owner profile, with operation name `issue_auth_grant` and operation arguments
`id || scope_digest`. Concretely, substitute that operation name in the existing owner `issue_grant`
domain for that arm, retain the device preimage order, key, envelope, signature checks, and current
pre-call owner nonce, and apply the same owner-side state transition once. A regular issue signature
cannot be presented to this entry point.
[Owner issuance vector](grant-authentication-issuance-vector.json)

Write the following atomically after validating the device signature and applying the collision
check in MIP-0033 §7.1. An active record in the current epoch and generation occupies its slot even after its expiry. The
owner must revoke it before replacement.

- In the existing `grants[id]` map, initialise epoch, generation, post-device-seam `issued_at`, active
  status, zero grant nonce, and window fields as in MIP-0033 §7.1. Set every spend/read flag false, expiry to the
  approved value, and every clear cap, window bound, read-key hash, and legacy caller commitment to zero.
  Derive the object, RP, and initial spent commitments per MIP-0033 §4.5 from S and their canonical all-zero
  plaintext inputs. The authentication issuer alone may create this all-false record. Each existing
  issuer keeps its ordinary scope checks.
- In a companion map `auth_policies[id]`, write `{issued_at: Uint<64>, policy: Bytes<32>}` for this
  exact issuance. Each authentication requires both records and matching issuance. Old or missing
  companion entries carry no authority. Ordinary issuance MUST never attach an auth policy. Reuse after
  clearing a map, revocation, recovery, or switching grant types MUST never cause an old policy to match
  a new issuance. Implementations MUST prevent counter wrap and may remove stale companion entries.
- Preserve ordinary per-slot revocation, revoke-all generation, and recovery epoch checks. An
  authentication-only record cannot pass any spending twin's operation flag or trigger a viewing-key
  handover. An account that adds further spend flags MUST initialise those to false as well.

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
grantee checks attenuation, recomputes id and policy, and confirms the live on-chain record, its fields,
and matching companion issuance before use. Pending responses require chain confirmation.

For MIP-0033 §9.4 step 8, each authentication element uses the owner challenge for `issue_auth_grant` above. For
MIP-0033 §9.7, the returned operation MUST equal the requested operation, the approved audience MUST be a
nonempty subset of the requested audience, and approved expiry MUST be at most the requested expiry when
0 is treated as infinity. The on-chain expiry MUST exactly equal the approved expiry. Open the on-chain
companion policy with the returned audience, operation, and salt. Check that the base record has the
authentication-only field values in this amendment’s §2 and that its epoch and generation are current. Apply the base
MIP's mismatch handling. The owner's sign-in to the authoriser (MIP-0033 §9.4 step 6) still precedes consent.
Silent reconnect (MIP-0033 §9.8) may rediscover the approved live authentication grant. Rediscovery cannot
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
authenticate_with_grant_jubjub(expected_id: Bytes<32>, operation: Bytes<32>, args_hash: Bytes<32>): []
authenticate_with_grant_k256  (expected_id: Bytes<32>, operation: Bytes<32>, args_hash: Bytes<32>): []
```

The called ACC obtains the grantee key, origin hash, slot, policy openings, and signature as private
proving inputs. The caller and callee MUST agree on target, entry point, and all three public arguments
in the ledger-verified call relationship. A relayer or prover may supply the private inputs. The
grantee's secret signing scalar MUST stay outside proving. A verifier MUST constrain each opening, key,
and signature. Private inputs for Jubjub include R, s, and grind_nonce. For k256 they include r and s.

1. Require normal activated-account grant use. Read A from `kernel.self()`. Require `kernel.caller()` to
   contain a contract address and take C directly from it. Direct and user-address calls abort. Verify
   key admissibility per MIP-0033 §3.3. This profile tightens the Jubjub rule for both the public
   key `pk` and the signature announcement `R`. For each point P, the verifier MUST enforce canonical
   on-curve coordinates, P distinct from the identity, and membership in the subgroup of prime order
   `r_J` (equivalently, `[r_J]P` is the identity). Checking only `[8]P` against the identity is
   insufficient. The k256 verifier MUST derive id with envelope fixed to 0. The Jubjub verifier
   uses the arm-specific identity tag and no envelope byte. Derive id with MIP-0033 §4.3 and
   require exact equality with `expected_id`. Assert `grants.member(id)` and `auth_policies.member(id)`
   for that derived id. If either assertion fails, abort. After both succeed, read
   `g = grants.lookup(id)` and `companion = auth_policies.lookup(id)`.
2. Require g to be active in the current device epoch and grant generation, require
   `companion.issued_at == g.issued_at`, and require all spend/read flags to be false.
   At nonzero expiry, require `kernel.blockTimeLessThan(expires_at)`. Zero skips the time query.
   Assert that the supplied operation differs from 32 zero bytes. Recompute the policy commitment
   from that operation, the salt, and the canonical audience encoding in this amendment’s §2.
   Require it to equal `companion.policy` and require C to equal one of the occupied caller addresses.
3. Construct and verify the challenge below. An implementation MUST reject malformed coordinates,
   points, signatures, and out-of-range scalars in its proof relation. On success increment only
   `g.nonce` and the account's ordinary `round`, once each and with checked arithmetic. The
   authentication call preserves `spent_commit`, balances, device nonce, epoch, counters, permissions,
   and recovery state apart from those two increments. A failed call or failed consuming action commits
   neither transition. Place both actions in the same atomic segment when constructing the transaction.
4. The public call relationship, entry point, id, operation, and argument digest can link uses. The
   nonce, expiry, and record writes have the ordinary ledger visibility. The set of all authorised
   callers and the plaintext operation are hidden at issuance by the salted policy commitment. Use
   reveals the immediate caller and O. The ACC MUST keep the grantee key, origin, slot, salt,
   other caller, raw application arguments, and signature out of its public call and write-back. Knowing a candidate public key and likely
   origin lets an observer enumerate the 256 slots and compare candidate ids. Low-entropy application
   arguments may also be recoverable by guessing D. The consumer’s own registration and action
   disclosures may reveal more.

### Challenge

Let `pk` and Jubjub announcement R each denote affine `x || y`, 32 bytes per coordinate, little-endian
and canonical. Encode a Jubjub signature as `R.x || R.y || u256(s)`.
Let I be the MIP-0033 §4.3 grant id, D the application's 32-byte argument hash, and `issued_at`
and `nonce` the base record's current counters. The grantee reads N, A, policy, and both counters before
signing. The caller address signed is the contract that will call the ACC on this route. Re-read state
and sign again if the counters or issuance change.

```text
DST = H(pad64("midnight:account:grant:auth:" || marker || "v1:authenticate"))
k1: preimage = DST || A || pk || I || u64(issued_at) || N || C || O || D || u64(nonce)
v1: preimage = DST || A || R || pk || I || u64(issued_at) || N || C || O || D || u64(nonce) || u64(grind_nonce)
h = H(preimage)
```

| Grantee profile | Marker and preimage width | Verification |
|---|---|---|
| MIP-0033 `schnorr_jubjub` (v1) | empty, 376 bytes | Use the MIP-0033 §6.2 ground Schnorr challenge. Decode c as the unsigned little-endian integer represented by h and require `c < r_J`, canonical prime-order nonidentity pk and R, and canonical response `s < r_J`. Verify `[s]G = R + [c]pk`. Sign with fresh secret nonce r, R = [r]G, and `s = (r + c·sk) mod r_J`, grinding the unsigned 64-bit suffix for an admissible c. |
| MIP-0033 `ecdsa_secp256k1_sha256` (k1), envelope 0 | `k1:`, 304 bytes | The fixed zero envelope byte is included in I. Verify ECDSA over `H(h)` as specified by MIP-0033 §§3.1, 3.3, and 6.2. Interpret the signing digest big-endian. Accept both high-S and low-S canonical scalars and convert each wire scalar from its 32-byte little-endian encoding. |

This first profile defines the two entry points above. Envelope 1 retains its read-only rule.
P-256/WebAuthn authentication would need a specified RP/origin binding for this operation, a bounded
assertion profile, and its own vectors. The owner device arm is independent of the grantee arm.
[Authentication signing vectors](grant-authentication-signing-vectors.json)

The issuance vector gives a k1 owner at device nonce 256 issuing the resolver grant to the Jubjub test
key. Its initial grant nonce is 0. The Jubjub use vector signs a later call with the same id and
issuance at grant nonce 2. The k1 use vector exercises the same resolver inputs under a different grant
id. The published private scalars and salts are test values.

Each entry in `jubjub_refusals` replaces one input to the Jubjub signature verifier in the positive
vector. Decode `replacement_le` as a scalar or as affine `x || y`, according to `field`. The verifier
checks the input before evaluating the signature equation. The cases distinguish scalar bounds,
noncanonical coordinates, off-curve points, the identity, and subgroup membership for both pk and R.
The `operation_refusals` entries exercise the 32-byte nonzero operation rule shared by the two
encoders. These are off-chain checks. Issue [#229](https://github.com/midnightntwrk/passport/issues/229)
covers enforcement by the ACC.

To verify owner issuance and reproduce the signing and refusal vectors, use Node 22 with the locked
dependencies installed in `contract/`. Run from that directory.

```sh
node ../docs/mps-mip/mips/grant-authentication-vectors.mjs | cmp - ../docs/mps-mip/mips/grant-authentication-signing-vectors.json
```

## 4. Worked resolver call

A registry stores the owner ACC for a name and the expected I established under this amendment’s §1. It verifies the
actual name against the stored record and constructs the following values from its own circuit inputs.

```text
O = pad32("registry:set_resolver:v1")
D = H(pad32("registry:set_resolver:args:v1") || registered_name_32 || new_resolver_32)
owner.authenticate_with_grant_<arm>(stored_expected_id, O, D)
resolver[registered_name_32] = new_resolver_32
```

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
progression. The MIP signing recipes, key binding, reference custody integration, and node admission
require the checks below.

## 5. Compatibility and conformance for #229

Introduce the companion map and sealed context on a fresh reference deployment. Existing grant IDs,
spending challenges, issue/revoke entry points, and stored spend scopes retain their encodings. A missing
companion record always denies authentication. Do not infer this capability from schema 4 or the
[schema 5 proposed for unshielded transfers](https://github.com/midnightntwrk/passport/pull/226). Assign
the combined deployment's schema identifier against the then-current layout in #229 and advertise the
installed feature and profiles explicitly. Existing deployments and saved grants require no
reinterpretation or implicit migration.

Apply these changes to the base MIP's combined conformance profile.

- **MIP-0033 §12 AUTH-1 and §13 GR-1/2.** Admit the two authentication entry points in this amendment’s §3. Each verifies the key
  against its live grant and matching companion policy in the ACC. Only the device seam may issue that
  pair. No application can turn an authentication result into a grant withdrawal.
- **GR-3/4/7/13/16.** Authentication uses the existing id, issuance, and per-grant nonce. Its signed
  fields and committed policy replace the asset arguments for this operation. Grant use increments the
  nonce and round. The issuer binds the approved operation, audience, deployment, and expiry through the
  authentication issue digest.
- **GR-15/19.** The legacy caller commitment continues to govern spending. Authentication always checks
  the actual immediate caller against the opened audience, even though the legacy commitment in this
  record is zero. The exercised caller, O, and D have the disclosure boundary in this amendment’s §3.

| Case | Required observation |
|---|---|
| Independent signing | Recompute the owner scope digest and signed issuance, and both grantee preimages and signatures from the vectors. Verify them against the compiled entry points and with an independent signer. Flip the owner-approved operation, caller, expiry, or deployment and require rejection. |
| Consumer and credential | For each supported grantee profile, issue a grant, execute a resolver change, and trace the nonce and round. With a second *live* grant to a different key, swap expected id, key, arm, origin, slot, or target ACC. Try a valid signature from the other key. Each substitution fails. Exercise malformed keys/announcements including small- and mixed-order Jubjub, invalid signature scalars, and both valid k1 S forms. Request k1 envelope 1 and verify the authoriser refuses. Issue an opaque envelope-1 id directly and confirm the k256 authentication verifier rejects it. |
| Caller and payload | Exercise one- and two-member audiences, both immediate callers, and both relay directions. Refuse direct/user calls, an unlisted child of a listed parent, a signature for the other listed address, changed operation/name/resolver, and a substituted policy opening. Reject a zero operation in a request, in direct owner issuance, and at use. Reject empty, duplicate, or unsorted audiences and a nonzero padded caller. |
| Replay and lifecycle | Replay the consumed signature, compose two calls at successive nonces, and contend for the same nonce. At most one call using the same nonce can settle. Refuse at the expiry second and admit immediately before it under controlled ledger time. Exercise zero expiry, slot revoke, revoke-all, recovery epoch change, and reissue with nonce reset. Old signatures and old companion entries must fail under the new issuance. Test counter exhaustion and differing N. |
| Off-chain sign-in | Present an otherwise valid MIP-0033 §10 message for a live authentication-only grant and require refusal. Revoke it and issue an ordinary grant with the same id. With the old companion retained, a fresh MIP-0033 §10 message for the new issuance must pass, and the old incarnation must fail. Repeat with the stale companion removed. Refuse an all-false grant with a missing companion. Refuse sign-in if the verifier cannot read the companion state or recognise the layout. |
| Atomicity and authority | Force the registry action to fail after a valid ACC check. Compare pre/post registry state, grant nonce, round, and custody state on failure. On success verify the one application update plus the two specified ACC increments. Refuse authentication on a spending or read-only grant, and refuse withdrawal with an authentication grant. Revoke the authentication grant and successfully issue an ordinary grant at the same id. Authentication must then fail with either an old or a fresh signature. |
| Disclosure and deployment | Inspect call transcripts and issued records for the stated public fields. Report enforcing layers for each case, installed verifier roster, circuit sizes, and reproducible test commands. Record which paths settle on a node and which run only in the simulator, prover, or in-memory ledger. |
