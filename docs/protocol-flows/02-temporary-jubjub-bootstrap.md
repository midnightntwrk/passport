# Account creation with temporary Jubjub authority

Schema-4 mode 1 implements the [local MIP-0013 amendment](../mps-mip/mips/mip-0013-temporary-jubjub-bootstrap-amendment.md)
in the [reference account and client](../../contract/SIGNED-BOOTSTRAP.md).
The [implementation](https://github.com/midnightntwrk/passport/pull/216)
and [local specification](https://github.com/midnightntwrk/passport/pull/215) have merged.
The [legacy bootstrap](01-first-account-creation.md) remains available in mode 0.
Upstream consolidation and production SDK integration are tracked separately.
[#214](https://github.com/midnightntwrk/passport/issues/214) · [SDK #140](https://github.com/midnightntwrk/midnight-passport-sdk/issues/140)

The outcome is an account whose **first installed device is the passkey**,
registered with the account address as `user.id`. The temporary Jubjub key
only authorises this installation; it is never enrolled as a device.

## Preconditions and participants

- **Bearer:** approves passkey creation and use.
- **Client / local signer:** verifies network and artefact configuration, holds
  the temporary private key, and manages durable onboarding metadata.
- **Authenticator:** creates the ES256 credential and signs its WebAuthn
  proof of possession. It never receives the temporary Jubjub key.
- **Prover:** proves activation from public-key/policy inputs and signatures,
  without either signing private key. It may be local or delegated under
  the privacy/trust assumptions of the amendment.
- **Ledger:** records deployment and verifies activation/recovery transitions.

The reference helper requires a 21-byte origin and an RP ID equal to its
hostname, using HTTPS or `http://localhost`. The client needs a verified
chain configuration, trusted artefacts, independent viewing material, and fee
funding. To support recovery it must also retain independent recovery material.

## Sequence

```mermaid
sequenceDiagram
    autonumber
    actor Bearer
    participant Auth as Authenticator
    participant Client as Client / local signer
    participant Prover
    participant Ledger

    Bearer->>Client: Create account
    Client->>Client: Verify network configuration, generate temporary b and Q
    Note over Client: Prepare viewing/recovery inputs independently of passkey<br/>Commit Q, network, predetermined policy and recovery settings into B<br/>Protect onboarding record locally
    Client->>Client: Run constructor locally (no constructor ZK proof)
    Client->>Ledger: Fund and deploy, then finish verifier installation waves
    Ledger-->>Client: Confirm address A, initial state and verifier roster
    Client->>Client: Check trusted artefacts, B, recovery settings, network, and maintenance posture
    Client->>Auth: Create ES256 passkey with user.id = raw 32 bytes of A
    Auth-->>Bearer: Request approval
    Bearer-->>Auth: Approve
    Auth-->>Client: Public key and credential metadata
    Client->>Client: Persist credential metadata
    Client->>Auth: Request a trial assertion for a random challenge with user verification required
    opt A fresh verification gesture is needed
        Auth-->>Bearer: Request user verification
        Bearer-->>Auth: Verify
    end
    Auth-->>Client: Assertion for local profile validation
    Client->>Client: Compute activation intent I
    Client->>Auth: Request activation assertion over I with user verification required
    opt A fresh verification gesture is needed
        Auth-->>Bearer: Request user verification
        Bearer-->>Auth: Verify
    end
    Auth-->>Client: WebAuthn assertion under the agreed policy
    Client->>Client: Validate the activation assertion against profile 1
    Client->>Client: Sign I with the temporary Jubjub key, retain signature and assertion
    Client->>Prover: Q, target key/policy, Jubjub signature and WebAuthn assertion
    Note over Client,Prover: Neither temporary scalar b nor passkey private key is sent
    Prover-->>Client: Activation proof
    Client->>Ledger: Fund and submit activate_initial_passkey
    Ledger->>Ledger: Check dormant mode, commitment and both signatures<br/>Install epoch-0/counter-0 passkey entry<br/>Set booted, clear B, increment round once
    Ledger-->>Client: Confirmed state transition
    Client->>Client: Retire temporary key on verified consumption, confirm intended installation
    Client-->>Bearer: Account active, with actual recovery readiness reported
```

The reference client requires user verification for both assertions. FIDO permits an
authenticator to reuse a successful verification for the same relying party
within its cache time limits. A fresh verification prompt can therefore be
unnecessary for the second assertion. Cached user presence is single-use. [FIDO authenticator security requirements, requirement 3.4](https://fidoalliance.org/specs/fido-security-requirements/fido-authenticator-security-requirements-v1.5.1-fd-20251016.html#R3_4)

Wallet balancing and fee proofs are separate from constructor execution and
the contract's activation proof. The diagram's deployment step does not
promise that creation, verifier installation, and activation fit one transaction.

## What is signed and enforced

The amendment's typed recipes are authoritative. Both signatures bind one
activation intent containing account address, stored bootstrap commitment,
configured network domain, target public key, and complete profile and policy,
with the fixed initial epoch/nonce. The circuit recomputes the intent and
device entry; the prover cannot supply unchecked replacements.

The temporary Jubjub signature authorises the target; the WebAuthn assertion
proves target-key possession. The assertion's RP hash, exact origin, challenge,
UP and UV flags, and complete accepted JSON shape are verified in-circuit. Neither
hardware attestation nor correctness of the registered `user.id` follows from
that assertion. The reference client sets the user handle during registration.
Its later return helps locate the account. Possession of the handle grants no
authority to activate the account or use a device.

The stored commitment includes the birth recovery key hash, wrap and veto
window. The circuit recomputes it from the account's recovery cells, so both
signatures also approve the recovery settings. The client compares those cells
with the values it generated before it shares the address. Until activation, the
holder of the birth recovery secret can recover the account and anything sent
to it, and the circuit cannot prevent that.

Network configuration is checked by the client and bound by the circuit.
The current kernel does not authenticate the chain identity to the contract;
an identical-state clone with an identical configured domain remains outside
the circuit's replay guarantee. The client must verify the intended chain
instance and the actual deployed verifier relations before approving.

## Durable checkpoints and interruption

| Checkpoint | Persist / next action |
|---|---|
| Before deployment | Protect the temporary scalar `b` separately. The serialised onboarding record holds public `Q`, commitment, policy, birth recovery settings, network domain, and deployment context. Keep the maintenance key and viewing state in durable protected storage. |
| Deployment prepared or submitted | Persist the exact randomised deployment intent before first submission. On resume, look up its address, verify installed keys against trusted artefacts, finish missing waves, and check the maintenance posture. Rebuilding the intent could yield a different address. |
| Credential created | Persist credential ID and public key against this account and policy before the browser's trial assertion. Resume with that credential after interruption. Only an explicit discard of an unapproved candidate permits registration of a replacement. |
| Activation assertion validated | Sign `I` only after checking the passkey assertion over its activation challenge. The browser registration trial checks profile compatibility on a separate random challenge. |
| Activation signed or submitted | Persist the exact intent, temporary signature, and validated activation assertion before proving or submitting. If a reply is lost, inspect trusted state before retrying. If the intended account is still dormant, reuse the validated assertion and complete retained signature `(R, s, grind_nonce)` to prove and resubmit. If signing again, sample a fresh unpredictable nonzero signing nonce `r`, even for the same intent. Reusing `r` across distinct challenges exposes the temporary key `b`. The reference record stores a transaction ID only when returned and does not store the proof. |
| Bootstrap consumed | Once trusted state shows `booted` and a cleared commitment, the client marks the record retired in memory and releases its reference to `b`. It awaits the optional `eraseTemporaryKey` callback before persisting retirement. Integrators that store `b` durably must supply that callback. If it fails, the client stops before persisting retirement or confirming installation. Keep the credential metadata, viewing state, and any retained recovery material. Confirm the intended installation before reporting success. A recovery epoch above zero sends the caller to recovery. |

The browser helper checks for a retained credential and reserves a shared
in-memory record during registration (including the trial assertion) and
again during approval. For separate tabs, processes, or deserialised copies,
the integrator must reserve onboarding atomically per account in durable
storage. `excludeCredentials` only protects the authenticator holding a listed ID.

Confirm the intended singleton epoch-0/counter-0 entry from trusted state.
If account use has advanced the roster or counters, inspect ordered contract-action
history, including intermediate states. The first state with bootstrap consumed
must show that exact installation. If the provider cannot supply it, completion
remains unconfirmed. Recheck current state for recovery before returning the
device. Subsequent calls still require live membership. A retained approval or
transaction identifier alone cannot establish installation.

If the temporary key is lost while the account is dormant, the retained complete
approval allows activation of the exact approved target. If neither the key nor usable
approval remains, the passkey and public commitment cannot replace them. Use
independent usable recovery, or abandon that deployment and create a new
account. There is no timeout takeover.
If there are funds and neither activation nor recovery is possible, report
the loss of access explicitly. Do not label the current reference's discarded
birth-secret default as a recoverable account.

## Recovery and concurrent activity

Permissionless deposits and inbox changes may advance `round`; they do not
invalidate the signed activation intent. Two competing activations cannot
both commit. A failed activation preserves all state.

Recovery may already be pending. Activation preserves its record and deadline;
the newly installed device may exercise the existing veto. If recovery is not
vetoed, it may still finalise and retire that device. If recovery finalises
first, it sets `booted` and clears the commitment, making all prepared bootstrap
approvals unusable. The temporary key cannot veto recovery or reopen bootstrap.

## Reference validation

The historical local-node run used a software authenticator and recorded ten
accepted transactions and nine timed account proofs. Activation measured
`k=18` and 193,751 rows. Its single proof took 29.320 seconds and occupied
6,460 bytes. The node flow exercised retained-approval resumption, pending
recovery, and veto. Additional recovery orderings ran in the simulator.
Later offline client tests used mocked submission replies and state providers
to exercise lost transaction IDs and confirmation from action history after
the account had advanced. The browser transport was also mocked.
[Original node receipt](https://github.com/midnightntwrk/passport/blob/b94f77eb3a819364924d59aa28191729d9bb7825/contract/evidence/signed-bootstrap/signed-bootstrap-conformance.json) · [Offline resume tests](https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-resume.ts) · [B01–B13 evidence](../../contract/evidence/signed-bootstrap/README.md)
