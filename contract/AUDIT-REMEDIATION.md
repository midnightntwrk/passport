# Account custody audit remediation, schema 7 draft

This draft applies the actionable source findings from the account custody
audit dated 14 December 2026 against fetched `origin/main` revision
`6ac9ba766807bed17d1d1205b7f3152d6dfac8df`. It changes the account
ledger schema and device lifecycle ABI. The audit text was supplied for
review and is not a checked-in source file.

## Device identity and revocation

`device_id_with_jubjub`, `device_id_with_k256` and
`device_id_with_p256` derive an ID from a domain tag, the account address,
the curve and the public key. The K256 envelope and P256 WebAuthn policy are
excluded so a policy change cannot create a second identity for the same
key. Grant IDs already stay stable while their per-record nonces advance. A
replacement signing key receives a new device ID and must be enrolled as a
new device before the old ID is removed. The current contract has no in-place
key-rotation operation that preserves a logical device slot. This is an ID for
a credential, not an attested physical device. Revoking one ID does not
revoke another signing key that the same device or a compromised operator
enrolled separately. A logical slot that survives signing-key replacement,
including its enrolment and revocation protocol, remains an open design choice.

`device_index` maps each device ID to its current rolling entry and use
counter. Each of the nine typed enrolment circuits takes the target public key, and
checks that the
supplied entry derives from that credential, this account, the current
epoch and the required counter. The contract rejects a second live
registration for the same ID. Each owner call checks the indexed entry and
counter before replacing them with its successor. Removal takes the ID and
deactivates its indexed record, with the authorising device excluded by its
own ID. It needs no target counter scan. Recovery resets both the entry set
and the index before installing its signed successor.

The index retains a tombstone after ordinary removal. Re-enrolment begins at
the retired counter plus one, so an old entry cannot become current again in
the same epoch. Epoch changes during recovery make old entries inert and
reset the index. `device_count` counts active identities, and enrolment
rejects a count above 254 before the increment. The public `devices` set
remains the single-use entry transcript.

The ID and record are public ledger data. An observer with a candidate public
key can compute its ID for a known account, test membership and follow its
counter and status. This can reveal that a known hardware or dApp key was
enrolled. It can also link calls by that device within the account. The
account address prevents the same ID appearing across different accounts.
Account scoping does not hide membership from an observer who knows the key.
Review this disclosure against P14 and P15 before adopting the profile. The
private registry proposal in PR #198 is an alternative design with different
data delivery and proof costs.

Existing schema-6 accounts have no `device_index`. A verifier maintenance
update cannot populate it or safely retire hidden entries. Adoption requires
a new deployment and a deliberate transfer of assets, grants, recovery
configuration, encrypted holdings and wallet state. Historical schema-6
clients and executables remain necessary to operate existing accounts until
migration. The reference wallet's schema-7 ID lookup replaces bounded
counter scanning for supported new accounts. Its historical discovery API
remains relevant when connecting older accounts with their matching bundle.

## Removal and other authority

The owner supplies a removal reason. `retirement` removes the target ID.
`compromise` binds a Boolean into the device-signed removal challenge and
calls `do_revoke_all_grants` in the same transaction. That bumps the grant
generation and clears ordinary and authentication grants, including grants
the removed key issued to independent grantees. The wallet accepts public
key metadata or an already resolved device ID. A compromised device that
still holds a live owner key can veto a pending recovery during the window.
The target can also submit owner calls before its removal settles, and
contention on account rounds can delay settlement. Monitor the accepted removal
and an uncancelled recovery window before treating the key as evicted.

Routine retirement may retain independent grants. Revoke affected IDs
explicitly when the key or the grantee should lose those powers. Off-chain
sign-in remains valid while its ordinary grant is live, and existing sessions
follow the relying party's session policy. Viewing material shared earlier
remains readable after device or grant revocation. End current viewing access
by rotating the encryption key, re-encrypting live holdings and re-sealing
for the remaining readers. Historical material already disclosed cannot be
un-disclosed.

## Other source fixes and limits

- The constructor checks the birth recovery key and requires a nonzero veto
  window. It checks the encoded viewing public key, as does rotation. The
  wallet checks that its deployment public and secret viewing keys match.
  Recovery-wrap contents remain opaque on chain, and a dishonest issuer can
  still publish an incorrect wrap.
- The shared user-recipient unshielded withdrawal rejects zero amounts.
  The wallet rejects them before requesting a device or grantee signature.
- Recovery finalisation clears unused `recovery_phi` map slots as well as
  their visible length.
- The deployment helper checks that the intended maintenance authority
  retirement appears in chain state. A deliberately live authority can
  still replace verifiers, and retirement requires migration for future
  verifier changes.
- A guardian quorum holding the recovery secret can authorise a successor.
  The veto window offers time for an active device to cancel. Quorum trust,
  block-time assumptions and guardian transport need their own review.
- Ordinary grant records and the viewing `read` scope remain public/total
  as specified. A caller pin checks the immediate claiming contract.
  WebAuthn support remains the bounded profiled implementation. Windowed
  grant rate limits remain reserved and rejected at issuance.

## Disclosure inventory status

P14 and P15 require a normative budget for every supported profile and every
off-device view. The source gives the following starting inventory. These
entries do not establish an exhaustive budget. In particular, the proof
request, provider transport, logs and guardian messages still need a field
inventory and observed traces before the privacy properties can be accepted.

| Profile | Source-visible chain and prover data | Views requiring a recorded budget or trace |
|---|---|---|
| Device-authorised custody | The chain sees the account, operation and public state change. The prover receives the call arguments, device public key, signature and witness data. Shielded spends include a qualified coin witness. | The complete proof request, provider metadata, transport endpoints and logs. |
| Grant-authorised spending | The chain exposes ordinary grant scope, caps, expiry, exercise count and any immediate caller. The prover receives the scope opening, grantee key and signature, and any spent coin and change witness. | The full grant use request, proof transport and logs, including whether an opening or coin is retained. |
| Authentication grants | Issuance stores a salted policy commitment. Use reveals the exercised operation and caller. The prover receives the policy opening and grantee signature. | Per-operation request fields, caller metadata, prover and relying-party logs, and correlation across repeated uses. |
| Bootstrap and owner recovery | The chain holds the boot commitment, recovery public key, public share vector, wrap and pending deadline. The prover receives bootstrap or recovery signatures, keys, challenges and submitted artefacts. | Proof requests, recovery transport and logs, the guardian's own share and reply, visible endpoints and timing, and colluding guardian views. |
| Viewing and inbox recovery | The chain holds the public encryption key and opaque inbox and wrap bytes. A reader or delegated prover may see recovered viewing material and coin descriptions when supplied by the wallet. | Reader distribution, re-encryption, provider transport, log retention and historic reader access after rotation. |

The localnet leak audit queries raw transactions, contract actions,
transaction identifiers and serialized account state for exact nonce,
colour and value encodings. Its public-map control must expose each field
somewhere in that aggregate. Offline fixtures calibrate every queried
transaction surface for hex and base64 representations, including coin fields
at nonaligned byte offsets in complete base64 values. This still leaves
other encodings, proof requests, guardian messages and logs unmeasured.

## Validation and promotion

| Audit finding | Draft disposition |
|---|---|
| SA-1 | Schema-7 device index enforces one live entry per key and removes it by stable credential ID. Separately enrolled keys of one physical device remain separate IDs. A key-rotation-stable logical slot remains an open design choice. Proof and node validation remain open. |
| SA-2 | Compromise removal atomically invalidates both grant maps. Off-chain sessions and viewing material require the owner and relying party response described above. |
| SA-3 | Guardian quorum trust and veto-window timing remain recovery design limits. |
| SA-4 | Retirement is checked against observed chain state. A deliberately live maintenance authority remains a custody authority. |
| SA-5 | Device entry opening and birth recovery-key checks move to enrolment. Jubjub spending-grant use checks canonical curve and subgroup membership before deriving its ID. Opaque grant IDs can still be issued for unusable keys; a full proof-level elliptic-curve review remains open. |
| SA-6 | Low-order viewing-key encodings and mismatched deployment key pairs are rejected. Wrap consistency remains a client and recovery-ceremony obligation. |
| SA-7 | Simulator regressions now cover pending-phase enrolment and retirement across all four authoriser and target profiles, differing live counters, and refusal of future-epoch enrolment. Injected future-epoch retirement and fresh proof/node evidence remain open. |
| SA-8–SA-10 | Public grant data, immediate caller binding and the bounded WebAuthn profile remain declared design boundaries. |
| SEC-02, SEC-04 | The positive withdrawal amount is asserted and finalisation clears the public recovery-vector map. |
| SEC-05 | Windowed rate limits remain reserved and are rejected during grant issuance. |
| SEC-01, SEC-03 | The audit withdrew these overflow observations after checking Compact's narrowing-cast semantics. |
| Q2, Q11 | Offline per-surface scanner calibration and the inventory status matrix above identify current coverage. A complete normative disclosure inventory and observed transport/prover/guardian traces remain acceptance work. |

The schema-7 account exports 73 operations, including nine typed enrolment
paths across the three owner and target schemes. The previous schema-6 roster
had 67 operations. Fresh verifier keys and wave sizing require acceptance
measurements.

New source work targets the latest published stable Compact version at the
time of review, compiler 0.37.0, language 0.29.0, runtime 0.22.0 and bundled
ZKIR 3.2.1, selected with `compact update` on 14 December 2026. The
repository's existing SDK and generated reference assets use Compact
0.35.0, language 0.27.0, runtime 0.20.0 and ZKIR 3.1. Those historical
versions reproduce dated results and remain the implementation compatibility
baseline. Exact compiler, runtime and ZKIR versions belong beside every new
benchmark result.

The contract compiler, TypeScript build, generated-runtime suites, proof/key
generation and node admission have separate evidence levels. Record their
outcomes in the pull request before promotion. Schema-7 verifier keys and
reference dependencies can be promoted only after the official SDK accepts
the compiler's artefacts and the reference tests pass. The historical
October node run and December key inventory cover earlier sources and do
not establish admission of this draft. Independent cryptographic review of
the identity derivation, recovery challenges, WebAuthn profile and grant
commitments remains a separate acceptance step.

## Daybreak diff review, 15 December 2026

A Daybreak Blue scan of the 49 changed text files in
`6ac9ba766807bed17d1d1205b7f3152d6dfac8df..0afb803b2993d98bf164564c6f6a4ec2048a0ef3`
completed with zero reportable security findings. It used Codex Security CLI
0.13.0. The scan did not compile Compact, construct proofs or admit calls on a
node. Its report and threat-model artifacts are retained privately.

The review also identified three suppressed follow-ups. The observer scanner
now checks decoded whole base64 values at any byte offset, with focused
positive and negative fixtures. Authentication capability checks use the
account's schema-specific operation roster, so supported schema-6 accounts
retain their legacy enrolment operations. The coinless weak-key regression
checks the intended validation errors and the state after three accepted
enrolments. These are test assurance and compatibility corrections, not
Daybreak-confirmed custody
vulnerabilities. Their validation is recorded in the pull request.
