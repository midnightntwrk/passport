# k256 device envelope verifier roster

[`verifier-hashes.json`](verifier-hashes.json) records the SHA-256 of each of
the 73 account verifier keys after k256 devices and spend grants stopped
computing the connector digest and the signed boot commitment gained the birth
recovery settings. `npm run test:toolchain-offline` requires a keyed
deployment to match it.

23 digests differ from `after.verifierSha256` in the
[deposit-freshness roster](../deposit-freshness/circuits.json): the 17 k256
owner circuits, `activate_initial_device_with_k256`, the four
`withdraw_*_with_grant_k256` circuits, and `activate_initial_passkey`. The
other 50 are equal.

Generated on 22 December 2026 with `scripts/ci-compile-reference.sh keyed`,
Compact 0.37.0, on x86_64 Linux. The `activate_initial_passkey` digest was
regenerated on 23 December 2026 with `zkir-v3 compile` from the same release.
The other 72 circuits compile to unchanged ZKIR. A local node accepted a
signed passkey activation proved with these keys on the same day. Its receipt
is not recorded here.
