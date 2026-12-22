# k256 device envelope verifier roster

[`verifier-hashes.json`](verifier-hashes.json) records the SHA-256 of each of
the 73 account verifier keys after k256 devices and spend grants stopped
computing the connector digest. `npm run test:toolchain-offline` requires a
keyed deployment to match it.

22 digests differ from `after.verifierSha256` in the
[deposit-freshness roster](../deposit-freshness/circuits.json): the 17 k256
owner circuits, `activate_initial_device_with_k256`, and the four
`withdraw_*_with_grant_k256` circuits. The other 51 are equal.

Generated on 22 December 2026 with `scripts/ci-compile-reference.sh keyed`,
Compact 0.37.0, on x86_64 Linux. No proof was generated with these keys.
