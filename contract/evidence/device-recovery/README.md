# Schema 8 device and recovery verification

## Viewing-key binding and device removal

**Passed on 18 December 2026** from a clean checkout of
[`ba1066f`](https://github.com/midnightntwrk/passport/tree/ba1066f9d4d36096fccd7cfd37e83ed141abb1d7/contract).
The [extended scenario](../../src/tests/device-recovery-localnet.ts) recorded
[22 successful transactions](inbox-rotation-localnet.json) after deployment.
Each block hash matched the node at finalised height 437. A second read
at finalised height 438 confirmed all 22 transaction hashes and outcomes.

The deployment installed 73 verifiers (187,569 bytes) in 14 waves and
retired the maintenance authority. Each installed key matched its compiled
bytes. Comparing the two receipts, only the three owner `append_inbox`
verifier hashes changed. All three calls were proved and executed live.
The test did not execute every circuit in the roster.

| Blocks | What the node accepted |
|---|---|
| 325–340 | Minted and deposited 10 test tokens, rotated the viewing key and published a recovery session. |
| 345–374 | Enrolled the same credential under ID 1. After ID 0 signed its removal, ID 1 withdrew a token, issued a grant and rotated from Jubjub to k256. The grant spent a token after rotation. The original removal succeeded unchanged at block 374. |
| 378–406 | Submitted the recovery signed before these device changes and vetoed it. A fresh recovery finalised at block 402, 16 seconds after the deadline. The successor withdrew a token, leaving 7. |
| 410–418 | Enrolled a k256 device and a software P-256 passkey. The successor changed the viewing key while a k256 append was signed and pending. The k256 device nonce stayed unchanged. |
| 422, 428, 437 | Appended fresh Jubjub, k256 and P-256 entries respectively. Each increased the inbox size by one and decrypted under the new key to the expected synthetic coin description. The appends moved no funds. |

Seven attempts failed **before submission**. The wallet or local circuit
evaluation rejected the old viewing revision for recovery and for the
k256 append, the superseded recovery session, an expired recovery, the
removed issuer's grant, early finalisation and replay after veto. Each
left the round unchanged. These are local checks against live state.

The [simulator tests](../../src/tests/device-ids.ts) also exercise all
three stale appends directly. With the contract and wallet at
`b3ad626`, all three accepted the old approval. With `ba1066f`, each
rejected the approval without changing state. Rotating another device's
signing credential alone still allowed the append.

This live run used Compact 0.37.0, language 0.29.0, runtime 0.22.0,
bundled ZKIR 3.2.0, Node.js 22.22.2 and proof server 9.0.2. The pinned
0.35.0 reference suite passed offline. Live proving with 0.35.0 and
proof server 9.0.0-rc.8 remains unverified.

## Earlier recovery run

**Passed on 18 December 2026** on a private Midnight development network.
The [original scenario](https://github.com/midnightntwrk/passport/blob/b3ad626ff5c040bca80fd36d22f9caba00c8d08e/contract/src/tests/device-recovery-localnet.ts) used the
[PR #300 contract and wallet at 5c3172a](https://github.com/midnightntwrk/passport/tree/5c3172a39fa98b0bd50c086ec891d3e120272156/contract).
The deployment installed 73 freshly generated verifiers (187,569 bytes)
in 14 waves. All installed keys matched the compiled bytes, and the final
maintenance committee was empty. Only the calls below were exercised live.

| Blocks | Result |
|---|---|
| 325–340 | Minted and deposited 10 test tokens, changed the viewing key and published a recovery session. Reconstructed the recovery secret with two shares and co-signed a recovery at epoch 0, recovery revision 4 and viewing revision 3. |
| 344–354 | Enrolled the same credential under ID 1 and signed its removal from ID 0. ID 1 withdrew a token and issued a grant. Lookup returned both IDs with counters 3 and 2 respectively. Only ID 1 had issued a grant. |
| 359–373 | ID 1 proposed a rotation from Jubjub to secp256k1. The replacement confirmed it. The grant spent one token after rotation. The original removal then succeeded unchanged, leaving ID 0 enrolled and disabling the grant from ID 1. |
| 377–381 | The original recovery still worked. The owner vetoed it 698 seconds before permissionless finalisation became possible. |
| 385–406 | A newly signed recovery finalised at block 402, 21 seconds after its earliest finalisation time. The successor withdrew a token at epoch 1, leaving 7. |

The [scenario receipt](schema-8-device-recovery-localnet.json) records
16 successful transactions after deployment. Each account snapshot comes
from the indexed block whose hash the node returned at that height.
A [separate finality check](finality.json) re-read all 16 transactions,
checked their blocks against the canonical chain through finalised height
407, and matched each indexer timestamp to the node's block timestamp.
The veto window in this test was 30 seconds **after the signed upper
bound**, so the first veto had more than 30 seconds to spare.

The wallet or local circuit evaluation refused six attempts before
submission. These covered an old viewing key, a superseded recovery
session, an expired approval, a grant from the removed issuer, early
finalisation and replay after veto. Each left the account round unchanged.
There are no on-chain rejection receipts for these checks.

## Reproducing the run

For the extended run, start in `contract/` in a clean checkout of
`ba1066f`. Use an isolated installation to keep the tracked lockfile
and package manifest unchanged. The earlier run used the scenario at
`b3ad626`. Both runs used the versions below.

The application used Compact 0.37.0 (`60d8bf03033698ffcad47d905f861fcfae639859`),
language 0.29.0, runtime 0.22.0, bundled ZKIR 3.2.0 and Node.js 22.22.2 on
macOS arm64. The official SDK used Compact JS 3.0.0-rc.3, Midnight JS
5.0.0-rc.2 and Ledger v9 1.0.0-rc.5. Its own Compact runtime 0.20.0 and
the application's 0.22.0 shared one installation of onchain-runtime-v4
4.0.2. Separate copies of the WASM classes failed when the SDK set the
maintenance authority.

```sh
compact update
deps="$(mktemp -d)"
cp package.json package-lock.json "$deps/"
npm install --prefix "$deps" --ignore-scripts --no-audit --no-fund --save-exact \
  @midnight-ntwrk/compact-runtime@0.22.0 @midnightntwrk/onchain-runtime-v4@4.0.2
ln -s "$deps/node_modules" node_modules
export ZKIR_BIN="$HOME/.compact/versions/0.37.0/aarch64-darwin/zkir-v3"
"$ZKIR_BIN" --version
for c in account control faucet; do
  compact compile +0.37.0 "contracts/$c.compact" "contracts/managed/$c"
done
```

Use the loopback services in [the CI compose file](../../infra/docker-compose.ci.yml).
Set the following override for this run. The pinned proof server 9.0.0-rc.8
accepted the preliminary checks for `rotate_enc_key_with_jubjub` and
`recover_submit` but returned HTTP 400 during proving. With the same
compiler output, 9.0.2 produced both proofs.

```yaml
services:
  proof-server:
    image: midnightntwrk/proof-server:9.0.2@sha256:787ef99db4b4706eb14d94ad389ca45f1c09bcdf740afecb01899bfbda63dc64
    environment:
      RAYON_NUM_THREADS: '4'
```

Save the override as `$deps/prover.yml` outside the checkout. Start the node
and proof server first. Start the indexer once the node has produced two
blocks. Check the indexer's block hash against the node before testing.

```sh
export COMPOSE_PROJECT_NAME="passport-ci-recovery-$(openssl rand -hex 6)"
export APP__INFRA__SECRET="$(openssl rand -hex 32)"
export COMPOSE_FILE="infra/docker-compose.ci.yml:$deps/prover.yml"
export MIDNIGHT_NODE_TAG="midnightntwrk/midnight-node:2.1.0-rc.4@sha256:9040c346c27f569b72dfbbad9420cf38fc7cc6a13b38adf814a925bbe9311678"
export MIDNIGHT_INDEXER_TAG="ghcr.io/midnightntwrk/indexer-standalone:4.4.0-rc.6-b5e6c809@sha256:ecfec6a26b9f8f89b7531e8f7c390f841661fb079bdf0bc57fa2cf8bb3f99c2f"
export MIDNIGHT_PROOF_TAG="midnightntwrk/proof-server:9.0.2@sha256:787ef99db4b4706eb14d94ad389ca45f1c09bcdf740afecb01899bfbda63dc64"
docker compose up -d node proof-server
# After the node has produced two blocks
docker compose up -d indexer
# After the indexer has synced
export MIDNIGHT_NETWORK=local
export WALLET_SEED=0000000000000000000000000000000000000000000000000000000000000001
export EVIDENCE_DIR="$(mktemp -d)"
npm run test:device-recovery-localnet
docker compose down --volumes
```

The public development seed is for this disposable network only. The
scenario writes `$EVIDENCE_DIR/schema-8-device-recovery-localnet.json`.
The extended run is archived as `inbox-rotation-localnet.json` to preserve
the earlier receipt. Use the full compiler command so the SDK can verify
keys and binary ZKIR against the generated manifest.
