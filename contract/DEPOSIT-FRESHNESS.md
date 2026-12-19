# Deposit ordering and transaction freshness

## Invariants and design before implementation

The baseline is #359 at cb99af6805fea578281e60a4e2f9809ff1e1b674,
a direct descendant of main #300. Keep its recovery key commitments,
private openings, v2 challenges, signed time bounds and successor rules.

* Each successful state-changing **account call** advances the 64-bit
  observer round once in execution order. A failed segment contributes
  no increment. No circuit may sample it for a signature, revision,
  issuance or arithmetic guard. Require checked overflow in the ledger
  increment itself and test the boundary before relying on it.
* A deposit changes only its custody state and the observer count.
  An independent prepared transcript must still execute when its read set,
  time bounds, inputs and resource budget remain valid.
* Owner freshness stays scoped to network, account, epoch, live enrolment,
  current rolling entry, device nonce, operation and affected versions.
  Competing uses of one nonce must lose. Preserve the private counter,
  pending rotations, issuer membership and ID allocation rules of #300.
* Increment the existing viewing revision on key rotation. Increment the
  existing recovery revision on publication, submission, cancellation and
  finalisation. Never reset either. Even identical replacement records
  must invalidate a prior approval or prepared finalisation. Submission
  must leave room for either way of clearing pending recovery. Any live
  device can veto until finalisation wins. Only finalisation after the
  deadline can promote the pending hash and replace the owner epoch.
* Ordinary and authentication grants share a namespace. Every issue gets
  a unique nonzero Uint<64> serial, including cross-kind replacements,
  removal, revoke-all and recovery. Uses advance the grant nonce only
  for that issuance. A revocation can survive use but cannot cross reissue.
  Keep issuer checks, prior-issuance binding and generation checks.
  Check all counters for exhaustion. A per-ID count discarded at reset
  would revive signatures because grant uses sign neither epoch nor
  generation separately. Keeping extra tombstones would retain links.
  Use one account-wide issuance count, with no new identity or key data.
  This serialises issues with one another, never with deposits.
* Re-read both payment accounts at a common block before each proof.
  Rebuild both calls using the same approved inputs only if both verifiers,
  the signer's authority, signed context and payer balance still validate.
  Never silently replay a submitted payment of uncertain outcome.
* Keep balance solvency, inbox ordering, coin qualification, atomic payment
  and grant scope checks intact. No claim of guaranteed inclusion, stable
  fees or sufficient budget on a growing account follows from independence.
