# MIP-0013 local amendment: temporary Jubjub bootstrap authority

**Status.** This is a local, non-canonical amendment. The reference
implementation merged on 2026/11/29. The merge did not upgrade existing
deployments.

**Cryptographic review status.** The signed-bootstrap tests and local-node
receipts provide bounded implementation evidence. No independent cryptographic
review or formal soundness proof is recorded for this construction.

Passport adopted the local design for #212 in PR #215. PR #216 completed
#213 and merged the schema-4
reference implementation at `941b1b3`. Section 6 identifies the evidence for
each requirement. Upstream adoption belongs to #214. Production SDK
integration belongs to SDK #140. [Parent #211](https://github.com/midnightntwrk/passport/issues/211) · [Design #215](https://github.com/midnightntwrk/passport/pull/215) · [Implementation #216](https://github.com/midnightntwrk/passport/pull/216) · [Upstream #214](https://github.com/midnightntwrk/passport/issues/214) · [SDK #140](https://github.com/midnightntwrk/midnight-passport-sdk/issues/140)

**Design baseline.** The amendment extends §§2–5, §9, R1, and conformance
test 10 of [canonical MIP-0013 at `eb626647`](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/eb626647515e1b66916869052fc8e5d23744004c/mips/mip-0013-account-authorisation.md).
The companion [MIP-0030](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/eb626647515e1b66916869052fc8e5d23744004c/mips/mip-0030-ecdsa-account-authorisation.md),
[MIP-0021](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/eb626647515e1b66916869052fc8e5d23744004c/mips/mip-0021-domain-separation.md),
and [MIP-0008](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/eb626647515e1b66916869052fc8e5d23744004c/mips/mip-0008-caip-2-network-identifiers.md)
are pinned to that same revision. The legacy Passport baseline was
[`449de16d`](https://github.com/midnightntwrk/passport/tree/449de16d33679db8646408d5e4e804591d77228b). The merged
[reference at `941b1b3`](https://github.com/midnightntwrk/passport/tree/941b1b383bb069866607ef528894edb1b9823e3c/contract)
implements both bootstrap modes.

## 1. Problem and decisions

Canonical §3 at the pinned baseline commits to the final device key before
deployment. Opening that commitment can install only the committed key, so
activation needs no signature. Its salt prevents linking accounts using the
same device. A passkey that uses the eventual contract address as WebAuthn
`user.id` can supply its public key only after that address exists.

This amendment adds a **signed-bootstrap mode**. A fresh temporary Jubjub
key authorises installation of a later-created P-256 passkey. The temporary
key is not a device, recovery key, viewing key, or maintenance key; it never
enters the device set. Its private scalar MUST remain outside proving.

The initial profile MUST also verify a WebAuthn assertion from the new
passkey **in-circuit**. The temporary signature grants installation authority;
the assertion proves possession under the selected RP/origin policy. Neither
signature alone is sufficient. This deliberate strengthening of current
activation adds P-256 verification cost; the old activation's `k=14` does not
measure it. Other target schemes or possession policies require a new profile.

There is no bootstrap signature in the constructor. The client computes the
commitment and initial state locally; the activation call proves the checks
below. Deployment may separately involve wallet fee proofs.

## 2. State, constructor and compatibility

The merged reference sets `spec_version = 4`. The signed bootstrap hash
recipes use format **1**. Format 1 is not an alias for the legacy
`midnight:account:boot:*` recipes. Signers must use the typed preimages
and domain tags in §3 for signed bootstrap.

Extend the existing five constructor arguments, in order, with
`initial_bootstrap_mode: Uint<8>` and `initial_bootstrap_network: Bytes<32>`.
Store them as sealed ledger fields `bootstrap_mode` and `bootstrap_network`. `bootstrap_mode = 0` selects legacy fixed-key bootstrap;
`bootstrap_mode = 1` selects this signed profile. Reject other values.
For mode 0, require a zero `bootstrap_network` and retain the old commitment
recipes. For mode 1, require a nonzero network domain `N` and nonzero `boot`.
The initial device set MUST be empty, with `booted = false`, `device_count = 0`,
`device_epoch = 0`, and `auth_nonce = 0` in either mode.

Every old activation entry point in the new artefact MUST require mode 0;
the new `activate_initial_passkey` entry point MUST require mode 1. A mode-1
commitment MUST NOT be accepted as a legacy commitment. There is no mode
switch, replacement of `boot`, or bootstrap reset after deployment.

Existing schema-3 deployments and their keys/addresses remain unchanged.
Clients MUST select the artefact and constructor ABI explicitly. A deployment
whose maintenance authority has been retired cannot acquire the new verifier
through a documentation or SDK update. In-place migration of existing accounts
is outside this amendment. The reference targets new schema-4 deployments.

All seven schema-4 constructor inputs are available before creating the passkey.

| Input | Required source before passkey registration |
|---|---|
| `initial_device_boot` | Commitment to the independent temporary public key, predetermined RP/origin profile, and birth recovery settings, defined below. |
| `encryption_key` | Independently generated viewing/encryption keypair; retain its private half securely. |
| `initial_recovery_key_hash` | Hash of an independent retained birth recovery key, not derived from the future passkey. The bearer's client generates the key. |
| `initial_recovery_wrap` | The existing 64-byte recovery wrap prepared from that configuration and viewing material. |
| `veto_window_seconds` | Explicit recovery policy, chosen by the bearer's client. |
| `initial_bootstrap_mode`, `initial_bootstrap_network` | Profile selection and verified network configuration. |

A later passkey PRF may protect a copy of viewing material, but MUST NOT be
needed to derive these constructor inputs. The current client default that
generates and discards a birth recovery secret does not provide usable recovery.
Neither the stored wrap nor this amendment proves its decryptability; clients
MUST describe actual recovery readiness, not merely the presence of fields.

## 3. Exact context and hash recipes

`H<T>(v)` means Compact `persistentHash<T>(v)`, including its typed encoding;
it is not JSON hashing or string concatenation. Integer widths, tuple order,
point coordinate encoding, and casts are consensus-relevant. Independent
signers MUST reproduce the pinned compiler's bytes, with cross-implementation
vectors supplied by #213. Hash outputs are `Bytes<32>`. P-256 coordinates
`x,y` below are the canonical little-endian `Bytes<32>` values returned by
the existing `secp256r1PointX/Y(pk) as Bytes<32>` recipe.

New tags follow MIP-0021: exact ASCII, no NUL padding, no hash of a padded
tag, and no length prefix before the tag. These are proposed additions under
the `mip-0013:` namespace that MIP-0021 reserves for MIP-0013's
constructions. Existing MIP-0013 tags still use `midnight:account:*`;
upstream adoption remains #214. No old tag
or device-entry encoding is silently rewritten.

| Symbol | Exact tag | Compact type |
|---|---|---|
| `D_NET` | `mip-0013:boot:net[v1]` | `Bytes<21>` |
| `D_KEY` | `mip-0013:boot:key[v2]` | `Bytes<21>` |
| `D_ACT` | `mip-0013:boot:activate[v1]` | `Bytes<26>` |
| `D_SIG` | `mip-0013:boot:sig[v1]` | `Bytes<21>` |
| `D_POP` | `mip-0013:boot:pop[v1]` | `Bytes<21>` |

`D_KEY` is `[v2]` because the commitment now includes the birth recovery
settings. A `[v1]` commitment does not open under this recipe. The bootstrap
format `v` stays 1: the intent and both signatures keep their structure.

### 3.1 Network context

Prepare a deployment configuration with canonical lowercase CAIP-2 Midnight
identifier `id`, its ASCII length `L: Uint<8>`, `id41: Bytes<41>` containing
those bytes followed by zeros, and genesis block hash `genesis: Bytes<32>`.
`id` MUST match MIP-0008's namespace/reference rules, have length 10–41, and
contain no NUL; unused bytes MUST be zero. Include a pinned chain-instance
anchor `anchor_height: Uint<64>, anchor_hash: Bytes<32>`: normally height 0
and the genesis hash, or a published distinguishing checkpoint where genesis
alone is insufficient (including the Preview relaunch noted in pinned MIP-0008).
The checkpoint MUST be fixed configuration, not a moving latest block.
Both block hashes are the raw 32 bytes decoded from their RPC hexadecimal
representation, without byte-order reversal. The reference client rejects all-zero hashes
and requires a height-zero anchor to equal genesis.

```text
N = H<[Bytes<21>, Uint<8>, Bytes<41>, Bytes<32>, Uint<64>, Bytes<32>]>(
  [D_NET, L, id41, genesis, anchor_height, anchor_hash])
```

Clients MUST verify this configuration against their intended chain before
deployment and before signing, then compare `N` to sealed `bootstrap_network`.
Activation reads `N` from ledger state, never an unchecked witness override.
The bootstrap commitment and both signatures bind it.

**Boundary:** the pinned Compact account has no authenticated network-ID
primitive. This mechanism rejects replay between differently configured
network contexts; it does not prove the physical chain hosting an identical
clone with the same configured `N`. Client chain-instance verification and
outer transaction network checks remain necessary. Tests and upstream claims
MUST preserve this distinction rather than claim unconditional clone/fork
replay protection.

### 3.2 Target profile and boot commitment

Bootstrap format `v: Uint<16> = 1` supports only target scheme
`scheme: Uint<8> = 2` (P-256/r1) and profile `profile: Uint<16> = 1`.
These identifiers are scoped to this bootstrap format, not a general scheme
registry. Unknown values MUST reject; they are not prover-selectable fallbacks.

Profile 1 fixes the reference `wa-json134-or-chrome243` policy:
`policy = { rp_id_hash: Bytes<32>, origin: Bytes<21> }`, in that field order.
The exact origin is not padded. The verifier accepts only the two complete
JSON shapes in [the pinned profile](https://github.com/midnightntwrk/passport/blob/449de16d33679db8646408d5e4e804591d77228b/contract/WEBAUTHN.md),
`type=webauthn.get`, `crossOrigin=false`, 37-byte authenticator data,
RP-hash equality, and flags 5, 13, or 29 (UP+UV, with the specified backup-bit
rules). No extensions or alternate origins are accepted. `chrome_grease`
selects a verified serialisation of the same policy, not another identity.
The client MUST validate the RP ID/origin relationship and origin syntax
before deployment; the circuit MUST enforce the profile's byte constraints.

Sample independent nonzero `b < r_J` and derive `Q = bG`. `Q` MUST be fresh
per deployment and MUST NOT be derived from or reused as another authority.
No salt is needed for this new commitment: fresh independent `Q` prevents a
stable cross-account key commitment. The final passkey key is absent:

```text
B = H<[Bytes<21>, Uint<16>, Bytes<32>, JubjubPoint,
       Uint<8>, Uint<16>, WebAuthnPolicy,
       Bytes<32>, Bytes<64>, Uint<64>]>(
  [D_KEY, v, N, Q, scheme, profile, policy,
   recovery_key_hash, recovery_wrap, veto_window])
```

`recovery_key_hash`, `recovery_wrap` and `veto_window` are the constructor's
birth recovery inputs. `I` includes `B`, so both signatures approve them. A
deployer that substitutes its own recovery key or shortens the veto window can
keep `B`, which then does not open, or store another `B`, which neither
signature covers.

Store `B` as `boot`. `Q` and the policy remain undisclosed activation inputs;
the prover can see them but they are not signing secrets. Knowledge of this
opening alone MUST NOT authorise installation.

### 3.3 Activation intent and two signatures

After deployment, obtain the passkey public key `pk`. For registration,
`user.id` is the contract address's **raw 32 bytes**, not its display string.
This fits WebAuthn's 64-byte user-handle limit. The client MUST persist the
credential ID, key, policy, and account mapping. `userHandle` is a locator,
not a substitute for signature verification or proof that the registration
used that handle; the circuit does not attest registration metadata.

WebAuthn identifies a discoverable credential by RP ID and user handle. A
second registration under the same `user.id` on an authenticator that already
holds a credential for it replaces that credential there and destroys its
private key; with a synced passkey provider, the replacement may propagate to
the provider's other devices. `excludeCredentials` only makes the selected
authenticator refuse when it holds one of the listed credential IDs. It does
not stop registration on another authenticator, or when the earlier
credential ID was never recorded. The reference client therefore enforces
the registration guard. Before registering, a client MUST check the onboarding
record for a persisted credential for the account, and it MUST NOT register again after signing an intent over a target key while that
signature can still be submitted. It SHOULD also list the account's known
credential IDs in `excludeCredentials`.

Let `A = kernel.self()` and `B = boot` read from the account. The circuit
checks `device_epoch = 0`, `auth_nonce = 0` and uses those actual values as
`epoch: Uint<32>` and `nonce: Uint<64>` below:

```text
I = H<[Bytes<26>, Uint<16>, Bytes<32>, ContractAddress, Bytes<32>,
       Uint<8>, Uint<16>, Bytes<32>, Bytes<32>, WebAuthnPolicy,
       Uint<32>, Uint<64>]>(
  [D_ACT, v, N, A, B, scheme, profile, x, y, policy, epoch, nonce])

passkey_challenge = H<[Bytes<21>, Bytes<32>]>([D_POP, I])

h = H<[Bytes<21>, JubjubPoint, JubjubPoint, Bytes<32>, Uint<64>]>(
  [D_SIG, R, Q, I, grind_nonce])
```

The passkey produces a WebAuthn assertion over `passkey_challenge`; the
circuit recomputes and verifies the entire accepted envelope with `pk` and
the committed policy. A caller-supplied digest or client-only assertion
check is insufficient. This is proof of possession, not hardware attestation.

For the temporary signature, sample a fresh nonzero nonce `r < r_J`, set
`R = rG`, and grind `grind_nonce: Uint<64>` until `c = LE(h) < r_J`.
Compute `s = (r + c*b) mod r_J`. The circuit MUST enforce `LE(h) < r_J` and
`0 <= s < r_J` before scalar casts and check `sG = R + cQ`.
Compact scalar casts may reduce modulo `r_J`; a cast alone is not the range
check. Use MIP-0013's subgroup order and generator. As in MIP-0013 §5.3,
`r` MUST be unpredictable and MUST NOT be used for more than one challenge
`c`. Signing the same `I` again with another `grind_nonce` is a different
challenge and needs a fresh `r`; a signer that retries MUST resubmit the
complete retained `(R, s, grind_nonce)` or sign afresh with a new `r`.
Exhausting the grinding counter fails;
it MUST NOT wrap silently. Neither signature depends on the other signature's
bytes, so the ceremony introduces no new circular dependency. Because
`passkey_challenge` depends only on `I`, the client MUST obtain the assertion
and validate it locally against profile 1 (RP hash, exact origin, accepted
JSON shape, authenticator-data length, flags, and signature) before producing
the temporary signature. An authenticator whose assertion fails the profile
therefore never becomes an approved target; the client may discard that
credential and register another while no approval exists.

Both `Q` and `R` MUST be valid nonidentity prime-subgroup Jubjub points;
the exact coordinates hashed MUST be bound to the curve operands. Native
subgroup assignment may discharge membership if established for the pinned
backend. `[8]P != O` alone excludes small-order points but does not establish
full subgroup membership. P-256 keys MUST be canonical, on-curve, and
nonidentity; signature scalars follow the profile's canonical nonzero range.
High-S ECDSA remains accepted as in the reference; state consumption, not
signature-byte uniqueness, prevents replay.

`round` is deliberately absent: permissionless deposits or inbox updates
MUST NOT invalidate this authorisation. Every value affecting the installed
device is in `I`, or fixed and checked by format 1. No additional unsigned
effects or witness-derived installation parameters are permitted.

## 4. Activation and recovery state transitions

The schema-4 activation circuit has the following logical ABI.

```text
activate_initial_passkey(Q, pk, policy, R, s: Field, grind_nonce: Uint<64>,
                        authenticator_data: Bytes<37>,
                        passkey_sig: Secp256r1EcdsaSignature,
                        chrome_grease: Boolean) -> []
```

Format, scheme and profile are fixed constants for this entry point. It MUST:

1. Require mode 1, `!booted`, nonzero `boot`, empty `devices`,
   `device_count = 0`, `device_epoch = 0`, and `auth_nonce = 0`.
2. Validate points/scalars/policy; recompute `B` using sealed `N` and the
   ledger's `recovery_key_hash`, `recovery_wrap` and `veto_window`, and
   require equality to stored `boot`; recompute `I` from the actual inputs
   and ledger state; verify both signatures as in §3.
3. Recompute the existing r1:v2 device entry in-circuit from
   `(A, pk, policy, epoch=0, use_counter=0)`. Do not accept an opaque entry.
4. Atomically insert that one entry, set `device_count = 1`, set
   `booted = true`, clear `boot` to 32 zero bytes, and increment `round`
   exactly once. Leave `auth_nonce = 0`, `device_epoch = 0`, viewing,
   recovery, balances, grants, and sealed configuration unchanged.

Failure MUST leave state unchanged. The entry permits only the same enforced
WebAuthn profile on all reachable accepting verifiers; future optional profile
choices require authenticated routing/entry binding and a versioned amendment.
Two competing valid activations may be prepared, but at most one may commit.
Relaying the same proof can only install the authorised target; re-signing
another target requires the temporary private key.

Preserve the reference's **recovery-before-activation** behaviour:

- Activation is permitted while recovery is pending. It leaves that pending
  record and its deadline untouched, allowing the installed device to use
  the existing veto path. Activation itself does not cancel recovery.
- If recovery finalisation commits first, it MUST set `booted = true` and
  clear `boot`; every cached activation then rejects.
- If activation commits first, the pending recovery remains able to finalise
  after its window unless vetoed, retiring the installed device under the
  existing recovery rules. Bootstrap can never reintroduce it afterward.

This does not grant the temporary key any recovery, withdrawal, or device
operation. Recovery remains a separate authority and threat assumption.

## 5. Client lifecycle and security boundary

Before either signing approval, the client MUST check the intended
account, network configuration, stored
commitment, profile, and deployed verifier roster against trusted artefacts.
Incomplete verifier-wave deployment is not a ready account. A retained
maintenance authority can replace verifiers; disclose that separate trust
assumption or retire it according to the deployment policy before approval.

The bearer's client MUST generate the birth recovery key, wrap and veto window,
or obtain them from the bearer, before deployment. It MUST NOT accept them from
a deployer: a hash cannot show who holds the key. The client MUST compare the
account's recovery settings with its own values before it shares the address,
registers a passkey, or signs. This comparison protects the account while it is
dormant, when the holder of the birth recovery secret can already recover it.
The commitment in §3.2 enforces the same values at activation.

Protect `b` separately from the serialisable onboarding record. Keep it out
of logs, network services, and proving inputs. Before first submission, persist
the deployment intent and its bound context so a retry uses the same account.
Protect the maintenance key and retain the private viewing and recovery material
needed after deployment.

When registration returns a credential, persist its ID and its account, key,
and policy mapping before requesting an assertion with it. Validate the
activation assertion before temporary signing (§3.3). Before proving or
submitting, persist the exact activation intent, validated assertion, and
complete temporary signature. Record a transaction
ID when available. Concurrent clients MUST coordinate registration and
approval for the account. Retries MUST NOT implicitly register a replacement
credential or approve a different key.

After an ambiguous submission, verify the deployment and trusted state.
Resubmit the retained approval only for the same target on the expected
dormant account. Once trusted state shows bootstrap consumption, stop
activation retries and retire the temporary key. An integration that persists
the temporary scalar must erase its durable copies.
**Retain ordinary device metadata (including the credential ID), viewing
material, and recovery metadata.** Key retirement and confirmation of successful
onboarding are separate decisions. Confirm success only after verifying the
intended epoch-0, counter-0 installation. If the current state no longer
shows that installation, use trusted history to verify the original outcome.
Insufficient evidence leaves completion unconfirmed. Report an unexpected
initial device or recovery replacement distinctly.

**Reference implementation (non-normative).** The client can rebuild the
proof from the saved approval. It reserves a shared in-memory record during
registration and signing. Integrators provide atomic durable reservation
across tabs, processes, or independently loaded records. On confirmed
consumption, the client marks the record retired in memory, releases its
temporary key reference, awaits the optional `eraseTemporaryKey` callback,
and then persists the retired record. An integration that stores `b`
durably must supply that callback. If it throws, this invocation skips
persistence. A subsequent inspection can retry cleanup, so deletion must
tolerate repetition. JavaScript cannot guarantee zeroisation of prior
in-memory copies. [Retirement code](https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/wallet/account.ts#L620-L632) · [Protocol flow](../../protocol-flows/02-temporary-jubjub-bootstrap.md)

Using the account address as the WebAuthn user handle discloses it to the
authenticator, any passkey sync provider, and any credential listing, which
links the provider-side identity to the account's on-chain activity.
WebAuthn recommends non-identifying user handles; this profile trades that
for address-based credential lookup, and clients SHOULD disclose it.

If `b` is lost, a retained valid temporary signature may still complete
activation of its exact approved target, provided the account remains dormant
and a valid passkey assertion is available or can be obtained. If neither `b`
nor a usable retained activation authorisation remains, knowing `Q`, the
passkey, or the commitment cannot recreate authority. Existing usable recovery
may regain control; otherwise the client must abandon the dormant deployment
and start a new account.
There is no permissionless reset or timeout takeover. Clients SHOULD avoid
funding dormant accounts and MUST warn accurately if a funded account cannot
be activated or recovered.

This design follows MIP-0013 R1's signature/prover separation. In the old
bootstrap the key was fixed before proving; in a salt-only alternative the
prover would receive a credential allowing target selection. Here the prover
can withhold or relay the approved activation, but cannot choose another
target without forging the temporary signature. A compromised temporary
signer can still authorise an attacker's own passkey and assertion. Local
key protection, correct signing review, trustworthy verifier deployment,
hash/signature security, and the declared proving-backend constraints remain
assumptions. A short-lived key is not automatically a safe key.

## 6. Conformance and evidence for #213

These checks extend bootstrap test 10 of the pinned MIP-0013. The implementation
and test links identify the enforcing layer. For the commands, tool versions,
and captured inputs, see the [reproduction instructions][receipts].

| ID | Required observation | Implementation and evidence |
|---|---|---|
| B01 | Deploy without a final passkey; register it with raw address bytes as `user.id`; verify both signatures and install exactly its epoch-0/counter-0 entry. | The [session helper] passes `this.addressBytes` to the adapter. The [mock transport] calls the adapter directly and checks that its 32-byte fixture reaches `publicKey.user.id`. The [session registration test] calls the helper, but its browser mock ignores the creation options. No merged test asserts the browser receives the deployed address through the session helper. The [historical node harness][local-node flow] checked `session.userId` against the deployed address, then bypassed browser registration with `retainCredential` and verified the installed software key. |
| B02 | Wrong temporary key/signature, changed `R` or grinding nonce, and identity/off-curve/torsion/noncanonical inputs fail at the documented enforcing layer. Include `s + r_J` and an out-of-range challenge, rather than testing only honest grinding. Exercise raw invalid witnesses at the proof/constraint boundary where host validation can be bypassed; host-only refusal is not evidence against a malicious prover. Record untested backend boundaries. | The [activation circuit] explicitly rejects identity for `Q` and `R` and checks scalar bounds. The [runtime cases] reject an oversized challenge. The [native report] rejects unchecked `s + r_J` in full activation constraints. Native preprocessing rejected identity inputs for both `Q` and `R`. The assignment constraints accepted both. Constraint-level rejection by the explicit `require_bootstrap_jubjub_point` assertion in the full circuit remains untested. |
| B03 | Substituting the target key, RP hash, origin, profile/scheme, a birth recovery setting or any intent field rejects; a prover-supplied opaque entry/digest cannot bypass recomputation. | The [activation circuit] recomputes the intent, commitment, and entry. The [runtime cases] mutate the target and context. The [client tests] reject altered imported approvals. The [recovery binding cases] reject a substitution of each birth recovery setting at runtime only. |
| B04 | Missing/invalid passkey assertion, wrong challenge/RP/origin, absent UP/UV, invalid flags/lengths/JSON and wrong GREASE selection reject. Both allowed shapes and high/low-S forms are covered. | [WebAuthn verifier], [activation circuit], [local signer], and [runtime cases]. Coverage includes both supported JSON forms, high/low-S, wrong flags, lengths, and signatures. The reference client restricts the RP ID to the exact origin hostname. |
| B05 | Different accounts, configured network domains, instance anchors, and operation domains reject replay. Client tests reject chain/configuration mismatch; document identical-context clone limitations separately. | [Local signer], [account client], [activation circuit], [client tests], and [runtime cases]. Identical-state clones with the same configured domain require external chain identification. |
| B06 | Mode-0/mode-1 crossover and unknown constructor modes reject. Commitments/challenges encoded with unsupported versions/profiles do not match the fixed entry-point constants; clients reject unsupported artefacts. Do not add a runtime profile selector just for this test. Legacy vectors stay unchanged in the supported artefact. | [Constructor and legacy entry points][account contract], [activation circuit], [runtime cases], and [deployment-wave tests]. Existing schema-3 accounts use their original ABI and keys. |
| B07 | Repeated activation and two competing valid activations cannot install a second device. Rejected calls preserve state. Success has exactly §4's effects. | The [activation circuit] invokes the shared installer in the [account contract]. The [runtime cases] exercise repeated and competing activations. The [resume tests] distinguish the intended installation from another device. |
| B08 | Deposits/inbox updates between approval and submission do not invalidate the intent or lose their state changes. | After approval the [runtime cases] execute both `deposit_unshielded` and `deposit_shielded` and compare the unshielded balance, shielded inbox, and count across activation. The [local-node flow] used only a faucet-issued unshielded token for custody. It deposited 1,000 before activation, withdrew 200 afterwards, and observed a balance of 800. A shielded inbox update was exercised at runtime only. |
| B09 | Recovery finalises before activation: old bootstrap rejects. Activation during pending recovery preserves the deadline/record and permits ordinary veto; without veto finalisation retires the device and bootstrap permanently. | [Account contract] and [runtime cases] cover both finalisation orderings. The [local-node flow] covers pending recovery and a successful veto. |
| B10 | Both signer private keys are absent from proof preimages/logs. A modified proof request cannot install a different target under the original approvals. | The [activation ABI][activation circuit] takes keys and signatures. The [runtime cases] inspect a generated proof preimage for the fixture secrets. The [client tests] check serialisation. These checks do not exhaustively audit application logs. A changed target in the [local-node flow] was rejected during local build, before proof submission. |
| B11 | Interrupted deployment/registration/submission resumes the same account and credential safely; duplicate credential creation is not an automatic retry. A known credential listed in `excludeCredentials` makes the same authenticator refuse re-registration; the reference client's onboarding-state guard refuses a second registration once a credential is persisted or an intent signed, whichever authenticator is offered. An assertion that fails the profile is rejected before any temporary signature exists. Retained approval allows the same target to complete after loss of the temporary key; loss of both key and approval, and unusable-recovery outcomes, are explicit. | The [local-node flow] resumed a checkpoint interrupted before initial submission, erased the temporary key after saving both approvals, then activated with the retained approval and received a transaction ID. [Client tests] and [registration tests] exercise profile rejection and duplicate-registration guards. The [mock transport] inspects supplied exclusions. Actual authenticator refusal remains unverified. The later missing-receipt and history-confirmation paths have [offline coverage only][resume tests]. [Deployment-wave tests] exercise interrupted verifier deployment. Integrators provide durable cross-process reservation and key deletion. |
| B12 | Independent signature/encoding vectors cover every typed hash, canonical scalar checks and the installed entry. Every published vector pins its compiler/runtime and source revision. | The [local signer] generates a fresh independent key and nonce, validates the assertion, and bounds the grinding counter. The [runtime cases] compare independently implemented encodings with compiled helpers. The [vectors] identify fixed test inputs, compiler, and source hashes. |
| B13 | Real proofs verify and the complete flow executes on-node; record fresh artefact provenance, `k`, rows, proving timings and relevant custody/device/recovery regressions. Distinguish host-side rejection from proof/ledger enforcement. | The [keyed circuit inventory] covers 53 circuits and 216 manifest entries. The [original receipt] records ten accepted transactions and nine timed account proofs. [Environment] and [reproduction instructions][receipts] identify toolchains and commands. |

**Validation boundary.** The inventory was captured at `c24b1e9`. The
2026/11/24 [node harness][local-node flow] ran at `9e14998`. Its [original
receipt][original receipt] was committed after the run and records that source
revision. The [node summary] is a condensed copy with the original receipt's
SHA-256 and provenance. Signed activation measured `k=18`
and 193,751 rows. One accepted proof was 6,460 bytes and took 29.320 seconds
including provider lookup/loading and local HTTP transfer. The interval
excludes signing, wallet balancing, and inclusion. Changes to the Compact
contract sources between the node run and merge affected comments only.
The historical harness registered the software device with the client before
subsequent account operations. Use of the resumed session's assertion provider,
confirmation after a missing transaction ID, and lookup in contract-action
history after later device use were exercised only by subsequent offline tests.
The historical run used the `[v1]` commitment. A local node accepted a `[v2]`
activation on 2026/12/23 (`k=18`, 231,100 rows); that receipt is not committed.
The historical run did not exercise physical or synced-authenticator
registration or every recovery-finalisation ordering on-node. [Harness at merge (not re-run)] · [Resume tests] · [Evidence guide][receipts]

The native report records 17 preprocessing results and 17 constraint-stage
results, including positive controls. For both Jubjub operands, coordinate-bound
assignment constraints rejected the tested order-two and mixed-torsion points,
and accepted the identity, which belongs to the subgroup. The full circuit's
explicit identity assertion was exercised at native preprocessing only in this
report. Its rejection of identity with preprocessing bypassed remains untested.
Two unchecked off-curve projections terminated in host arithmetic before a constraint result.
The malformed P-256 cases were rejected at preprocessing. The full signed
activation constraints accepted a valid control and rejected the two unchecked
response values `r_J` and `s + r_J`. Unchecked P-256 internal witnesses,
all possible noncanonical hash challenges, and arbitrary advice-cell corruption
remain outside the run. [Native report]

**Client obligations.** The reference exposes hooks for trusted chain and
deployment observation, persistence, and key erasure. Deployers supply those
adapters and their maintenance-authority policy. The SDK or application is
responsible for communicating recovery readiness, funded-account loss, and
user-handle privacy (§§2 and 5). The default discarded birth-recovery secret
does not establish recovery. Physical key deletion, caller storage durability,
and user-facing warnings are integration obligations. [Account client] ·
[Reference implementation notes][implementation]

## 7. Review and upstream handoff

The local design review on 2026/11/23 identified scalar bounds, the limits
of configured network identity, retention of complete approvals, and the
distinct host, constraint, and ledger checks. PR #216 implemented the
reviewed design and records the software and local-node validation. Issue
#214 tracks the canonical §3 amendment, including domain recipes, invariants,
compatibility, conformance, and subsequent alignment with upstream review.
If an encoding or state transition changes, update this amendment and its
conformance vectors before submitting the revised specification upstream.
[Design review](https://github.com/midnightntwrk/passport/pull/215) · [Implementation review](https://github.com/midnightntwrk/passport/pull/216) · [Upstream handoff](https://github.com/midnightntwrk/passport/issues/214)

[account contract]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/contracts/account.compact
[activation circuit]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/contracts/account-bootstrap.compact
[WebAuthn verifier]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/contracts/webauthn.compact
[account client]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/wallet/account.ts
[local signer]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/wallet/signed-bootstrap.ts
[runtime cases]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-offline.ts
[recovery binding cases]: ../../../contract/src/tests/signed-bootstrap-offline.ts
[client tests]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-client.ts
[local-node flow]: https://github.com/midnightntwrk/passport/blob/9e14998e68f4d09ef9298a66925f89c0c20e6ae3/contract/src/tests/signed-bootstrap-conformance.ts
[registration tests]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-registration.ts
[resume tests]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-resume.ts
[deployment-wave tests]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-wave.ts
[receipts]: ../../../contract/evidence/signed-bootstrap/README.md
[node summary]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/evidence/signed-bootstrap/on-node-summary.json
[native report]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/evidence/signed-bootstrap/constraints.json
[keyed circuit inventory]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/evidence/signed-bootstrap/circuit-sizes.json
[vectors]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/evidence/signed-bootstrap/independent-vectors.json
[environment]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/evidence/signed-bootstrap/environment.json
[implementation]: ../../../contract/SIGNED-BOOTSTRAP.md
[mock transport]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-client.ts#L160-L186
[Harness at merge (not re-run)]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-conformance.ts
[original receipt]: https://github.com/midnightntwrk/passport/blob/b94f77eb3a819364924d59aa28191729d9bb7825/contract/evidence/signed-bootstrap/signed-bootstrap-conformance.json
[session helper]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/wallet/account.ts#L688-L703
[session registration test]: https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-registration.ts#L101-L139
