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

### Schema 8 recovery approvals in Passport

The [proposed MIP-0022 amendment](per-device-authorisation-amendment.md#5-recovery-viewing-keys-and-cancellation)
separates recovery from device activity. In Passport schema 8, spending,
managing grants, adding or removing a device, and rotating a device key
leave an outstanding co-signature valid. A holder can submit the bundle
through `now_upper` inclusive if `device_epoch`, `recovery_revision` and
`view_revision` still match. Publishing a session or rotating the account
encryption key invalidates the unsubmitted bundle.

After submission, monitor the pending record and explicitly veto an
unwanted attempt from a live device. Confirm cancellation before
`now_upper + veto_window`, when permissionless finalisation becomes
possible. Cancellation advances the recovery revision, so resubmission
requires fresh signatures. See the [wallet guidance](../../../contract/README.md#signed-and-pending-recovery).

See the [standards pipeline](../../plans/MIPS.md) and
[development status](../../plans/STATUS.md) for remaining work.
