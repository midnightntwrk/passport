# Schema 8 device and recovery verification

**Passed on 18 December 2026** on a private Midnight development network.
The [scenario](../../src/tests/device-recovery-localnet.ts) used the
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

Use a fresh copy of `contract/`. The commands below write the temporary
installation, compiler output and wallet database into that copy. Keep the
repository lockfile, published keys and previous receipts separate.

The application used Compact 0.37.0 (`60d8bf03033698ffcad47d905f861fcfae639859`),
language 0.29.0, runtime 0.22.0, bundled ZKIR 3.2.0 and Node.js 22.22.2 on
macOS arm64. The official SDK used Compact JS 3.0.0-rc.3, Midnight JS
5.0.0-rc.2 and Ledger v9 1.0.0-rc.5. Its own Compact runtime 0.20.0 and
the application's 0.22.0 shared one installation of onchain-runtime-v4
4.0.2. Separate copies of the WASM classes failed when the SDK set the
maintenance authority.

```sh
compact update
npm install --ignore-scripts --no-audit --no-fund --save-exact \
  @midnight-ntwrk/compact-runtime@0.22.0 @midnightntwrk/onchain-runtime-v4@4.0.2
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

Save the override as `prover.yml` in the temporary copy. Start the node
and proof server first. Start the indexer once the node has produced two
blocks. Check the indexer's block hash against the node before testing.

```sh
export COMPOSE_PROJECT_NAME="passport-ci-recovery-$(openssl rand -hex 6)"
export APP__INFRA__SECRET="$(openssl rand -hex 32)"
export COMPOSE_FILE="infra/docker-compose.ci.yml:$PWD/prover.yml"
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
receipt records the account, verifier digests, public transaction IDs and
state at each recorded block. The SDK builds negative cases against the
live state. These refusals have no transaction receipt.
