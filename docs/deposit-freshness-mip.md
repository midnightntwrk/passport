# Deposit concurrency and the custody MIPs

**Recommendation.** Hold the per-device and payment submissions for a joint
freshness review. All five MIPs were **Accepted** at
[upstream main `4aa830b`](https://github.com/midnightntwrk/midnight-improvement-proposals/tree/4aa830bf8105d6f0cfbaf70a95be265a55438989)
on 19 December 2026. This local assessment proposes changes for review.
It changes no upstream text or status.

The [reference design](../contract/DEPOSIT-FRESHNESS.md) builds on
[#300](https://github.com/midnightntwrk/passport/pull/300), the
[merged schema 9 recovery change](https://github.com/midnightntwrk/passport/pull/359)
and the [shielded withdrawal checks](https://github.com/midnightntwrk/passport/pull/360).
It separates three questions that a wallet must answer independently.

* **Is the approval still valid?** Check its authority, nonce, exact
  signed inputs and relevant record versions. A deposit consumes none
  of them. An expired outer transaction can leave a usable signature.
* **Can the prepared transaction still execute?** Check its actual
  ledger reads, inputs, time bounds and resource budget. A new balance
  or inbox entry can invalidate the write limit or deletion credit even
  when all reads still match.
* **What settled?** Use finalised block, transaction and call order.
  Check the account's round delta against committed state-changing calls,
  including multiple calls in one transaction. A round alone cannot
  identify the winning call, prove payment or establish a fee. Indexers
  should use the recorded `issued_at`, `view_revision` and
  `recovery_revision` fields directly. None is an account round.

## Normative changes and readiness

### [MIP-0012 · Custody](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0012-native-asset-custody.md)

Sections 3–4 give `round: Uint<64>` both an observer role and a replay
role. They rely on the transaction pinning pre-state even for a
witness-only gate. Replace this assumption with an explicit obligation
for each authorisation mechanism to constrain and consume its own
freshness state. Transferable approvals must sign it. Specify a checked
64-bit `Counter` increment at execution, without recording an expected
old value. Retain §7 INV-7 and the deposit, spend and rotation increments.
Each successful call contributes one. A rolled-back call contributes zero.
An increment at the maximum must fail atomically. An exhausted observer
counter would leave all state-changing calls unavailable.

Revisit readiness of the custody seam before Active. Preserve INV-8 and
§§5–6 pending separate designs for same-colour mirror contention
and ordinal inbox writes. Both affect §3. A deferred credit scheme
needs solvency and reconciliation rules. Changing inbox keys needs discovery,
ordering, privacy and migration rules. Incrementing the count alone still
leaves the writer needing an ordinal.

### [MIP-0013 · Account authorisation](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0013-account-authorisation.md)

Sections 3–5, 8 and AUTH-2 use a shared `auth_nonce`. Carry R4 and AUTH-8
forward with one nonce per live enrolment in its epoch. Keep AUTH-3 and
AUTH-10 binding the precise operation and consumed inputs. Enforce single
use even when two calls were prepared before a deposit. Keep §3.2's
one-time bootstrap independent of round and preserve AUTH-6 and AUTH-11
on recovery. Clarify that owner change backfill is gated in this profile.

Reconsider combined conformance before Active. The public enrolment IDs
and issuer links inherited from #300 already depart from AUTH-9.
Changing ordering adds no device handle. The privacy trade-off of that
earlier proposal still needs express agreement.

### [MIP-0022 · Recovery](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0022-account-recovery.md)

Revise §§5–6, 8 and the test expectations for the shared nonce. Increase
`recovery_revision` once on publication, submission, veto and finalisation.
Submission must reserve one further recovery revision to clear the
attempt. Bind both signatures to the prior recovery revision, the
viewing revision, successor, epoch and signed upper time bound. Only
viewing-key rotation advances `view_revision`.
Ordinary activity leaves a co-signed submission usable within its bound.

Any live device may veto the current revision without inspecting pending
payload contents or meeting a cancellation deadline. Once the window
elapses, permissionless finalisation can win the race. Each outcome
invalidates the competing transcript, even if a later attempt repeats
the payload. Retain atomic retirement of all old devices under REC-8.
Carry forward [#359's v2 hashes and point checks](mps-mip/mips/mip-xxxx-account-recovery.md#schema-9-recovery-key-commitments)
as a separate change to §§2, 6, 8 and 10. It moves successor point
validation to submission. Finalisation promotes the pending digest.

Prioritise REC-9 review before Active. Require prepared veto tests through
both deposit paths, stale replay rejection, an elapsed-window race and
wallet recovery from budget failure. Removing a shared read cannot
guarantee observation or inclusion within the window.

### [MIP-0030 · Signing profiles](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0030-ecdsa-account-authorisation.md)

Section 2's device preimage uses the account nonce. Publish the selected
device nonce and operation-specific revisions in the combined profile.
Retain the grant incarnation and grant nonce, k1 envelopes and §3 r1
rules. WebAuthn sign count supplies no freshness. The ordering change
alone needs no new signature field. Recheck typed recipes and independent
vectors before Active, including JubJub under MIP-0013. Apply §4's domain
and migration rules to any actual preimage change.

### [MIP-0033 · Scoped grants](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0033-scoped-grants.md)

Sections 4.1 and 7.1 derive `issued_at` from the post-call owner nonce.
Specify a checked, account-wide `grant_issuance` serial for both grant
kinds. Increment only on issue, never reset it, and store that new value
as `issued_at`. Independent issues can contend. Reusing a device nonce or
resetting a per-ID serial could repeat a signed incarnation after removal,
revoke-all or recovery. Uses bind ID, incarnation and grant nonce. A
revocation targets the issuance across uses and expires on replacement.

Preserve GR-4 through GR-6, GR-8, GR-9 and GR-13. Reconcile issuer
membership with §§7.3, 12 and GR-10. Revisit readiness of the combined
profile and test cross-kind replacement and equal issuer nonces. The
prior GR-2 same-key policy difference remains unresolved. These counters
add no key or identifier. A snapshot now exposes aggregate counts of
successful issues across resets, viewing-key rotations and recovery
transitions, already derivable from public call history. Review this
visibility under GR-15 and the account privacy requirements.

## Local drafts to reconcile before submission

* [Per-device amendment](mps-mip/mips/per-device-authorisation-amendment.md),
  §§1, 3–7. Retain the schema 8 table as history. Replace every assignment
  from the post-call round with the relevant independent version above.
  Update examples, retry guidance and vectors with deposits between
  version changes. Distinguish the proposed flat encoding from Passport's
  nested challenge. Update the [authentication-grant draft](mps-mip/mips/mip-0033-grant-key-authentication-amendment.md)
  to use the same issuance source and exhaustion tests.
* [Unshielded contract payment amendment](mps-mip/mips/unshielded-contract-withdrawal-amendment.md),
  §§1–3 and conformance cases. Replace the mandatory stop on either round
  change. Prepare both roots again at one indexed block, checking both
  verifiers, the unchanged payer balance for this colour, solvency and
  current authority. Reuse approval only for
  identical signed inputs and valid authority. Resolve uncertain outcomes
  before trying again. Preserve atomic debit and credit. A fallible
  execution can still incur fees on conflict. Update the account nonce,
  grant issuance examples and supported payee versions together.

## Release decisions

The proposal is to review and test the reference implementation while
standards work continues. Merging it leaves upstream status unchanged.
Before claiming schema 10 conformance, releasing it as a
conforming profile or recommending migration on that basis, obtain
acceptance of the required successor MIPs and check the implementation
against their criteria.

MIP-0012 §8, MIP-0013 §10 and MIP-0033 §14 require successor MIPs listing
their predecessors in `Replaces` for substantive changes. Agree the
coordinated scope with editors, including a MIP-0030 conformance delta,
MIP-0022 versioning, exhaustion behaviour, privacy and wallet retry policy.
Require both offline transcript and finalised node evidence for the exact
verifier roster. Concurrency evidence alone cannot satisfy all five
documents' Active criteria.

The combined schema 10 build keeps #360's selected-coin and grant-bound
checks and its pre-connection bundle fingerprint. Its schema 9 verifier IDs
and proof receipts remain historical. A fresh schema 10 deployment needs its
own matching generated runtime, keys and private store; the schema 9 proof
receipts do not establish proof verification for the combined roster. The
[schema 10 account-proof run](../contract/DEPOSIT-FRESHNESS.md#combined-shielded-account-proofs)
generated all 24 shielded withdrawal proofs with the combined keys. It does
not establish native Zswap proof admission or settlement.

The 64-bit round remains readable as a `bigint`. The additional issuance
cell changes the full layout in schema 10. A verifier swap cannot initialise
that state safely. Deploy a fresh account with matching keys, verify it,
set up independent recovery, deliberately transfer custody and reissue
grants. Preserve old readers and credentials until reconciliation completes.
Never transplant signatures, pending attempts or deployment checkpoints.
