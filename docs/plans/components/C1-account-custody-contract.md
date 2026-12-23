# C1 · Account-custody contract

**Serves:** P1 · P3 · P4 · P5 · P8.

**Status 2026/11/06:** main `fc19e47` includes recovery, P-256, caller-bound
grants and the atomic recovery reset: schema v3, 52 circuits, three arms.
The [23 October record](../../../contract/GRANTS-COMPLETION.md) covers two
corrected recoveries and P-256 unshielded grants with matching source hashes.
The ten-wave build retained the 15,000-verifier-byte budget and reused matching
cached keys after textual ZKIR comparison. Clean regeneration, expanded
retirement cases, successful P-256 forwarded/shielded grant calls, key-admissibility
mapping and individual-device revocation remain separate. See the
[standards register](../MIPS.md) and [reference guide](../../../contract/README.md).
The dated August/September observations below describe earlier stages.

**Experiment 2026/11/17:** a Ledger Flex connected over USB successfully
authorised an ACC grant withdrawal on localnet. The full 52-circuit account
accepted the five-unit spend, and scope, replay and revoked-grant controls
passed with a final balance of 95 test units. See the
[Ledger experiment and evidence](../../../experiments/ledger-flex-account/README.md).
This validates the grant-key flow under the two-shape WebAuthn profile;
live Ledger device-key operations remain separate.

**Status 2026/12/22:** the reference contract admits a k256 owner device
under envelope 0 only. Envelope 0 admits software, MPC, and HSM ECDSA
signers that hold a dedicated key. A dApp-connector signer can only be a
read-only grantee. See the [reference guide](../../../contract/README.md).


## Outcome

The on-chain Compact contract representing a Passport account. Holds the
device set, name binding, active scoped grants, and — per C4's resolved
custody choice — the user's Midnight-native assets. Every
Passport-touching operation interacts with this contract.

**Status 2026/08:** specified by two standards published upstream, the
building blocks of the multi-key account keystone recommended by
MPS-0018, and realised end to end by the reference implementation at
`contract/` (both MIPs in one deployment, conformance suites passing,
an independent bit-exact Rust signer):

- **MIP-0012 — Contract Custody of Midnight-Native Assets**: how the
  contract holds and releases unshielded and shielded value —
  stateless shielded custody, encrypted-inbox discovery, the
  surviving-coin change rule, an explicit per-color unshielded mirror,
  two payment modes (one-hop counterparty-private routing and
  linking-accepted direct transfer) — with authorisation abstracted to
  a single seam (`require_authorised()`) whose observable semantics
  are fixed.
- **MIP-0013 — Multi-key Account Authorisation for Custody
  Contracts**: rolling single-use device entries (each gated call
  consumes an entry and inserts its successor, AUTH-9), revocation
  epochs plus atomic recovery retirement (AUTH-6), device
  lifecycle ceremonies with a last-device guard, a dedicated
  `auth_nonce` freshness counter, per-circuit challenge binding with
  witness-value pinning (AUTH-10), a post-deploy bootstrap (the
  constructor stores a salted commitment; `activate_initial_device`
  installs the real entry, since no deploy-time code can know the
  contract's own address), and the seam instantiated with in-circuit
  JubJub Schnorr (see C5). A recovery seam is fixed but its mechanism
  is specified by MIP-0022 (C14), including the merged retirement amendment.

Implementing the standards surfaced three errata (the direct-transfer
return signature, the DST derivation, and the bootstrap), all folded
back into the upstream texts. Scoped grants (C10/C11) remain a
permitted extension behind the same seam — deliberately not baked into
either building block.

**Status 2026/09:** the reference contract has moved on three fronts,
and two gaps in the published standard are measured.

- **Co-resident authorisation arms.** Every gated operation is
  exported once per scheme (`<operation>_with_jubjub`,
  `<operation>_with_k256`) over shared custody chips and one device
  set; cross-arm enrolment works in both directions on node. The k256
  arm carries a per-device signing envelope (none, or the
  dApp-connector prefix) bound at enrolment, which admits connector,
  MPC, and HSM ECDSA signers with no upstream change. The full deploy
  exceeds ledger-9 per-block limits, so the client deploys in waves.
  MIP-0030 (Draft, C5) documents the ECDSA signing boundary.
- **Callee composition.** The account participates as a cross-contract
  callee: a counterparty contract drove a seam-gated circuit and the
  seam verified inside the callee; value crosses the boundary as send
  plus same-transaction claim. Consequence: the account's circuit
  signatures and verifier keys are a public ABI that third-party
  contracts compile against.
- **Scoped grants at `spec_version = 2`.** The grant records, their
  per-arm spend twins, and the lifecycle circuits are on the contract
  and exercised on node (C10 to C12).
- **Gap: weak keys.** The curve identity passes as a device key on
  both arms and authorises with no secret. The contract rejects it at
  the seam and the bootstrap; MIP-0013 §4 does not yet require it.
- **Gap: removal retires an entry, not a device (erratum 8).** A device
  that enrols a second entry for its own key survives `remove_device`;
  deriving the entry in-circuit does not prevent it. Recovery must atomically retire all prior entries with the epoch change. The remedy is a contract-maintained
  device identity in §3. The former suggestion to bundle it with a grant
  redeploy did not land; schema v3 does not resolve this gap.

## Dependencies

- **C4** — resolved: contract custody, stateless shielded pattern; the
  custody MIP is the specification.
- **C2** — name service binds names to C1 (MIP-0007 territory;
  discovery deliberately out of the custody MIP's scope).
- **C9** — devices register as authorised keys in C1; the passkey
  layer gates access to the device's JubJub key.
- **C10 · C11 · C12** — grants live in, operate on, and are enforced by
  C1; specified as extensions against the seam.

## Open questions

**Deploy cost at user-base scale.** Per-account instances are chosen;
onboarding-cost projections at scale still to gather.

**Who deploys.** Self-deployed at onboarding, or a deployment service?
The standards are silent on the deployer; the onboarding flow owns
this.

**Fleet migration.** Circuits are evolvable in place via the contract
maintenance authority (empirically verified: remove, rewrite, and add
circuits at the same address, ledger state preserved), and the next
ledger line extends maintenance to the circuit IR itself — but the
ledger state schema is fixed at deploy, and upstream's own
major-version transition ships no state migration at all (new ledger
lines bootstrap fresh chains). The MIPs version via a `spec_version`
cell and a `Replaces` chain; tooling for migrating a deployed fleet
across schema or ledger generations remains implementation work.

**Device identity (erratum 8).** Complete revocation needs a
contract-maintained device identity in MIP-0013 §3. That is a
state-schema change requiring a separately reviewed migration/deployment
plan. Neither v2 grants nor v3 caller binding implements this remedy;
it is MIP-0013 review work, not a granted property of the grant draft.

## Failure modes

**Deploy cost prohibitive.** Per-account deploys exceed tolerable
onboarding cost. *Detection:* onboarding-cost projections at user-base
scale.

**Upgrade fragmentation.** Version-skew between deployed contracts
breaks operations. *Detection:* a Compact spec change makes some
accounts incompatible with new tooling.

**Seam misuse.** An implementation authorises from wallet-supplied,
circuit-unconstrained data (`ownPublicKey()` is the canonical
counter-example) instead of the specified seam. Prohibited normatively
by both MIPs; *detection:* the conformance suite's
rejection-matrix tests.

**Weak-key acceptance.** A curve-identity "key" authorises with no
secret on either arm. Rejected by the reference implementation at the
seam and the bootstrap; not yet required by MIP-0013 §4. *Detection:*
the identity-key rejection rows in the conformance suite.

**Incomplete revocation.** A device that enrolled a second entry for
its own key survives `remove_device` (erratum 8, measured on both
arms). Recovery retirement is a separate fallback; individual removal still needs a
contract-maintained device identity. *Detection:*
`npm run probe:revocation` in the reference implementation.

## Alternatives

**A — One Compact contract per account.** **Chosen — normative in
MIP-0012.** Per-user schema evolution, isolated failure; the
deploy-cost question moves to onboarding projections.

**B — Single registry contract with accounts as entries.** Rejected:
ecosystem-wide schema freeze, concentrated upgrade risk, and a single
censorship / correlation point at the application layer. A
witness-private shared-custody profile is left to a successor proposal
for the anonymity-set benefit.

**C — Hybrid.** Superseded: discovery belongs to the name service
(MIP-0007); custody to per-account instances.

## Authentication alternatives

**A — Hash-preimage witness.** Device holds a secret derived from
passkey PRF; C1 stores a commitment; circuit verifies preimage
knowledge. Cheapest verification — but the witness *is* the long-term
credential: whoever proves holds it, which structurally excludes
threshold / MPC custody and makes delegated proving equivalent to
handing over the account. **Retired to prototype-placeholder status**
(the account-custody prototype used it, expressly shaped for
replacement).

**B — Jubjub Schnorr.** **Chosen — specified by the
account-authorisation MIP.** Device holds a JubJub keypair; C1 stores
a domain-separated commitment to the public key with its registration
epoch; the circuit verifies a Schnorr signature over a challenge
binding account, circuit, arguments, and `auth_nonce`. Composes with
FROST (a threshold committee registers as one device); separates
approval from proving. See C5 for the full shape.

**C — P-256 ECDSA (passkey assertion).** Viable, evidenced, and now
**specified as the r1 construction** in MIP-0030 (Draft, C5).
In-circuit ECDSA-P256 verification is measured at practical cost
(k=15, sub-second proving) against a real platform passkey assertion,
and upstream carries P-256 as a first-class proof-system chip with
secp256r1 operations in ZKIR v3 — the "prohibitively expensive"
rationale no longer holds. The JubJub Schnorr choice (B) stands as the
trunk on its own grounds: FROST-compatibility, native-curve
verification cost, and approval / proving separation. C is the arm for
flows where the signing operation must occur inside the
authenticator's secure element, and the natural shape for a PRF-free
fallback (C9). Compact 0.35 exposes the primitive; #175 implements the
bounded reference profile. Profile/policy and admissibility review remain.

**D — ECDSA-secp256k1 (interim k1 arm).** Co-resident with B in the
reference contract. MIP-0030 preserves its signing bytes and sets no
sunset policy. Owner devices sign under envelope 0. A dApp-connector
signer is not admitted as a device.

**E: BIP-340 Schnorr over secp256k1.** **Deferred 2026/10/22.** Compact
0.35 resolves the earlier point-operation blocker. The standalone verifier
experiment is retained, but Passport does not adopt BIP-340, including for
scoped grants: the expected proving benefit over k256 or P-256 does not
justify another supported signature scheme. See the
[decision, evidence, and reconsideration criteria](../../../experiments/bip340-verification/README.md#decision-retain-the-experiment-defer-passport-integration).
