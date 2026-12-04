# Local MPS and MIP documents

The [standards register](../plans/MIPS.md) owns the publication/status inventory
and canonical links. This directory preserves working drafts, pointers, and
historical copies.

## File roles

| Local file | Role and canonical destination |
|---|---|
| [Asset custody MPS](mps/mps-asset-custody-model.md) | Historical copy; upstream MPS-0018. |
| [Domain separation MPS](mps/mps-domain-separation.md) | Historical copy; upstream MPS-0027 / MIP-0021. |
| [Call provenance MPS](mps/mps-call-provenance.md) | Canonical pointer; upstream MPS-0040. |
| [Non-native signature cost MPS](mps/mps-xxxx-non-native-signature-cost.md) | Historical working copy of upstream MPS-0052. |
| [Continuity of custody during a post-quantum migration](mps/mps-xxxx-post-quantum-custody-migration.md) | Unnumbered local draft on holder migration, recovery, outstanding grants, and confidential access. |
| [Native asset custody MIP](mips/mip-xxxx-native-asset-custody.md) | Historical copy; upstream MIP-0012. |
| [Account authorisation](mips/mip-xxxx-account-authorisation.md) | Canonical pointer; upstream MIP-0013. |
| [Unshielded contract withdrawal amendment](mips/unshielded-contract-withdrawal-amendment.md) | Proposed MIP-0012, MIP-0013, MIP-0030, and MIP-0033 changes for account-to-contract payments. [Passport #223](https://github.com/midnightntwrk/passport/issues/223) tracks local review. |
| [Temporary Jubjub bootstrap amendment](mips/mip-0013-temporary-jubjub-bootstrap-amendment.md) | Local design and reference implementation merged in Passport #215 and #216. Canonical MIP-0013 includes the temporary bootstrap. [Upstream merge #451](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/451) · [Completed Passport handoff #214](https://github.com/midnightntwrk/passport/issues/214) |
| [Account recovery](mips/mip-xxxx-account-recovery.md) | Canonical pointer; upstream MIP-0022. |
| [Signature schemes](mips/mip-xxxx-signature-schemes.md) | Canonical pointer; upstream MIP-0030 supersedes the former general registry draft. |
| [Prover-key regeneration](mips/mip-xxxx-prover-key-regeneration.md) | Canonical pointer; upstream MIP-0020 under MPS-0039. |
| [Scoped grants](mips/mip-xxxx-scoped-grants.md) | Local working copy covering spending scope, the grant lifecycle, the connection ceremony, CAIP-25 carriage (§11.1), and Open Wallet Standard policy mapping (§11.2). [Canonical MIP-0033](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0033-scoped-grants.md) |
| [Grant key authentication amendment](mips/mip-0033-grant-key-authentication-amendment.md) | Schema 6 implements caller-scoped grant authentication. The proposed extension covers on-chain use of grants held by the removed device's key. [Schema-6 implementation](https://github.com/midnightntwrk/passport/pull/233) · [Upstream review #230](https://github.com/midnightntwrk/passport/issues/230) |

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
implementation, or deployment. Local amendments may stage proposed changes to
numbered standards with an explicit pinned upstream base and validation plan;
they do not supersede canonical text. Adoption of normative changes belongs
upstream; record local implementation differences in the reference
README and arc42. Consult the standards register and MIP-0001 before submission.
