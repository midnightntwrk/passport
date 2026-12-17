# How large is one signature proof?

P-384 ECDSA fits at `k=21`. P-521 ECDSA and Ed448 take `k=22`. With one-time certification of an enrolled Apple Secure Enclave key, ML-DSA-65 fits at `k=21` and ML-DSA-87 at `k=22`. Each increment of `k` doubles the size of the proving domain. These are standalone verification calls. Passport authorization and replay protection would add constraints.

The [16 December post-quantum benchmarks](../pq-signatures/README.md) compare these ML-DSA profiles with WOTS+, SLH-DSA and FN-DSA. They also test a draft SLH-DSA profile for account recovery.

## Circuit sizes on Compact 0.37.0

The 4 December 2026 runs used Compact runtime 0.22.0, native ZKIR 3.2.0, the 3.2.1 WASM evaluator, and MinoCrab revision `258ec945`. A dash marks a key-enrollment profile that applies only to ML-DSA.

| Signature | Input | Compact baseline k | After stock MinoCrab passes k | Tuned with existing credential ID k | Tuned with certified key k |
|---|---|---:|---:|---:|---:|
| secp256k1 ECDSA control | Supplied 256-bit digest | 16 | 16 | — | — |
| P-256 ECDSA control | Supplied 256-bit digest | 17 | 17 | — | — |
| P-384 ECDSA | Supplied SHA-384 digest | 21 | 21 | — | — |
| P-521 ECDSA | Supplied SHA-512 digest | 22 | 22 | — | — |
| Ed448 | 32-byte message, empty context | 22 | 22 | — | — |
| ML-DSA-65 | 32-byte message, enrolled key, empty context | 22 | 22 | 22 | **21** |
| ML-DSA-87 | 32-byte message, enrolled key, empty context | 23 | 23 | **22** | **22** |

The baseline uses Compact ledger entry points. The native controls call Compact built-ins. The other verifiers emit the signature constraints into ZKIR before sizing. The stock column applies the same four upstream MinoCrab passes to those circuits. The last two columns also change the ML-DSA implementation, including its SHAKE rounds, polynomial arithmetic and representation of the expanded public key. [Wide-curve methodology and results](README.md) · [ML-DSA baseline and key profiles](../ml-dsa/README.md) · [MinoCrab results and reproduction](../ml-dsa/minocrab/README.md)

Certification checks the expanded key against the existing credential ID and stores a digest for later calls. It costs a separate proof per key at `k=20` for ML-DSA-65 or `k=21` for ML-DSA-87. Subsequent verifications take 2,053,594 and 2,575,673 rows respectively. ML-DSA-65 leaves only 43,558 positions in the `2^21` domain before adding account logic. [Per-profile row counts and certification checks](../ml-dsa/minocrab/README.md#measured-circuit-sizes)

ML-DSA provides post-quantum authentication of the device's message. The enclosing Midnight proof still uses KZG over BLS12-381. [What the ML-DSA experiment covers](../ml-dsa/README.md#what-was-exercised)

## Wall-clock anchor for one proof request

| k | Domain positions | Time on reference host | Basis |
|---:|---:|---:|---|
| 16 | 65,536 | 3.78 s | Measured, prehashed secp256k1 |
| 17 | 131,072 | 7.47 s / 9.37 s | Measured, prehashed P-256 / WebAuthn |
| 18 | 262,144 | 18.82 s | Measured, WebAuthn |
| 20 | 1,048,576 | about 1–1¼ min | Extrapolated |
| 21 | 2,097,152 | about 2–2½ min | Extrapolated |
| 22 | 4,194,304 | about 4–5 min | Extrapolated |
| 23 | 8,388,608 | about 8–10 min | Extrapolated |

The measured entries are three-request means from Passport's 24 November 2026 benchmark on an Apple M4 Max with 16 cores and 64 GiB RAM. Its ARM64 Docker VM had 8 vCPUs and 23.43 GiB RAM, running proof server 9.0.0-rc.8 with Compact 0.35.0 circuits. The timer includes reading proving artifacts, local transport and receiving the proof. Key generation, signing, wallet balancing and chain inclusion are outside the timer. [Machine and methodology](../acc-profile/README.md) · [Individual samples](../acc-profile/results.csv)

For each larger domain, the two estimates in seconds are `7.47 × 2^(k−17)` and `18.82 × 2^(k−18)`, rounded for planning. The WebAuthn comparison on the same signed input supports that doubling assumption for one step, from 9.37 s at `k=17` to 18.82 s at `k=18`. Extending it to `k=23` assumes enough memory and similar throughput. Gate mix, artifact I/O, and memory pressure can move actual times outside the displayed range. Full proof latency, peak RAM and key generation for the new verifiers remain unmeasured. Their recorded checks cover native circuit sizing and execution of valid and invalid inputs in Midnight’s WASM evaluator. [Timing samples](../acc-profile/results.csv) · [Wide-curve verification checks](README.md#how-the-measurement-was-checked) · [ML-DSA verification checks](../ml-dsa/README.md#what-was-exercised)
