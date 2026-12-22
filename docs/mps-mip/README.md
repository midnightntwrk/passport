# Local MPS and MIP documents

The [standards register](../plans/MIPS.md) owns the publication/status inventory
and canonical links. This directory preserves working drafts, pointers and
historical copies; it does not maintain a second lifecycle register.

## File roles

| Local file | Role and canonical destination |
|---|---|
| [Asset custody MPS](mps/mps-asset-custody-model.md) | Historical copy; upstream MPS-0018. |
| [Domain separation MPS](mps/mps-domain-separation.md) | Historical copy; upstream MPS-0027 / MIP-0021. |
| [Call provenance MPS](mps/mps-call-provenance.md) | Canonical pointer; upstream MPS-0040. |
| [Non-native signature cost MPS](mps/mps-xxxx-non-native-signature-cost.md) | Local draft; in-circuit proving cost of non-native signatures, measured for `k1`/`r1` in Passport #217. Not yet submitted upstream. |
| [Native asset custody MIP](mips/mip-xxxx-native-asset-custody.md) | Historical copy; upstream MIP-0012. |
| [Account authorisation](mips/mip-xxxx-account-authorisation.md) | Canonical pointer; upstream MIP-0013. |
| [Independent device counters](mips/per-device-authorisation-amendment.md) | Local successor draft for MIP-0012, MIP-0013, MIP-0022, MIP-0030, and MIP-0033. Includes [schema 8 signing inputs](mips/per-device-authorisation-amendment.md#schema-8-implementation-in-passport-300) and distinguishes the draft format. [Draft vectors](mips/per-device-authorisation-vectors.json) |
| [Unshielded contract withdrawal amendment](mips/unshielded-contract-withdrawal-amendment.md) | Proposed MIP-0012, MIP-0013, MIP-0030, and MIP-0033 changes for account-to-contract payments. [Passport #223](https://github.com/midnightntwrk/passport/issues/223) tracks local review. |
| [Temporary Jubjub bootstrap amendment](mips/mip-0013-temporary-jubjub-bootstrap-amendment.md) | Local design and reference implementation merged in Passport #215 and #216. [#214](https://github.com/midnightntwrk/passport/issues/214) tracks the upstream amendment. |
| [Account recovery](mips/mip-xxxx-account-recovery.md) | Canonical pointer; upstream MIP-0022. |
| [Signature schemes](mips/mip-xxxx-signature-schemes.md) | Canonical pointer; upstream MIP-0030 supersedes the former general registry draft. |
| [Prover-key regeneration](mips/mip-xxxx-prover-key-regeneration.md) | Canonical pointer; upstream MIP-0020 under MPS-0039. |
| [Scoped grants](mips/mip-xxxx-scoped-grants.md) | Historical draft. [Accepted MIP-0033](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0033-scoped-grants.md) is canonical. The [schema 8 wallet](../../contract/README.md#device-ids) follows a [proposed change to GR-2](mips/per-device-authorisation-amendment.md#4-grants-reissue-and-removal). |
| [Grant key authentication amendment](mips/mip-0033-grant-key-authentication-amendment.md) | Schema 6 implements caller-scoped grant authentication. The proposed extension covers on-chain use of grants held by the removed device's key. [Schema-6 implementation](https://github.com/midnightntwrk/passport/pull/233) · [Upstream review #230](https://github.com/midnightntwrk/passport/issues/230) |

The [Passport shielded withdrawal rules](../../contract/README.md#shielded-withdrawal-rules)
specify the local colour check for owners and grantees. Positive amounts
and restrictions on self-addressed contract transfers extend MIP-0033
§6.2 step 5 for the Passport profile only.

The broader [circuit-artefact reproducibility draft (PR #172)](https://github.com/midnightntwrk/passport/pull/172)
is reviewed separately and is not included here. It extends beyond published
MIP-0020; historical measurements retain their original scope.

## Working rules

Numbered upstream documents are canonical even where a historical local copy
has an unnumbered Draft header. Preserve those copies and anchors for
provenance; use the visible upstream pointer for normative interpretation.
Pointers retain former filenames to keep incoming links valid. They are not
full snapshots and must not be cited for sections they no longer contain.

Unnumbered drafts remain editable. Preserve explicit open questions and
evidence limits. A draft header does not establish publication, acceptance,
implementation or deployment. Local amendments may stage proposed changes to
numbered standards with an explicit pinned upstream base and validation plan;
they do not supersede canonical text. Adoption of normative changes belongs
upstream; record local implementation differences in the reference
README and arc42. Consult the standards register and MIP-0001 before submission.
