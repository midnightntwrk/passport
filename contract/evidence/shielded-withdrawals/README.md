# Shielded withdrawal measurements

On 19 December 2026, the [withdrawal checks](../../README.md#shielded-withdrawal-rules)
added **174 rows** across twelve schema 8 circuits. The verifier keys changed
in content and retained their sizes. The account still fits in **14 waves**
under the reference planner's 15,000-byte budget.

## Circuit changes

Both builds used Compact **0.37.0** (`60d8bf03033698ffcad47d905f861fcfae639859`),
language **0.29.0**, runtime **0.22.0** and bundled **midnight-zkir 3.2.0**
(IR **3.1**) on arm64 macOS. The arrows compare
[`82f07ddc`](https://github.com/midnightntwrk/passport/commit/82f07ddce7f5d3a960bb6cb62b49acbb4ecf5472)
with [`1b9923ab`](https://github.com/midnightntwrk/passport/commit/1b9923abeb2868d1139bf82ae48cd16a9d5f3123).
Rows measure backend circuit size. The assertion column counts explicit
ZKIR `assert` instructions separately. The size parameter k and the number
of `constrain_bits` instructions stayed constant in every circuit.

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

All 73 verifiers totalled **187,569 bytes** in each build. Wave membership
and byte counts were identical before and after, including the deployment
and the last maintenance wave that retires the authority. Values below are
verifier bytes. The budget models packing only. Transaction fees, proving
time and node admission were outside this measurement.

| Bootstrap mode | First arm | Deploy | Largest wave | Minimum spare |
| --- | --- | ---: | ---: | ---: |
| 0 | JubJub | 12,726 | 14,166 | 834 |
| 0 | K256 | 14,454 | 14,886 | 114 |
| 0 | P-256 | 14,454 | 14,454 | 546 |
| 1 | JubJub | 13,302 | 14,310 | 690 |
| 1 | K256 | 14,598 | 14,742 | 258 |
| 1 | P-256 | 14,598 | 14,742 | 258 |

## Reconnecting to a pre-change account

All 73 baseline verifier hashes matched the [schema 8 localnet receipt](../device-recovery/inbox-rotation-localnet.json).
The [bundle ID](../../src/wallet/account-bundle.ts) hashes the UTF-8 JSON
array of `[circuitName, lowercaseVerifierSha256]` pairs sorted by circuit
name, with no whitespace. It uses every entry in the supplied nonempty roster.
For ledger operations with binary names, the wallet prefixes lowercase hex
with `#` and doubles a leading `#` on text names to keep them distinct.
These IDs identify the two Compact 0.37.0 builds measured here. Both have
`spec_version = 8`.

| Verifier set | Bundle ID |
| --- | --- |
| Localnet receipt before this change | `sha256:1a418ff3283a05c5a3e8cea7d1f89b6769b55bdf07418714d2d199a633f5d3ff` |
| Revised withdrawals | `sha256:bf0964c251f841ab2846b3ee39fbaaa4e1fb821d97ade060b62be905f0afb895` |

In an offline `CustodyAccount.connect` check with simulated providers and the
original installed keys, Midnight JS Contracts 5.0.0-rc.2 accepted the matching
bundle. With the revised local keys the wallet reported `AccountBundleError`
before opening private state. It named the first ID as required, the second as
local and exactly the twelve withdrawals above as mismatches. The
[reference tests](../../src/tests/grant-preflight.ts) pin the receipt ID and
exercise added, removed and changed verifiers, separately and together,
using fixture keys without requiring a keyed build in CI.

Two runs of the bundled `zkir-v3 compile` on the original
`withdraw_shielded_with_jubjub.zkir` produced byte-identical proving keys.
The regenerated verifier matched the receipt. This checks regeneration
for one owner circuit. It does not establish a live withdrawal or
cross-version reproducibility. See [how to retain the original bundle](../../README.md#withdrawing-from-an-earlier-account).

## Reproduction

1. From `contract/` at each revision, run `compact compile +0.37.0 contracts/account.compact OUT` with a separate fresh output directory for each build.
2. Run the compiler's bundled `zkir-v3 mock-compile` on each `OUT/zkir/withdraw_shielded*.zkir` file. Count the `assert` operations in its `instructions` array and measure the corresponding `.bzkir` and `OUT/keys/*.verifier` files in bytes.
3. Map every circuit name to its verifier length and call [`planWaves(sizes, firstArm, true, bootstrapMode)`](../../src/wallet/wave-deploy.ts) for each arm with `0n` and `1n`. Leave `VERIFIER_BYTE_BUDGET` unset. Compare the ordered circuits and `verifierBytes` in each wave.
