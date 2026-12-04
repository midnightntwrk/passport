# MIP-0013 · Multi-key Account Authorisation for Custody Contracts

The [upstream MIP-0013](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0013-account-authorisation.md) is canonical. This former
working-draft path is retained so existing links continue to resolve.

The recovery review below is dated **2026/11/06**. The bootstrap status was
checked against the canonical revision on **2026/12/04**.

Status: **Proposed**. [Upstream #385](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/385), merged 15 October,
amends section 8 and AUTH-6 alongside MIP-0022: recovery finalisation must
atomically retire all prior device entries and install only the authorised
successor. Opaque entries with unchecked epochs must be cleared or subject to
an equivalent contract-assigned registration-epoch check. An epoch bump alone
is insufficient; entries enrolled during the pending phase are included.

[Passport #183](https://github.com/midnightntwrk/passport/pull/183) implements the reset.
The [23 October combined-account record](../../../contract/GRANTS-COMPLETION.md)
includes two corrected recoveries on-node, with source matching main `fc19e47`.
It reused matching cached keys after textual ZKIR comparison. Clean key
regeneration and the expanded adversarial retirement matrix remain separate.
Existing deployments need the corrected verifier or migration; publication
changes no deployed state. Individual-device revocation (erratum 8) remains
open and was not fixed by either grant schema version.

The boot-commitment activation design (erratum 2, upstream #250) is now in
canonical §3. See the [standards register](../../plans/MIPS.md) for the pinned
upstream revision and remaining compatibility/review work.

## Local bootstrap amendment

[Temporary Jubjub bootstrap authority](mip-0013-temporary-jubjub-bootstrap-amendment.md)
specifies deployment before passkey registration and signed activation of
the later passkey. Passport merged the design in [#215](https://github.com/midnightntwrk/passport/pull/215)
and the reference implementation and evidence in [#216](https://github.com/midnightntwrk/passport/pull/216).
Upstream merged mode 1 into canonical §3 on 2026/11/30. Passport closed its
handoff issue on 2026/12/01. [Canonical amendment #451](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/451) · [Passport handoff #214](https://github.com/midnightntwrk/passport/issues/214)

See the [standards pipeline](../../plans/MIPS.md) and
[development status](../../plans/STATUS.md) for remaining work.
