# Midnight Account Custody — Reference Implementation

The Account Custody Contract (ACC) combines native-asset custody, multi-key
account authorisation, scoped grants, and recovery in one deployed account.
This README describes the implementation, its validation, and known limitations.
The canonical MIPs define the standards. This repository supplies a reference
implementation, tests, and dated evidence, including known deviations.

**Schema 10 uses a draft grant policy.** The wallet implements
the [local proposal for same-account key reuse](../docs/mps-mip/mips/per-device-authorisation-amendment.md#4-grants-reissue-and-removal).
[Accepted MIP-0033 §3.2 and GR-2](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0033-scoped-grants.md#L289-L293)
require an authoriser to refuse a grantee key it knows is a device key on
the same account. This wallet permits that reuse, including the issuer's
key. It therefore **does not conform to accepted GR-2**. The exported
`GRANT_PROFILE`, `account.grantProfile`, authentication capabilities and
consent warnings identify the draft. Applications requiring accepted GR-2
must refuse known device keys before requesting grant issuance.

**Reconciled 2026/11/02 against Passport
[`eb7c51f6aabdf40376085d477f15eb3575eee6ef`](https://github.com/midnightntwrk/passport/tree/eb7c51f6aabdf40376085d477f15eb3575eee6ef).**
The recorded evidence does not establish production readiness or complete
conformance. In particular, **individual-device removal can leave another
entry for the same key live** (erratum 8 below). Validation results retain
their recorded source revision, toolchain, and execution date.

**2026/11/10 source correction:** recovery finalisation now consumes any
outstanding initial-device bootstrap commitment, including recovery before
first activation. See [dormant recovery](DORMANT-RECOVERY.md) for the scope,
validation status, and required handling of existing deployments.

**Signed first-passkey bootstrap.** Schema 10 accounts can commit to
a temporary Jubjub key before creating their first passkey. Registration
uses the resulting address as WebAuthn `user.id`, and
activation requires both a temporary-key approval and the passkey's assertion.
The [implementation and validation notes](SIGNED-BOOTSTRAP.md) describe
the reference flow merged in [#216](https://github.com/midnightntwrk/passport/pull/216).
Canonical MIP-0013 still specifies fixed-key bootstrap. The Passport merge
does not upgrade existing deployments.

## Contract structure and scope

[`contracts/account.compact`](contracts/account.compact) is the compilation
root. It imports `CompactStandardLibrary`, includes
[`webauthn.compact`](contracts/webauthn.compact), imports `WebAuthn<21>`, and
includes [the P-256 owner arm](contracts/account-p256.compact), [signed bootstrap](contracts/account-bootstrap.compact),
[authentication-grant issuance](contracts/account-auth-grants.compact), and [authentication-grant use](contracts/account-auth-grant-use.compact).
Ordinary Jubjub and secp256k1 authorisation lives in `account.compact`;
P-256's arm is in the included file. The arms share one ledger and internal
custody/lifecycle functions. They are not separately deployed contracts.

The constructor sets **`spec_version = 10`**. The deployment roster has **73 on-chain circuits**.
Schema 10 assigns an independent signing nonce to every enrolment on all
three owner arms. See [device IDs](#device-ids).
**The reference wallet supports schema 10 only.** Connection checks the live
layout and version before accessing private state. Deployment and resume use
the schema 10 roster. For an earlier pre-release account or checkpoint, deploy
a fresh account and set up its recovery, devices and grants again.
Use a new recovery secret. Hashing a previously published key cannot
remove it from chain history. The wallet
provides no migration of balances, grants or addresses.

A schema 10 account deployed from an earlier revision keeps its original
verifier keys unless a live maintenance authority replaces them.
`spec_version` is 10 in every such revision. Compare verifier keys to tell
them apart. Against the revision that made the
[schema 10 freshness change](DEPOSIT-FRESHNESS.md), 23 of the 73
verifier keys differ: the 17 k256 owner circuits, k256 activation, the
four k256 spend-grant circuits, and `recover_submit`. The
[current roster](evidence/recovery-deadline/README.md) records all 73.
`connect` refuses an account whose installed verifier key differs from the
wallet's, before it writes private state
([test](src/tests/signed-bootstrap-checkpoint.ts)). Deployment resume aborts
on such a key. Use the matching client for that account.

See [withdrawing from an earlier account](#withdrawing-from-an-earlier-account)
before retiring a funded deployment.

Five circuits are shared, and each owner arm has its own authorisation path. The roster includes three
`issue_auth_grant_with_<arm>` entry points and the Jubjub and k256 `authenticate_with_grant_<arm>`
entry points. Each of the four withdrawal operations retains a `_with_grant_<arm>` entry point.
[Deployment roster](src/wallet/wave-deploy.ts) · [Grant authentication, wallet integration, and conformance](GRANT-AUTHENTICATION.md)

## Transaction freshness

**A deposit leaves approvals intact.** A prepared transaction still
depends on every read, its coins, clock bounds and execution budget.
This applies to activation, device calls, grants, recovery, vetoes and
permissionless calls. For example, a deposit of colour B need not interrupt
a withdrawal of colour A. Two operations that update the same balance or
append to the inbox can still conflict.

* Read one indexed snapshot. Match the network, account, epoch, live
  device and nonce, or the grant's issuer, issuance, nonce and scope.
  Check the operation's own versions and witnesses. A changed observer
  `round` alone requires no new signature or proof.
* Ordinary and authentication grants share one `grant_issuance` serial
  per account. Even different issuers targeting different grant IDs can
  race. Once one issue settles, the other transcript is stale. On a
  definite stale-state refusal or confirmed stale failure, refresh the
  serial and recheck the issuing device, nonce, generation, prior issuance
  and signed scope before rebuilding and proving again.
* Growth in a map or inbox can invalidate the write limit or deletion
  credit in an otherwise independent call's execution budget.
  After a **definite refusal or confirmed failure**,
  refresh the state, rebuild the transaction and prove it again.
  Reuse a retained approval only for unchanged signed inputs and current
  authority. Replacing a coin, successor, time bound or signed revision
  requires a fresh approval. The high-level methods may ask for a new
  signature. They do not generally retry budget failures automatically.
  `recoverCancel` is the exception: see
  [rebuilding a recovery veto](#rebuilding-a-recovery-veto).
* Resolve unknown outcomes by transaction ID before resubmission. Check
  final status, charged fees and resulting balances and nonces. In particular,
  monitor the pending revision and deadline until a veto is confirmed.
  Retry promptly while that same attempt remains pending. A signature
  alone reserves no place ahead of finalisation.

Indexers should count committed account calls, including multiple calls
in a transaction, and use finalised block, transaction and call positions
for order. Read the revisions directly. [Design and regression evidence](DEPOSIT-FRESHNESS.md)
and [MIP compatibility](../docs/deposit-freshness-mip.md) describe the
schema change and remaining limitations.

### Rebuilding a recovery veto

`recoverCancel` signs once. After an attempt the node recorded as
`FailEntirely` or `FailFallible`, it reads the ledger at that receipt's
block, because the indexer's latest read can lag behind it. If nothing
the approval was signed over has moved, it builds, proves and submits
the cancel again with the same approval. A record with any other status
is an unknown outcome and is rethrown.

- It rebuilds up to 8 times by default (`maxRebuilds`). A recorded
  failure is charged ([node evidence](DEPOSIT-FRESHNESS.md#transcript-and-node-evidence)),
  so up to 9 attempts can each cost a fee. A higher cap is opt-in.
- The cap limits charged attempts. It does not bound what a depositor
  can force. The most rebuilds of one pending call in any offline
  campaign was 6 on accounts whose stored 32-byte cells do not end in
  a zero byte, and 7 on a fresh account where one cell is forced to
  ([gas campaigns](#gas-campaigns-offline)). No ceiling is shown: in
  the long campaign of 4,000 shielded deposits followed by 4,000 of
  new colors, the sixth rebuild came at deposit 4,007 of 8,000, and
  nothing shows it was the last.
- A recorded failure carries no reason, so the wallet cannot tell a gas
  failure from a read conflict. It rebuilds after either.
- It rethrows a refused or dropped submission, a timeout and a
  connection error unchanged, without a rebuild. Midnight JS passes a
  node refusal on as a plain error whose only signal is its message text.
- Each attempt runs inside the DUST retry. A refusal classed as a DUST
  race is retried within that attempt, so one attempt can build and
  submit the cancel more than once.
- In the [node run](DEPOSIT-FRESHNESS.md#transcript-and-node-evidence),
  a cancel was recorded as `FailFallible` and charged. A local replay of
  the same proof ran out of gas budget. So the cancel runs in the
  fallible segment.
- Every other high-level method makes one attempt, apart from the DUST
  retry.

| Error | Thrown when | What the caller does |
|---|---|---|
| `CallRebuildExhausted` | Every attempt up to the cap was recorded as failed. At the last failed attempt's block the device's epoch, nonce and entry and the recovery revision were unchanged, so the approval is unconsumed. | Call `recoverCancel` again, which reads the ledger and asks the device to sign again, or pass a higher `maxRebuilds`. |
| `CallApprovalConsumed` | After a recorded failure, something the approval was signed over moved. `change` names it. Nothing is resubmitted. | Act on `change` as listed below. |
| `CallGuardFailed` | The ledger at the failed attempt's block could not be read: the read threw, or the receipt named no block. The error carries the failed attempt, the read error and the transaction IDs so far. | Call `recoverCancel` again once the indexer answers. |

`change` is checked in this order:

- `'epoch'`: a recovery was finalised and the device set replaced.
  This device is no longer enrolled and cannot cancel.
- `'removed'`: the device was removed. If `pending_recovery` is true,
  cancel with a device that is still enrolled.
- `'nonce'`: the device's nonce moved. This device's own landed cancel
  reports `'nonce'`. Read `pending_recovery`. If it is true, a recovery
  is pending now, so call `recoverCancel` again.
- `'entry'`: the device's rolling entry changed. Read `pending_recovery`
  and call `recoverCancel` again if it is true.
- `'revision'`: the approval is unconsumed but `recovery_revision` moved
  under it. Another device's veto landed, possibly followed by a new
  publication or submission. Read `pending_recovery` and call
  `recoverCancel` again if it is true.

### Gas campaigns (offline)

A deposit that grows the balance map or the inbox can move a pending
call's storage cost outside the gas it declared. `test:deposit-gas`
replays this over many deposits. Nothing below has run on a node.

- Under its initial ledger parameters the installed ledger builder
  declares 1.2× the measured read and compute time, truncated. It
  declares the bytes written plus a fifth of any net growth (written
  minus deleted, rounded up), and 95% of the bytes deleted (rounded
  down). This is [`gas_heuristic`](https://github.com/midnightntwrk/midnight-ledger/blob/ledger-9.1.0.2/ledger/src/construct.rs#L889-L918)
  at tag `ledger-9.1.0.2`. `test:deposit-gas` pins it.
- The declared deletion is a credit. A credit above what the call
  actually deletes is rejected (the test claims one byte more). So a
  deposit can force a rebuild by lowering what a pending call deletes as
  well as by raising what it writes. The tests below assert both.
- A call that deletes at least as much as it writes gets no margin on
  written bytes, so one extra written byte forces a rebuild. The test
  asserts this on the first build of every campaign: the recovery cancel
  on a fresh and on a seasoned account, and the owner withdrawal on a
  fresh account.
- `npm run test:deposit-gas`: on a fresh account, 300 deposits of new
  colors force 1 rebuild of a pending recovery cancel (after deposit 1)
  and 6 of a pending owner withdrawal (after deposits 1, 8, 9, 29, 133
  and 245). 40 shielded deposits force 1 rebuild of a pending cancel
  (after deposit 1). At the first rebuild of both fresh-account cancel
  campaigns, the stale call's declared written bytes and its declared
  deletion credit each fail on their own. On an account with four
  colors and four inbox entries, a
  pending cancel is rebuilt twice over 40 shielded deposits (3, 9) and
  twice over 40 of new colors (2, 7). 80 alternating deposits force 4
  (3, 14, 15, 17), and 40 shielded deposits followed by 40 of new
  colors force 4 (3, 9, 45, 47). The default campaigns assert every
  rebuild position.
- A separate test, "a first non-zero inbox entry fails a fresh
  account's pending cancel on its deletion credit alone", asserts that
  after one non-zero inbox entry the cancel's full declared gas fails,
  declared time with unbounded bytes lands, declared written bytes
  alone land, and the declared deletion credit alone fails. The
  campaigns' inbox entries are all zero. Which dimension fails depends
  on the entry's content.
- `npm run test:deposit-gas-long` (manual, outside CI) runs the default
  tests, then each campaign of 4,000 or 8,000 deposits in a process of
  its own, because the runtime's WASM memory grows across campaigns in
  one process. One full run (20 tests in 8 processes) takes about half
  an hour on a lightly loaded 8-core machine, with about 2 GB peak in
  the largest process. On a fresh
  account, 4,000 deposits force 1 rebuild of a pending cancel (after
  deposit 1), whether new colors, new colors sharing a 30-byte prefix
  or shielded. On the account with existing entries, 4,000 new colors
  force 2 (2, 7), 4,000 shielded deposits force 4 (3, 9, 336, 3,992),
  8,000 alternating deposits force 4 (3, 14, 15, 17), and 4,000
  shielded deposits followed by 4,000 of new colors force 6 (3, 9, 336,
  3,992, 4,005, 4,007). The long campaigns also assert every rebuild
  position.
- At every rebuild of every default and long campaign, the test
  asserts that the stale call lands with its declared time and
  unbounded bytes, and does not land with its declared bytes and
  unbounded time. No rebuild in these campaigns was caused by read or
  compute time.
- A separate test asserts the recovery cancel's bytes at nine `round`
  values from 9 to 65,536. On a fresh account the written and deleted
  bytes each step by 2 as `round` grows (written 1,820 to 1,826). On
  the account with existing entries the cancel writes and deletes 180
  bytes at each of them.
- The byte figures and rebuild positions above are for accounts whose
  stored random 32-byte cells do not end in a zero byte: `enc_key`,
  `recovery_key_hash`, the device's entry before and after the pending
  call, and a pending recovery's `pending_entry` and
  `pending_recovery_key_hash`. About 1 random cell in 256 ends in one.
  The fixtures redraw until none does.
- One such cell ending in one zero byte takes 4 bytes off what a fresh
  account's recovery cancel writes, deletes or both. A test forces
  each cell in turn, except `enc_key`, and asserts the bytes at
  `round` 9: 1,816 written and 1,956 deleted for `recovery_key_hash`,
  1,816 and 1,960 for the device entry the call stores, and 1,820 and
  1,956 for the device entry it replaces, `pending_entry` and
  `pending_recovery_key_hash`, against 1,820 and 1,960 with none.
- With the device entry the call stores forced to end in one zero
  byte, 300 deposits of new colors force 7 rebuilds of a fresh
  account's pending owner withdrawal (after deposits 1, 8, 9, 29, 63,
  133 and 245), one more than the 6 above. The effect on the long
  campaigns is not measured.

## Unshielded contract payments

For an unshielded account payment, call
`payer.withdrawUnshieldedToContract(device, color, amount, recipient)` or
`payer.withdrawUnshieldedToContractWithGrant(grantee, opening, color, amount, recipient)`.
Pass the payee's 32-byte contract address. The wallet pairs the payer's signed withdrawal with the
payee's permissionless `deposit_unshielded` in one transaction. The reference wallet requires
schema 10 and the recognised payment verifier keys on both sides. A matching
deposit verifier alone cannot establish a supported ledger layout. Before
requesting approval, the wallet checks that the accounts are distinct
and that the payer's balance covers the amount in the selected color. K256 contract payments require envelope 0 whether the
signer is the owner's device or a grantee. Every K256 device approval,
including grant issuance, requires envelope 0.
The grant pins the immediate payee by
default when constructed with `spendScope({ withdrawUnshieldedToContract: true, recipient, ... })`.
Issue it with `payer.issueGrant(device, { grantee, originHash, slot, confirm }, scope, scopeSalt)`.
Pass the grantee's public credential. The wallet checks the installed spend verifier and asks
`confirm` to present the requested permission, recipient description, color,
caps, expiry and `keyReuseWarning`.
Return true only for an approved request. A wildcard must be explicitly selected with
`recipientKind: 0n`. It lets the grantee send the permitted value to a contract it controls.
For a scope that permits both user and contract withdrawals, specify `recipientKind`
explicitly. A contract-address pin (kind 3) permits only that contract and refuses
withdrawals to every other address or recipient type. To admit both types in one
contract-payment grant, select the wildcard (kind 0).

The wallet returns definite node refusals such as `1010 Malformed` to the caller.
For a temporary DUST shortfall or a confirmed DUST race, it waits ten seconds and retries
with the original payment approval, up to three times. Before each attempt, the wallet
reads both accounts at one current block and rechecks the two verifier keys
and the device or grant. A changed payer balance for the payment colour
raises `ContractPaymentStaleState` before proving. A deposit to the payee,
including the payment colour, permits both calls to be rebuilt with the same
approval. The new proof uses the current credit amount and budget.
An indexed payment failure raises `ContractPaymentFailed` with its `txId` and `status`.
If submission may have succeeded but the acknowledgement or receipt is lost,
`ContractPaymentOutcomeUnknown` carries the balanced transaction identifiers. Resolve them
with the public data provider before requesting another signature.

Both calls run in one fallible segment. A later change to either
participating balance can still produce `FailFallible` and cost a fee
without moving the payment. Reconcile both legs before a new attempt.

Run `npm run test:unshielded-contract-offline` after compiling the runtime. With fresh keys, run
`npm run test:unshielded-contract-keyed` for single-intent assembly and
`npm run test:unshielded-contract-localnet` for the funded two-account scenario. Run
`PASSPORT_PAYMENT_STALE_ONLY=1 npm run test:unshielded-contract-localnet` to reproduce
the stale-payment case. Successful runs write `localnet.json` and `localnet-stale.json`,
respectively, under `evidence/unshielded-contract-payments/`. Set `EVIDENCE_DIR` to capture
a run elsewhere. Each completed run records its Git revision, source hashes, and
the 73 verifier hashes checked on both deployed accounts at a single indexed block. The
[localnet receipts](evidence/unshielded-contract-payments/localnet.json)
record twelve transfers on node 2.1.0-rc.4. For each of NIGHT and the faucet token, all six
combinations of device or grant with Jubjub, K256, or P256 settled, and the payee spent the
proceeds onward. In the [first funding run](evidence/unshielded-contract-payments/localnet-initial.json)
the node refused a NIGHT deposit that created change (`OutsideTimeToDismiss`). Preparing a
wallet output of exactly 360 raw NIGHT units allowed the deposit to settle. The
[key inventory](evidence/unshielded-contract-payments/keys.json)
records Compact 0.35.0, runtime 0.20.0, ZKIR 3.1.0-rc.1, and verifier hashes
for the nine new circuits and the receiving deposit.

The [offline payment suite](src/tests/unshielded-contract-payments.ts) checks the published
challenges, rejects changed payment inputs and replay, and exercises grant permission, pin,
cap, expiry, and revocation checks. The [wallet assembly suite](src/tests/unshielded-contract-ledger.ts)
runs with verifier fixtures in [pull-request CI](REFERENCE-CI.md#what-runs)
and generated account verifiers in the keyed workflow. It
checks the amount, color, recipient, and segment of both actions. It covers a missing deposit
operation and a different deposit verifier during wallet preparation. In each case the wallet
refuses before signing or submitting and both account snapshots stay unchanged.
The assembly suite also confirms that an absent deposit, or one with a different amount or color,
leaves a ledger-v9 imbalance before submission. The updated localnet scenario funds the payee after signing
and verifies settlement with the retained approval. The linked schema 5
receipt below records the previous wallet's preflight refusal. An earlier run
recorded a finalised `FailFallible` with both accounts' payment state preserved.
[Stale-state receipt](evidence/unshielded-contract-payments/localnet-stale.json) ·
[Earlier finalised failure](https://github.com/midnightntwrk/passport/blob/f757626077cac3bc975740be0ba78f4494a6090e/contract/evidence/unshielded-contract-payments/localnet-stale.json).
Node-level rollback for absent or mismatched receipts and
settlement under concurrent payers still need separate evidence. Run
`npm run ci:reference` for the existing user withdrawal and shielded payment
regressions alongside the new offline cases.

Run `npm run test:unshielded-contract-keyed` after a keyed build to test payments
between two schema 10 accounts. This suite uses real verifiers and simulates
proving, balancing and submission. Live payments need proving keys for
both the payer withdrawal and the payee deposit.

For public reads, use `readAccountLedger(state.data)` to check the layout and
`spec_version` before reading fields. For example,
`viewingSnapshot(address, readAccountLedger(state.data))` reads recovery state.
The raw generated `ledger` export assumes the current compiled layout.
Use the corresponding archived revision to reproduce older results. The
[schema 5 archive](vendor/passport-reference-account-schema5.tgz) remains
available for historical verification with the [reproduction script](scripts/package-schema5-payment-runtime.py).
The wallet no longer installs or loads it. The
[local payment amendment](../docs/mps-mip/mips/unshielded-contract-withdrawal-amendment.md)
still requires stopping when either round changes. Schema 10 departs from
that rule pending upstream agreement. The
[signing vectors](../docs/mps-mip/mips/unshielded-contract-signing-vectors.json)
document the payment inputs.

| Arm | Signature and binding | Implementation boundary |
|---|---|---|
| `jubjub` | Schnorr over JubJub; per-operation SHA-256 challenge with grinding; rolling single-use device entries | Normative MIP-0013 profile. Approval supplies a signature, not the device secret, to proving. |
| `k256` | ECDSA over secp256k1; `SHA-256(challenge)`, envelope 0 | Direct software, HSM, or MPC signing with a dedicated key. Devices and spend grants refuse the dApp-connector envelope (1, prefix `midnight_signed_message:32:`), which identifies read-only grantees. Reference signers are TypeScript and Rust software implementations. |
| `p256` | P-256 ECDSA over the WebAuthn envelope; RP hash and exact origin bound to the credential | `wa-json134-or-chrome243`: canonical 134-byte JSON or its exact Chromium GREASE variant; 21-byte origin, 37-byte authenticator data, UP+UV required. This remains a bounded profile. |

**A k256 device key must be dedicated.** A k256 owner approval is an ordinary
ECDSA-SHA256 signature over a 32-byte challenge. Any interface that signs
caller-chosen bytes or a caller-supplied digest with the same key can issue
one. Do not enrol a wallet's unshielded ECDSA key, a dApp-connector key, or an
HSM or MPC key shared with other applications. The contract cannot detect such
a key.

A k256 boot commitment must be derived under envelope 0. An account whose
commitment uses another envelope cannot activate. Recovery reaches it only if
`opts.recovery` was supplied at deployment, because the default deployment
discards the generated birth secret.

[WEBAUTHN.md](WEBAUTHN.md) specifies the exact P-256 profile and exclusions.
The Ledger pilot adds a Boolean selector to the P-256 authorisation ABI;
the circuit reconstructs both supported signed byte shapes and verifies the
selected digest. Recompile and use a fresh deployment for this experiment.
Custody, grant-scope enforcement, device identity and policy commitments are
unchanged. The older measurement records below retain their original profile.
One real Safari account encryption-key rotation is recorded in the
[passkey experiment](../experiments/passkey-account-flow/README.md); that
is not general browser, authenticator-extension, variable-JSON, or PRF
coverage. Per-arm circuits avoid paying the other arms' signature constraints
in each proof. The [1 October measurements](P256-MEASUREMENTS.md) retain their
original source/key attribution and are not fresh measurements of later fixes.

**Ledger Flex grant key — passed on localnet, 17 November 2026.** A USB
Ledger Security Key credential authorised a five-unit ACC grant withdrawal;
scope, replay and post-revocation refusal checks passed, leaving 95 of the
100 test units. The [experiment and evidence](../experiments/ledger-flex-account/README.md)
record the exact profile and build. This is a live grant-key result;
hardware device-key operations remain a separate test.

### Withdrawing from an earlier account

Keep the old account's matching wallet, contract bundle, recovery material
and private coin store available. For
example, the [schema 6 client](https://github.com/midnightntwrk/passport/blob/606d51c78ccfa41e46580da9b6b27255cb66d588/contract/src/wallet/account.ts)
supports owner withdrawals.

**Pin the contract bundle for each funded deployment, even within schema 9.**
Record the network, account address and installed verifier digest
for each circuit. Before replacing `contracts/managed/account`, archive the
matching generated runtime, compiler manifest, verifier keys, ZKIR and exact
toolchain build. Keep the proving keys until you have verified you can
[regenerate them from the original ZKIR](../experiments/proving-key-regeneration/README.md)
with that build and the required public parameters. Check regenerated files
against the archived manifest before relying on them.

**Select the bundle by its verifier hashes.** Index each trusted, fully keyed
build by `accountBundleId(expectedVk)`, using the generated contract's
`expectedVk`. A build compiled with `--skip-zk` has no verifier hashes.
To look up the required ID before connecting, use the wallet's
[Ledger 9 state reader](src/wallet/sdk-state.ts) to decode the SDK response.

```ts
import { accountBundleId, accountVerifierHashes } from './src/index.js';
import { queryContractState } from './src/wallet/sdk-state.js';

const state = await queryContractState(providers.publicDataProvider, address);
if (!state) throw new Error('Account not found');
const requiredBundleId = accountBundleId(accountVerifierHashes(state));
```

The [schema 9 deployment receipt](evidence/schema-9/receipt.json) records
`circuit` and `sha256` for each entry in `deployment.verifiers`. Use live
state if the maintenance authority could have replaced any keys.

The current `CustodyAccount.connect` requires a schema 10 layout. Use the
matching archived client for schema 9 and earlier. The current client
fingerprints the installed verifiers independently of the local circuit list
before opening private state. Even if
a build adds or removes circuits, `AccountBundleError` identifies both `requiredBundleId`
and `localBundleId`. It lists circuits missing on chain (`missingCircuitIds`),
installed only on chain (`extraCircuitIds`) and present on both sides with
different keys (`mismatchedCircuitIds`). Only local circuit names go to the
ZK provider.

If a local key cannot be loaded, `unavailableCircuitIds` identifies it
separately from confirmed mismatches. The required ID is still available and
the local ID is undefined. The comparison uses the ZK provider's keys. Keep
the generated JavaScript, ZKIR and keys from the same build together.
Load the matching archived client and assets and retry.
The wallet does not download or switch bundles automatically. The SDK also
verifies the keys during attachment.

1. Use that client to connect to the old account on its original network.
   Verify owner access or complete recovery with the original setup.
2. Withdraw to a wallet you control using `withdrawUnshielded` for each
   asset and `withdrawShielded` for each held coin. Reconcile any remaining
   change. Verify receipt and the remaining balances before retiring access.
3. Deploy and verify a fresh schema 10 account on the same network. Set up
   recovery, then fund it from the receiving wallet with `depositUnshielded`
   or `depositShielded`. Recreate only the devices and grants you still need.

Direct account payments across these versions are unsupported. This procedure
requires working authorisation and network support for the original deployment.
Creating a new account cannot unlock an inaccessible one.

**k256 devices under envelope 1.** A schema 10 account deployed from an earlier
revision can hold a k256 device enrolled under envelope 1. That account accepts
a dApp-connector signature from the device key as an owner approval, and the
connector does not show the operation being approved. Device entries are opaque,
so the ledger does not show their envelope. With the account's matching client:

1. Add a replacement owner device under envelope 0 or another arm.
2. From the replacement, remove the envelope-1 device by ID.
3. Review the devices, pending rotations, grants, viewing key, and recovery
   session it could have changed.

Do this while the original verifier keys are installed. Where the maintenance
authority is still live, replace the envelope-1 device before installing the
current verifier keys. A dormant account whose boot commitment uses envelope 1
must activate under the original keys first, then replace the device the same
way. Under the current keys an envelope-1 device approves nothing, including
its own replacement, and an account whose boot commitment uses envelope 1
cannot activate.

After that, only recovery reaches an account whose sole owner device is under
envelope 1 or whose boot commitment uses envelope 1, and recovery needs prior
setup: `opts.recovery` supplied at deployment, or a recovery session published
while a device could still approve. The default deployment discards the
generated birth secret, so without that setup the account is unreachable.

Accounts on earlier schemas that admit envelope 1 have the same exposure.
Withdraw from them as described at the start of this section.

### Device IDs

A device ID names one enrolment within one account and recovery epoch. The public
`devices` map associates a `Uint<16>` ID with a rolling commitment. Activation and
successful recovery install ID 0. The contract assigns subsequent IDs in order,
never recycling a removed ID within the same epoch. The wider `next_device_id`
stops at 65,536. At that point additions fail and existing devices can still act,
rotate or be removed. Recovery clears all enrolments, advances the epoch and
starts allocation again. Store the account and epoch with any saved ID.

Owner calls, single-ID counter discovery and the low-level device methods `sign`,
`signedDigest` and `entryAt` require an `EnrolledDevice`. Select ID 0
explicitly for a fixed initial credential or a recovery successor.
Signed-passkey onboarding returns a bound device.
Use the returned signer after each addition or rotation.

```ts
const owner = deviceAtId(initial, 0n)
const phone = await account.addDevice(owner, phoneKey, { beforeSubmit: savePendingEnrolment })
await account.withdrawUnshielded(phone.device, color, amount, recipient)
const consent = { confirm: showRotationPrompt }
const proposal = await account.proposeRotation(phone.device, replacementKey, consent)
// Once the proposal is visible on the replacement client
const rotated = await account.confirmRotation(deviceAtId(replacementKey, proposal.deviceId), consent)
await account.withdrawUnshielded(rotated.device, color, amount, recipient)
await account.removeDeviceById(owner, phone.deviceId)
```

`addDevice` and `confirmRotation` return `{ txId, deviceId, device }` and leave
the supplied credential unchanged. The original can already represent another
enrolment. An unbound credential fails before signing or searching ID 0.
`addDeviceEntry` and `addDeviceWithAuth` take an inner commitment and return
`{ txId, deviceId }`. Save the ID with its network, account and epoch. On reconnect, use
`deviceAtId(credential, savedId)` with the current credential.

**Addition** takes one approval from an existing owner. Neither `addDevice`
nor `addDeviceEntry` proves possession of the new key. The existing owner
stays enrolled. Test the added credential before relying on it for backup
or removing another owner.

**Save the ID before submitting.** An addition can settle even if its receipt
never reaches the wallet. Pass `{ beforeSubmit: savePendingEnrolment }` to
`addDevice` or `addDeviceEntry`. The wallet waits for this callback to save
`{ networkContext, account, epoch, deviceId }` from the signing snapshot.
All four fields are strings. If the callback rejects, submission stops.
For `addDeviceWithAuth`, save the network, account, `device_epoch` and
`next_device_id` from the external signer's snapshot before sending the
approval. The returned ID comes from that call's execution result. A later
ledger read may already include other additions.

The saved ID is provisional. If the receipt is lost, check settlement and
verify the credential at the saved ID and epoch before retrying. If the ID
is missing, [search for every matching enrolment](#recovering-a-lost-device-id).

**Rotation** takes two transactions and keeps the ID, grants and signing
nonce sequence. Each step can use any of the three signature schemes. See the
[circuit sizes](../experiments/acc-profile/README.md#schema-8-device-rotation-on-17-december-2026).

**Stolen key?** Rotation preserves even the grants issued with that key.
From a trusted owner, remove the compromised ID and re-add the device with a
fresh key. To cut off grants immediately, call `revokeAllGrants(trusted)`
(`revoke_all_grants`) first. This revokes spending and sign-in grants from
**every issuer**. An enrolled key can issue new grants until removed or
replaced. Revoke all grants immediately after removing the exposed IDs,
even if you already did so before removal. If no trusted owner remains, use
account recovery if configured. Handle viewing keys and existing sessions
[separately](GRANT-AUTHENTICATION.md#removing-a-device).

**Planted IDs.** An enrolled device can add further IDs under any key, and each
keeps owner authority after the first is removed.
`planUnknownDeviceRemoval(trusted, knownIds)` captures every live ID outside
`knownIds`, without the caller, from one snapshot. Show `targets` to the user,
then pass the plan unchanged to `removeUnknownDevices(trusted, plan)`. It
removes only those IDs, one transaction each. Pass `knownIds` as an array or a
`Set` from your own records. An empty `knownIds` targets every other device,
so ask the user for explicit confirmation before using an empty list.
`remaining` reports IDs enrolled after the plan and any target still live on
the final read, so plan again until it is empty. A failure stops the pass with `UnknownDeviceRemovalError`, which
carries the completed removals and the interrupted ID. A plan belongs to one account, network, authorising ID and
device epoch, and is refused elsewhere. Recovery restarts ID allocation, so
the pass stops and `knownIds` must be rebuilt. A device that
acts first can still remove the trusted owner.
Afterwards publish a fresh recovery session, because one published by a
removed device stays in place.

`proposeRotation`, `proposeRotationEntry` and `confirmRotation` pass
`{ account, deviceId, warning }` to the UI callback before signing.
In the example, `showRotationPrompt` displays those details and returns
`true` only on approval. Without a callback the wallet logs the warning.
When signing externally, display `DEVICE_ROTATION_WARNING` before approval.

For a routine replacement, both clients use the same ID.

1. The current credential signs `proposeRotation`. It remains the owner and
   can still act, overwrite the proposal or call `cancelRotation`. Cancellation
   signs a proposal of 32 zero bytes and requires a pending rotation.
2. The replacement signs `confirmRotation` for the same ID. The contract
   matches the credential and policy to `pending_rotations[id]` at the live
   epoch and checks the signature and key. Confirmation uses private counter
   zero, installs the replacement at counter one and clears the proposal.
   A lost key or a mismatched entry leaves the old owner in control.

For separate clients the replacement sends just the 32-byte inner entry
to the current owner, who calls `proposeRotationEntry(device, inner)`.
Compute it with `deviceEnrolmentEntry(replacementKey, addressBytes, epoch)`.
The contract binds that value to the proposing ID. Both proposal methods
return `{ txId, deviceId }`. Use that ID for confirmation. The replacement
client checks the pending entry before prompting the user.

**Removal** clears any pending rotation for the target. Completing recovery
clears all proposals. To check the target credential before removal, pass its bound
device to `removeDevice(owner, target)`. To remove a lost device, use
`removeDeviceById(owner, id)` with a different live signer. Only the target ID
is needed. The caller cannot remove itself.

For a pre-signed removal, keep the target ID with the approval. Sign
`pureCircuits.device_removal_intent(targetId)` through the caller's
`removeDevice` challenge and submit with
`removeDeviceByIdWithAuth(targetId, auth)`. The wallet no longer exposes
`removeDeviceEntryWithAuth`. A rolling entry can change on any spend.
If you start with a current entry, `removeDeviceEntry(owner, entry)`
resolves its ID before signing.

**Concurrent rotation.** A phone can sign `removeDeviceById(phone, laptopId)`
once. Even if the laptop rotates its key twice and issues a grant before the
removal executes, the original approval still works. Removal disables every
grant issued by that laptop ID. A pending `revokeGrant(phone, grantId)`
also survives the issuer's rotation and the grantee's use of the grant.
It cannot revoke a later issuance under the same grant ID.

Each enrolment has a public `device_nonces[id]` starting at zero. Each
successful owner call advances only the caller's nonce. Proposal, cancellation
and confirmation each advance it once. A second approval
from the same ID at the same nonce becomes stale when the first executes.
Recovery starts a new epoch and invalidates all earlier approvals. Grant use
advances the grant's own nonce. Each issuance takes the next `grant_issuance`
serial as `issued_at`, across both maps and all epochs and generations.
Every committed account call increments `round` once for observers.
An owner signature never includes the current account round.

**Cancelling an unused approval.** Owner approvals have no general expiry.
A transaction can expire while the signature inside it remains usable.
To invalidate a pending approval, complete another owner operation from
the **same ID** at that nonce before the pending one lands. Signing alone
does nothing. A different owner can remove the ID, and completed recovery
retires all approvals in the previous epoch. There is no dedicated nonce
bump. Activity on another enrolment leaves the signature usable while its
operation-specific conditions still hold.

A stale transaction may need rebuilding and proving again. Retain the
approval only while the caller, epoch, nonce, target and operation-specific
versions still match. A device remains an owner until removal executes.
It can act first, including removing the phone. Signing a removal reserves
neither ordering nor priority on the network.

For manual signing, use `await account.callContext(device)` to read the nonce
and signing inputs together. Signing requires a ledger snapshot. A raw
account address alone cannot replace the schema 8 domain.
Supply the selected ID as `device_id` for Rust
`sign` requests and as `device.device_id` when `derive_grant` includes a
device. Specify 0 for the initial device. Both requests take
`network_context`, `device_epoch` and the selected ID's `auth_nonce`
at the same level as `device_id`. Grant management also takes
`grant_generation`, `prior_issued_at` (zero when the ID has no issuance in
that epoch and generation, retained on revocation), and `view_revision`.
On the k256 arm, sign SHA-256 of the returned challenge. Jubjub returns
the signed approval. The grantee's `sign_grant` uses the grant's own nonce.

See the [schema 8 signing inputs](../docs/mps-mip/mips/per-device-authorisation-amendment.md#schema-8-implementation-in-passport-300)
for the operation-specific bindings and how the deployed format would differ
from the proposed MIP signing bytes.

The wallet supplies the inner entry derived for the account, current epoch and
counter zero on enrolment and rotation proposals. The contract binds the assigned ID to
the stored commitment and the caller ID to device approvals. Every owner
challenge commits to the network, account and epoch, including ID 0. For
nonzero IDs, `bind_device_entry` and `bind_device_challenge` also wrap the
entry and challenge with the ID before grinding or k256 hashing.
IDs are public and link activity across counter and key changes. They do not
prove key uniqueness or hide a known candidate key. Under the
[revocation scope agreed in #192](https://github.com/midnightntwrk/passport/issues/192),
separate enrolments can use the same key and removal leaves those other IDs intact.
An enrolled key can also hold a grant. Only an owner enrolment can issue grants.
Display the key reuse warning during consent and keep device secrets out of
apps. For a grant issued directly by ID, the caller must explain the same risk.

Both grant types record the issuing ID in `grant_issuers`. Removal immediately
disables grants **issued by** that ID before or after rotation, including grants
to other keys. Removal leaves the grant records in place without scanning
either map. A raw record can still say `active`. Readers must check
the issuer mapping and membership in `devices` alongside status, epoch,
generation and expiry. Grants issued by other IDs remain usable, including
those held by the removed key. Existing sessions and viewing keys have separate
lifecycles. See [device removal](GRANT-AUTHENTICATION.md#removing-a-device).

### Pending inbox entries

An owner signs `append_inbox` against the current `view_revision`. If
another device rotates the **account viewing key**, re-seal the change
description and sign the new entry. Rotating another device's **signing
credential** leaves the approval usable.

When sealing a coin manually, pass the same public key to
`sealInboxEntry(key, coin)` and `account.appendInbox(device, entry, key)`.
The wallet requires the key and checks it against the signing snapshot.
If the key has changed, seal the coin again before signing.

Use `account.appendOpaqueInbox(device, entry)` for payloads encrypted to
a separate reader, such as a viewing-key envelope. The caller checks
the intended recipient. Both methods sign the current viewing revision.
The contract stores opaque bytes and cannot check which key opens them.

For journalled owner change, `reconcileChanges(device)` can re-seal an
unsent or definitively rejected entry. It preserves an unresolved
submission until its outcome is known and never repeats the original spend.

### Signed and pending recovery

Supply `opts.recovery` at deployment or publish a usable recovery session
while a trusted device is available. The default deployment discards the
generated birth secret.

**Schema 10 publishes a 32-byte hash of the recovery verification key.**
At deployment, session publication and recovery submission, the wallet
checks that each new recovery point has canonical coordinates and belongs
to the Jubjub prime-order subgroup, excluding the identity. Publication
and submission reject the current key before requesting a signature.
Clients that call the constructor directly must validate the point before
hashing it with `recoveryKeyHash(pk)` because the constructor receives only
the digest.

A guardian session publishes a new hash, and submission proves that the
reconstructed point opens the current hash. A veto clears the pending hash. Finalisation
promotes it without asking for the point again. See the
[encoding and compatibility notes](../docs/mps-mip/mips/mip-xxxx-account-recovery.md#schema-9-recovery-key-commitments).

Keep recovery keys separate from keys used elsewhere. A delegated prover
can see the private circuit inputs, including the recovery points and
signatures. Prove locally if the prover must not see them. Hashing limits
public exposure. The signature and proof systems still rely on elliptic
curves and provide no end-to-end post-quantum guarantee.

**Ordinary use does not cancel a signed recovery.** A co-signed
`recover_submit` can still land after a withdrawal, grant operation, device
addition, removal or credential rotation. An enrolled owner can still
invalidate an approval or veto a pending recovery. The account checks
the epoch, `recovery_revision` and `view_revision` independently of device
nonces. The submission deadline is inclusive (`block_time <= now_upper`) and
may run at most 3600 seconds ahead (`now_upper <= block_time + 3600`), so
a bundle can only be submitted during the hour before its deadline.
Collect shares and reconstruct the recovery secret first, then choose the
deadline. It is fixed when the secret signs, so only the submission must
land in that hour. A bundle that misses its deadline cannot be submitted,
and a new attempt needs fresh signatures from the recovery secret and the
successor device.

**The one-hour limit depends on the deployed `recover_submit` verifier.**
That verifier changed while the signing bytes, ledger layout and
`spec_version = 10` stayed the same. A deployment whose verifiers match
account bundle `sha256:1078d802f9ce30a1b8300efff009854eda1d3e20cc09e508fea487f4ae51051d`
enforces the limit. Earlier schema 10 deployments, with bundle
`sha256:7b245e015f58e536d9248c6a1a5fdedaf1785db70293028a30ee319b1b436c3c` or
`sha256:3a78dd63364b01eb695d9c47b3f07f123253585cd8b04493d82fca578dc2e5f4`,
and every schema 9 deployment accept any signed future deadline, and an
account whose
[maintenance authority](#the-maintenance-authority-sits-above-the-seam-so-the-last-wave-retires-it)
has retired keeps that rule. For such an account, sign a deadline no more
than an hour ahead and [keep its matching wallet and bundle](#withdrawing-from-an-earlier-account),
selected by the required bundle ID. For a schema 10 account,
`CustodyAccount.connect` reports `AccountBundleError` naming `recover_submit`
when the local build carries the other verifier. Fund a fresh deployment to
have the limit enforced on chain.

`recoverSubmit` accepts the same optional final `GrantPreflightOptions`
argument as the [grant methods](#grant-preflight-and-explicit-expiry). With it, the
wallet refuses a deadline that runs further ahead than the contract accepts,
or one too close to cover proving and admission, with a
`RecoveryDeadlineError` before the recovery secret signs. The check runs
after the ledger read and again before each dispatch attempt, so a deadline
that lapses during a DUST retry is refused and not sent again. Without it,
the circuit's asserts are the only check.

- **Before submission**, publishing a new recovery session or rotating
  the account encryption key invalidates the old approval. Check that the
  backup can restore the current viewing key. Submission, cancellation
  and finalisation each advance the recovery revision as well.
  The circuit's `expected_nonce` and the submitter's `authNonce` both
  carry `recovery_revision` for this operation.
- **Once pending**, use `recoverCancel(trustedDevice)` to veto the attempt.
  Neither ordinary activity nor rotating the encryption key clears it.
  Monitor `pending_recovery` and confirm the veto on-chain before
  `pending_not_before = now_upper + veto_window`. From that time anyone can
  finalise, even if the owner is still using the account. A veto that lands
  first prevents replay of that same bundle.

See the [MIP-0022 amendment](../docs/mps-mip/mips/per-device-authorisation-amendment.md#5-recovery-viewing-keys-and-cancellation)
and the [schema 8 localnet receipts](evidence/device-recovery/README.md).

### Schema 9 recovery checks

Run `npm run ci:compile`, `npm run build` and `npm run ci:reference` from
`contract/` after installing the pinned dependencies. The reference suite
checks independent v2 publication and submission vectors, the public encoding
of commitments, and the state after rejected approvals. It also inspects
the first deployment transaction for fixed-key and signed-passkey accounts
using fixture verifier keys and simulated providers.

The manual [proof and localnet workflow](../.github/workflows/reference-localnet.yml)
generates fresh keys. See the [schema 9 receipts and circuit sizes](evidence/schema-9/README.md). Its recovery receipt records the public transaction
check for the pending hash and both private point encodings. The signed
bootstrap receipt records K256 and P-256 publication proofs and confirmations.
The [October ECC inventory](evidence/ecc-validation/README.md) and
[schema 8 receipts](evidence/device-recovery/README.md) retain their original
toolchains and account formats.

### Grant execution and client checks

Ordinary grantees live in the `grants` map. Authentication grants live in `auth_grants`. Withdrawal checks bind the grantee,
operation, object, scope openings, nonce, expiry, and quantitative bounds.
Grant calls settle their own record without rolling the owner's entries or
advancing any device nonce. `revoke_all_grants` advances `grant_generation` and
clears both maps and the issuer index. An optional immediate-contract-caller pin is checked through
`kernel.caller()`, not a caller-supplied address. It does not authenticate a
browser origin or the calling circuit. See [GRANTS-CALLER.md](GRANTS-CALLER.md).

**Security review boundary.** The account's Compact circuits depend on
witness, signing, inbox, recovery, and deployment code. The wallet supplies `held_coin`
for shielded withdrawals. Grant authentication adds private signature and policy openings for
each grantee arm, plus a constrained cofactor chain for Jubjub points. [Account witnesses](src/wallet/witnesses.ts). The encrypted inbox and
recovery wrapping are client-side cryptography, not inspected by the contract.
Shielded-spend signatures bind the exact qualified `held_coin`, including `mt_index`;
trying a different coin-position candidate therefore requires a new signature.
For unshielded recipients, `UserAddress` takes decoded address bytes, not the
signing public key. Use the conversion in
[`src/node/wallet.ts`](src/node/wallet.ts); substituting public-key bytes can
strand funds at an address the intended recipient does not control.

| Material | Location |
|---|---|
| Account wrapper, scope construction, discovery, coin capture | [`src/wallet/`](src/wallet/) |
| Device/grant signing and WebAuthn adapter | [`signer.ts`](src/wallet/signer.ts), [`signer-p256.ts`](src/wallet/signer-p256.ts), [`webauthn.ts`](src/wallet/webauthn.ts) |
| Inbox encryption and recovery | [`inbox.ts`](src/wallet/inbox.ts), [`recovery.ts`](src/wallet/recovery.ts), [`recovery-gate.ts`](src/wallet/recovery-gate.ts) |
| Independent Rust signer and recovery vectors | [`signer-rs/`](signer-rs/), [`buss-rs/`](buss-rs/) (BUSS profile over a pinned upstream `arc-pleiades` revision) |
| Tests and raw receipts | [`src/tests/`](src/tests/), [`evidence/`](evidence/) |
| Compiler/dependency and localnet pins | [`package.json`](package.json), [`package-lock.json`](package-lock.json), [`infra/`](infra/) |
| Test scaffolding, excluded from the deployed ACC | `control.compact`, `faucet.compact`, and `probe-*.compact` in [`contracts/`](contracts/) |

As of 2 November 2026, [EVM/EIP-712 #188](https://github.com/midnightntwrk/passport/pull/188)
and [Solana/Ed25519 #189](https://github.com/midnightntwrk/passport/pull/189)
are separate open PRs. They are not in this 52-circuit baseline. Neither are
the isolated BIP-340 and asset-policy experiments. Adding these arms requires validation of the combined revision and its
complete circuit roster.

## Account identity for dApps

Store a Passport account as **(network, ACC address)**. For example, when a
registry registers a name, it verifies who may register that name and records
the owner's ACC on the selected Midnight network. A resolver update reads the owner from that record. An
address or key supplied with the update cannot establish who owns the name.

Device keys and grantee keys are authorisation credentials. A grant ID selects
a delegation from the account. Keep credential changes on the same account
record throughout its lifetime.

For an action delegated by the account, read the owner ACC from authenticated
application state. An authentication request may
present a grant ID and supported key arm. The ACC checks that the signing
key derives that ID and has a live grant for the application's caller and
operation. An application that requires one particular delegate must also
compare the presented arm and ID with its own authenticated expected key or
grant binding. It must provide a way for the owner to update that binding
when the delegate rotates keys.

| Event | What the dApp should do |
|---|---|
| The owner replaces an enrolled device | In schema 10, rotating in place keeps its grants. Removing its ID invalidates grants it issued. Other issuers retain their grants. [Device-removal guidance](GRANT-AUTHENTICATION.md#removing-a-device) |
| The delegate rotates its grantee key | The owner issues a grant for the replacement key and retires the old grant. Verify the new grant under the recorded owner ACC. If the application pins a particular grant ID, change that pin through its authenticated update procedure. |
| Account recovery finalises | Keep the account and its resources. Recovery advances the device epoch and invalidates earlier grants. Require a fresh issuance and a fresh signature. Reusing the same key, scheme, envelope where applicable, origin, and slot on this account can reproduce the grant ID. Check the current record and its new `issued_at`. |

The MIP-0033 action-authentication API lets a registry verify
a delegate's signature for a specific update through the recorded owner ACC.
For a generic resolver operation, a correctly scoped grant can approve updates
to every name owned by that ACC in the registry. A dApp that offers delegation
for one name needs a name-specific operation or an authenticated per-name policy.
[Reference implementation and resolver example](GRANT-AUTHENTICATION.md) · [Local amendment](../docs/mps-mip/mips/mip-0033-grant-key-authentication-amendment.md)

## Standards and grant submission

See the [schema 10 compatibility assessment](../docs/deposit-freshness-mip.md)
before preparing any amendments. It supersedes the historical submission
guidance below. Merging a reference implementation for review leaves
the accepted standards unchanged. A conforming schema 10 release or
migration still depends on acceptance of the required successor MIPs.

| Standard | Relationship to this implementation |
|---|---|
| [MIP-0012 — Contract Custody](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0012-native-asset-custody.md) | Native unshielded/shielded custody, encrypted inbox, discovery and payment modes. |
| [MIP-0013 — Account Authorisation](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0013-account-authorisation.md) | JubJub device authorisation, rolling entries, lifecycle and revocation. See the unresolved device-identity issue below. |
| [MIP-0022 — Account Recovery](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0022-account-recovery.md) | Recovery publication, submission, veto/cancel and finalisation. Atomic entry retirement is implemented. |
| [MIP-0030 — ECDSA Authorisation](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0030-ecdsa-account-authorisation.md) | ECDSA and WebAuthn signing under a bounded implementation profile. |
| [MIP-0033 — Scoped Grants](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0033-scoped-grants.md) | Bounded grants, connection ceremony and combined conformance with MIP-0013. The draft issuer and reissue rules require review. |

**Historical submission notes from November 2026.** The grants Draft completed Passport review in
[PR #195](https://github.com/midnightntwrk/passport/pull/195), merged on
23 October 2026.
It is ready for canonical **Draft submission**: copy it as
`mips/mip-xxxx.md`, retaining `MIP: xxxx` and `Status: Draft`. Its 26 formerly
local evidence links (19 distinct targets) now use full Passport URLs pinned
to `eb7c51f6aabdf40376085d477f15eb3575eee6ef`; existing historical pins are
preserved. Each target path and section anchor was checked against Git.
No scoped-grants MIP or submission PR was found in the canonical repository
on 2 November 2026. The
[MIP-0001 process](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0001-mip-process.md#draft-phase-clarifications)
permits incomplete Drafts; the formal Draft-to-Proposed acceptance request
is a later step. Cryptographic review, MIP-0021 domain compatibility,
conformance and ceremony work remain explicit in Path to Active. Initial
publication does not close them. Editor numbering and the MPS-0018 linkage
belong to upstream submission/numbering, not a locally invented number.

The [draft register](../docs/mps-mip/README.md) tracks canonical links.
Implementation and evidence are distinct from publication, independent review,
and Path to Active acceptance. The wallet checks for schema 10 before
collecting a grant signature or submitting a pre-signed issuance. Every
grant scope includes `caller_commit`, even for unrestricted grants.

## Validation and provenance

Read [GRANTS-COMPLETION.md](GRANTS-COMPLETION.md) first for the **23 October
2026** validation. Its base is `3fa1b32585032305f3dbef15476dd5fe7fca8a4b`.
The three Compact source files in that run match the historical baseline
above. The current `account.compact` additionally includes the
[dormant-bootstrap correction](DORMANT-RECOVERY.md); that correction is not
covered by the 23 October proof/node evidence.
The saved account source SHA-256 is
`ef1e3d6eb873e91e205c12e07f33cda744d228470dd43a4794cb3784447fd6ae`.

That run freshly generated 52 textual ZKIR files with `--skip-zk`, compared
them byte for byte with existing artefacts, and used matching cached binary
ZKIR and proving/verifier keys with integrity checks enabled. **It was not
a clean regeneration of all keys.** Generated code and keys are ignored by
Git. All 25 committed input-hash references in the three 23 October records
match the baseline revision above. The other 45 references concern generated
artefacts absent from a clean checkout; checking those hashes requires the
corresponding build outputs.

| Evidence | What passed | Limit of the claim |
|---|---|---|
| [23 October build/offline record](GRANTS-COMPLETION.md#reproduction-and-provenance) | TypeScript build, unit, toolchain, grants (127 checks), capability, caller, P-256, recovery simulator and independent Rust cross-implementation checks; ten-wave plans for all three initial arms | Simulator/client checks and saved run results; not an independent audit. |
| [P-256 grants](evidence/grants-completion-20261023/p256-grants-conformance.json) | Full 52-circuit account; eleven successful funding/lifecycle transactions including three unshielded grant spends; balance 100 → 85; sixteen negative controls | OpenSSL software authenticator. Negatives abort during building against indexed state, with no proving/submission and unchanged serialised state. Successful shielded or forwarded P-256 grant calls are not covered. |
| [P-256 refusal fixture](evidence/grants-completion-20261023/p256-grant-refusals.json) | Identity-key and fixed-profile authenticator-extension refusals; valid assertion reaches the unfunded custody guard | Restricted three-operation diagnostic deployment, not a full account. Refusals are native argument/profile/build checks. |
| [Ledger Flex grant experiment](../experiments/ledger-flex-account/README.md) | Two fresh hardware assertions; one accepted five-unit withdrawal on a full 52-circuit account; scope, replay and revoked-grant controls; balance 100 → 95 | Both live assertions used the 134-byte layout; the 243-byte hardware capture passed native offline verification. Negative controls execute locally without proving/submission. No live hardware device-key claim. |
| [Recovery and grant lifecycle](evidence/grants-completion-20261023/rec-1-9-recovery-conformance.json) | Full account; reconstruction/wrap opening, veto, cancel/resubmit, two recoveries; exactly the authorised successor retained each epoch; old grants stay unusable, reissued JubJub/k256 grants spend | Post-reset-fix proof/node evidence. Negative cases compare specified state fields, not a full state/UTXO snapshot. The explicit future-epoch, differing-counter, pending-device and all-scheme retirement matrix remains broader. |
| [Caller-bound grants](GRANTS-CALLER.md) | Recorded forwarding and fabricated-caller proof admission checks for the earlier JubJub/k256 tranche | Earlier source/roster; not successful P-256 forwarding on the final combined account. |
| [ECC adversarial tests](evidence/ecc-validation/README.md) and [review](../research/passport-ecc-validation.md) | 197 runtime cases (accepted and rejected expectations), native preprocessing/mutations, nine MockProver checks and two verifying local full proofs | The runtime record hashes account source `c6888fe` (before the reset); the P-256/WebAuthn and recorded client sources match the pinned baseline above. Client input checks have since changed as described below. The native runner later gained archive prevalidation. Local proofs use test parameters. Not a fresh full-account run or a complete malicious-witness or ECDSA proof audit. |

The 23 October recovery evidence supersedes the older statement that #183
had only compilation/simulator validation. Earlier receipts retain their
original compiler, circuit roster and stack attribution; do not combine
all passing counts into a claim that every current circuit was proved.

### Client input checks

TypeScript JubJub and secp256k1 device and grantee signers require a `bigint`
secret strictly between zero and the curve order. Rust secret imports reject
empty, malformed, zero, and out-of-range values; JubJub key generation and
signing retry a zero random sample. The JubJub signature response parser
still permits zero.
Hexadecimal byte decoding rejects malformed characters. `hexToBytes32` rejects
values longer than 32 bytes; shorter values retain the documented right-zero
padding. Inbox sealing
requires exactly 32-byte X25519 keys and coin identifiers, and an unsigned
128-bit coin value, preventing silent truncation or wrapping. Invalid inbox
records still return `null` when opened. Node/OpenSSL rejects the tested
low-order X25519 peers; an independent inbox guard rejects an all-zero shared
secret if the backend returns one. This is an agreement-result check, not a
ban on all-zero raw X25519 private-key bytes, which undergo scalar clamping.

`npm run test:input-validation` covers rejection cases, valid boundary
signatures, and inbox round trips;
`cargo test --locked --manifest-path signer-rs/Cargo.toml` covers Rust imports
and zero-sample retry. These checks change the reference clients, not the
Compact circuits or schema. Historical
ECC receipts retain their original observations; they are not rerun results
for these input checks.
`node --import tsx src/tests/ecc-import-boundaries.ts` writes its receipt to a
fresh temporary directory by default and prints the path. Set `EVIDENCE_DIR`
to choose a destination explicitly; historical receipts are not the default.

### Recovering a lost device ID

Use the original credential and signing profile. `findDeviceIds` needs no ID
or signature. It checks every live ID below `next_device_id` in one ledger
snapshot, skipping removed IDs and pending replacements.

```ts
const page = await account.findDeviceIds(phoneKey, { fromCounter: 0n, maxCounters: 256 })
for (const { deviceId, highestCounter, hasIssuedGrants } of page.matches) {
  showEnrolment(page.epoch, deviceId, highestCounter, hasIssuedGrants)
}
```

Each result gives the highest matching private counter in this page.
`hasIssuedGrants` means the ledger still links a spending or sign-in grant
to this issuer. Individual revocation retains the link. Reissue may change
it, and revoke-all and recovery erase it. A missing link cannot prove the
device never issued a grant or tell you which grants its key holds.

The wallet caches a checked counter hint for every match and never selects
an ID. Show all matches to the user before calling `deviceAtId(phoneKey, chosenId)`.
Use a different trusted owner to remove an unwanted copy by ID.

The range `fromCounter` through `toCounter` is inclusive. Pages default to
256 counters and accept 1 to 4096. Large rosters shorten the range to keep
each page within 65,536 entry comparisons. Continue with `fromCounter` set
to `page.nextCounter` until the desired range is covered. At the end of
Uint64, `nextCounter` is `null`. Restart if the epoch changes. A bounded
search can miss a copy at a higher counter, even if it finds another copy.

### Device reconnection and counter discovery

The high-level client's counter hints are scoped to the account, device epoch,
enrolment ID, authorisation arm, public key, and signing profile. Both
P-256 policy fields are part of that profile. Every hint is checked against
current ledger membership before use. Successful calls advance the matching
hint; recovery observed locally or through the ledger invalidates old epochs.

`resolveUseCounter(device)` accepts a bound device and returns a
`Promise<bigint>`. Each call performs
at most 4096 membership probes. If no entry is found, it throws
`DeviceCounterSearchExhaustedError`, whose `result.cursor` resumes the search.
An exhausted page means that this search did not find the entry. It does not
establish that the device is unregistered or that its authority is lost.

For explicit progress and caller-controlled continuation:

```ts
const page = await account.discoverUseCounter(device, {
  maxProbes: 512,
  // Supply either a previously saved cursor or a saved hint, when available.
  cursor: savedCursor,
});
if (page.status === 'found') {
  await saveCounterHint(JSON.stringify(page.hint));
  // The high-level account instance now has a checked hint for this device.
} else {
  showSearchProgress(page.fromCounter, page.toCounter, page.probes);
  if (page.cursor !== null) {
    await saveSearchCursor(JSON.stringify(page.cursor));
    // Let the caller decide whether to request the next bounded page.
  } else {
    // No further range remains in this scan. Stop or deliberately restart.
    showSearchEnded();
  }
}
```

Cursors and hints are JSON-safe, caller-owned data. Discard any older hint
or cursor with no enrolment ID and start a fresh search. Restore a position hint with
`resolveUseCounter(device, { hint })`; export the latest advanced position with
`deviceCounterHint(device)` after a successful operation. A hint contains no
private key, but it identifies a credential and its activity, so keep it in
wallet-local storage. Persisted hints are optional optimisation data: discovery
also works without them. Wrong-account or wrong-profile inputs are rejected;
old-epoch hints are ignored, and old-epoch cursors require a fresh search.

A stale hint first checks counter zero, then uses at most half the remaining
probe budget for forward resynchronisation, and uses the rest for lower
counters. Every membership check counts towards `maxProbes`, including hint
checks. Explicit continuation cursors resume the contiguous scan without
repeating that hint phase. The cursor stops at the Uint64 boundary; `null`
means there is no further range in that scan. Queries use a fresh ledger
snapshot per page. Peer operations can continue between pages. Membership can
also move behind the cursor, for example after same-epoch re-enrolment; restart
from zero in that case. No multi-page search proves permanent absence.

`removeDeviceById(owner, id)` only needs the owner's counter.
`removeDevice(owner, target, { cursor })` also checks the target's current
credential and supports continuation for that target. Bind each signer to
its ID before single-ID discovery. A cursor belongs to one credential, ID and epoch.
`registerDevice(device)` records the full profile where the epoch is known.
The legacy `registerDevice(publicKey)` form remains supported by invalidating
only matching public-key hints, allowing a fresh counter-zero lookup without
guessing the signing profile.

`npm run test:device-reconnection` covers page boundaries, serialised state,
profile isolation, stale hints, recovery, and removal. It uses generated entry
derivations, a snapshot membership fixture, and real generated-runtime account
calls. It does not establish fresh proof or node admission.

### Grant preflight and explicit expiry

`readOnlyScope` and `spendScope` now require an explicit `expiresAt` Uint64
`bigint`, measured in whole UNIX seconds. Use `expiresAt: 0n` deliberately for
never-expiring grants. Omission, numbers, negative values, and overflow are
rejected; the helpers no longer silently choose unlimited lifetime. Existing
callers must add their intended expiry decision.

`issueGrant` and `withdrawUnshieldedWithGrant` accept an optional final
`GrantPreflightOptions` argument, exported from `src/wallet/account.ts`.
The two shielded spending methods accept `ShieldedGrantOptions`, which also
supports an explicit `coinId`; non-expiring grants may supply selection alone.
Finite grants require the complete timing configuration. It supplies:

- `readNodeHeadTimeSeconds`: an asynchronous callback that freshly reads the
  supported node's current head timestamp and returns whole UNIX seconds as
  a `bigint`. Do not return an indexer's latest-block timestamp or reuse a
  previously cached timestamp. The current `PublicDataProvider.queryBlock`
  exposes hash and height only, so the caller must supply its node adapter.
- `admissionMarginSeconds`: the supported network's block interval plus
  admission tolerance, as a non-negative Uint64 `bigint`.
- `proveAndBalanceSeconds`: the measured proving and balancing budget for
  this operation, hardware, and stack, in the same representation.
- `nowSeconds`: an optional wall-clock callback, normally omitted. The default
  samples the host clock after awaiting the fresh head read. Tests inject it.

The following wrapper makes the application's node reader and measured timing
inputs explicit, without prescribing an unverified RPC decoder or historical
network constants:

```ts
import type { CustodyAccount, GrantPreflightOptions } from './wallet/account.js';
import type { AnyGrantee, GrantOpening } from './wallet/signer.js';

async function spendGrant(
  account: CustodyAccount,
  grantee: AnyGrantee,
  opening: GrantOpening,
  color: Uint8Array,
  amount: bigint,
  recipient: Uint8Array,
  readNodeHeadTimeSeconds: () => Promise<bigint>,
  admissionMarginSeconds: bigint,
  proveAndBalanceSeconds: bigint,
) {
  const timing: GrantPreflightOptions = {
    readNodeHeadTimeSeconds, admissionMarginSeconds, proveAndBalanceSeconds,
  };
  return account.withdrawUnshieldedWithGrant(
    grantee, opening, color, amount, recipient, timing,
  );
}
```

The high-level wallet refuses zero shielded grant amounts and self-addressed
shielded contract payments before requesting a signature. Issuance also
refuses a contract pin to the account itself when the scope allows shielded
contract payments.

For a shielded twin, pass timing after the optional `encPk` argument, using
`undefined` to select the encryption key from the checked ledger snapshot.
For issuance, pass timing after `scopeSalt`. Missing node data or timing
configuration refuses finite-expiry operations before a signer is invoked.
There is no guessed timing default. Explicit zero skips both wall-clock and
head-time reads while retaining all grant-liveness checks.

Before requesting a grantee signature, the client reads the grant record,
current device epoch, grant generation, and encryption key from one ledger
snapshot. Missing, revoked, stale-epoch, and stale-generation records are
refused. Coin selection is awaited before the snapshot and timing check.
Finite expiry must exceed both clocks and
`max(wall clock, node head) + admission margin + prove/balance budget`.
Equality is refused. The check uses `bigint` throughout without Uint64 wrapping.

After signing, the client checks current liveness, expiry, grant incarnation,
and grant nonce again. Shielded calls also check the encryption key. A slow
WebAuthn prompt or intervening state change can therefore cause a refusal
before dispatch. It does not silently ask for another signature. These checks
reduce avoidable prompts and known-unusable submissions; they cannot guarantee
admission while ledger state and network conditions continue changing.

High-level issuance and the three legacy grant spending operations make one submission
attempt. The unshielded contract payment also supports the bounded DUST retry described
above. After a refusal, a caller may invoke the high-level method again. It will read
current state and head time, reassess the horizon, and sign only if still usable. The
raw `grantContext`, `issueGrantWithAuth`, and `withdraw*WithGrantAuth` surfaces
remain available for explicit caller-controlled authorisations and negative
conformance tests. The raw submission methods retry recognised DUST errors.
Callers using those methods must perform their own preflight checks.

`npm run test:grant-preflight` checks all three spending twins and signing arms,
clock skew, timing boundaries, serialisation types, no-sign refusals, slow
signing, state changes, and single-attempt dispatch. A generated-runtime
journey issues a finite grant, spends through it, and rejects use after
revocation. Fixture migrations retain deliberate circuit and admission
negative controls through raw authorisations. This is client and generated-
runtime evidence, with no new proof, real-browser, or node admission run.

### Shielded withdrawal rules

For Jubjub, K256 and P-256, every owner and grant withdrawal to a user or
contract must satisfy `held_coin(color).color == color` in the circuit.
Signing the selected coin and the requested colour binds both values.
The equality check ensures the signer approves the asset that moves.

Shielded grants also require the following before settlement.

- `amount > 0`, so a grantee cannot consume a coin without using any allowance.
- `coin.value <= max_coin_value` and `enc_pk == enc_key`, even on an exact spend.
- For a contract destination, `recipient != kernel.self()` under both a wildcard
  and a matching pin. The inbox records only change, so a payment to the
  account itself would leave the sent coin undiscoverable via the inbox.

[MIP-0033 §6.2 step 5](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/4aa830bf8105d6f0cfbaf70a95be265a55438989/mips/mip-0033-scoped-grants.md#L755-L768)
specifies the coin bound and current encryption key. The positive amount
and non-self contract destination are additional Passport profile rules
for shielded grants. Clients following the accepted MIP alone can therefore
submit requests that Passport refuses.

A successful grant spend advances the grant nonce once and commits to
`spent_prev + amount`. An exact spend leaves the inbox unchanged. A partial
spend appends the signed `change_entry` once. The circuit cannot tell whether
that ciphertext describes the actual change.

Run `npm run test:grants-offline` after compilation. [Reference CI](scripts/ci-reference.mjs)
executes all six shielded grant circuits locally. The simulator commits
returned state only on success. Snapshots around each refusal detect in-place
mutations of sender state. They cannot establish node rollback, proof
admission or a receiving contract's claim.

In the schema 9 #360 release, the [twelve withdrawal verifiers](evidence/shielded-withdrawals/README.md#reconnecting-to-a-pre-change-account)
changed while the signing bytes, ledger layout and `spec_version = 9`
stayed the same. The subsequent [schema 10 freshness change](DEPOSIT-FRESHNESS.md)
changes all 73 account verifiers and the ledger layout. Existing accounts
still enforce their installed rules.
**Keep the pre-change bundle and select it by the required bundle ID.**
If the [maintenance authority](#the-maintenance-authority-sits-above-the-seam-so-the-last-wave-retires-it)
has retired, [withdraw with the matching old client and keys](#withdrawing-from-an-earlier-account)
before funding a fresh deployment with the new rules. Keep the old bundle
until all receipts and any change are reconciled.

### Multiple shielded coins per asset

The private coin store now retains separate same-colour holdings and binds
shielded spends to an exact selected coin. See [the multi-coin guide](MULTI-COIN.md)
for selection, legacy-store migration, spent markers, raw-authorisation
arguments, validation, and the remaining change-capture/recovery boundaries.

### Durable change capture and recovery backfill

Opt-in durable mode saves the exact input, change, and final transaction
identifiers before submission. After restart, it distinguishes complete success,
partial execution, rejection, and unknown outcomes, qualifies the actual change
commitment, and resumes owner inbox backfill without resending an uncertain
spend. Grant entries already appended by the circuit are adopted without a
duplicate append; their recorded and decryptable assurances remain distinct.

See [the durable change guide](DURABLE-CHANGE.md) for encrypted storage, stable
reconnection, explicit endpoint configuration, interruption handling, and the
single-writer concurrency profile. Durable mode disables automatic spend
submission retries, including on raw-authorisation methods. Direct-payment SDK
composition remains separate work.

### Chain-verified holdings reconstruction

The read-only recovery API classifies inbox, local, and journal descriptions as
live, spent, or unknown at an indexed, finalised block. It qualifies actual
commitments, checks applied nullifiers, deduplicates identities, and reports
coverage and verified subtotals. It requires viewing capability but no device
signature or trial spend. Optional account application preserves siblings and
spent markers. See [the chain recovery guide](CHAIN-RECOVERY.md) for bounded
continuation, provider trust, and remaining gaps. Uncertain journal operations
remain quarantined.

### Current viewing capability and guardian backup

The [viewing recovery client](VIEWING-RECOVERY.md) verifies recovered material
against the current encryption public key, persists it in an explicit encrypted
vault, and rechecks the chain before acknowledging success. It exposes local-key
currency, guardian-wrap freshness, and pending authority recovery separately.
Rotation leaves a stale-backup warning until a fresh full-roster session is
verified. The supported indexed guardian input does not implement transport or
browser ceremony UX, and a finalisation transaction alone does not establish
whole-wallet recovery.

## Known issues and remaining validation

1. **Revocation covers one enrolment.** Schema 10 removes the ID and
   disables grants issued by that ID. The same key can remain enrolled
   under another ID, and a removed device can have enrolled other keys.
   `removeUnknownDevices` removes the IDs an owner does not list. See
   [device IDs](#device-ids) and the historical schema-6 behaviour in
   erratum 8.
2. **Key validity at enrolment differs from validity at use.** Opaque device
   entries/grant IDs can commit unusable keys. The constructor can store an
   unusable birth hash that cannot open the gate. Weak signer-key guards,
   runtime decoding, and native proof constraints are different layers;
   the [ECC review](../research/passport-ecc-validation.md) maps them.
   JubJub's `[8]pk != O` rejects small-order keys but does not itself prove
   prime-order subgroup membership. K256 checks extracted coordinates,
   not `pk != default<Secp256k1Point>`; the pinned runtime also validates
   foreign points. Accepted runtime inputs are not proof-acceptance evidence.
3. **Encryption/recovery consistency needs review.** Authorised setup or
   rotation can install unusable X25519 bytes; a recovery wrap may contain
   a different secret or become stale after rotation. Invalid setup can
   impair availability or recovery without bypassing authorisation. The
   client input checks above do not validate installed encryption keys or
   prove recovery-wrap consistency. Broader signer-randomness and
   cryptographic review remain open.
4. **Recovery coverage is not exhaustive.** The reset is implemented and
   exercised on-node. Explicit adversarial retirement combinations,
   guardian transport/interoperability, multi-session review, and the
   viewing-wrap lifecycle remain review/validation work. The
   [dormant-bootstrap correction](DORMANT-RECOVERY.md) consumes the initial
   commitment during finalisation; its validation and deployment requirements
   are separate from the earlier reset evidence. Previously finalised dormant
   accounts need state inspection and an explicit repair or migration plan.
5. **Grant and browser conformance remain partial.** Full authoriser/dApp
   ceremony, browser attack matrix, read-capability handover/re-sealing,
   non-browser carriage, independent implementation/review, the wider
   rejection matrix, and the real legacy-account installation control
   remain in the Draft's Path to Active. A profile-specific P-256 run
   does not close these items.
6. **Deployment authority is a custody boundary.** Pin the roster and
   maintenance policy with the reviewed revision. A live authority can change
   verification logic; retirement prevents later repairs or arm additions
   through maintenance. See the deployment section below.

A reproducible review baseline needs the commit and included arms,
known-issue dispositions, compiler/dependency pins, clean build/key-generation
results, and scoped regression receipts.

## Pinned toolchain and deployment

The reference build uses Compact **0.37.0** (language **0.29.0**),
bundled ZKIR **3.2.0** (IR **3.1**) and compact-runtime **0.22.0**.
The lockfile pins Compact JS **6.1.0**, Midnight JS **6.0.0**,
ledger-v9 **1.0.2** and wallet-sdk-facade **5.0.1**. Supply the network
ID and transaction TTL through the providers' `config`. Use the private
state provider's `forContract(address)` view for account state. The SDK
transports serialized states and transactions with an explicit ledger era.

[Localnet configuration](infra/docker-compose.yml) pins node
**2.1.300**, indexer **4.4.200**, and proof server
**9.0.2**. Start with fresh volumes when switching from the release
candidate stack. Midnight JS 6 uses the indexer's `stateAt` field to
date contract state reads. [TOOLCHAIN-0.35.md](TOOLCHAIN-0.35.md) records a historical run
with earlier images and a different circuit roster.

### Wave deployment and maintenance authority

The [planner](src/wallet/wave-deploy.ts) reads actual verifier-key sizes.
Its default `VERIFIER_BYTE_BUDGET` is **15,000 bytes** per deploy or maintenance
wave. With the 73 schema 10 verifier keys generated by Compact 0.37.0
(runtime 0.22.0, ZKIR 3.2.0), the planner produces **14 waves** for each
initial arm. Recompute the plan with `npm run test:toolchain-offline`
after changing the keys or roster. Activation follows key installation.
The budget covers only verifier bytes. Actual transaction sizes and node
limits must be checked separately.

The wallet checks nested SDK causes for named DUST errors and RPC 1010
refusals with these [Ledger 9 codes on node 2.1.300](https://github.com/midnightntwrk/midnight-node/blob/runtime-2.1.300/ledger/src/ledger_9/types.rs#L432-L489).

| Code | Ledger error | Retry decision |
| --- | --- | --- |
| 117 | `MalformedError::NotNormalized` | Retry because an empty DUST action set can cause this refusal. |
| 171 | `MalformedError::OutOfDustValidityWindow` | Retry with newly balanced DUST actions. Persistent clock skew can still cause refusal. |
| 196 | `InvalidError::DustDoubleSpend` | Retry after the fee wallet catches up with the spent DUST coin. |
| 238 | `MalformedZswapErrorCode::NotNormalized` | Stop. Rebalancing fees cannot repair a malformed Zswap offer. |

The wallet waits ten seconds between attempts and retries at most three
times. A lost acknowledgement alone does not trigger another submission.
For an unshielded contract payment, an unreadable submission response
leaves the outcome unknown. Check the transaction IDs carried by
`ContractPaymentOutcomeUnknown` before paying again.

### The maintenance authority sits above the seam, so the last wave retires it

By default the last maintenance update retires the authority by setting an
empty committee with threshold one. With `retireAuthority: false`, its
holder can replace an existing operation's verifier using a
**`VerifierKeyRemove` plus `VerifierKeyInsert` in one update**. A bare insert
over an existing key is refused. The live/retired controls in
[`auth-coinless`](src/tests/auth-coinless.ts) demonstrate this distinction;
a live authority must therefore be included in the custody threat model.
Before replacing the k256 verifiers of an account from an earlier revision,
see [k256 devices under envelope 1](#withdrawing-from-an-earlier-account).
A retired account needs migration to adopt changed verifier logic or new
arms. Ledger-schema changes require a fresh deployment regardless.

The planner builds maintenance updates through the ledger API. On these
pins the SDK maintenance helper hardcodes an incompatible operation/key
version, and its bare-insert replacement path does not perform the required
remove-plus-insert. See the source and historical controls rather than
substituting that helper during reproduction.

### Historical deployment and funding observations

- The original 18-key deployment exceeded the measured ledger-9 block
  budgets (53,076 bytes written versus 50,000; 2.011 s versus 2.000 s).
  The later 30-circuit v2 roster deployed in three waves on its older stack.
  [GRANTS-E2.md](GRANTS-E2.md) and [wave-ceiling.json](evidence/wave-ceiling.json)
  preserve the measurements. Their 25,000-byte planner budget and measured
  maintenance-key boundary do not describe the current ten-wave plan.
- [dismiss-cost.json](evidence/dismiss-cost.json) prices a small NIGHT-funded
  deposit at 16.504 ms against a 16.266 ms dismissal budget. The recorded
  limitation concerns the funding leg with NIGHT change, not all unshielded
  calls. Non-native unshielded grants were subsequently included on-node.
  NIGHT-funded suites have no replacement full-run evidence here; reproduce
  the funding probe on the selected stack before claiming that gap closed.
- The client handles observed Dust-state lag with bounded submission retries.
  Stale localnet state and TTL expiry can still fail a run; capture the actual
  failure instead of counting it as a contract rejection. Localnet setup and
  provider behaviour are in [`src/node/`](src/node/).

## Running

The [reference CI guide](REFERENCE-CI.md) defines the pinned pull-request
regression lane, bounded proof/localnet lane, retained evidence, and separate
branch-protection acceptance. It also documents how to reproduce each tier.

Run from `contract/`, using Node.js **>=22.12**, the pinned Compact compiler,
Rust for the cross-implementation checks, and Docker for node-backed suites.
Generated code and keys under `contracts/managed/` are not committed.
`npm run compile` builds the account, control, faucet, block-time, P-256 and
grant probes. Compact 0.37 selects ZKIR v3 by default.
`--skip-zk` alone is not a keyed build and is insufficient for proving.

```sh
compact update 0.37.0
npm ci
npm run compile
npm run build
cargo build --locked --manifest-path signer-rs/Cargo.toml
cargo test --locked --manifest-path signer-rs/Cargo.toml

npm run test:unit
npm run test:input-validation
npm run test:device-reconnection
npm run test:grant-preflight
npm run test:k256-device-envelope
npm run test:deposit-concurrency
npm run test:deposit-gas
npm run test:rebuild-wallet
npm run test:toolchain-offline
npm run test:grants-offline
npm run test:grants-capability-offline
npm run test:grants-caller-offline
npm run test:p256-offline
npm run test:ledger-flex-offline
npm run test:recovery-offline
npm run test:recovery-sim
npm run test:crossimpl-offline
```

For ECC checks, use the separate
[reproduction instructions](evidence/ecc-validation/README.md), including
the pinned native backend and test-parameter limitations. The standalone
Rust BUSS vectors are documented in [`buss-rs/README.md`](buss-rs/README.md).
A recorded P-256 full-account proof exhausted an approximately 8 GiB Docker
VM; the successful [measurement run](P256-MEASUREMENTS.md) used 24 GiB.
That is an observation, not an exact minimum-memory requirement.

To start the development localnet (omit the macOS override on Linux):

```sh
printf 'APP__INFRA__SECRET=%s\n' "$(openssl rand -hex 32)" > infra/.env
docker compose -f infra/docker-compose.yml -f infra/docker-compose.macos.yml up -d

# Public development funding seeds, for this localnet only.
export WALLET_SEED=0000000000000000000000000000000000000000000000000000000000000001
export WALLET_SEED_SECONDARY=0000000000000000000000000000000000000000000000000000000000000002
# Use a fresh output directory so historical receipts are preserved.
export EVIDENCE_DIR=/tmp/passport-acc-review-evidence

npm run test:p256-grants
npm run test:p256-grant-refusals
npm run test:recovery
```

For `npm run test:device-recovery-localnet`, follow the
[separate setup and verification steps](evidence/device-recovery/README.md#reproducing-the-run).
Proof server 9.0.2 is required for the reference configuration. The older
9.0.0-rc.8 image failed on viewing-key rotation and recovery submission
with Compact 0.37.0 artefacts.

Wait for node/indexer readiness before testing. Run node suites sequentially:
they share funding-wallet state and proving resources. If changing Compose
project names, set the container overrides used by the suites, such as
`MIDNIGHT_PROOF_CONTAINER`. The evidence writer records configured stack
tags, with defaults matching Compose; set `MIDNIGHT_NODE_TAG`,
`MIDNIGHT_INDEXER_TAG`, and `MIDNIGHT_PROOF_TAG` when using different images,
and capture actual service identities as part of the run.

## Conformance map

This maps executable suites to review areas, not a blanket PASS certificate.
The dated evidence above determines which source, stack, arm and proof layer
was actually exercised. In older reports, “both arms” means JubJub and k256.

| Commands (`npm run …`) | Review area and evidence |
|---|---|
| `test:unit`, `test:crossimpl-offline` | Client encodings, challenges and independent Rust signer agreement; AUTH-9/10 binding checks. |
| `test:input-validation` | Client secret-scalar, hexadecimal, X25519 key-length, and inbox coin-encoding boundaries; backend and all-zero agreement refusals, valid signatures, and inbox round trips. |
| `test:device-reconnection` | Bounded resumable counter discovery, signing-profile isolation, persisted hints, and generated-runtime authorisation after reconnect, removal, and recovery. |
| `test:grant-preflight` | Pre-sign liveness and expiry checks, explicit timing policy, post-sign state checks, and single-attempt high-level grant submission. |
| `test:k256-device-envelope` | Envelope and connector-signature refusals on every k256 device circuit, activation, rotation, dead entries, and spend grants, with envelope-0 controls and compiled-circuit checks. |
| `test:auth-coinless` | JubJub/k256 authorisation, cross-arm enrolment, self-removal and maintenance controls; [0.35 receipts](evidence/compact-0.35/auth-coinless-arms-auth-coinless.json). |
| `test:auth`, `test:auth-lifecycle`, `test:auth-replay`, `test:auth-crossimpl` | Funded MIP-0013 suites; historical NIGHT-funding limitation applies. |
| `test:custody-shielded`, `test:custody-discovery`, `test:custody-payments`, `test:leak-audit` | MIP-0012 Testing 1–5, 7–8; historical receipts in `evidence/cust-*.json`. |
| `test:custody-unshielded` | MIP-0012 Testing 6; distinguish its NIGHT funding from non-native grant tests. |
| `test:grants-offline`, `test:grants-conformance`, `test:grants-unshielded` | [E1](GRANTS-E1.md), [E2](GRANTS-E2.md), [E3](GRANTS-E3.md), and `evidence/grants-e4-*.json`; later additions are in [GRANTS-COMPLETION.md](GRANTS-COMPLETION.md). `GRANTS_E2_GROUPS` and `GRANTS_E4_GROUPS` truncate their own scenario sequences; they do not select recovery scenarios. |
| `test:grants-capability-offline`, `test:grants-caller-offline`, `test:grants-caller` | Schema 10 grant issuance, rejection of archived accounts and immediate caller checks. |
| `test:p256-offline`, `test:p256`, `test:p256-browser`, `verify:p256-browser` | Fixed WebAuthn profile, proving samples, interactive real-browser experiment and recorded-assertion verification; [profile and evidence](WEBAUTHN.md). |
| `test:ledger-flex-offline`, `test:ledger-flex-grant` | Captured Ledger signature checks and an interactive localnet grant spend/revocation experiment; [setup and evidence boundaries](WEBAUTHN.md#ledger-flex-grant-experiment). |
| `test:p256-grants`, `test:p256-grant-refusals` | Full-account spending and separate restricted refusal fixture from 23 October. |
| `test:recovery-offline`, `test:recovery-sim`, `test:recovery` | Client scheme/codec, simulator and localnet recovery layers respectively; latest node evidence includes two finalisations and grant invalidation/reissue. |
| `test:deposit-freshness`, `test:deposit-freshness-localnet` | [Prepared calls across deposits](DEPOSIT-FRESHNESS.md), including genuine conflicts and state-growth limits. |
| `test:deposit-concurrency` | Transcript replay of calls built before deposits and settling after them. Extends `test:deposit-freshness` with the recovery cancel on each arm before 5 chained deposits, one of them a new color. Adds recovery session publication, viewing-key rotation, and unshielded deposits of different colors in either order. |
| `test:deposit-gas` | [Gas campaigns](#gas-campaigns-offline) against a pending call under the gas the ledger builder declares. Offline, initial ledger parameters. |
| `test:deposit-gas-long` | Manual, outside CI. The `test:deposit-gas` tests, then each 4,000- and 8,000-deposit campaign in a process of its own. About half an hour. |
| `test:rebuild-wallet` | [`recoverCancel` rebuilding](#rebuilding-a-recovery-veto) after stubbed recorded failures on the JubJub, k256 and P-256 arms, each typed error, and rethrowing a refusal without a rebuild. Error shapes are hand-built from the installed SDK source. None was captured from a node. |
| `test:gas-retry-localnet` | Manual, outside every CI lane, not run for this change. Tries to force a gas failure of a pending recovery cancel with deposits, then records the attempt's status, fee and segment, or the node's refusal, and whether the wallet rebuilt it. PASS needs the offline prediction of the fallible segment, a `FailFallible` record of the held cancel with its segment `SegmentFail`, the device nonce unchanged at that block, a `SucceedEntirely` receipt for the transaction the wallet returned, the device nonce moved once and no recovery pending at that receipt's block, and both receipts at or below the node's finalised height. Otherwise the verdict is PARTIAL with a reason (`failed-not-fallible`, `segment-missing`, `segment-not-failed`, `unpredicted-failure`, `refused-not-rebuilt`, `landing-unconfirmed`, `landing-state`, `not-final`) or FAIL. A run may end without a gas failure. It requires `EVIDENCE_DIR` and exits before any network access when it is unset. |
| `test:device-recovery-localnet` | Check all schema 10 verifiers, retain recovery across device activity, veto and recover. Rotate the viewing key, reject a stale append and verify fresh Jubjub, k256 and software P-256 inbox entries at finality. Supply the compiler's bundled `zkir-v3` through `ZKIR_BIN` to capture its version. |
| `probe:revocation`, `probe:wave-ceiling`, `probe:block-time`, `probe:dismiss-cost` | Diagnostic probes; the revocation scenario fails if an ID planted by a removed device stays live. |

FROST committee signing is outside these account suites. General browser
connection, private-state service integration and independent cryptographic
review remain separate deliverables. Preserve the difference between a
client/build refusal, native preprocessing rejection, unsatisfied proof
constraints, and node rejection of a submitted transaction.

## Spec errata found while implementing

Implementation findings and their dispositions. Items 1–3 describe the
original specification corrections; follow their upstream links for canonical
text. Item 7 is corrected in this source; item 8 remains an open design defect.

1. **MIP-0013 §5.1 DST derivation.** The original “zero-padded or hashed
   to 32 bytes” wording left the construction ambiguous. The reference
   derives operation DSTs with `persistentHash<[Bytes<64>]>` over the tag
   padded to 64 bytes. The correction is recorded in
   [upstream #249](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/249).
   Compatibility with MIP-0021's naming convention remains explicit review
   work; this documentation does not change deployed challenge bytes.
2. **MIP-0013 §3 initial-device bootstrap.** An address-bound entry cannot
   be computed using the eventual contract address in the constructor.
   The constructor stores a salted boot commitment; the arm-specific
   `activate_initial_device_with_<arm>` checks its opening, inserts the
   address-bound entry, and burns the commitment. See
   [upstream #250](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/250)
   and the source's per-arm commitment recipes, which include additional
   envelope/policy fields where required. Schema 10 supports mode 0.
   The [temporary-key amendment](../docs/mps-mip/mips/mip-0013-temporary-jubjub-bootstrap-amendment.md)
   adds mode 1, whose constructor commitment does not depend on the final
   passkey. Its signature-based activation uses a separate ABI and tag family.
3. **MIP-0012 §6.3 direct-transfer return.** The contract-recipient spend
   returns `[ShieldedCoinInfo, Maybe<ShieldedCoinInfo>]`: the sent coin as
   well as change, so the composing client can construct the payee's claim
   in the same transaction. See
   [upstream #248](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/248).
4. **Challenge mismatch rejection.** A tampered JubJub call can fail the
   ground challenge's `as Field` range check before signature verification.
   Both that failure and a failed signature equation reject the call; an
   expected negative is not defined by one error string alone.
5. **Unmirrored transfers.** The historical unshielded probe observed
   unsolicited outputs to a contract refused with custom error 186 rather
   than admitted as unmirrored holdings. That is a ledger observation from
   the recorded stack, not a claim about every possible funding route or
   future ledger version. See [`custody-unshielded.ts`](src/tests/custody-unshielded.ts).
6. **Weak-key rejection and validation layers.** Bare signature equations
   can degenerate for identity keys. The reference adds key guards, and
   the pinned runtime/backend impose further point constraints. In the
   Compact-0.35 `auth-coinless` run, tampered and weak-key negative controls
   abort during local building; they are not invalid proofs submitted to
   the node. K256 identity/off-curve cases can be refused during coordinate
   extraction or runtime validation, rather than only by an explicit
   contract assertion. The [ECC evidence](evidence/ecc-validation/README.md)
   separates runtime, native preprocessing, constraint and local-proof
   checks. A JubJub cofactor guard is not by itself a full subgroup proof,
   and opaque-key enrolment can still store an unusable commitment.
7. **MIP-0013 AUTH-6 epoch revocation is defeatable by pre-planting.** AUTH-6
   revokes a device set by advancing `device_epoch`, so that every entry bound
   to the old epoch stops matching — revocation without enumerating the set.
   That reasoning only covers entries derived at *past* epochs. Where devices
   are enrolled as an already-derived entry (MIP-0013 §6, which the cross-arm
   case forces), nothing binds the epoch at enrolment, so any authorised
   device can enrol an entry derived at `device_epoch + 1`. It matches nothing
   until the bump and authorises immediately after it, which means a
   compromised device survives the very revocation intended to evict it. **Resolved normatively by [upstream #385](https://github.com/midnightntwrk/midnight-improvement-proposals/pull/385), merged 15 October
   2026:** MIP-0013 §8/AUTH-6 and MIP-0022 finalisation/REC-8 require atomic
   retirement, by clearing unchecked opaque entries or enforcing equivalent
   contract-assigned registration epochs. This includes pending-phase entries
   and prohibits reactivation after later epoch changes. The reference now calls
   `devices.resetToDefault()` during finalisation, before inserting the
   authorised successor. This also removes entries added while recovery was
   pending. The recovery simulator checks that the actual set contains only
   that successor, independently of `device_count`. Older deployments retain
   their installed verifier: adopting this correction requires a verifier
   update where maintenance remains available, or migration to a corrected
   deployment where it has been retired. [Passport #183](https://github.com/midnightntwrk/passport/pull/183)
   initially passed compilation with keygen skipped and simulation. The
   [23 October run](GRANTS-COMPLETION.md#recovery-and-grant-lifecycle-on-node)
   subsequently proved and exercised the corrected finalisation twice on a
   fresh full account, retaining exactly the authorised successor each time.
   This used matching cached keys after textual ZKIR comparison, not a new
   clean key-generation run. The explicit future-epoch, differing-counter,
   pending-device-enrolment and all-scheme retirement matrix remains broader
   than that run. Individual device removal remains separate (erratum 8).
8. **Historical behaviour through schema 6.** See [schema 10](#device-ids) for the current enrolment and issuer rules.

   **MIP-0013 §6 removal removes an entry, not a device, so revocation does
   not revoke.** The device set holds single-use entries and carries no
   per-device identity, so nothing constrains a device to exactly one live
   entry. An enrolled device can enrol a second entry for its *own* key: the
   seam consumes its current entry and inserts the successor, and the
   enrolment then inserts the planted one, leaving the device live at two
   counters with `device_count` inflated by one. A §6 removal takes a single
   set element, and resolving "which element is this device's" returns the
   first live counter found, so a revocation removes one of the two and the
   device keeps authorising on the other. Measured on-node
   (`src/tests/probe-revocation.ts`, jubjub arm): after the owner revoked it,
   the device signed a gated call that advanced `auth_nonce` and enrolled a
   further device of its own choosing.

   **This is not an artefact of entry-based enrolment.** The same bypass runs
   against the shape §6 describes, where the contract derives the entry
   in-circuit at the current epoch and use counter 0: once a device has acted,
   its counter-0 entry is vacant again, so enrolling its own key plants
   exactly that element. The probe exercises both shapes and both bypass, so
   deriving the entry in-circuit is not a fix for this.

   The contract cannot close the gap by inspection: it holds an opaque entry,
   or a key whose other entries it cannot search for, so "this key is already
   enrolled" is not decidable over the current ledger shape. Stating it as a
   client obligation, as the §6 note and S11 do, does not hold either, because
   the party such a rule binds is the adversary in this threat model. **§3
   needs a per-device identity that the contract maintains**: a stable
   arm-marked commitment to the address and key, kept in its own set, with the
   rolling entry derived in-circuit from that commitment, the current epoch,
   and the counter. Enrolment can then reject a key that is already live, and
   removal retires the device rather than one of its entries, while cross-arm
   enrolment survives because the commitment stays opaque to the contract.
   That is a ledger-schema change, so a redeploy rather than a maintenance
   update.

   Two further consequences follow from the same root. First, the ledger
   set is enumerable as opaque entries, but the client cannot reliably
   attribute all entries to a particular device/key. A planted entry can use
   an arbitrary counter beyond the client's first bounded discovery page.
   Resumable lookup can locate a specific live entry, but cannot establish
   that every parallel entry for that key has been discovered.
   An owner can remove a known entry other than the authorising entry;
   finding every entry for one compromised key remains the problem.
   Second, every plant increments `device_count`, a `Uint<8>`: the generated
   increment's range check aborts above 255. Repeated planting can make
   further enrolment fail until entries are removed or recovery resets the
   set. The range check was inspected in generated code; saturation was
   not driven to 255 on-node in the recorded probe.
