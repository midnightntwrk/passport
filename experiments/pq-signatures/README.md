# Post-quantum signature verification in Compact

**For routine authorisation, the existing tuned ML-DSA circuits use fewer rows than either standard SLH-DSA size tested.** For occasional recovery, the draft SHA2-192-24 profile fits in `k=22`, with only 58,420 domain positions left. A single-use WOTS+ credential can reach `k=21` if the signer can guarantee one signature per key.

[Reproduce the results](#reproduce) · [Security categories](#what-the-security-categories-cover) · [Recovery](#recovery) · [Earlier wide-curve and ML-DSA benchmarks](../wide-signatures/COMPARISON.md)

## One signature over a 32-byte challenge

Measured on 2026/12/16 after `compact update` selected stable **Compact 0.37.0** (60d8bf030, 2026-12-01), language 0.29.0, runtime 0.22.0, bundled native **midnight-zkir 3.2.0**, and JS evaluator 3.2.1. The host was arm64 macOS with Node 22.22.2 and Python 3.9.6. The bundled `zkir-v3 mock-compile` reports assigned rows and the domain exponent `k`. Each increase of one doubles the domain of 2ᵏ positions. No proving keys, proofs, fees, transaction sizes, or deployment limits were measured.

The SHA2 rows use Compact's native hashes with a byte-slice optimisation in the emitted ZKIR. The stock WOTS+ row provides an unmodified compiler control. The two **projected** rows combine separate measurements. Signature and key sizes are raw bytes.

| Algorithm | NIST category | Key | Signature | Rows | k | Evidence |
|---|---:|---:|---:|---:|---:|---|
| WOTS+ SHA2, n=24, w=8 | — | 48 | 1,608 | 1,840,501 | 21 | [Measured](results/WOTS+-SHA2-192-w8.json) |
| WOTS+ SHA2, n=24, w=16 | — | 48 | 1,224 | 2,947,221 | 22 | [Measured](results/WOTS+-SHA2-192-w16.json) |
| Same, stock compiler | — | 48 | 1,224 | 10,634,758 | 24 | [Measured](results/WOTS+-SHA2-192-w16-stock.json) |
| WOTS+ SHA2, n=32, w=16 | — | 64 | 2,144 | 3,898,526 | 22 | [Measured](results/WOTS+-SHA2-256-w16.json) |
| SLH-DSA-SHA2-192s | 3 | 48 | 16,224 | 23,449,894 | 25 | [Measured](results/SLH-DSA-SHA2-192s.json) |
| SLH-DSA-SHAKE-192s | 3 | 48 | 16,224 | ≈953 million | ≈30 | [Projected](results/SLH-DSA-SHAKE-192s.json) |
| SLH-DSA-SHA2-256s | 5 | 64 | 29,792 | 34,697,831 | 26 | [Measured](results/SLH-DSA-SHA2-256s.json) |
| SLH-DSA-SHA2-192-24 | 3, draft | 48 | 7,752 | 4,135,884 | 22 | [Measured](results/SLH-DSA-SHA2-192-24.json) |
| SLH-DSA-SHAKE-192-24 | 3, draft | 48 | 7,752 | ≈123 million | ≈27 | [Projected](results/SLH-DSA-SHAKE-192-24.json) |
| FN-DSA-512 | 1, target | 897 | 666 | 3,449,759 | 22 | [Measured](results/FN-DSA-512.json) |
| FN-DSA-1024 | 5, target | 1,793 | 1,280 | 6,415,780 | 23 | [Measured](results/FN-DSA-1024.json) |

These are the [2026/12/04 ML-DSA measurements](../ml-dsa/minocrab/README.md) on the same toolchain, using the same challenge length and empty signature context. The raw ML-DSA key sizes are 1,952 and 2,592 bytes. The ML-DSA ledger binds an expanded key through a credential ID. The new verifiers enrol the public key directly. The certified ML-DSA profile additionally requires a one-time circuit per key.

| Algorithm | Category | Signature | Original enrolled rows / k | Tuned enrolled rows / k | Tuned certified rows / k |
|---|---:|---:|---:|---:|---:|
| ML-DSA-65 | 3 | 3,309 | [4,062,833 / 22](../ml-dsa/enrolled-65.json) | [2,951,282 / 22](../ml-dsa/minocrab/direct-65.json) | [2,053,594 / 21](../ml-dsa/minocrab/cached-65.json) |
| ML-DSA-87 | 5 | 4,627 | [5,601,499 / 23](../ml-dsa/enrolled-87.json) | [4,167,109 / 22](../ml-dsa/minocrab/direct-87.json) | [2,575,673 / 22](../ml-dsa/minocrab/cached-87.json) |

At category 3 the SHA2-192s circuit uses **5.77×** the original enrolled ML-DSA-65 rows and **7.95×** the tuned enrolled rows. At category 5 the corresponding SHA2-256s ratios are **6.19×** and **8.33×**. At 1,143,399 rows above 2²⁵, SHA2-256s just crosses into the next domain. These ratios describe the implementations and enrolment choices here. They do not predict wall-clock proving time.

## What the security categories cover

NIST compares attack costs against reference problems. Categories 1, 3 and 5 use AES-128, AES-192 and AES-256 key recovery respectively. A category gives a security target under the relevant assumptions. It does not give an exact number of quantum security bits. The circuit exponent `k` measures size only. [NIST evaluation criteria](https://csrc.nist.gov/projects/post-quantum-cryptography/post-quantum-cryptography-standardization/evaluation-criteria/security-%28evaluation-criteria%29)

* [FIPS 205 SLH-DSA](https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.205.pdf) uses hash-based signatures. The two 192s variants have the same target and tree shape. The cost difference reflects how this backend implements hashing.
* [FIPS 204 ML-DSA](https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.204.pdf) uses module lattices. FN-DSA uses NTRU lattices. [NIST lists Falcon standardisation as ongoing](https://csrc.nist.gov/projects/post-quantum-cryptography). The FN-DSA results apply to a particular pre-standard implementation. The [degree and security targets](https://github.com/pornin/rust-fn-dsa) are provisional.
* The standalone WOTS+ tests have no independent NIST category. They measure one component with an experimental message wrapper. [SP 800-208](https://csrc.nist.gov/pubs/sp/800/208/final) covers complete stateful schemes such as XMSS.
* **The enclosing system still has a classical dependency.** Midnight's [proof system](https://docs.midnight.network/glossary) uses [KZG commitments](https://pq.ethereum.org/faq/) over BLS12-381. A quantum adversary able to break proof soundness could bypass an in-circuit signature check. Account recovery, alternate authorities, application digests, and the proof system all need independent review before making an end-to-end claim.

## Recovery

The shorthand `192-24` covers both SHA2 and SHAKE in [NIST SP 800-230, initial public draft, Table 1](https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-230.ipd.pdf). The suffix limits **signing** to 2²⁴ signatures per key across its lifetime and all copies. Count off-chain, abandoned and retried signing operations. A ledger counter sees only submitted operations. Recovery is a plausible use when the application can bound total signing and rotate the key. Treat the draft as experimental.

Each profile uses one XMSS tree of height 21, nine FORS trees of height 25, and 67 base-eight WOTS+ chains. The SHA2 circuit uses 82.4% fewer rows than SHA2-192s. Its 4,135,884 rows consume 98.6% of the `k=22` domain. Re-measure the combined gate before adopting that budget.

The test enrols an account ID, a public seed, a root and an epoch. The signed challenge is SHA-256 over the ASCII tag `Passport/recover/v1`, 32-byte account ID, eight-byte little-endian epoch, and 32-byte successor commitment. Acceptance records that commitment and increments the epoch. Changing any of the three fields or replaying after the increment fails. The commitment is an opaque stand-in for the new device and successor authority. A real [Passport recovery operation](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0022-account-recovery.md) must bind the actual successor data and deployment, and handle guardian reconstruction, the veto window, finalisation and viewing-key restoration. Those steps are outside this experiment.

There is a signing trade-off. In one local run using six PyCryptodome threads, SHA2-192-24 took about 5.1 s to generate a key and 31.0 s to sign, versus 36.3 s and 152.5 s for SHAKE-192-24. SHA2-192s signed in about 0.03 s. These single observations from [fixture generation](generate_vectors.py) exclude proving and do not predict phone performance.

## How the circuits work

### WOTS+ and SLH-DSA

[The source generator](hash_based.py) emits Compact with a public key in the ledger. WOTS+ uses the FIPS 205 chain and public-key compression functions with layer, tree and key-pair indices zero. It signs the first `n` bytes of SHA-256 over `Passport/WOTS+/v1`, the public seed, and the challenge. Test secrets are publicly reproducible and unsuitable for real signatures. The ledger consumes the key once. **The signer must also prevent a second signature from ever being produced**, including after restore or concurrent requests. An XMSS authentication path or a replacement-key protocol would add cost.

The circuit constrains the digit decomposition and checksum. Each chain evaluates all `w−1` steps and inserts the signature word at the position selected by its digit. The circuit therefore sizes the entire verifier independently of the particular signature. At `n=24`, changing from `w=16` to `w=8` cuts the scheduled links from 765 to 469 and adds 384 signature bytes.

For SLH-DSA the verifier processes the complete pure signature, including the randomiser, message hash, FORS, WOTS+, address fields, authentication paths, and final root comparison. SHA2 uses Compact `persistentHash` for SHA-256 and `sha512` for SHA-512, including the one-block MGF1 output required by these profiles. It checks the raw signatures from PyCryptodome.

Compact 0.37.0 expands digest truncation into repeated scalar divisions and repacking. [The optional optimisation](slicing.py) recognises those exact byte extractions and their reconstruction, then emits `slice` and `bytes_into_natives` for the same prefix. The JS contract is unchanged. The harness checks the resulting binary IR with a valid signature and a modified WOTS+ word. The stock and optimised WOTS+ control use the same generated source. The two costs differ by 7,687,537 rows.

### SHAKE estimates

Compact's Keccak-256 builtin cannot substitute for SHAKE256. The [host harness](runtime.mjs) drives the generated Compact code with actual SHAKE256 outputs to validate the algorithm, count calls and measure the remaining circuit. **That partial circuit is unsafe as a verifier.** A negative control deliberately reuses its hash transcript with a changed WOTS+ word and demonstrates that the binary accepts it.

[Separate ZKIR measurements](results/SHAKE256.json) use [the ML-DSA Boolean SHAKE256 permutation](../ml-dsa/optimized_shake.py) for every input/output length. Each standalone hash checks its digest against Python's `hashlib` and rejects an altered digest in the binary evaluator. [The projection](shake_cost.py) subtracts the same-size empty entry cost from each hash, multiplies by the observed counts and adds the partial circuit once. The 192s profile schedules 5,682 hashes, including 5,372 short 80-byte hashes. The recovery profile schedules 727 hashes. The resulting `k` values round the projected rows up to a power of two. Constant folding, sharing and layout in a combined circuit can change the result. No full SHAKE SLH-DSA circuit was compiled.

### FN-DSA

[The FN-DSA verifier](fndsa.py) targets [js-fn-dsa revision 68971f3](https://github.com/pornin/js-fn-dsa/tree/68971f359e3fa88f4534abed0281515d7fb43683) in raw mode with an empty context. It adds constraints to the [shared Compact ledger entry](../wide-signatures/measure.py). It checks the key and signature headers, 14-bit public coefficients, compressed signed coefficients, absence of negative zero and zero padding. It recomputes both SHAKE digests, selects accepted 16-bit candidates in order, multiplies polynomials modulo Xⁿ+1 with a native field transform, enforces the centred residual modulo 12,289, and bounds the combined squared norm.

The circuit rejects if sampling exhausts its fixed 748 or 1,360 candidates. For independent uniform words with acceptance probability 61,445/65,536, the binomial lower tails are below 2⁻³²⁶ and 2⁻³⁵⁰ respectively. This is a completeness bound on the test implementation. Revisit the exact encoding, hash transcript, parameters and test vectors when FIPS 206 is final.

The 512 verifier ran in the JS evaluator. The 1024 verifier's 5,647,219 instructions sized successfully, but the WASM checker trapped with `RuntimeError: unreachable`. [The native checker](native-check/src/main.rs) uses the official `midnight-zkir` 3.2.0 crate on the same binary format and serialised Compact proof preimages. It accepted the 1024 signature. Both sizes rejected a changed challenge, nonce, signature body and header. The ledger also rejected an unregistered key. Treat compatibility with the JS checker as unresolved for 1024.

## Reproduce

### Check the recorded results

From the repository root, use Python 3.9 or later to display the comparison and run the fast tests. These commands use the standard library and the [wide-signatures](../wide-signatures) and [ml-dsa](../ml-dsa) files in the same checkout. They require no Compact installation.

```sh
cd experiments/pq-signatures
python3 compare.py
python3 -m unittest -v test_signatures
```

### Run the circuits

Continue from this directory with Compact and Node.js installed. Start with the single-use WOTS+ verifier. The recorded run produced 1,840,501 rows at `k=21`.

```sh
npm ci --prefix ../wide-signatures
python3 benchmark.py WOTS+-SHA2-192-w8
```

For the remaining profiles, run the commands below one at a time. Only FN-DSA-1024 requires the Rust checker. The public [vectors](vectors) were generated and checked with [PyCryptodome 4.8.0 revision a43666b](https://github.com/Legrandin/pycryptodome/tree/a43666b9e58adf0c2d6beb0102dbebd0eaf050c6) and the js-fn-dsa revision above. Normal runs read only the public fixtures.

```sh
python3 hash_based.py SLH-DSA-SHA2-192-24 > /tmp/recovery.compact
python3 benchmark.py WOTS+-SHA2-192-w16 --stock
python3 benchmark.py WOTS+-SHA2-192-w16
python3 benchmark.py WOTS+-SHA2-256-w16
python3 benchmark.py SLH-DSA-SHA2-192s
python3 benchmark.py SLH-DSA-SHA2-256s
python3 benchmark.py SLH-DSA-SHA2-192-24
python3 benchmark.py SHAKE256 --result /tmp/shake-cost.json
python3 benchmark.py SLH-DSA-SHAKE-192s --calibration /tmp/shake-cost.json
python3 benchmark.py SLH-DSA-SHAKE-192-24 --calibration /tmp/shake-cost.json
python3 benchmark.py FN-DSA-512
cargo build --release --locked --manifest-path native-check/Cargo.toml
python3 benchmark.py FN-DSA-1024
```

New measurements run `compact update` by default and check installed runtime and evaluator versions. To reproduce this dated run, append `--toolchain ~/.compact/versions/0.37.0/aarch64-darwin` on the same platform. Use `--result path.json` to save results and `--keep new-directory` to retain generated source, IR and test inputs. The largest native sizing jobs can take many minutes and tens of GiB. Run them serially. To create independent fixtures with the pinned signers installed, run `python3 generate_vectors.py new-directory /path/to/js-fn-dsa/fndsa.js`.
