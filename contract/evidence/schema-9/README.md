# Schema 9 recovery verification

The [tested revision](https://github.com/midnightntwrk/passport/commit/fde84d6658896b0905ad0f54afdf25d9be87ffdc) ran on 21 December 2026 against a fresh local development network. The [reference checks](https://github.com/midnightntwrk/passport/actions/runs/50793810679) also passed on this revision.

## What the receipts cover

- [Viewing and signing recovery](receipt.json) records 10 confirmed transactions across three client processes. The test compared all 73 installed verifier keys with the build and cross-checked the indexed block hashes with the node. For the recovery submission, the test found the pending commitment and neither point’s coordinates in the finalized bytes handed to the node. After finalisation, the successor spent one recovered coin, retained the other and published a fresh session.
- [Signed bootstrap](signed-bootstrap.json) records 14 confirmed transactions. The software P-256 passkey vetoed a recovery submitted before activation. The P-256 and K256 devices each published a fresh recovery session. The test checked the resulting commitment and session ID on the ledger. The proof samples and confirmations use the labels `publish_recovery_session_with_p256` and `publish_recovery_session_with_k256`.

These are localnet runs with software credentials. The byte scan covers the sampled public transaction. Delegated provers still receive the private inputs. No private wallet store, recovery shares or onboarding approval is included.

## Toolchain and circuit sizes

Compact 0.37.0 (`60d8bf03033698ffcad47d905f861fcfae639859`), language 0.29.0, runtime 0.22.0 and bundled midnight-zkir 3.2.0 (IR 3.1). The SDK used Compact JS 6.1.0, Midnight JS 6.0.0, Ledger v9 1.0.2 and wallet facade 5.0.1. The node ran 2.1.300 with indexer 4.4.200 and proof server 9.0.2.

| Circuit | Rows | k |
| --- | ---: | ---: |
| `publish_recovery_session_with_jubjub` | 61,207 | 16 |
| `publish_recovery_session_with_k256` | 102,190 | 17 |
| `publish_recovery_session_with_p256` | 223,482 | 18 |
| `recover_submit` | 49,421 | 16 |
| `recover_finalise` | 538 | 10 |

The row counts come from `zkir-v3 mock-compile` on each corresponding `.zkir` file. Each file matched the full keyed build byte for byte.

## Reproduction

Use the [manual proof and localnet workflow](../../../.github/workflows/reference-localnet.yml) on the tested revision. The [runner](../../scripts/ci-localnet.mjs) writes these two public receipts to the `localnet` directory of its evidence bundle. Each fresh network produces different block and transaction identifiers. To repeat a size measurement from `contract/` with the bundled ZKIR, run the following after compilation.

```sh
zkir-v3 mock-compile contracts/managed/account/zkir/publish_recovery_session_with_p256.zkir
```
