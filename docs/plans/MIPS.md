# Midnight Passport — Standards register

This is the single local register of standards Passport authors, adopts, or
depends on. Upstream owns normative text and lifecycle; [arc42](../arc42.md)
owns the architectural overview. [Local file roles](../mps-mip/README.md)
distinguish pointers, historical copies, local amendments, and working drafts.

The canonical titles and statuses in both tables were verified on 2026/12/04.
Each row links to the upstream document at that revision. Passport implementation
evidence is dated separately below. [Standards snapshot at `700fa2cc`](https://github.com/midnightntwrk/midnight-improvement-proposals/tree/700fa2cc91e34f061494468b1a60e2b84ed77d3c)

## Published standards and problem statements

| Canonical document | Status at reviewed revision | Passport role |
|---|---|---|
| [MPS-0018 — Multi-key Account Custody for Midnight-Native Assets](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mps/mps-0018-asset-custody-model.md) | Proposed | C1, C4, C14; custody problem addressed by MIP-0012/0013/0022. |
| [MPS-0027 — Domain Separation for Midnight Hash Constructions](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mps/mps-0027-domain-separation.md) | Proposed | C8; problem statement for MIP-0021. |
| [MPS-0039 — Calling a Contract Requires Its Full Compiled Artifacts](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mps/mps-0039-lightweight-contract-interaction.md) | Proposed | C6; heavy artefact distribution, including the prover-key problem addressed by MIP-0020. |
| [MPS-0040 — Cross-Contract Call Provenance in Compact Circuits](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mps/mps-0040-cross-contract-call-provenance.md) | Proposed | C1, C2, C12; callee-side authority and immediate caller identity. |
| [MPS-0050 — Post-Quantum Confidentiality for Zswap](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mps/mps-0050-post-quantum-confidentiality-zswap.md) | Proposed | Ledger confidentiality of shielded outputs. Passport also reviews its inbox and delegated viewing capabilities. |
| [MPS-0051 — Post-Quantum Spending Authorization for Unshielded Outputs](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mps/mps-0051-post-quantum-spending-authorization.md) | Proposed | Ledger-level unshielded spending authority. Passport account credentials have a separate authorisation policy. |
| [MPS-0052 — Proving Cost of Non-Native Signature Verification](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mps/mps-0052-non-native-signature-cost.md) | Proposed | Cost of signature verification inside account circuits, informed by Passport measurements. |
| [MIP-0012 — Contract Custody of Midnight-Native Assets](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0012-native-asset-custody.md) | Proposed | C4, C1; custody and abstract authorisation seam. |
| [MIP-0013 — Multi-key Account Authorisation for Custody Contracts](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0013-account-authorisation.md) | Proposed | C1, C5; bootstrap, the device authority lifecycle, and the mandatory recovery gate. |
| [MIP-0020 — On-Demand Prover Keys from Bundled ZKIR](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0020-prover-key-regeneration.md) | Proposed | C6; deterministic regeneration and toolchain compatibility. |
| [MIP-0021 — Domain-Separation Convention](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0021-domain-separation.md) | Proposed | C8; decentralised convention, explicitly not a central registry. |
| [MIP-0022 — Recovery Paths for Custody Accounts](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0022-account-recovery.md) | Proposed | C13, C14, C15; recovery authorisation, control, and viewing capability. |
| [MIP-0030 — ECDSA Authorisation for Custody Accounts](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0030-ecdsa-account-authorisation.md) | Proposed | C5, C9; k1 signing envelopes and r1 bounded WebAuthn verification. Replaces the former local general scheme-registry draft; no k1 sunset policy. |
| [MIP-0033 — Scoped Grants and dApp Connection for Custody Accounts](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0033-scoped-grants.md) | Proposed | C10–C12 and C23. Bounded spending grants, the connection ceremony, CAIP-25 carriage, and Open Wallet Standard mapping. |

## Adopted standards and adjacent dependencies

| Canonical document | Status at reviewed revision | Boundary |
|---|---|---|
| [MIP-0003 — ECDSA signature support](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0003-ecdsa-support.md) | Accepted | Ledger-level secp256k1 support, distinct from in-circuit authorisation and wallet derivation. |
| [MIP-0007 — Midnight Name Service — Canonical Registry and Resolver Standard](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0007-name-service-registry-and-resolver.md) | Proposed | Passport adopts this naming direction; `passport.night` issuance and contract-owned-name integration remain dependencies. |
| [MIP-0008 — CAIP-2 Network Identifiers for Midnight](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0008-caip-2-network-identifiers.md) | Draft | Network identifier framing; examples are not a ratified registry. |
| [MIP-0025 — Managed Private State and Capsule Runtime](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0025-capsule-runtime.md) | Draft | Adjacent managed-state/client architecture proposal; not an implemented Passport runtime or an adoption decision. |

## Implementation and conformance boundary

The 2026/11/06 Passport implementation snapshot used **schema v3, 52 non-pure
circuits, and JubJub, k256, and p256 arms**. The observations in this section
refer to that baseline. [Reference contract at `fc19e47`](https://github.com/midnightntwrk/passport/blob/fc19e471536febb2133f20e817847251622dcdf5/contract/README.md)

That account includes signature-gated two-phase recovery and caller-bound grants.
P-256 uses the bounded `wa-json134` profile; Compact 0.35 already supplies
native P-256. Browser coverage, general WebAuthn interoperability, and a
complete product remain separate claims.

- **Bootstrap:** the historical account used a boot commitment followed by
  post-deploy activation. Upstream #250 incorporated this fixed-key design
  into MIP-0013 §3. The later temporary-key flow has its own
  [implementation and evidence record](#temporary-jubjub-bootstrap-authority).
- **Recovery:** the old branch's absent entry point was a gap against
  MIP-0013 §8's MUST. The reviewed account implements the entry points and #183's atomic
  device-set reset. [2026/10/23 evidence](../../contract/GRANTS-COMPLETION.md)
  covers two on-node recoveries with source matching this baseline. Matching
  cached keys were used after textual ZKIR comparison; this is not clean
  key regeneration or the expanded adversarial retirement matrix. Erratum 7
  and I-5.4 require retirement even for pre-planted future-epoch entries or
  entries added while recovery is pending.
- **Individual removal:** erratum 8 remains open. A device can have enrolled
  more than one entry; removing an entry is not identity-wide revocation.
  The device-identity remedy belongs to MIP-0013's design/review work, not a
  delivered scoped-grants feature. Neither the v2 grant schema nor v3
  caller binding implements that remedy. Removing a device also leaves its
  grants valid. Section 7.3 of the local scoped-grants working copy requires the client to call
  `revoke_all_grants` in the same transaction or immediately afterwards when
  compromise is suspected.
- **Scheme naming:** code `k256` maps to MIP-0030 `k1`, and `p256` to `r1`.
  Canonical boot/device tags are `k1:v2` / `r1:v2`; operation tags use v1.
  The former local v1 boot/device registry is superseded, not an alternative
  interoperable encoding.
- **Domain separation:** MIP-0021 is verified Proposed. Since 2026/11/18
  (upstream `eb626647`) its convention reserves `mip-NNNN:` for MIP-defined
  constructions, and the #212 amendment uses it for its new tags. That
  namespace, the version syntax, and the no-trailing-zero rule require
  explicit compatibility work for existing Passport domain bytes. The old central
  registry design in C8 is not adopted upstream. See
  [ADR-0001](../adrs/0001-domain-separation-registry.md); do not silently
  change cryptographic constants to make prose appear conformant.
- **Provenance:** the current account reads immediate caller identity through
  the Compact kernel. A successful call does not establish the calling
  circuit, and a caller contract can lend its identity through permissive
  entry points. Naming integration still needs its own validation.

The [contract README](../../contract/README.md) owns detailed limitations;
publication and a passing reference test do not establish full conformance,
cryptographic review, or safety of an existing deployment.

## Local drafts and evidence

### Unshielded transfers between accounts

Passport #223 tracks a proposed local amendment for device- and grant-authorised
account-to-contract payments. The draft pins MIP-0012, MIP-0013,
MIP-0030, and MIP-0033 at `6c5d9f0a`. Two-account settlement evidence is due in
#224, followed by upstream reconciliation in #225.
[Local amendment](../mps-mip/mips/unshielded-contract-withdrawal-amendment.md) · [Tracking issue #223](https://github.com/midnightntwrk/passport/issues/223)

### Temporary Jubjub bootstrap authority

The [local amendment](../mps-mip/mips/mip-0013-temporary-jubjub-bootstrap-amendment.md)
pins the original MIP-0013 design baseline and companion specifications at upstream
[`eb626647`](https://github.com/midnightntwrk/midnight-improvement-proposals/tree/eb626647515e1b66916869052fc8e5d23744004c).
Passport merged the design on 2026/11/24 in [#215](https://github.com/midnightntwrk/passport/pull/215)
and the reference implementation on 2026/11/29 in [#216](https://github.com/midnightntwrk/passport/pull/216).
Upstream merged the temporary Jubjub bootstrap amendment on 2026/11/30. At the
2026/12/04 snapshot, MIP-0013 is Proposed and specifies both fixed-key bootstrap
and installation of the first passkey using a temporary Jubjub key. Existing
deployments use their installed verifier keys. [Upstream merge #451](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/451) · [MIP-0013](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0013-account-authorisation.md)
The [flow](../protocol-flows/02-temporary-jubjub-bootstrap.md)
uses the deployed address to register the first passkey. The evidence map
records the software-authenticator node run, circuit measurements, and coverage
limits. The later lost-receipt and history-confirmation paths have offline
client coverage only. [Evidence map](../../contract/evidence/signed-bootstrap/README.md) · [Resume tests](https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-resume.ts)

Passport closed its upstream handoff on 2026/12/01. The SDK has a separate product
integration record. [Passport handoff #214](https://github.com/midnightntwrk/passport/issues/214) · [SDK #140](https://github.com/midnightntwrk/midnight-passport-sdk/issues/140)

### Scoped grants and dApp connection

MIP-0033 is the canonical scoped-grants specification and was Proposed at the
2026/12/04 snapshot. Passport retains its local working copy for C10–C12 and C23.
It covers bounded spending, the grant lifecycle, redirect consent, sign-in, and
viewing-key handoff. Both texts specify CAIP-25 `scopedProperties` carriage in
§11.1 and Open Wallet Standard (OWS) policy mapping in §11.2.
[Canonical MIP-0033](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0033-scoped-grants.md) · [Local working copy](../mps-mip/mips/mip-xxxx-scoped-grants.md#11-ecosystem-carriage)

The wallet delivers a viewing capability when the holder grants read access.
The ledger enforces the spending limits. Request proofs sign the transmitted
bytes without JSON canonicalisation. Transport and discovery integration, interoperability,
and standards acceptance remain open. [Passport review #195](https://github.com/midnightntwrk/passport/pull/195)

The local MIP-0033 amendment defines caller-scoped authentication for non-payment operations.
Passport completed the local review and merged the schema-6 reference implementation.
The proposed extension specifies when grants held by the removed device's key lose
on-chain spending and authentication authority. Issue #230 tracks review of these
changes for upstream submission. [Local amendment](../mps-mip/mips/mip-0033-grant-key-authentication-amendment.md) · [Parent #227](https://github.com/midnightntwrk/passport/issues/227) · [Local review #228](https://github.com/midnightntwrk/passport/issues/228) · [Implementation #229](https://github.com/midnightntwrk/passport/issues/229) · [Upstream review #230](https://github.com/midnightntwrk/passport/issues/230)

[E1](../../contract/GRANTS-E1.md), [E2/E4](../../contract/GRANTS-E2.md),
[E3](../../contract/GRANTS-E3.md), and the
[combined-account record](../../contract/GRANTS-COMPLETION.md) retain their
run-specific coverage. The E4 addendum records funded unshielded grant spends
on node for JubJub/k256; the 2026/10/23 run adds P-256 unshielded grants.
Successful P-256 forwarded/shielded grant spends are outside that combined run.
The E2 missing pre-grants deployment control remains a limitation of that
specific evidence group; later runs must not silently erase it.

### Circuit artefact identity, provenance, and reproducibility

The broader [circuit-artefact MPS draft (PR #172)](https://github.com/midnightntwrk/passport/pull/172)
is reviewed separately. This documentation change links to that review and
does not include or absorb the draft. Its unnumbered Proposed header does not
establish upstream submission.
MPS-0039 and MIP-0020 cover the published footprint/regeneration work; producer
identity and broader provenance questions remain distinct. The
[proving-key experiment](../../experiments/proving-key-regeneration/README.md)
is present on main. Its historical 30-circuit measurements are not measurements
of the later 52-circuit baseline.

### Proving cost of non-native signature verification

Upstream merged the non-native signature cost problem statement as **MPS-0052,
Proposed**, on 2026/12/01. The local unnumbered file preserves the Passport
working text. [Canonical MPS-0052](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mps/mps-0052-non-native-signature-cost.md) · [Upstream #456](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/456) · [Account benchmark](../../experiments/acc-profile/README.md)

### Post-quantum migration of Passport custody

The unnumbered [local custody migration MPS](../mps-mip/mps/mps-xxxx-post-quantum-custody-migration.md)
asks how a holder keeps control of funds, delegated rights, and viewing access while
retiring classical credentials. The roadmap tracks the decision about pre-release design
and any continuity commitments. [Passport roadmap #240](https://github.com/midnightntwrk/passport/issues/240)

**Proposed work order for Passport**

1. **Decide the release and enrolment policy.** Inventory released accounts, balances, partner commitments, fixed deployments, and encrypted data lifetimes. If every account is disposable and no continuity commitment exists, Passport can change the design before release. Define the PQ authorisation criterion for new high-value accounts. Check the HTTPS endpoints' CA chains before Chrome's planned change on 2027/03/15. [Release decision #241](https://github.com/midnightntwrk/passport/issues/241) · [HTTPS check #248](https://github.com/midnightntwrk/passport/issues/248)
2. **Prove a funded operation and recovery.** Start with a fresh test account under either release path. Build on the ML-DSA-65 experiment, exercise enrolment, action binding, replay rejection, key replacement, and device-loss recovery, and measure proof time, peak RAM, and key sizes. Test browser and alternative-device support separately. In parallel, evaluate versioned PQ key establishment for new inbox and grant ciphertexts. [Signature experiment #237](https://github.com/midnightntwrk/passport/pull/237) · [Funded milestone #243](https://github.com/midnightntwrk/passport/issues/243)
3. **Rehearse legacy retirement if a cohort requires continuity.** For that cohort, test an interrupted funded migration with outstanding grants and a pending recovery, restore viewing access, and check every legacy and downgrade path. Use the evidence to determine support for offline holders and fixed deployments before recommending a cutoff. Track network and Compact dependencies when stating security claims. [Conditional rehearsal #249](https://github.com/midnightntwrk/passport/issues/249) · [Network migration proposal](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/448) · [Compact verifier proposal](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/450)

## Remaining proposal and review scopes

- Connection transport/discovery and privacy-preserving sign-in integration
  (C23), building on the carriage and policy mapping defined by MIP-0033.
- Credentials (C18–C21): attestation trees, selective disclosure, and nullifiers.
- PRF-to-device-key portability (C9), separate from direct P-256 WebAuthn.
- MIP-0030 typed recipes/vectors, UV policy across accepting verifiers,
  key/scalar enforcement mapping, and cryptographic review.
- Recovery multi-session cryptography, guardian transport/liveness,
  interoperability, and viewing-wrap freshness/rotation.
- Supported SDK/WASM key-regeneration APIs, compatible profiles, and vectors.

Recovery, domain separation, ECDSA authorisation, provenance, and on-demand
prover keys are no longer unclaimed publication slots. Acceptance and
integration gates remain even after a proposal receives a number.

## Process and maintenance

Follow [MIP-0001](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0001-mip-process.md)
and the upstream templates. Keep lifecycle observations here with a date and
pinned source. Historical snapshots retain their body and section anchors;
canonical pointers should point directly upstream. New normative changes
belong upstream, with local differences recorded in arc42 and the contract
reference. Local `xxxx` filenames do not assign numbers.

Earlier internal labels map as follows: MIP-3A → MIP-0012; MIP-3B → MIP-0013;
MIP-4 → MIP-0022; STD-03 → MPS-0027 / MIP-0021; MIP-8 / STD-06 → MIP-0007
adoption; MIP-9 → MIP-0030. MIP-5, MIP-6, MIP-7, and MIP-10 are old internal
connection, credentials, sign-in, and grants labels, not those upstream numbers.
