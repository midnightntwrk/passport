# Reference regression CI

Implementation dated 2026/11/11, addressing `TODO-CI-01`. This change is based
on [PR #207](https://github.com/midnightntwrk/passport/pull/207), merged into main
at `dc57bcc43ab57bd73c2d37407ad3cbbfb3be37a6`. Its viewing-recovery tests are
part of this CI baseline.

## What runs

| Lane | Trigger | Evidence and limits |
|---|---|---|
| **Reference regression** | Every pull request, pushes to `main`, merge groups, and manual dispatch | Fresh generated runtimes without keys, TypeScript, offline checks and locked Rust tests. No proof or node-admission claim. |
| **Reference proof and localnet** | Manual dispatch only | Fresh reference keys, keyed SDK assembly, deployment-artefact checks, native-prover controls, shielded withdrawal proofs, a proof-verified grant-authenticated resolver on an in-memory ledger, three-process JubJub recovery and signed bootstrap with a software P-256 passkey on a fresh localnet. |

The fast workflow has no path or target-branch filter. This keeps its check
available for stacked pull requests and the required-check policy on `main`.
The heavy workflow is deliberately manual and must not be configured as a
required pull-request check. It has no automatic PR, push, or scheduled trigger.
GitHub manual dispatch requires the workflow on the default branch; the local
commands below provide a route before it merges.

Routine commands retain ten-minute limits. Fresh reference compilation has a
thirty-minute budget within a forty-minute job limit. The schema-5 account
compiled in 972 seconds in [one hosted run](https://github.com/midnightntwrk/passport/actions/runs/46733114284)
and reached the previous twenty-minute limit in [another](https://github.com/midnightntwrk/passport/actions/runs/46840846399).
The initial keyed fast run took about twelve minutes, including 507 seconds of
compilation. A complete key build took 58 minutes before proving or localnet
execution. Routine CI therefore omits key generation. SDK assembly checks
that need real keys run separately in the manual workflow.

The [regression runner](scripts/ci-reference.mjs) lists the automatic suites.
For counts and timings, open the [Reference regression run](https://github.com/midnightntwrk/passport/actions/workflows/reference-regression.yml)
for the revision under review. Its evidence artifact contains TAP and Rust
test counts in `commands/*.json`, suite output in `logs/`, runner checks in
`runner-controls.log` and module timings in `compile-timings.jsonl`.

On pull requests, `test:unshielded-contract-offline` runs both the
[payment tests](src/tests/unshielded-contract-payments.ts) and
[ledger assembly and rebuild tests](src/tests/unshielded-contract-ledger.ts).
The latter use three distinct verifier fixtures from the checked-in
Schnorr wallet. The manual `test:unshielded-contract-keyed` run requires
freshly generated account verifiers. Both runs simulate proving and submission.

Local timing showed that the account compiler dominates even without keys.
The hosted job therefore overlaps fresh compilation with single-worker native
test builds. It generates and checks deterministic vectors first, then runs
independent regression processes with at most four workers. Native execution
and cross-implementation checks follow after all parallel suites finish.

## Pins and clean inputs

- Node.js **22.22.2**, with npm **10.9.7** in that distribution.
- Compact **0.37.0**, from the Linux x86_64 release archive, verified against
  the SHA-256 in `scripts/ci-install-compact.sh`. Use its bundled ZKIR **3.2.0**
  and compact-runtime **0.22.0**.
- Rust **1.98.1**, with `--locked` signer and BUSS crate commands.
- npm installation from `package-lock.json`, with `--ignore-scripts` and no
  restored `node_modules`, generated output, or key cache.
- GitHub Actions pinned to complete commit hashes.
- Node, indexer, and proof-server images pinned to manifest digests in
  [`infra/docker-compose.ci.yml`](infra/docker-compose.ci.yml).

The runner uses `ubuntu-24.04`. That image and its system packages are ambient
infrastructure, not an immutable operating-system build. The evidence records
available tool and source identities. Standard hosted-runner disk capacity is
insufficient for the approximately 12 GiB reference artefact set plus services.
The heavy workflow removes only the unused Android and .NET SDK directories
on its ephemeral GitHub-hosted Linux VM, then requires at least 26 GiB free.
This cleanup is not part of the local reproduction helper.

The compiler and proof server can fetch public parameters from upstream on a
cold run. Their availability is an additional dependency; the pinned software
performs its parameter-integrity checks. This CI does not claim a fully offline
or hermetic build, or independently audit the parameter ceremony.

Each compile removes only the six named generated reference module directories,
then regenerates them from the checkout. The caller probe retains the compiler
flags already specified by `package.json`. The fast lane uses `--skip-zk` and
produces no keys. The optional `runtime-plus-fixture-key` mode also generates
`withdraw_shielded_with_jubjub` keys from fresh ZKIR for the isolated SDK assembly
test. That test mocks proving, balancing, and submission; it is not proof or
node-acceptance evidence. This one key is not a complete deployable key bundle.

## Failure and evidence handling

`scripts/ci-run.mjs` records command arguments, timestamps, exit status, timeout,
and completion checks. TAP suites must report positive test counts with no
failures, skipped tests, cancellations, or TODOs. Cargo must execute tests with
no failures or ignored cases. Script suites have explicit completion markers.
The runner rejects a zero-exit command that produces no expected test evidence.
Both workflows first run isolated subprocess controls for the runner,
including empty output, skipped tests, duplicate summaries, and timeouts.
The deterministic grant vectors are checked for changes before native checks
consume them.

The required job includes `npm run test:deposit-freshness`. It prepares
generated account calls, costs them with Ledger 9 and runs the original
transcripts in verifying mode after intervening deposits. The TAP log
distinguishes stale reads from an insufficient execution budget on a
growing account. This checks execution without proving or paying fees.

The required job also runs `npm run test:deposit-gas`,
`npm run test:rebuild-wallet` and `npm run test:deposit-concurrency`.
`test:deposit-gas` replays a pending call under the gas the ledger
builder declares, with its initial parameters, while deposits land.
`test:rebuild-wallet` runs the reference wallet's `recoverCancel`
against stubbed recorded failures on the JubJub, k256 and P-256 arms,
with error shapes hand-built from the installed SDK source. None was
captured from a node. `test:deposit-concurrency` builds calls before
deposits land and asserts that each settles after them. It extends
`test:deposit-freshness` with a recovery cancel on each arm before five
chained deposits, one of them a new color, and adds recovery session
publication, viewing-key rotation and deposits of different colors in
either order.
`test:deposit-gas-long` and `test:gas-retry-localnet` are manual and
run in no lane.

Both workflows retain evidence for 14 days, including failed runs. Manifests
include source, lockfile, compiler, generated runtime, ZKIR, and key hashes.
Pull-request head, base, and checked-out merge identities are distinct fields.
Hashes bind evidence to a run; they do not prove independently reproducible
proving-key bytes or establish consensus conformance.

The localnet helper refuses existing project volumes, containers, or the
reference private-state database. It runs proof controls and the in-memory
registry with only the prover running. Registry batches queue provider calls
to limit peak memory while preserving transaction boundaries and ledger
verification. The helper then starts the node, waits for block production,
starts the indexer, verifies a matching indexed block and captures service
identities.
The workflow allows 90 minutes for fresh keyed compilation and 210 minutes
for the complete job, including 60 minutes for withdrawal proofs and 45
minutes for signed bootstrap. Cleanup removes only this run's containers,
network, volumes and temporary private profiles. A fallback cleanup step
also runs after failure or cancellation.

The public localnet receipt contains the deployed address, genesis identity,
all installed account verifier hashes with asserted byte equality, and ten
selected journey transaction receipts. Each identifier, successful result, and
node/indexer block hash is checked. Deployment, maintenance, and funding create
additional transactions outside those ten retained journey receipts.
The signed-bootstrap PASS receipt includes the throwaway account address,
transaction IDs, proof key locations, timings and prover restart count.

On child failure the runner saves any available checkpoint to
`localnet-commands.json` before raising the command error. It filters data using the
[fixture stage names](src/tests/localnet-stages.ts). Recovery reports the
stage within provision, restore or finalise/spend and the cumulative number
of confirmed journey receipts across phases (0–10, or `null` if malformed).
Withdrawal, change qualification, inbox backfill and indexer confirmation
have separate markers. The count can lag submission until confirmation.
Bootstrap reports the stage and counts of proofs, settled transactions and
prover restarts. If a kill interrupts the child before its final receipt,
the runner uses the last complete progress snapshot when available. A stage
records where execution stopped and cannot establish why it failed.

Only public receipts, command status records, and the native-control log are
published from the localnet run. Failure notes, onboarding approvals, journals,
guardian shares, vault keys, private profiles, LevelDB and raw fixture/service
output stay outside the upload directory and are removed during cleanup.
The fixture uses public development funding and local software
guardian shares. External guardian authentication, real-browser
compatibility, and the complete localnet suite remain outside this lane.

## Reproduction

Use a fresh checkout, an empty evidence directory outside the checkout, the
pinned compiler on `PATH`, and the pinned Node and Rust versions. Linux x86_64
users can run the installer with a new absolute `COMPACT_DIR`. On other hosts,
install the same compiler version for that platform and record its identity.
Run from `contract/`:

```sh
export CI_EVIDENCE_DIR=/private/tmp/passport-reference-evidence
node scripts/ci-evidence.mjs initial started
node --test --test-reporter=tap scripts/ci-run.test.mjs scripts/ci-localnet-diagnostics.test.mjs
npm ci --ignore-scripts --no-audit --no-fund
npm run ci:compile
npm run build
npm run ci:reference
node scripts/ci-evidence.mjs final success
```

The final status above must reflect the preceding commands' actual outcome.
For the heavy tier, use a separate fresh checkout/evidence directory, run
`bash scripts/ci-compile-reference.sh keyed`, build, and run
`node --import tsx src/tests/toolchain-offline.ts`, followed by
`npm run test:durable-change-sdk-keyed`. Set `CI_LANE=localnet` and a
unique `CI_COMPOSE_PROJECT=passport-ci-<run-id>` before
`node scripts/ci-localnet.mjs`. Docker must be running and ports 9944, 8088,
and 6300 must be available. The fast lane has no deployable key bundle.

To run only the isolated SDK assembly check, use a separate checkout and run
`bash scripts/ci-compile-reference.sh runtime-plus-fixture-key`, build, and run
`npm run test:durable-change-sdk-keyed`. This avoids the full localnet tier.
Run the manual proof/localnet tier when qualifying releases or changes to
circuits, compiler pins, proof integration, or recovery. These paths have no
automatic proof coverage unless someone explicitly runs that tier; a green
routine PR check cannot substitute for it.

## Manual shielded withdrawal coverage

The manual lane repeats the grant and owner withdrawal tests with the
loopback proof server. It requires an exact spend and a spend with change
for each of the twelve account circuits. Each signing scheme runs in
separate grant and owner batches. Each batch starts a fresh client and
restarts the prover to release the previous batch's keys and buffers.
The runner checks all four expected results before continuing. The public
`localnet/shielded-withdrawals.json` records only the circuit and spend
type. Refusals are assertions during local execution, before proving.
The simulator uses synthetic coin indices, so this step does not test
native spend proofs, ledger verification, node admission or payee claims.

The [first schema 9 run](https://github.com/midnightntwrk/passport/actions/runs/50830303069)
reached the grant-authentication step's 20-minute limit. The
[next run](https://github.com/midnightntwrk/passport/actions/runs/51015080879)
[completed the withdrawal proofs](evidence/shielded-withdrawals/README.md#account-proof-generation)
and then failed inside grant authentication before its new 40-minute
limit. For diagnosis, `localnet-commands.json` records the last registry
transaction number, call count and phase when available. After a
[subsequent run](https://github.com/midnightntwrk/passport/actions/runs/51043017266)
stopped during grant withdrawal proofs, the runner also records the last
withdrawal circuit, spend type, phase and a limited error category when
available. On failure it checks whether Docker reported an out-of-memory
kill of the prover. Raw test output stays private.

The [next run](https://github.com/midnightntwrk/passport/actions/runs/51059243939)
completed all 24 shielded account proofs, the proof-verified grant registry,
and all three recovery phases. Signed bootstrap then exited with code 1
after 548 seconds; it did not time out and Docker did not report a prover
out-of-memory kill. The previous runner removed the private failure receipt
without retaining a safe stage marker, so that run does not identify the
failing bootstrap operation. The runner now restarts the prover after
recovery, after bootstrap deployment, and after each finalised bootstrap
transaction. The local reproduction showed the prover using 15.84 GiB
after nine bootstrap transactions even with a fresh pre-bootstrap server;
the host Node process was using another 3.21 GiB. These sampled values
support resetting retained prover keys between transactions but do not
establish the hosted failure's cause. After each restart the bootstrap
fixture checks the prover version observed by the runner at startup.

In a focused replay of the merged schema-10 main, activation generated its
proof in 49.5 seconds but the node rejected the transaction with code 228
(`IntentTtlExpired`). The reference wallet's default 60-second intent TTL
starts before proving, leaving too little time for fee balancing and node
admission. CI sets `TX_TTL_MS=300000` for recovery and signed bootstrap
and records it in each command receipt. The shorter reference default
limits how long unsettled transactions can reserve inputs. The ledger's
fee dismissal budget is separate.

On [run 51126462017](https://github.com/midnightntwrk/passport/actions/runs/51126462017),
the complete keyed build, 24 shielded proofs, grant registry, viewing
provision, and viewing restore passed. `viewing-finalise-spend` exited 1
after 119 seconds, without a timeout or reported prover OOM kill. The runner
discarded its private failure receipt, so this run cannot identify the
failing internal operation. The same three-process recovery journey passed
locally at that exact source revision with the default 60-second TTL.
That hosted run never reached signed bootstrap.

[Hosted run 51165887085](https://github.com/midnightntwrk/passport/actions/runs/51165887085)
at [`4699fb21`](https://github.com/midnightntwrk/passport/commit/4699fb210deb5cf55a561a0b4268a912b9228b1c)
passed all 37 localnet commands, including 24 shielded proofs, the grant
registry, all 10 recovery transactions and all 14 bootstrap transactions.
Bootstrap completed 13 proofs and 15 prover restarts. Activation proving
alone took 92,094 ms. The entire bootstrap took 1,577,762 ms of the former
30-minute limit. The 45-minute limit and progress fallback were added
after this run.

## Merge enforcement

**Reference regression** was [required on 2026/11/17](evidence/reference-ci-required-checks-2026-11-17.json)
but was missing when checked again on 2026/12/22. We restored the requirement
on `main` and [verified it on PR #360](evidence/reference-ci-required-checks-2026-12-22.json)
with the branch-protection API and `gh pr checks 360 --required`.
GitHub Actions (app ID 15368) must report the result. The policy retains
`scan`, `DCO`, up-to-date branches and enforcement for administrators.
Full proving and localnet remain manual.

Current validation and dependency state are recorded in the
[remediation queue](../docs/plans/AUDIT-REMEDIATION.md).
