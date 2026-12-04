---
MPS: xxxx # assigned by editors
Title: Continuity of Custody During a Post-Quantum Migration
Authors: Midnight Passport contributors (local working draft)
Status: Proposed
Category: Standards
Created: 2026/12/04
Requires: none
Replaces: none
MIP: none
---

<!--
 Copyright 2026 Midnight Foundation

 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

     https://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
-->

## Abstract

A Passport holder may spend with one device, recover with other credentials, authorise a dApp through a grant, and read shielded holdings through an encrypted inbox. Replacing the signature on a withdrawal addresses only one of those paths. A retired credential might still install a new device, recover the account, or exercise an outstanding grant. A holder who migrates signing authority might lose the ability to discover or spend existing holdings. An immutable account may require a new address.

This MPS asks how a holder can establish a successor authority while the current authority is still trustworthy, retire every path covered by the old policy, and demonstrate continuity of assets and access. It also asks what a wallet can truthfully claim about the migrated account while Midnight's proof system and network still have classical dependencies. For Passport, the first decision is whether any released account or partner commitment requires continuity. If every existing account can be discarded, Passport can adopt the new authorisation design before release and dispense with a legacy migration.

## Vision

A holder can inspect which credentials control an account, enrol a successor, recover from an interruption, and independently verify that the transition completed. The wallet reports signing authority, viewing access, and the security assumptions of the underlying network separately. An application can recognise a successor account and require a particular authorisation policy.

## Problem

On 2026/12/03, NIST called for accelerated PQ migration, prioritising high-risk systems, and said it would revise its deprecation timeline. Chrome announced that, from 2027/03/15, it intends to distrust HTTPS certificate chains that use a P-256 certification authority (CA) key. Chrome also encouraged server-key rotation and hybrid TLS key agreement. That date applies to HTTPS CA trust. Neither announcement reports a practical forgery of a Passport credential or sets a retirement date for WebAuthn, secp256k1, or Jubjub. Where a live account requires continuity, its holder must be able to establish a successor while the existing authority is still trustworthy. [NIST statement](https://www.nist.gov/pqc/nist-statement-implications-recent-research-cryptographic-security) · [Chrome announcement](https://blog.google/security/keeping-https-connections-safe-in-chrome/)

P-256, secp256k1, and Jubjub signatures all rely on elliptic-curve discrete logarithms. P-384, P-521, and Ed448 share that exposure to a sufficiently capable quantum computer. Two questions have different time horizons. For custody, a future forgery matters if a classical key can still authorise an action then. For privacy, someone can retain an encrypted inbox entry today and attempt to decrypt it later. Rotating a key for future writes cannot recall a published ciphertext. [Passport signature comparison](https://github.com/midnightntwrk/passport/blob/212d4cb9f30b5a41be9def9d3fc86105d2e43f53/experiments/wide-signatures/COMPARISON.md) · [Zswap confidentiality problem](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mps/mps-0050-post-quantum-confidentiality-zswap.md)

Passport's unmerged PR #237 used CryptoKit fixtures from Apple Secure Enclave keys to check signatures locally and size two standalone Compact verifiers tuned with MinoCrab. The certified profile adds one proof per enrolled key. The direct profile uses the existing credential ID for each signature.

| Tuned verification profile | ML-DSA-65 | ML-DSA-87 |
|---|---:|---:|
| Direct verification, per signature | `k=22` | `k=22` |
| One-time certification, per key | `k=20` | `k=21` |
| Verification after certification, per signature | `k=21` | `k=22` |

Certification reduces the per-signature ML-DSA-65 domain from `k=22` to `k=21`. The certified verifier uses 2,053,594 of the domain's 2,097,152 positions. The 43,558-position difference is an upper bound on space for account logic because the proof system also reserves blinding rows. For ML-DSA-87, certification reduces the row count while direct and certified verification both require `k=22`. The experiment measured circuit sizes and executed local constraint checks. Full proof generation, browser passkey interoperability, and ledger acceptance still require testing. [Passport PR #237](https://github.com/midnightntwrk/passport/pull/237) · [Measurement profiles at the reviewed commit](https://github.com/midnightntwrk/passport/blob/212d4cb9f30b5a41be9def9d3fc86105d2e43f53/experiments/ml-dsa/minocrab/README.md#measured-circuit-sizes)

## Use Cases

- **Creating an account.** A new device can produce a PQ signature. A temporary Jubjub bootstrap that remains able to choose the first device would still determine ownership. The enrolment ceremony needs to bind the intended credential, account, and network, including any hardware or user-verification assurances the wallet promises.
- **Moving a live account.** An account holds assets, has a pending recovery session, and has issued spend and sign-in grants. A holder needs a rehearsed migration that survives interruption and cannot be replayed. For a deployment with retired maintenance authority, or a change requiring a new ledger schema, that may mean moving funds and rebinding names and dependent contracts to a successor address. The reference already distinguishes fixed deployments from those with live maintenance keys. [Reference deployment policy](../../../contract/README.md#the-maintenance-authority-sits-above-the-seam-so-the-last-wave-retires-it)
- **Losing the last device.** If the only accepted legacy credential is already forgeable, a signature from it supplies the same evidence for the holder and an impostor. A pre-enrolled independent recovery authority can change that outcome. Accounts without one need an explicit policy for the unresolved ownership claim. Restoring signing authority, restoring the current viewing key, and updating guardian backups each require separate evidence. [Viewing recovery](../../../contract/VIEWING-RECOVERY.md)

## Goals

1. **Establish authority before retiring it.** Demonstrate enrolment, an authorised operation, and recovery after device loss on a fresh funded test account. If the release inventory identifies a continuity obligation, also rehearse an interrupted migration of a funded legacy account. Record the old and new policies, balances, address or verifiable successor binding, and restoration of viewing access.
2. **Enforce the selected policy at every entry point.** For a profile requiring a PQ credential, demonstrate rejection of classical-only spend, device addition, recovery, grants, maintenance downgrade, and replay of pre-migration requests. A transitional hybrid can require both classical and PQ signatures on the same intent. Accepting either independently leaves the classical path live. A classical session key authorised by a PQ root retains classical security within its scope.
3. **Quantify what holders can actually use.** Test an operation-bound proof through ledger acceptance. Report proving time, peak memory, and artefact size on named hardware, together with a usable loss-and-recovery path. Test native-device support separately from browser registration, origin binding, and user verification. Publish the confidentiality and network dependencies that remain.

## Expected Outcomes

After a successful migration, the holder can use the successor credential to access the same funds, and a relying application can identify the account entitled to act. The wallet can show which devices and grants lost authority, whether viewing access has been restored, and which encrypted records remain exposed under the old suite. Operators can decide whether the new profile is practical using measurements from an entire account operation.

## Open Questions

- Which released accounts or partner commitments, if any, require continuity? Which deployments can enforce a transition in place? When a new address is required, who can recognise the successor, invalidate old grants, and redirect deposits? What can an offline holder do before and after legacy-only enrolment closes?
- Which signature profile meets the full-proof and recovery budgets on hardware that holders can use?
- How will a holder rediscover existing balances, and how will senders select the right recipient suite for future writes?

## Recommended MIPs

Develop a companion account-authorisation profile with MIP-0013 and amendments to MIP-0022 and MIP-0033. Test FIPS 204 ML-DSA against the native-device fixtures from PR #237 and compare a FIPS 205 SLH-DSA profile from a second cryptographic family. [FIPS 204](https://doi.org/10.6028/NIST.FIPS.204) · [FIPS 205](https://doi.org/10.6028/NIST.FIPS.205)

Coordinate MIP-0012 and MIP-0033 on versioned recipient keys, envelopes, and recovery exports. Evaluate ML-KEM or a reviewed hybrid construction for key establishment. An ML-KEM-768 ciphertext alone is 1,088 bytes. Document which historical material remains exposed. [FIPS 203, Table 3](https://doi.org/10.6028/NIST.FIPS.203) · [Chain recovery](../../../contract/CHAIN-RECOVERY.md)

The proposed review scopes below use the [2026/12/04 upstream snapshot](https://github.com/midnightntwrk/midnight-improvement-proposals/tree/700fa2cc91e34f061494468b1a60e2b84ed77d3c). Numbered standards keep their canonical text and status.

| Existing work | What Passport needs to resolve |
|---|---|
| MPS-0018 and [MIP-0012](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0012-native-asset-custody.md), account custody | Retain the abstract authorisation interface. Specify successor-account continuity for assets and references. Version the 192-byte X25519-based inbox format and recipient-key discovery. |
| [MIP-0013](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0013-account-authorisation.md) and [MIP-0030](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0030-ecdsa-account-authorisation.md), account and ECDSA authorisation | Cover fixed-key and temporary-Jubjub bootstrap, enrolment, rotation, removal, and maintenance. Old ECDSA profiles remain necessary to interpret legacy accounts. After cutover, every live entry point must enforce the new policy. |
| [MIP-0022](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0022-account-recovery.md), recovery | Review the recovery key, successor co-signature, guardian derivation, and viewing-key restoration. The cold-signer profile derives a secret from a repeatable signature. A fresh randomised signature cannot reproduce it. Preserve the quorum, veto, and epoch-reset guarantees. |
| [MIP-0033](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/700fa2cc91e34f061494468b1a60e2b84ed77d3c/mips/mip-0033-scoped-grants.md), scoped grants | Revoke or reissue spending grants and the on-chain authentication grants in [Passport's schema-6 amendment](../mips/mip-0033-grant-key-authentication-amendment.md). Review wallet-side sign-in and delegated reads separately. The 94-byte X25519 viewing seal needs its own transition. |
| MPS-0027 / MIP-0021 and MPS-0040, domain separation and call provenance | Bind the policy version, network, account, caller where applicable, operation, arguments, and freshness to the authorised action. Preserve existing signed bytes for historical verification. |
| MPS-0052, MPS-0039 / MIP-0020, and MPS-0014, verifier cost, artefacts, and recursion | Measure complete account calls, key distribution, and prover resources. A recursive proof inherits the inner authentication rule and needs complete proof verification. |
| MPS-0050, MPS-0051, and MIP-0003, ledger security | Track Zswap confidentiality and unshielded spending authority separately from account signatures. Ledger secp256k1 support is a separate interface. Coordinate KZG/BLS12-381 proof soundness, shielded value balance, and consensus, bridge, and governance keys with their upstream owners before making an end-to-end PQ claim. |

## References

The network migration, consensus, proof-system, and Compact primitives already have upstream work. The account-specific gap is ownership continuity through a change of policy, including pending operations, authority retirement, and the ability to use existing holdings.

- [Migration path #448](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/448)
- [Ledger signatures #431](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/431)
- [Proof soundness and value balance #432](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/432)
- [Consensus problem #433](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/433)
- [Consensus proposal #449](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/449)
- [Compact problem #434](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/434)
- [Compact proposal #450](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/450)

## Acknowledgements

Passport contributors supplied the hardware fixtures and the circuit measurements used in this draft.

## Copyright

This MPS is licensed under CC-BY-4.0.
