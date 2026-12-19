# Authenticate an application action with a Passport grant

A schema-10 Passport account (ACC) can authorise a grantee key to perform one operation through one or two named contracts. For example, a name registry can accept a signed resolver change under the name owner's Passport account. The grantee signs the registry address, operation, and exact arguments for that change. Successful execution advances the grant nonce and the ACC round once. The registry's resolver update and the ACC call settle together. [Local MIP-0033 amendment](../docs/mps-mip/mips/mip-0033-grant-key-authentication-amendment.md)

**Draft grant profile.** Check `account.grantProfile` or the `grantProfile`
returned by `authenticationGrantCapabilities`. This schema 10 wallet permits
a grantee key already enrolled on the account, including the issuer's key.
That departs from [accepted MIP-0033 GR-2](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0033-scoped-grants.md#L289-L293),
which requires refusal when the authoriser knows of the enrolment. The
[amendment](../docs/mps-mip/mips/per-device-authorisation-amendment.md#4-grants-reissue-and-removal)
remains a local proposal. A consent warning does not satisfy accepted GR-2.

## Store ownership across key rotation

Store **the network and owner ACC address** when the application verifies ownership of a resource. For each later action, read that owner from the resource and accept the grant ID and supported signing arm from the submitter. The account derives the ID from the proof's grantee key, origin, and slot, and checks its authority for this caller and operation.

- **Owner replaces a device.** Keep the resource registered to the same ACC. Schema 8 preserves grants across rotation and disables grants issued by an ID on removal. Schema 6 leaves spending and authentication grants in force, both those held by the removed device's key and those issued by that device to other keys. Neither grant record stores an `issued_by` field. Revoke individual grants by IDs identified in the owner's roster or other records. Account-wide revocation covers unknown IDs and is mandatory for suspected compromise.
- **Grantee rotates its key.** The owner approves a new grant for the replacement key and retires the old grant. The next request presents the replacement ID. The name record keeps its owner address.
- **Recovery finalises.** The ACC advances its device epoch, invalidating earlier grants. The owner issues a fresh grant and the grantee signs against the new issuance. An ID derived from the same inputs can recur. The account binds every use to the new `issued_at`.

An application that intentionally pins one individual delegate also needs an owner-authorised way to replace that pin. The resolver fixture can opt into this policy with `set_delegate_binding`. For each change, the owner approves a separate grant whose operation commits to the name, current binding revision, and exact replacement arm and grant ID. The resolver verifies that grant through the stored owner ACC and advances its binding revision. A subsequent resolver update must present the new arm and ID. A registry operation covering all names of one ACC authorises its delegate for every such name in that registry. A single-name delegation needs a distinct operation or a separate authenticated per-name restriction. [Resolver fixture](contracts/probe-grant-authentication.compact)

### Removing a device

In schema 10, `removeDeviceById(owner, id)` immediately invalidates ordinary
and authentication grants issued by that enrolment. The owner can rotate
its own credential in place without changing the ID or its grants. A grant
issued by a different ID survives, even when the removed key holds it.
A separate enrolment of the same key also survives. When checking a record
(including for ordinary sign-in), require `grant_issuers.member(grant_id)`
and `devices.member(grant_issuers.lookup(grant_id))` alongside the original
liveness checks. The raw active flag alone cannot represent issuer removal.
Existing sign-in sessions remain subject to relying-party policy. Removing an
ID does not rotate viewing material. For suspected compromise, follow the
account-wide revocation guidance below.

A removal signed by another device still applies if the target rotates
before execution. A signed grant revocation binds its issuance serial and
generation. It survives use and issuer rotation, and cannot affect a
replacement under the same grant ID. Both grant kinds draw `issued_at` from
the next `grant_issuance` value, including after recovery or revoke-all.
Read this value from the grant record. The observer round and the device
nonce cannot substitute for it. [Transaction freshness](README.md#transaction-freshness)

An owner can revoke an individual ordinary or authentication grant with
`revoke_grant_with_<device_arm>`. To invalidate every issuer's grants, including
grants to independent grantees, use `revoke_all_grants_with_<device_arm>`.
Recovery invalidates grants from earlier epochs. The reference wallet rejects
earlier deployments, including the schema 6 implementation that lacked
issuer-based invalidation. [MIP-0033 §7.3](../docs/mps-mip/mips/mip-xxxx-scoped-grants.md#73-recovery-and-device-removal) · [Schema-6 implementation](https://github.com/midnightntwrk/passport/pull/233)

The separate MIP-0033 proposal concerns the holder of a grant. It blocks on-chain spending and authentication with existing grants held by the removed device's key as soon as removal takes effect. Independent grantees retain their authorisation, including grants issued by the removed device. To end ordinary grant-backed sign-in, revoke the affected IDs or revoke all grants. Rotate the viewing key to end future viewing access. [Selective device removal](../docs/mps-mip/mips/mip-0033-grant-key-authentication-amendment.md#selective-device-removal)

In the proposed profile, each ACC has its own hiding commitment, even for an empty removal history. An independent grantee or its prover needs an authenticated opening for its key before it can first spend or authenticate. After removal changes the commitment, the prover must obtain or derive a current opening and rebuild any proof made against the old one. Delivery of the first opening and subsequent updates to independent grantees remains open. [Witness delivery #236](https://github.com/midnightntwrk/passport/issues/236)

## Deploy and discover support

Deploy the new account with `CustodyAccount.deploy(providers, compiledContract, initialDevice, encKeys, { network, recovery })`. The network configuration contains `caip2Id`, `genesisHash`, `anchorHeight`, and `anchorHash`. Fixed-key bootstrap checks the configuration against the selected provider. Signed-passkey bootstrap checks it through the supplied trusted chain observer. Both seal the same 32-byte deployment context, derived with the bootstrap amendment's `D_NET` recipe. [Deployment helpers](src/wallet/account.ts) · [Network encoding](src/wallet/signed-bootstrap.ts)

Both deployment modes expose the public configuration as `account.deploymentNetwork`. A second device can import it with `CustodyAccount.connect(providers, compiledContract, address, undefined, { deploymentNetwork })`. Connect checks the configuration against the account's sealed deployment context before saving it. Reconnect with the same `privateStateId` to restore it.

Discovery verifies the wallet's configured checkpoint. If the deployment used a different nonzero checkpoint, discovery also verifies that height through the same trusted `observeNetwork(anchorHeight)`. A fixed-key deployment without an explicit checkpoint uses block zero, so any wallet on that chain can reconstruct its deployment context from the verified genesis.

The eighth constructor parameter is `initial_network_context: Bytes<32>`. Mode 0 retains a zero seventh parameter (`initial_bootstrap_network`). Mode 1 supplies the same nonzero context for both parameters. The new ledger contains sealed `network_context` and `auth_grants: Map<Bytes<32>, AuthGrant>`. A grant record publishes epoch, generation, issuance counter, nonce, active status, expiry, and a policy commitment. Each of the six ordinary issuers and three authentication issuers checks both maps before occupying an ID. [Account ledger and lifecycle](contracts/account.compact) · [Issuer circuits](contracts/account-auth-grants.compact)

Use a fresh schema-10 deployment with this source tree. The recorded schema-6 measurements below apply to the earlier roster. Adding a new verifier key to a schema-5 account cannot install the missing ledger fields or coordinate its existing issuer keys. The wave planner installs the compiled roster and retires maintenance authority by default. Before displaying consent or signing, `account.authenticationGrantCapabilities({ network, observeNetwork })` compares independently observed chain data with the sealed context and verifies the installed operations against the trusted local account bundle. Discovery also requires a retired maintenance authority (empty committee, threshold one). With `retireAuthority: false`, the committee can replace those verifiers or install another grant writer, so the wallet refuses authentication until retirement. Check the returned `issuers` and `profiles` for the selected arms. Use `granteeSchemes` to advertise the installed wire schemes. [Capability discovery](src/wallet/authentication-grant.ts) · [Deployment roster](src/wallet/wave-deploy.ts)

| Operation | Supported signing keys | Effect |
| --- | --- | --- |
| `issue_auth_grant_with_<device_arm>` | Jubjub, k256, P-256 WebAuthn owner | Advances the device entry, owner nonce, and round. Writes one authentication grant. |
| `authenticate_with_grant_<arm>(id, operation, args_hash)` | Jubjub or k256 grantee with envelope 0 for k256 | Verifies the actual immediate contract caller and consumes the current grant nonce. |
| `revoke_grant_with_<device_arm>` | Any installed owner arm | Retires the occupying ordinary or authentication grant, including an expired one. |
| `revoke_all_grants_with_<device_arm>` | Any installed owner arm | Advances the shared generation and clears both maps. |

## Approve and use a grant

The wallet accepts an authenticated MIP-0033 client origin and the verified request element. The element contains the single scope `midnight:account:authenticate`, a slot, and the three bounds shown below. Operation and caller addresses are 64 lowercase hex digits. Supply a nonzero operation and one or two distinct nonzero caller addresses in ascending byte order. Set `expires_at` to whole UNIX seconds, or explicitly to zero for unlimited validity. [Wallet request types](src/wallet/authentication-grant.ts)

```ts
const element: AuthenticationRequestElement = {
  slot: 1,
  scope: [AUTHENTICATE],
  bounds: {
    operation: bytesToHex(registryModule.pureCircuits.operation()),
    callers: [bytesToHex(registryAddress)],
    expires_at: expiresAt,
  },
};
const issuer = deviceAtId(credential, savedDeviceId);
const receipt = await account.issueAuthenticationGrant(issuer, {
  clientId,
  grantee: granteeCredential,
  element,
  confirm: displayOwnerConsent,
}, configuration, timing);
```

Here `configuration` supplies the pinned network and an `observeNetwork` function that independently reads the chain. For finite expiry, supply the trusted head-time reader and admission and proving budgets used by grant preflight. The consent callback displays the verified client, chain, ACC, grantee public key and arm, operation bytes, caller addresses, and expiry. It returns the owner's approved bounds or `false`. The owner can drop a caller or shorten the expiry. Each issuance draws a fresh scope salt. Save the returned `grant_id`, `scope_salt`, and approved `scope` as the receipt. [Timing options](README.md#grant-preflight-and-explicit-expiry)

Keep separate keys across accounts and origins. Within one account, the wallet
accepts a grantee key already enrolled as a device, including the issuing
device's key. This follows the [proposed change to GR-2](../docs/mps-mip/mips/per-device-authorisation-amendment.md#4-grants-reissue-and-removal)
and the [scope of #192](https://github.com/midnightntwrk/passport/issues/192).
The owner still approves issuance. A grant cannot create another grant.

Display `consent.keyReuseWarning` with the requested scope. The same secret
can sign as an owner and as a grantee. Give apps only the grant-specific
signing interface. Never send a device secret to an app. If A grants to B's
key, removing B leaves that grant usable until it expires or is revoked.
To end both authorities, remove B and revoke that grant by ID.

For CAIP-25, call `authenticationGrantProperties(chain, elements)` to carry the request under
`scopedProperties[chain]["midnight:account:grants"]`. The helper preserves ordinary sibling slots.
After verifying the original transport proof, call `readAuthenticationGrantElement(scopedProperties, chain, slot)`.
Use `encodeAuthenticationReceipt(receipt)` for the response's per-record parameters. It encodes
`scope` as unpadded base64url UTF-8 JSON. The transport supplies the session, chain, and transaction
fields separately. The receiving wallet calls `decodeAuthenticationReceipt` before checking the
confirmed record. These helpers, `AUTHENTICATE`, consent types, and `authenticationModuleProvider`
are exported from the package entry point. [Public wallet exports](src/index.ts)

On the grantee side, prepare one signed invocation against the confirmed authentication record. Use the exact digest recipe published by the consuming contract. For this fixture it covers the registered name and replacement resolver. A new registry or operation needs its own argument encoding.

```ts
const argsHash = registryModule.pureCircuits.arguments_hash(name, nextResolver);
const prepared = await account.prepareGrantAuthentication(
  grantee, clientId, element, receipt, registryAddress, argsHash, configuration, timing,
);
const moduleProvider = authenticationModuleProvider(account.address, [prepared], otherContracts);
const registryArgs = [grantee.arm === 'k256', prepared.args[0], name, nextResolver];
```

For several uses of one grant in a transaction, pass `batchPosition` as the final argument after `timing`. Use `0n` (the default) for the first use of each grant, `1n` for its second use, and so on across all top-level calls. Each signature binds the observed grant nonce plus its position.

Create one `authenticationModuleProvider` per transaction build attempt, giving it the prepared invocations in execution order. Share that provider across the attempt's top-level calls. Build them sequentially and pass each call's updated contract states to the next. The provider advances to the next witness after each successful ACC call, including repeated calls with identical public arguments. To retry a build, start from the initial contract states with a fresh provider. Concurrent builds each need their own provider. If another transaction consumes the grant nonce first, prepare fresh signatures against the latest confirmed state.

Pass `moduleProvider` as `crossContract.moduleProvider` when building the registry's `set_resolver` call with `registryArgs`. Supply a state provider that resolves the owner ACC and registry at the selected block. The adapter gives the account's nested circuit its private opening and signature for that particular approved call. The registry recomputes the digest, selects the owner from its registration, and calls the ACC with the public ID, operation, and digest. The actual caller comes from `kernel.caller()`. The public call identifies the grant ID, signing arm, operation, and argument digest. The issuer and grantee know which public key derives that ID, while the ACC proof keeps the key coordinates, signature, and policy opening private. The grantee secret stays with the signer. For a relay into the registry, the registry remains the immediate caller. [Runtime adapter](src/wallet/authentication-module.ts) · [Executable transaction construction](src/tests/grant-authentication-registry.ts)

Authentication grants reside exclusively in `auth_grants`. The base §10 sign-in check reads ordinary `grants`. Authentication issuance alone therefore grants neither an off-chain sign-in session nor spending authority. Re-read the live record after a nonce race, revocation, or recovery before preparing another action.

## Reproduction

Run from `contract/` with Node 22 and Compact 0.37.0. The keyed build generates the account, registry, and other reference artefacts.

```sh
npm ci
npm run compile
node ../docs/mps-mip/mips/grant-authentication-vectors.mjs | cmp - ../docs/mps-mip/mips/grant-authentication-signing-vectors.json
node ../docs/mps-mip/mips/grant-authentication-hashcheck/verify.mjs
npm run test:auth-grant-lifecycle
npm run test:authentication-grant-wallet
npm run test:grant-authentication-use
npm run test:grant-authentication-registry
npm run test:grants-offline
```

| Check | Execution layer and observation |
| --- | --- |
| Amendment generator and hash harness | Compare the published bytes and the nine typed Compact hashes with the reference vectors. |
| `test:auth-grant-lifecycle` | Compiled Compact runtime. All three owner arms issued grants, all six ordinary issuer ABIs refused occupied IDs, and signed §10 messages followed the ordinary record across revoke, recovery, and reissue. The test directly sets counters to exercise exhaustion and retained stale-generation state. |
| `test:authentication-grant-wallet` | Wallet consent, scope attenuation, deployment capabilities, receipt checks, and signed bytes. |
| `test:grant-authentication-use` | Account runtime and grantee witness validation for both profiles. |
| `test:grant-authentication-registry` | Cross-contract runtime with an account and resolver fixture. Setting `PASSPORT_GRANT_PROOF_SERVER` to an available proof-server URL also requests proof generation and verification on an in-memory ledger. The test reports the active layer. |
| `test:grants-offline` | Existing ordinary grant lifecycle and spending regressions in the Compact runtime. |

The registry test identifies the grant ID and arm, actual registry address, resulting resolver, and nonce transition for each update. It compares custody state before and after success, and compares serialised states after rejected transactions. Upstream agreement on the new `mip-0033:grant:*` separator names is pending. [Conformance matrix](../docs/mps-mip/mips/mip-0033-grant-key-authentication-amendment.md#5-schema-6-compatibility-and-conformance) · [Upstream review #230](https://github.com/midnightntwrk/passport/issues/230)

### Recorded evidence

At revision `5723f90`, Compact 0.35.0 generated all 67 account prover and verifier key pairs. The deployment planner fitted the roster into 13 waves for each possible first credential arm. The capture verified all 272 files in the account compiler manifest. Run `npm run measure:grant-authentication` after a keyed build to reproduce the measurements. [Complete circuit inventory](evidence/grant-authentication/circuit-sizes.json)

The explicit grant-nonce exhaustion check added nine rows to each grant-use circuit and changed both verifier fingerprints. The other 65 verifiers matched the earlier schema-6 build. A retired account deployed with the earlier grant-use verifiers requires a fresh deployment to use the revised profile.

| Entry point | Circuit rows | Verifier bytes |
| --- | ---: | ---: |
| `issue_auth_grant_with_jubjub` | 57,770 | 2,313 |
| `issue_auth_grant_with_k256` | 92,765 | 2,745 |
| `issue_auth_grant_with_p256` | 194,335 | 2,745 |
| `authenticate_with_grant_jubjub` | 104,339 | 2,313 |
| `authenticate_with_grant_k256` | 118,363 | 2,745 |

At revision `269ae96`, the proof server proved 52 contract calls in 28 transactions. Ledger v9 verified and applied them in memory with fee balancing disabled. Each arm's first resolver update advanced the grant nonce from 0 to 1 and the account round by one, with the same custody state before and after. The wallet also prepared two uses of one grant in a single transaction, both within one registry call and across two top-level registry calls. In the two-call case, the grant nonce advanced from 5 to 7 for both grantee arms. The Jubjub calls used identical arguments and the k256 calls used different resolver values. The public key and signature were private proving inputs. [Resolver proof results](evidence/grant-authentication/resolver-proof.json)

To run the proof check against a local proof server, set `PASSPORT_GRANT_PROOF_SERVER` to its URL before running `npm run test:grant-authentication-registry`. The dedicated CI lane starts the pinned proof server and saves the public results.
