# Shielded withdrawal measurements

On 21 December 2026, the [withdrawal checks](../../README.md#shielded-withdrawal-rules)
added **174 rows** across twelve schema 9 circuits. The verifier keys changed
in content and retained their sizes. The account still fits in **14 waves**
under the reference planner's 15,000-byte budget.

## Circuit changes

Both builds used Compact **0.37.0** (`60d8bf03033698ffcad47d905f861fcfae639859`),
language **0.29.0**, runtime **0.22.0** and bundled **midnight-zkir 3.2.0**
(IR **3.1**) on arm64 macOS. The arrows compare
[`cde39959`](https://github.com/midnightntwrk/passport/commit/cde399595e062a215e205067fe98bc8f00e44ba3)
with [`fac746ba`](https://github.com/midnightntwrk/passport/commit/fac746ba9b0365b64e16d75540a7407b89c7d35f).
Rows measure backend circuit size. The assertion column counts explicit
ZKIR `assert` instructions separately. The size parameter k and the number
of `constrain_bits` instructions stayed constant in every circuit (850 total).

| Authority | Destination | Scheme | Rows | k | Assertions | Verifier bytes |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Owner | User | JubJub | 67,243 → 67,249 (+6) | 17 | 8 → 9 | 2,313 → 2,313 |
| Owner | User | K256 | 105,659 → 105,665 (+6) | 17 | 10 → 11 | 2,745 → 2,745 |
| Owner | User | P-256 | 226,971 → 226,977 (+6) | 18 | 77 → 78 | 2,745 → 2,745 |
| Owner | Contract | JubJub | 72,972 → 72,978 (+6) | 17 | 8 → 9 | 2,313 → 2,313 |
| Owner | Contract | K256 | 111,388 → 111,394 (+6) | 17 | 10 → 11 | 2,745 → 2,745 |
| Owner | Contract | P-256 | 232,680 → 232,686 (+6) | 18 | 77 → 78 | 2,745 → 2,745 |
| Grant | User | JubJub | 70,159 → 70,172 (+13) | 17 | 23 → 25 | 2,313 → 2,313 |
| Grant | User | K256 | 109,886 → 109,899 (+13) | 17 | 26 → 28 | 2,745 → 2,745 |
| Grant | User | P-256 | 233,097 → 233,110 (+13) | 18 | 94 → 96 | 2,745 → 2,745 |
| Grant | Contract | JubJub | 75,868 → 75,901 (+33) | 17 | 23 → 26 | 2,313 → 2,313 |
| Grant | Contract | K256 | 115,595 → 115,628 (+33) | 17 | 26 → 29 | 2,745 → 2,745 |
| Grant | Contract | P-256 | 238,826 → 238,859 (+33) | 18 | 94 → 97 | 2,745 → 2,745 |

Across these circuits, the binary IR grew from 378,390 to 380,519 bytes.
The signed colour check adds one assertion per circuit. Grant spends also
check the amount, and the contract destination adds a self-address check.
The total rose from 476 to 497 assertions and from 1,660,344 to 1,660,518 rows.
The other 61 ZKIR files and the account's `contract-info.json` matched byte
for byte.

## Deployment

All 73 verifiers totalled **187,041 bytes** in each build. Wave membership
and byte counts were identical before and after, including the deployment
and the last maintenance wave that retires the authority. Values below are
verifier bytes. The budget models packing only. Transaction fees, proving
time and node admission were outside this measurement.

| Bootstrap mode | First arm | Deploy | Largest wave | Minimum spare |
| --- | --- | ---: | ---: | ---: |
| 0 | JubJub | 12,726 | 13,926 | 1,074 |
| 0 | K256 | 14,454 | 14,742 | 258 |
| 0 | P-256 | 14,454 | 14,934 | 66 |
| 1 | JubJub | 13,302 | 14,310 | 690 |
| 1 | K256 | 14,598 | 14,742 | 258 |
| 1 | P-256 | 14,598 | 14,934 | 66 |

## Account proof generation

On 22 December 2026, [run 51015080879, attempt 1](https://github.com/midnightntwrk/passport/actions/runs/51015080879/job/157500749719)
at [`3319d8bc`](https://github.com/midnightntwrk/passport/commit/3319d8bc9dc3cd301102e7066ba220d07e2f73b9)
generated **24 account proofs** with proof server 9.0.2. All twelve withdrawal
circuits ran once with an exact spend and once with change. The grant batch
took 814,348 ms and the owner batch took 817,937 ms. All 73 verifier hashes
in the run's `final.json` matched the [published roster](verifier-hashes.json).

The [receipt](withdrawal-proofs.json) is the original
`localnet/shielded-withdrawals.json` from the [workflow artifact](https://github.com/midnightntwrk/passport/actions/runs/51015080879/artifacts/17538203806).
The job subsequently failed in the separate grant-authentication registry
test. The withdrawal checks require a nonempty proof response for every
case. They use synthetic coin indices and do not verify these proofs on the
ledger, prove native spends or demonstrate node admission. Refusals occur
in the generated runtime before a proof request.

## Reconnecting to a pre-change account

The [schema 9 localnet receipt](../schema-9/receipt.json) records all 73
baseline verifier hashes. The twelve rebuilt baseline withdrawal keys match
the receipt. The [revised roster](verifier-hashes.json) maps each of the 73
circuit names to the SHA-256 digest of its raw `.verifier` file. Run
`npm run test:grant-preflight` in `contract/` after compilation to reproduce
both IDs from the receipts and verify that only the twelve withdrawal
digests changed. This comparison needs no proving keys. With a full keyed
build, `npm run test:toolchain-offline` also checks every verifier installed
in the SDK's initial deployment state against the revised roster.

The [bundle ID](../../src/wallet/account-bundle.ts) hashes the UTF-8 JSON
array of `[circuitName, lowercaseVerifierSha256]` pairs sorted by circuit
name, with no whitespace. It uses every entry in the supplied nonempty roster.
For ledger operations with binary names, the wallet prefixes lowercase hex
with `#` and doubles a leading `#` on text names to keep them distinct.
These IDs identify the two Compact 0.37.0 builds measured here. Both have
`spec_version = 9`.

| Verifier set | Bundle ID |
| --- | --- |
| Localnet receipt before this change | `sha256:c4c61882a74baf85c154c1f3d893296051d8e5fa75a107d9a6ff3d43e7116d22` |
| Revised withdrawals | `sha256:4946a7c5bb8617981451a499fe38fa677db5d8fca968d7a3747094d19042656e` |
| Revised withdrawals and the bounded `recover_submit` deadline | `sha256:5c10da092f002afd554aa52ad212e4404bd749321f3f189d0f156be014910737` |

The published roster carries the third set. It differs from the second only
in `recover_submit`, whose earlier digest is
`95ebcbdfeb8b2ecc57aafd88039565cec53b00285771b408367edde08a310e3f`.

When a wallet with the revised bundle connects to the original deployment,
`CustodyAccount.connect` reports `AccountBundleError` before opening private
state. The first ID is required, the second is local and the twelve withdrawals
above have different verifiers. The [reference tests](../../src/tests/grant-preflight.ts)
pin the receipt ID and exercise added, removed and changed verifiers, separately
and together, using fixture keys without requiring a keyed build in CI.

The [earlier schema 8 measurements](https://github.com/midnightntwrk/passport/blob/3626e17827921d7e4e217b32cb22ffca9977415a/contract/evidence/shielded-withdrawals/README.md)
include a proving-key regeneration check. The schema 9 client rejects older
layouts before comparing verifiers. See
[how to retain the original bundle](../../README.md#withdrawing-from-an-earlier-account).

## Reproduction

1. From `contract/` at each revision, run `compact compile +0.37.0 contracts/account.compact OUT` with a separate fresh output directory for each build.
2. Run the compiler's bundled `zkir-v3 mock-compile` on each `OUT/zkir/withdraw_shielded*.zkir` file. Count the `assert` operations in its `instructions` array and measure the corresponding `.bzkir` and `OUT/keys/*.verifier` files in bytes.
3. Map every circuit name to its verifier length and call [`planWaves(sizes, firstArm, true, bootstrapMode)`](../../src/wallet/wave-deploy.ts) for each arm with `0n` and `1n`. Leave `VERIFIER_BYTE_BUDGET` unset. Compare the ordered circuits and `verifierBytes` in each wave.
