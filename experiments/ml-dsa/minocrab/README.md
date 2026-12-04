# MinoCrab and the enrolled Apple ML-DSA verifier

These measurements check one signature over a 32-byte message in one verifier call using stable Compact 0.37.0. Both suites use the raw Apple Secure Enclave signatures, two independent enrolled keys, the empty ML-DSA context, and the same 221-byte challenge sampler budget as the [original experiment](../README.md).

## Measured circuit sizes

The tuned verifier with a certified key halves the proving domain for each suite. Each cell gives the assigned rows and the measured domain exponent `k`. The certification row is the separate, one-time cost per enrolled key.

| Circuit | ML-DSA-65 rows / k | ML-DSA-87 rows / k |
|---|---:|---:|
| Original enrolled verifier | [4,062,833 / 22](../enrolled-65.json) | [5,601,499 / 23](../enrolled-87.json) |
| Stock MinoCrab passes only | [3,994,268 / 22](stock-65.json) | [5,487,462 / 23](stock-87.json) |
| Certified key cache only | [3,165,145 / 22](../enrollment_opt-65.json) | [4,010,063 / 22](../enrollment_opt-87.json) |
| Tuned verifier, existing credential ID | [2,951,282 / 22](direct-65.json) | [4,167,109 / 22](direct-87.json) |
| Tuned verifier, certified key | [2,053,594 / 21](cached-65.json) | [2,575,673 / 22](cached-87.json) |
| One-time certification | [935,037 / 20](cached-65.json) | [1,650,933 / 21](cached-87.json) |

With a certified key, each repeated signature uses 49.5% fewer rows for ML-DSA-65 and 54.0% fewer for ML-DSA-87 than the original enrolled verifier. ML-DSA-65 has only 43,558 positions between its row count and the `2^21` domain size. Additional Passport constraints could take a combined call back to `k=22`. ML-DSA-87 has 1,618,631 positions left at `k=22` with certification and 27,195 with the existing credential ID alone.

## What changes the cost

**Stock passes.** The Rust driver reads the original enrolled verifier's ZKIR and runs MinoCrab’s immediate-copy folding, true-assertion removal, simplification and redundant range-check removal. Midnight’s bundled `zkir-v3 mock-compile` sizes the resulting IR. The WASM evaluator checks it against the original Compact contract’s proof preimages. Compared with the original verifiers, the passes save 68,565 rows for ML-DSA-65 and 114,037 for ML-DSA-87. [Driver](src/main.rs) · [Pinned upstream passes](https://github.com/sig-net/minocrab/blob/258ec945b6c38e94d6152971dab3da1ba8435adf/crates/minocrab-ir/src/passes.rs)

**Tuned verifier.** The circuit builder targets Compact's typed Boolean instructions for the SHAKE256 rounds. It packs the challenge polynomial into base-four digits, delays modular reduction in the number-theoretic transform, and uses byte-typed private witnesses for exact integer bounds. The expanded public-key data enters as a private witness and must match the registered credential. This avoids hashing the entire opening a second time in the call’s argument commitment. MinoCrab runs the same stock passes on the completed IR. The signature and its full acceptance criteria stay the same. [SHAKE256](../optimized_shake.py) · [Sampler](../optimized_sampler.py) · [Arithmetic](../polynomials.py) · [Range checks](../optimized_ranges.py)

**Certified enrollment.** The direct verifier recalculates the durable 32-byte credential ID using Compact's `persistentHash` for every signature. In the cached profile a separate `certify` entry checks that same ID and writes a versioned, circuit-friendly hash of the same key data into the account. Each later verification reads the certified digest and checks its witness with `transientHash`. Each verification relies on the collision resistance of that hash as well as the durable credential. If Compact changes the transient hash, the contract must advance its cache version and recertify from the durable ID. The measurements exclude proving time, transaction fees, and the other Passport account operations. [Certification circuit](../enrollment_opt.py) · [Compact transientHash](https://docs.midnight.network/api-reference/compact-runtime/functions/transientHash)

## Reproduce

From `experiments/ml-dsa`, build the driver pinned in the lockfile and run the two enrollment profiles. The default benchmark refreshes the stable Compact installation. To reproduce the dated numbers after a release change, pass the original installation with `--toolchain`.

```sh
npm ci --prefix ../wide-signatures
cargo build --release --locked --manifest-path minocrab/Cargo.toml
ML_DSA_MINOCRAB_PASS="$PWD/minocrab/target/release/ml-dsa-minocrab-pass" python3 -m unittest -v test_optimizations
for suite in 65 87; do
  python3 benchmark.py "$suite" --enrolled --minocrab-bin minocrab/target/release/ml-dsa-minocrab-pass
  python3 benchmark.py "$suite" --certified-cache --minocrab-bin minocrab/target/release/ml-dsa-minocrab-pass
done
```

For the stock-pass control, retain an original verifier and apply the driver without changing its circuit builder.

```sh
python3 benchmark.py 65 --enrolled --keep /tmp/ml-dsa-original-65
python3 minocrab/measure.py /tmp/ml-dsa-original-65 /tmp/ml-dsa-stock-65
```

Use `--keep` on the tuned benchmarks to retain the before/after ZKIR, binary verifier and test inputs. The cached benchmarks also retain the `certify` circuit. The result JSON records the compiler, runtime, evaluator and MinoCrab revisions, instruction counts, IR digest and fixture outcomes. In addition to valid signatures, the fixtures cover incorrect messages, altered responses, malformed hints, an unregistered credential, the wrong signing key and a substituted opening. The cached profile checks that verification requires certification and that a different key cannot be certified against the registered ID.
