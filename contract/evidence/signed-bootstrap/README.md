# Signed-bootstrap evidence — Passport #213

This directory keeps the evidence needed to assess the [temporary Jubjub bootstrap amendment](../../../docs/mps-mip/mips/mip-0013-temporary-jubjub-bootstrap-amendment.md). Test logs, command dumps, review snapshots, compiler ABI dumps, and duplicate journals are generated artefacts, not committed evidence.

| File | Purpose |
| --- | --- |
| [independent-vectors.json](independent-vectors.json) | Independent typed-hash and signature vectors, with compiler/runtime and source provenance. |
| [constraints.json](constraints.json) | Native backend results, enforcing stages, tested inputs, and explicit untested boundaries. |
| [native-runtime-preimage.json](native-runtime-preimage.json) | Original input fingerprint receipt matched by `constraints.json`'s `runtimeEvidenceSha256`. |
| [Schema 4 inventory](circuit-sizes-schema4.json) | All 53 keyed circuits used in the signed-bootstrap capture, with 216 verified manifest entries. |
| [Schema 5 inventory](circuit-sizes.json) | All 62 keyed circuits in the account-to-contract payment capture, with 252 verified manifest entries. |
| [on-node-summary.json](on-node-summary.json) | Source/artefact provenance, nine proof samples, ten accepted transactions, and coverage limits from the successful local-node run. |
| [environment.json](environment.json) | Host resources, tool-binary hashes, and container-image identities for those measurements. |

The schema-4 bootstrap captures used implementation `c24b1e9`. The successful node run used `9e14998` with the non-native faucet fixture. Its summary omits the duplicated compiler ABI and records the original receipt’s hash and Git location. The native receipt is preserved byte-for-byte. The reproducible tests below cover later client and tooling fixes.

The schema-5 inventory records the commit and source hashes for its own keyed build. The ten payment-related circuits from that measurement also appear in the [payment key inventory](../unshielded-contract-payments/keys.json).

## Coverage and limits

| Requirement | Reproducible check or retained evidence |
| --- | --- |
| B01 — address before passkey, exact installation | A [direct browser-adapter test](../../src/tests/signed-bootstrap-client.ts) checks that 32 fixture bytes reach `user.id`. The [historical node harness](https://github.com/midnightntwrk/passport/blob/9e14998e68f4d09ef9298a66925f89c0c20e6ae3/contract/src/tests/signed-bootstrap-conformance.ts) checks the session handle against the deployed address, supplies a software credential, and verifies its installed entry. The [runtime test](../../src/tests/signed-bootstrap-offline.ts) checks the installed entry. No merged test asserts that the deployed address reaches the browser through the session helper. |
| B02 — malformed temporary authority and scalars | For both Jubjub inputs (`Q` and `R`), the coordinate-assignment constraint test accepted the identity. Native preprocessing rejected it in the full activation path. Constraint-level rejection by the explicit `require_bootstrap_jubjub_point` assertion remains untested. The [runtime tests](../../src/tests/signed-bootstrap-offline.ts) reject the response alias `s + r_J` and an oversized hash challenge even when the signature equation holds modulo the subgroup order `r_J`. The [native constraint results](constraints.json) record full activation rejecting unchecked responses `r_J` and `s + r_J`. The isolated response-range check also accepts zero and `r_J - 1`. |
| B03 — target, policy, and intent binding | Runtime substitutions and imported-approval checks in the client tests. |
| B04 — WebAuthn proof of possession | Runtime tests cover supported JSON shapes, flags, lengths, signatures, and GREASE selection. |
| B05 — domain/replay separation | Runtime/client checks of account, network, checkpoint, and operation domains. Identical-context cloned networks remain outside the guarantee. |
| B06 — mode/version separation | Runtime constructor and activation checks; legacy vectors remain version-specific. |
| B07 — one-time activation | Runtime state checks and [resume regressions](../../src/tests/signed-bootstrap-resume.ts), including competing or ambiguously confirmed submissions. |
| B08 — intervening deposits | Runtime state preservation and the accepted node flow. |
| B09 — recovery ordering | Runtime recovery matrix; node flow covers pending recovery and veto, not every finalisation ordering. |
| B10 — private keys absent from proof inputs | Runtime preimage assertions and modified-request rejection. This does not claim a physical authenticator or unrestricted malicious-witness audit. |
| B11 — interrupted onboarding | The [node harness at `9e14998`](https://github.com/midnightntwrk/passport/blob/9e14998e68f4d09ef9298a66925f89c0c20e6ae3/contract/src/tests/signed-bootstrap-conformance.ts) exercised deployment-checkpoint and saved-approval resume. Offline tests cover [registration with mocked browser transport](../../src/tests/signed-bootstrap-registration.ts), [interrupted deployment waves](../../src/tests/signed-bootstrap-wave.ts), and [later lost-receipt and history-confirmation paths](https://github.com/midnightntwrk/passport/blob/941b1b383bb069866607ef528894edb1b9823e3c/contract/src/tests/signed-bootstrap-resume.ts). |
| B12 — independent vectors | Independent vector file and its pinned provenance. Public fixed test scalars are not production nonce guidance. |
| B13 — keyed proofs and on-node flow | Circuit inventory, node summary, and environment capture. Custody, device lifecycle, and recovery veto are exercised with a software authenticator. |

Native results contain 17 constraint-stage rows, 17 preprocessing rows, and two unchecked off-curve host-panic cases. Preprocessing refusal is not constraint rejection; coordinate-bound projections do not establish rejection of every malformed full-contract witness. See the report's scope and untested boundaries. These checks are bounded evidence, not a formal soundness proof.

Activation measured **k=18 and 193,751 rows**. One accepted activation proof took **29.320 seconds** and contained **6,460 bytes**, including provider lookup/loading and local HTTP transfer, excluding signing, wallet balancing, and inclusion. This is one observation, not a latency distribution. The successful flow used a faucet-issued non-native asset; ledger limits were unchanged.

## Reproduce

Use the pinned toolchain and dependencies in the [reference README](../../README.md). From `contract/`, run:

```sh
npm run ci:compile
npm run build
npm run test:signed-bootstrap-offline
npm run test:signed-bootstrap-evidence
npm run test:grant-authentication-measure
npm run test:signed-bootstrap-runner
```

`ci:reference` includes these offline/tooling checks and the wider reference regressions. `test:signed-bootstrap-keyed` needs real generated verifier keys; the localnet workflow runs it before the proof flow. Test source is authoritative; repeated TAP/build transcripts are not retained here.

Normal offline tests do not write captures. For fresh native inputs, use `WRITE_EVIDENCE=1 EVIDENCE_DIR=/tmp/passport-bootstrap-evidence npm run test:signed-bootstrap-offline`, then give the same directory to `scripts/run-signed-bootstrap-constraints.py`. Capture requires all four local Compact sources, generated runtime JS, and activation ZKIR. Current validation rejects incomplete historical manifests; regenerate inputs instead of reusing the preserved native snapshot.

For a fresh bootstrap receipt, generate keys with `npm run compile`, start the local stack, and run `npm run test:signed-bootstrap` with a separate `EVIDENCE_DIR`. To measure the current schema-6 circuit inventory, run `npm run measure:grant-authentication`. Its default output is `evidence/grant-authentication/circuit-sizes.json`. Relative evidence paths resolve from `contract/`. The inventories in this directory record the historical schema-4 and schema-5 builds.
