# Recovery deadline verifier roster

[`verifier-hashes.json`](verifier-hashes.json) records the SHA-256 of each of
the 73 account verifier keys after `recover_submit` gained the upper bound on
its signed deadline. `npm run test:toolchain-offline` requires a keyed
deployment to match it.

One digest differs from the
[k256 device envelope roster](../k256-device-envelope/verifier-hashes.json):
`recover_submit`, from `159ae11a9edc1708f58178eb8098cc417d6ce6e9150f0dd212e280f2cdd36927`
to `3822dfac7678d34f1aed141ac61eda99c3583b254bb2986ab5b62f3f43855c27`. The
other 72 are equal. The account bundle ID moves from
`sha256:3a78dd63364b01eb695d9c47b3f07f123253585cd8b04493d82fca578dc2e5f4` to
`sha256:1078d802f9ce30a1b8300efff009854eda1d3e20cc09e508fea487f4ae51051d`.

| `recover_submit` | Before | After |
| --- | ---: | ---: |
| ZKIR instructions | 207 | 220 |
| Binary IR bytes | 6,222 | 6,526 |
| Constraint rows | 49,427 | 49,461 |
| k | 16 | 16 |
| Verifier bytes | 2,313 | 2,313 |

The other 72 ZKIR files match byte for byte. The
[deposit-freshness comparison](../deposit-freshness/circuits.json) keeps the
figures from before this change.

Generated on 23 December 2026 with an unmodified, full `compactc` build,
Compact 0.37.0, on arm64 macOS. No receipt for these keys is recorded here.
