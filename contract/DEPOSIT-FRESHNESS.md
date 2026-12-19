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

## Why a type change alone fails

The [discussion of #21](https://github.com/midnightntwrk/passport-security-audits/issues/21)
corrects the original layout concern. On its own, replacing a `Uint<64>`
with a `Counter` keeps the 64-bit cell and a `bigint` getter. A read to
check overflow would still pin it. The generated execution uses ledger
`addi`, which fails on overflow at settlement. The regression prepares
two calls at 2⁶⁴ − 2. One reaches the maximum and the other fails without
changing either the balance or the counter. All operations become unavailable
at exhaustion, as under #300. This is a lifetime limit.

The other dependencies introduced by [#300](https://github.com/midnightntwrk/passport/pull/300)
would still pin the post-increment value. Schema 10 replaces every use in
the account and included modules. The separate control contract is unchanged.

| Observation or decision | Source of truth in schema 10 |
| --- | --- |
| Number of successful calls | `round` starts at zero. Every committed call increments it once, including activation and each leg on its own account. |
| Order within a block | Finalised block, transaction and action positions. Count only committed segments. Indexed snapshots can skip intermediate rounds. |
| Authorising a device | Current device entry and nonce, signing domain and operation-specific versions. Confirming rotation keeps the ID and nonce sequence. |
| Encryption key, owner inbox backfill, read grants | `view_revision` advances even if a key is repeated. Only grants with read access bind it on issue. |
| Guardian session and successor | `recovery_revision` and, on publication and submission, `view_revision`. Veto and finalisation contend on the pending attempt. Neither trusts an observed round. |
| Issuing in either map | The next `grant_issuance`. Store the serial in the existing `issued_at` slot. Use the prior record, generation, epoch and issuer rules when checking owner approval. |
| Using or revoking | Read `issued_at` from the record for the selected ID. Use signs the grant nonce. Revocation targets the issuance and remains usable across a spend, although its transaction reads the record and may need rebuilding. |
| Client caches and discovery | Validate layout, `spec_version`, deployment keys and network. Keep inbox cursors on `inbox_count`, never on the observer round. |

The old roster and signing field widths remain intact. Using the issuing
device's own nonce as the grant version would collide across devices.
A version derived from the grant ID alone would repeat on replacement.
The extra serial avoids a new identifier, public key, per-ID history or
retained link after reset. Counts are derivable from public calls. A
snapshot alone now makes the counts of issues, viewing rotations and
recovery transitions easier to read. This visibility merits upstream review.

**Deployment break.** Appending that one field changes the generated row
widths from 4/15/15 to 5/15/15. The old raw ledger reader is unsafe.
Use the versioned reader and reject other schemas. All 73 keys change.
Even a live maintenance committee cannot migrate this layout by replacing
keys. A retired committee cannot replace them at all. Preserve access to
the original deployment until custody and change have been reconciled.
[Migration guide](README.md#withdrawing-from-an-earlier-account) ·
[Compatibility and amendment review](../docs/deposit-freshness-mip.md).

## Scope and residual contention

The planned work described on #21 also considers the balance mirror and
inbox. Keep those designs separate. Unshielded credit and debit still
read one colour's prior balance. A 16-bit counter increment cannot
implement a 128-bit credit and preserve debit solvency. Deferred credits
would require reconciliation and spending rules. Shielded deposits,
owner backfill and change-producing shielded grant spends still read the
next inbox index. Incrementing a counter cannot allocate that key without
a read. Changing to writer-chosen keys would affect duplicate handling,
private discovery and ordering. No new entry identifier is introduced.

Resource limits are independent of stale reads. In particular, a first
credit can increase the write cost of a veto even though none of its
authorisation inputs changed. The regression compares the old and rebuilt
budgets using one signed approval. The number and position of these
thresholds depend on the account contents and ledger cost model. There
is no proven bound on rebuilds or guarantee of inclusion. Follow the
[wallet retry rules](README.md#transaction-freshness) after a definite
failure. Do not infer a payment or veto from a round change.

## Reproducing the comparison

[Baseline cb99af68](https://github.com/midnightntwrk/passport/commit/cb99af6805fea578281e60a4e2f9809ff1e1b674)
includes #359 so that the comparison isolates the ordering changes.
[Candidate e6386095](https://github.com/midnightntwrk/passport/commit/e638609531293c48a76f43927c77f30b94a37f2c)
contains the contract and wallet under test. Run from `contract/` in a
clean checkout, with the compiler's own directory first on PATH. The
recorded run used macOS arm64, Node 22.22.2, npm 10.9.7, Compact 0.37.0
(`60d8bf03033698ffcad47d905f861fcfae639859`), language 0.29.0,
runtime 0.22.0, bundled midnight-zkir 3.2.0 (IR 3.1), Compact JS 6.1.0,
Midnight JS 6.0.0, ledger-v9 1.0.2 and wallet facade 5.0.1.

```sh
compact update
compactc --version --verbose
zkir-v3 --version
npm ci --ignore-scripts --no-audit --no-fund
bash scripts/ci-compile-reference.sh keyed
npm run build
npm run test:toolchain-offline
npm run test:unshielded-contract-keyed
npm run test:signed-bootstrap-keyed
npm run test:durable-change-sdk-keyed
CI_EVIDENCE_DIR="$(mktemp -d)" npm run ci:reference

# Keep the second bundle outside the provider registry, under this package.
base="$(mktemp -d "$PWD/node_modules/benchmark.XXXXXXXX")"
git archive cb99af6805fea578281e60a4e2f9809ff1e1b674:contract/contracts | tar -x -C "$base"
compactc "$base/account.compact" "$base/managed"
node --import tsx scripts/measure-deposit-freshness.mjs "$base/managed" contracts/managed/account > "$base/comparison.json"
diff -u evidence/deposit-freshness/circuits.json "$base/comparison.json"
```

The [comparison](evidence/deposit-freshness/circuits.json) verifies the
binary IR and verifier file hashes against each compiler manifest and the
verifiers against the generated module. It measures ZKIR instructions,
binary IR bytes, constraint rows and domain size exponent `k` from
`zkir-v3 mock-compile`. These are sizes, not proof timings. Wave entries
give verifier bytes in execution order by first arm and bootstrap mode.

| All 73 operations | Baseline | Candidate |
| --- | ---: | ---: |
| ZKIR instructions | 72,176 | 71,372 |
| Binary IR bytes | 2,147,530 | 2,127,431 |
| Constraint rows | 8,332,926 | 8,329,868 |
| Verifier bytes | 187,041 | 187,041 |
| Waves, either mode and any first arm | 14 | 14 |
| Largest wave of 15,000 bytes | 14,934 | 14,934 |

No circuit changed `k`. Each deposit saves 61 rows and each veto saves
19. Recovery submission grows by six rows and each ordinary grant issuer
by ten. The 66-byte minimum packing margin is a verifier budget, not a
measurement of available block space.
