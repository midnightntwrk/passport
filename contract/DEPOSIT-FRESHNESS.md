# Deposit ordering and transaction freshness

## Invariants and design before implementation

The baseline is main at 7c5c2fad3559ebaa897ad4f4367efb628ff8a485,
which includes #300, the merged #359 recovery changes and #360 shielded
withdrawal checks. Keep its recovery key commitments, private openings,
v2 challenges, signed time bounds, successor rules, selected-coin checks
and grant bounds.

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
| Guardian session and successor | `recovery_revision`; publication and submission also bind the current `view_revision`. Veto and finalisation contend on the pending attempt. Neither trusts an observed round. |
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
#360's full-roster bundle check remains in the connect path, after the
schema guard and before opening private state. Its schema 9 bundle IDs and
proof receipts identify earlier deployments; they do not identify or prove
this combined schema 10 roster.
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

[Merged baseline 7c5c2fad](https://github.com/midnightntwrk/passport/commit/7c5c2fad3559ebaa897ad4f4367efb628ff8a485)
includes #359 and #360 so that the comparison isolates the ordering changes.
The candidate source revision is recorded in each evidence file and is an
ancestor of this PR tip.
Run from `contract/` at a
clean checkout of the PR tip, which also contains the measurement script, with the compiler's own directory first on PATH. The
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
base="$(mktemp -d "$PWD/.benchmark.XXXXXXXX")"
git -C .. archive 7c5c2fad3559ebaa897ad4f4367efb628ff8a485:contract/contracts | tar -x -C "$base"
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
| ZKIR instructions | 72,266 | 71,462 |
| Binary IR bytes | 2,149,659 | 2,129,558 |
| Constraint rows | 8,333,100 | 8,330,042 |
| Verifier bytes | 187,041 | 187,041 |
| Waves, either mode and any first arm | 14 | 14 |
| Largest wave of 15,000 bytes | 14,934 | 14,934 |

No circuit changed `k`. Each deposit saves 61 rows and each veto saves
19. Recovery submission grows by six rows and each ordinary grant issuer
by ten. The 66-byte minimum packing margin is a verifier budget, not a
measurement of available block space.

The comparison was repeated with two unmodified, full `compactc` builds.
Every binary IR and key hash in the candidate build matched the artifacts
installed by the reference SDK. The independent comparison output matched
`circuits.json` byte for byte. The localnet deployed all 73 of those keys.

### Combined shielded account proofs

The [schema 10 proof summary](evidence/deposit-freshness/combined-proofs.json)
records 24 successful shielded withdrawal account proofs from clean source
`b501a6867ec3af081e57130a18287223c409a453`. It binds the full keyed
manifest and 73-key roster, Compact 0.37.0 with its matching runtime and
ZKIR, and pinned proof server 9.0.2. Each of six fresh client/prover batches
generated exact and change proofs to a user and a contract. Approximate
batch wall times, including prover restart and test setup, were:

| Signing arm | Four grant proofs | Four owner proofs |
| --- | ---: | ---: |
| JubJub | 68 s | 61 s |
| K256 | 83 s | 79 s |
| P-256 | 171 s | 169 s |

These use synthetic commitment-tree indices and establish **account proof
generation only**. They do not establish native Zswap spend proof
verification, admission or settlement. The [schema 9 #360 receipts](evidence/shielded-withdrawals/README.md)
remain historical; this run checks the combined schema 10 account roster.
After the keyed build above, reproduce the six batches from `contract/` with
the pinned Compose prover:

```sh
set -euo pipefail
project=passport-ci-freshness-proofs
export APP__INFRA__SECRET="$(openssl rand -hex 32)"
export PROOF_SERVER_URL=http://127.0.0.1:6300
export RAYON_NUM_THREADS=2
trap 'docker compose -p "$project" -f infra/docker-compose.ci.yml down -v' EXIT
docker compose -p "$project" -f infra/docker-compose.ci.yml up -d proof-server
for arm in jubjub k256 p256; do
  export PASSPORT_PROVE_WITHDRAWALS="$arm"
  docker compose -p "$project" -f infra/docker-compose.ci.yml restart proof-server
  node --import tsx src/tests/grants-offline.ts
  docker compose -p "$project" -f infra/docker-compose.ci.yml restart proof-server
  node --import tsx --test --test-reporter=tap --test-name-pattern='^withdraw_shielded' src/tests/device-ids.ts
done
docker compose -p "$project" -f infra/docker-compose.ci.yml down -v
trap - EXIT
```

## Transcript and node evidence

The required pull-request reference job runs
[`test:deposit-freshness`](src/tests/deposit-freshness.ts) through
`ci:reference`. All 17 transcript cases pass on schema 10. These cases
replay the exact prepared reads and budget after intervening deposits.
They include all three owner arms, both supported grant authentication
arms, a veto, finalisation, activation, replay, issuance reset, overflow,
same-colour and inbox conflicts. The [offline record](evidence/deposit-freshness/offline.json)
and [full test transcript](evidence/deposit-freshness/offline.tap)
include a five-deposit veto case. Run on merged main, its prepared veto reads
round 20 and fails after deposits advance round to 25. On this branch,
the same test settles and consumes the owner's nonce.

To reproduce that negative control from the candidate checkout, compile
the merged-main sources into a separate directory and run the same test against
its own generated runtime. The expected result is one failed test with a
round read mismatch.

```sh
baseline="$(mktemp -d "$PWD/.control.XXXXXXXX")"
git -C .. archive 7c5c2fad3559ebaa897ad4f4367efb628ff8a485:contract | tar -x -C "$baseline"
cp src/tests/deposit-freshness.ts "$baseline/src/tests/"
ln -s ../node_modules "$baseline/node_modules"
compactc --skip-zk "$baseline/contracts/account.compact" "$baseline/contracts/managed/account"
(cd "$baseline" && node --import tsx --test --test-name-pattern='funded veto after five one-unit deposits' src/tests/deposit-freshness.ts)
```

The [controlled localnet receipt](evidence/deposit-freshness/localnet.json)
was captured from clean source `08c5d86cab9420877469344f541767cf65e411a6`. The candidate keys
match the receipt through
[`check-deposit-freshness-evidence.mjs`](scripts/check-deposit-freshness-evidence.mjs).
The checker verifies that the recorded commit is an ancestor of this PR
and matches the deployed keys.
Node `2.1.300-7de85eaf`, indexer `4.4.200` and proof server `9.0.2`
ran in the isolated CI Compose stack with the image digests in
[`docker-compose.ci.yml`](infra/docker-compose.ci.yml). The node genesis
hash, ledger-parameter hash, source commit, account address, all installed
verifier hashes and receipt block hashes are in the JSON. The test checks
each receipt block against the node, as well as the account's native
balance mirror. Every receipt was at or below the captured finalised
height 239. All seven calls were submitted with the originally
prepared proof, apart from the explicit veto rebuild. All submissions
were acknowledged by the node. Fees below are the receipt's raw
`paidFees` units. The JSON also records proof time, transaction size,
modelled fee, DUST offered, preparation hash and each account snapshot.

| Prepared call after intervening deposit | Node result | Paid fee | Key state after settlement |
| --- | --- | ---: | --- |
| Empty-map veto, other-colour unshielded credit | `FailFallible`, budget exhausted | 191,426,194,431,752 | Recovery remains pending, nonce unchanged |
| Same approval, newly proved veto | `SucceedEntirely` | 834,959,013,240,960 | Pending cleared, nonce and revision advance |
| Owner withdrawal, other-colour credit | `SucceedEntirely` | 271,715,598,180,801 | Owner nonce advances |
| Grant withdrawal, other-colour credit | `SucceedEntirely` | 274,421,217,594,215 | Grant nonce advances |
| Recovery veto, other-colour credit | `SucceedEntirely` | 221,455,233,116,871 | Pending cleared, owner nonce advances |
| Recovery veto, shielded inbox deposit | `SucceedEntirely` | 222,013,940,698,072 | Pending cleared, owner nonce advances |
| Owner withdrawal, same-colour credit | `FailFallible`, stale balance read | 272,338,433,043,085 | Balance credit remains, nonce unchanged |

The cold-account transcript control shows which budget actually grows.
After a first unshielded colour, the veto's modelled write allowance
changes from 1,816 to 2,362 bytes. After a first inbox entry, its
compute allowance changes from 10,162,442,737 to 10,241,276,296
picoseconds. Both original proofs run out of budget. A new proof with
the same approval settles in the simulator. These failures are
independent of the former shared-round read. Even on a warm account,
same-colour credits and the next inbox position retain genuine conflicts.

A separate [two-account payment receipt](evidence/deposit-freshness/payment-localnet.json)
was captured from clean source `d4eea29f7629b2ecf7c37945bf192beda206c767`
and records both accounts' verifier keys.
The K256 payer approved a 10-unit withdrawal when it held 20 units and
the payee held none. The payee then received a one-unit permissionless
credit. The wallet built fresh payer and payee transcripts with the
original approval. The finalised transaction contains the payer's
`withdraw_unshielded_to_contract_with_k256` and the payee's
`deposit_unshielded` in one intent. The payer's balance and mirror went
from 20 to 10 with nonce 0 to 1. The payee's balance and mirror went from
1 to 11 with nonce unchanged. Both rounds advanced once. The node
reported `SucceedEntirely` and charged 338,376,457,142,858 raw fee units.
The recorded payment block 368 was below finalised height 371. The
receipt and checker include the source file hashes and verify both
accounts' 73 deployed keys against the keyed build. K256 payment and
JubJub custody races were exercised on localnet. P-256 and the other
owner and grant arms were covered by the deterministic transcript suite.

To reproduce the node run after the keyed build above, start a fresh
isolated CI network with the pinned Compose file. The test creates
disposable local credentials and never exports their secrets to the
receipt.

```sh
export APP__INFRA__SECRET="$(openssl rand -hex 32)"
docker compose -p passport-freshness -f infra/docker-compose.ci.yml up -d
export MIDNIGHT_NETWORK=local
export WALLET_SEED=0000000000000000000000000000000000000000000000000000000000000001
export EVIDENCE_DIR="$(mktemp -d)"
export FRESHNESS_OUTPUT="$EVIDENCE_DIR/localnet.json"
npm run test:deposit-freshness-localnet
PASSPORT_PAYMENT_STALE_ONLY=1 npm run test:unshielded-contract-localnet
node scripts/record-deposit-freshness-payment.mjs "$EVIDENCE_DIR/localnet-stale.json" "$EVIDENCE_DIR/payment-localnet.json" "$FRESHNESS_OUTPUT"
node scripts/check-deposit-freshness-evidence.mjs "$FRESHNESS_OUTPUT" "$EVIDENCE_DIR/payment-localnet.json"
docker compose -p passport-freshness -f infra/docker-compose.ci.yml down -v
```

## Finding resolution and open work

| Finding | Result and remaining work |
| --- | --- |
| [#21](https://github.com/midnightntwrk/passport-security-audits/issues/21) | Shared-round interference with a warm veto is removed, including both deposit paths. Cold-account budget changes still require a timely rebuild. Recovery inclusion within the window cannot be guaranteed. Keep open for the full availability claim. |
| [#9](https://github.com/midnightntwrk/passport-security-audits/issues/9) | Independent owner and grant proofs settle after intervening deposits. Same-colour balance, inbox and budget dependencies remain. The shared-round part is addressed. |
| [#41](https://github.com/midnightntwrk/passport-security-audits/issues/41) | Required offline replay cases and finalised node conflicts now record acceptance, state and charged fees. The five-deposit veto is a baseline-failing control. |
| [#35](https://github.com/midnightntwrk/passport-security-audits/issues/35) | Same-colour mirror updates still conflict. A deferred-credit design needs its own solvency and reconciliation rules. |
| [#36](https://github.com/midnightntwrk/passport-security-audits/issues/36) | The next inbox ordinal remains shared by deposits and owner appends. Changing it needs an ordering and discovery design. |
| [#67](https://github.com/midnightntwrk/passport-security-audits/issues/67) | Payment retry rebuilds both roots from one block and reuses a valid approval after unrelated activity. The K256 localnet payment settled after a payee credit. A changed payer colour or authority stops reuse. The local payment amendment still needs upstream agreement. |
| [#68](https://github.com/midnightntwrk/passport-security-audits/issues/68) | A finalised failed fallible call paid a fee in both the budget and balance controls. Contention and charged failures remain possible. |
| [#75](https://github.com/midnightntwrk/passport-security-audits/issues/75) | [Wallet guidance](README.md#transaction-freshness) now covers owner, grant, recovery and deposit paths, including definite failure and unknown-outcome handling. |

The changes to the MIP language, ledger layout migration, privacy of
aggregate version counts and accepted draft rules need upstream
agreement. The [separate assessment](../docs/deposit-freshness-mip.md)
records those decisions without editing upstream documents or statuses.
