# MIP-0022 · Recovery Paths for Custody Accounts

The [upstream MIP-0022](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0022-account-recovery.md) is canonical. This former
working-draft path is retained so existing links continue to resolve.

Last reconciled: **2026/11/06**.

Published as **Proposed** through [upstream #339](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/339).
Authors: Nicolas Di Prima and Raphael Toledo. [Upstream #385](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/385)
amends finalisation and REC-8 to require atomic retirement of all prior device
entries, including entries enrolled during recovery's pending phase.

The signature-based two-phase reference is merged in [#165](https://github.com/midnightntwrk/passport/pull/165);
the device-set reset is merged in [#183](https://github.com/midnightntwrk/passport/pull/183). The [23 October combined-account record](../../../contract/GRANTS-COMPLETION.md)
now proves two corrected recoveries on-node with source matching main `fc19e47`.
That run reused matching cached keys after textual ZKIR comparison. The
[18 December schema 8 run](../../../contract/evidence/device-recovery/README.md)
used freshly generated keys and exercised veto and finalisation. Expanded
retirement cases remain. Multi-session cryptographic review, guardian transport,
interoperability and viewing-wrap freshness/rotation remain under [#62](https://github.com/midnightntwrk/passport/issues/62).

### Schema 9 recovery key commitments

This is a Passport reference change to the MIP-0022 profile. Schema 9
requires recovery artefact version 2. The BUSS share derivation and wrap
container stay at v1. A schema 8 deployment already published its points.
Move to a fresh account with an independent recovery secret.

For JubJub, let `P = (s mod r_J) G`. Define `tag(t)` as SHA-256 of the
ASCII string padded on the right with zeroes to 64 bytes. The commitment
is the full 32-byte digest

```text
H(P) = SHA-256(tag("midnight:account:recovery:key:jubjub:v1") ||
              LE32(P.x) || LE32(P.y))
```

Each coordinate occupies 32 bytes in little-endian order. Both
`recovery_key_hash` and `pending_recovery_key_hash` use this format.
Zero is reserved for an empty pending slot. The constructor, publication
and submission reject it as a key commitment. Finalisation checks this
invariant again before promoting the pending value. The constructor takes
only the birth hash. The client checks reconstruction candidates by hashing
their derived points. Scalar reduction can produce aliases, so clients
must still authenticate the wrap with the original secret.

- All three owner arms sign `H(P)` in the session payload in place of
  the point, with `v2` replacing `v1` in each publication tag. The
  circuit validates the private point and computes the digest it stores.
- `recover_submit` takes the current point as its final private argument.
  It checks the opening, validates the current and successor points,
  rejects reuse, and checks both signatures. The submission tag is
  `midnight:account:recovery:submit:v2`. In the schema 8 challenge order,
  replace `P` and `P'` with `H(P)` and `H(P')`. Both nonce points, the
  successor device, epoch, revisions and time bound remain signed.
  [Independent SHA-256 vectors](../../../contract/src/tests/recovery-offline.ts)
  cover the encoding.
- The pending record holds `H(P')`. Cancellation clears it, and
  permissionless finalisation installs it. Neither operation needs the
  opening. The approval lifetime below still applies.

The birth commitment is part of the initial state from which the account
address is derived. Including that address in the commitment would create
a circular dependency. Approvals bind the account separately.

The digest is deterministic. Reusing a point is linkable and anyone who
already knows it can test it. A delegated prover sees the points during
publication and submission. Use private proving and fresh, high-entropy
keys. This reduces exposure to future quantum attacks on public points.
It does not make the signature scheme or proof system post-quantum.

The ledger slots can accommodate a digest of a key of any width. The
implemented recovery signer and successor device are still JubJub.
P-256 and secp256k1 owners can publish or veto a session. Using either
curve or a post-quantum signature for recovery itself needs a distinct
scheme tag, canonical key encoding, secret derivation, validation and
signature verification circuits, and matching signer and test vectors.

### Schema 8 recovery approvals in Passport

The [proposed MIP-0022 amendment](per-device-authorisation-amendment.md#5-recovery-viewing-keys-and-cancellation)
separates recovery from device activity. In Passport schema 8, spending,
managing grants, adding or removing a device, and rotating a device key
leave an outstanding co-signature valid. A holder can submit the bundle
through `now_upper` inclusive if `device_epoch`, `recovery_revision` and
`view_revision` still match. Publishing a session or rotating the account
encryption key invalidates the unsubmitted bundle.

A schema 10 deployment whose `recover_submit` verifier matches account bundle
`sha256:1078d802f9ce30a1b8300efff009854eda1d3e20cc09e508fea487f4ae51051d`
also requires `now_upper <= block_time + 3600`, which limits a bundle to the
hour before its deadline. The deadline is fixed when the recovery secret
signs, so collecting shares and reconstructing the secret are not timed.
Only the submission must land in that hour. A bundle that misses its
deadline needs fresh signatures over a new one. Schema 8, schema 9 and
earlier schema 10 deployments keep the unbounded check.

After submission, monitor the pending record and explicitly veto an
unwanted attempt from a live device. Confirm cancellation before
`now_upper + veto_window`, when permissionless finalisation becomes
possible. Cancellation advances the recovery revision, so resubmission
requires fresh signatures. See the [wallet guidance](../../../contract/README.md#signed-and-pending-recovery).

See the [standards pipeline](../../plans/MIPS.md) and
[development status](../../plans/STATUS.md) for remaining work.
