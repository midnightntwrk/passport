# Cost of a single P-384, P-521 or Ed448 signature in a Midnight contract

P-384 ECDSA used **k=21**. P-521 ECDSA and Ed448 both used **k=22**. These measurements come from the complete verifier entry point for each curve, synthesized by Compact 0.37.0's `zkir-v3 mock-compile` on 4 December 2026.

For Apple ML-DSA alongside these curves, including a rough time to generate one proof at each size, see the [signature proof comparison](COMPARISON.md).

| Verifier | Message handling | Compact rows / k | Stock MinoCrab rows / k | Domain positions |
|---|---|---:|---:|---:|
| secp256k1 control | Supplied 256-bit digest | [45,808 / 16](controls.json) | [45,808 / 16](minocrab/controls.json) | 65,536 |
| P-256 control | Supplied 256-bit digest | [64,462 / 17](controls.json) | [64,176 / 17](minocrab/controls.json) | 131,072 |
| P-384 ECDSA | Supplied SHA-384 digest | [1,818,940 / 21](P384.json) | [1,811,240 / 21](minocrab/P384.json) | 2,097,152 |
| P-521 ECDSA | Supplied SHA-512 digest | [3,210,959 / 22](P521.json) | [3,063,791 / 22](minocrab/P521.json) | 4,194,304 |
| Ed448 | 32-byte message, SHAKE256 inside the circuit | [3,246,947 / 22](Ed448.json) | [3,167,123 / 22](minocrab/Ed448.json) | 4,194,304 |

The four stock MinoCrab passes left the domain exponent unchanged in all five circuits. P-521 saw the largest reduction, saving 147,168 rows (4.6%). [Pinned pass driver](../ml-dsa/minocrab/src/main.rs)

The two controls use Compact's built-in curve operations. The three new verifiers use generic field operations with 112-bit limbs. Relative to the P-256 control, their proving domains are 16×, 32× and 32× as large, respectively. These figures characterize this implementation. A dedicated curve chip or a different scalar multiplication algorithm could give a different result. Full proof generation, proving time, fees and deployment were outside the measurement. The two control probes each used 5,399 more rows than on 0.35.0. All three generated wide-verifier IR hashes match the previous run. [Native control results](controls.json)

## What each circuit verifies

- **P-384 and P-521.** The circuit checks the public key's affine coordinates and curve equation, enforces `1 ≤ r,s < n`, constrains `u·s = digest` and `v·s = r` modulo the subgroup order, and computes `uG + vQ` with joint binary scalar multiplication. It rejects infinity and checks the resulting x coordinate against `r` modulo the order. The two curves have cofactor one. Hashing the application message and parsing DER are outside these prehashed probes. [ECDSA implementation](ecdsa.py) · [Digital Signature Standard](https://csrc.nist.gov/pubs/fips/186-5/final) · [Curve parameters](https://csrc.nist.gov/pubs/sp/800/186/final)
- **Ed448.** The circuit takes the 57-byte public key and 114-byte signature in RFC 8032 encoding. It checks point decoding, the canonical signature scalar and the cofactored verification equation. It also rejects small-order public keys. With an empty context and a 32-byte message, the domain prefix, encoded R, encoded key and message occupy 156 bytes. The circuit absorbs two SHAKE256 rate blocks, takes 114 output bytes and reduces the challenge modulo the subgroup order. The witness generator cross-checks the hash against Python's `hashlib.shake_256`. [Ed448 implementation](ed448.py) · [RFC 8032 §5.2](https://www.rfc-editor.org/rfc/rfc8032.html#section-5.2)

Each new probe writes the supplied public key and digest or message to a ledger field. The controls write the digest. All five include the contract communications commitment. Enrollment, replay protection and other account logic would add work.

## How the measurement was checked

The harness compiles a Compact ledger-write entry point with a private witness for arithmetic advice. It inserts verifier constraints directly into the emitted ZKIR, preserving the entry point's input layout, private transcript order and public ledger instructions. The generated Compact source alone contains only the witness and ledger scaffolding. The measured verifier is the completed `managed/zkir/verify.zkir`. Range checks, integer carry identities and group equations bind the advice in that circuit. [Circuit emitter](circuit.py) · [Measurement harness](measure.py)

For each curve, the harness invokes the compiled JavaScript contract and serializes its proof preimage. Midnight's ZKIR WASM evaluator checks that preimage against the binary IR produced by the sizing tool. It accepts the OpenSSL-generated signature, rejects a changed message or digest, and rejects a changed signature scalar. For each negative case the harness recalculates the witness for the changed input. The result files record the evaluator outcomes, IR hashes, tool versions, assigned rows and k. [P-384](P384.json) · [P-521](P521.json) · [Ed448](Ed448.json)

## Reproduce

Use Python 3.9 or newer, Node 22 and the Compact toolchain manager. The default command refreshes the stable compiler with `compact update` and selects its bundled ZKIR. On a release change it synchronizes the npm runtime and evaluator to the versions declared by that compiler. Use `--toolchain /path/to/release` to rerun an explicitly selected installation.

```sh
npm ci
for curve in controls P384 P521 Ed448; do
  python3 measure.py "$curve"
done
```

Pass `--keep /path/to/new-directory` to retain a generated contract, its text and binary IR, and public test fixtures with arithmetic witnesses. Pass `--result result.json` to save a measurement. The default run uses the checked-in public vectors. To generate fresh ones with Node's OpenSSL signer and reference verifier, run `node vectors.mjs > vectors.json`. [Test vectors](vectors.json)

### Reproduce the stock MinoCrab comparison

Build the pinned pass driver and run it on the exact Compact entry point retained for each wide curve. The second command inside the loop replays the same valid and altered inputs against the optimized binary.

```sh
cargo build --release --locked --manifest-path ../ml-dsa/minocrab/Cargo.toml
out=$(mktemp -d)
for curve in P384 P521 Ed448; do
  python3 measure.py "$curve" --keep "$out/$curve"
  python3 ../ml-dsa/minocrab/measure.py "$out/$curve" "$out/stock-$curve"
done
```

For the native controls, retain the compiled contracts under this npm project so the generated JavaScript can resolve the runtime. Run the same four passes, size each binary and check a valid OpenSSL signature and an altered signature with the WASM evaluator.

```sh
controls=$(mktemp -d "$PWD/.controls.XXXXXX")
python3 measure.py controls --keep "$controls/compact"
toolchain=$(dirname "$(realpath "${COMPACT_DIRECTORY:-$HOME/.compact}/bin/compactc")")
for entry in verify_k1 verify_p256; do
  ../ml-dsa/minocrab/target/release/ml-dsa-minocrab-pass "$controls/compact/managed/zkir/$entry.zkir" "$controls/$entry.zkir"
  "$toolchain/zkir-v3" mock-compile "$controls/$entry.zkir"
done
node minocrab/check-controls.mjs "$controls/compact" "$controls"
```
