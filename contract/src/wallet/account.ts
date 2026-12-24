// CustodyAccount — the high-level client over a deployed account custody
// contract (MIP-0012 asset surface + MIP-0013 authorisation seam).
//
// The contract exports every gated operation once per authorisation arm
// (`<operation>_with_jubjub`, `_with_k256`, `_with_p256`); this client is
// arm-generic: a call takes an enrolled device, builds the challenge with that
// device's arm's builders, and targets the arm's circuit. Every authorised
// call follows the same shape: read the caller nonce, resolve the
// device's current use counter (the rolling-entry position, AUTH-9),
// collect the witness values the call will consume (AUTH-10), build the
// per-circuit challenge, have the device sign it, and pass the arm's
// authorising material as the circuit's trailing arguments. Low-level
// `*WithAuth` variants accept a pre-built Authorisation so conformance
// tests can inject faults (wrong s, stale nonce, wrong counter, replays).
//
// The client tracks a credential- and epoch-scoped roster per MIP-0013 S11:
// counters advance on every successful gated call, and an unknown counter
// is recovered by rescanning ledger membership of candidate entries.

import { decodeContractState, queryContractState } from './sdk-state.js';
import {
  contractPaymentGrantId, describeContractGrantRecipient, checkContractGrantPayment, CONTRACT_PAYMENT_PERMISSION,
  type ContractPaymentGrantTarget,
} from './contract-payment-grant.js';
import { hasLiveGrantIssuer, readAccountLedger } from './account-ledger.js';
import { checkAccountBundle } from './account-bundle.js';
export { ContractPaymentFailed, ContractPaymentOutcomeUnknown, ContractPaymentStaleState } from './unshielded-contract-payment.js';
import { isDustRace, isNodeRefusal, isSubmissionFailure, submitWithDustRetry } from './dust-retry.js';
export { CallApprovalConsumed, CallGuardFailed, CallRebuildExhausted, type ApprovalChange, type RebuildOptions } from './rebuild.js';
import { rebuildSettings, submitWithRebuild, type ApprovalChange, type FailedBlock, type RebuildOptions } from './rebuild.js';
import { prepareContractPayment, requirePaymentOperation } from './unshielded-contract-payment.js';
import { findDeployedContract } from '@midnightntwrk/midnight-js-contracts';
import type { BlockHashConfig, ContractStateRead, PositionedRecord } from '@midnightntwrk/midnight-js-types';
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { catchError, defer, filter, firstValueFrom, map, timeout, type Observable } from 'rxjs';

import { accountExecutable, deployAccountInWaves, resumeAccountInWaves } from './wave-deploy.js';

import {
  pureCircuits,
  type JubjubPoint,
  type Ledger,
  type ShieldedCoin,
  type QualifiedCoin,
  type GrantRecord,
} from './contract.js';
import { checkedJubjubPoint } from './jubjub.js';
import { P256Device } from './signer-p256.js';
import {
  browserAssertionProvider, createBrowserCredential, equalBytes,
  type AssertionProvider, type BrowserCredentialMetadata, type CreateCredentialOptions,
} from './webauthn.js';
import {
  verifiedFixedAccountNetwork, assertBootstrapNetwork, assertBootstrapRegistrationAllowed, createSignedBootstrapRecord,
  deriveBootstrapNetwork, readStoredBootstrapNetwork, storeBootstrapNetwork, type StoredBootstrapNetwork,
  prepareSignedBootstrapActivation, retainBootstrapCredential, signedBootstrapActivationArgs,
  signedBootstrapPolicy, validateRetainedApproval, type BootstrapCredential, type BootstrapNetworkConfig,
  type RetainedSignedBootstrapApproval, type SignedBootstrapRecord, type TemporaryBootstrapKey,
} from './signed-bootstrap.js';
import {
  emptyCoinStore,
  withCoin,
  withoutCoin,
  coinId,
  migrateCoinStore,
  selectCoin,
  withSelectedCoin,
  type CoinIdentity,
  type CoinStorePrivateState,
} from './witnesses.js';
import {
  recoveryKey,
  recoveryKeyHash,
  signRecoverSubmit,
  recoverSubmitArgs,
  recoverSubmitChallenge,
} from './recovery-gate.js';
import { bytesToHex, hexToBytes, randomBytes32 } from './hex.js';
import {
  AUTHENTICATE, authenticationCapabilities, authenticationIdentity, authenticationPolicy,
  checkAuthenticationApproval, checkAuthenticationRequest, confirmAuthenticationGrant,
  signAuthenticationIssue, signAuthenticationUse,
  type AuthenticationGrantee, type AuthenticationGrantReceipt, type AuthenticationGrantRequest,
  type AuthenticationNetwork, type AuthenticationRequestElement, type AuthenticationCredential,
} from './authentication-grant.js';
import {
  JubjubDevice,
  jubjubChallenges,
  k256Challenges,
  p256Challenges,
  authArgs,
  requireK256DeviceEnvelope,
  deviceAtId, deviceEnrolmentEntry, deviceInnerEntry, checkedDeviceId, type EnrolledDevice,
  jubjubGrantChallenges,
  k256GrantChallenges,
  p256GrantChallenges,
  grantAuthArgs,
  scopeArgs,
  scopeDigest,
  assertIssueRules,
  RECIPIENT_CONTRACT_ADDRESS,
  type AnyDevice,
  type Authorisation,
  deviceCallContext, type CallContext,
  type AnyGrantee,
  type GrantAuthorisation,
  type GrantContext,
  type GrantOpening,
  type PlainScope,
} from './signer.js';
import { deriveEncPublicKey, openInboxEntry, sealInboxEntry, type EncKeyPair } from './inbox.js';
import {
  DurableChangeCoordinator,
  type ChangeJournalEntry,
  type ChangeJournalStore,
  type DurableTransactionAdapter,
  type PrepareBackfill,
  restoreJournalCoin,
} from './change-journal.js';
import {
  scanHoldings, recoverySubtotal,
  type ChainRecoveryAdapter, type ChainRecoveryCandidate, type HoldingsRecoveryReport, type ScanHoldingsOptions,
} from './chain-recovery.js';
import { checkGrantExpiry, checkRecoveryDeadline, GrantPreflightError, type GrantPreflightOptions } from './grant-preflight.js';
import { sealWrap } from './recovery.js';
import {
  ViewingRecoveryError, viewingSnapshot, assertViewingSnapshot, viewingRecoveryStatus, viewingWrapVerification,
  openCurrentViewingKey, reconstructRecoverySecret, validateGuardianInput, prepareViewingRecoverySession,
  validateViewingKeyScope, validatePersistedViewingKey, persistedViewingKey,
  type ViewingRecoveryOptions, type ViewingRecoverySnapshot, type ViewingKeyPersistenceResult,
  type ViewingRecoveryStatus, type GuardianRecoveryInput, type PublishViewingRecoveryOptions,
  type ViewingWrapVerification,
} from './viewing-recovery.js';
export { GrantPreflightError, RecoveryDeadlineError, type GrantPreflightOptions } from './grant-preflight.js';

/** Selection alone is sufficient for a deliberately non-expiring grant.
 * Finite grants still require the complete preflight timing configuration. */
export type ShieldedGrantOptions = { coinId?: string } & (GrantPreflightOptions | {
  readNodeHeadTimeSeconds?: never;
  admissionMarginSeconds?: never;
  proveAndBalanceSeconds?: never;
  nowSeconds?: never;
});

function grantTiming(options?: ShieldedGrantOptions): GrantPreflightOptions | undefined {
  if (!options || options.readNodeHeadTimeSeconds === undefined) return undefined;
  // The union permits a reader only with the complete timing branch. The
  // runtime preflight also validates every field for untyped callers.
  return options as GrantPreflightOptions;
}

function checkShieldedGrantAmount(amount: bigint): void {
  if (amount <= 0n) throw new GrantPreflightError('invalid_amount', 'shielded grant amount must be positive');
}

function checkShieldedGrantContractRecipient(recipient: Uint8Array, account: Uint8Array): void {
  if (equalBytes(recipient, account)) throw new GrantPreflightError('self_recipient', 'shielded grant recipient is self');
}

// The SDK persists the whole private snapshot after every successful call.
// Reject overlapping work across account objects sharing this provider,
// including non-shielded calls that could overwrite a selected coin.
const activeStores = new WeakSet<object>();
type SelectedSubmit = (name: string, args: unknown[], retry?: boolean) => Promise<any>;

async function withProviderLock<T>(provider: any, action: () => Promise<T>): Promise<T> {
  if (activeStores.has(provider)) throw new Error('coin store is busy with another operation');
  activeStores.add(provider);
  try { return await action(); } finally { activeStores.delete(provider); }
}

export interface DurableChangesOptions {
  /** Explicit network identity, for example a genesis hash, to prevent cross-network replay. */
  networkId: string;
  /** An explicitly configured atomic, durable, confidential journal store. */
  journalStore: ChangeJournalStore;
  adapter: DurableTransactionAdapter | ((context: {
    providers: any; compiledContract: any; address: string; privateStateId: string;
  }) => DurableTransactionAdapter);
}

export interface ConnectOptions {
  /** Required for durable mode. Reopens existing private state without replacing it. */
  privateStateId?: string;
  /** Public deployment checkpoint, available from the deploying account's deploymentNetwork. */
  deploymentNetwork?: BootstrapNetworkConfig;
  durableChanges?: DurableChangesOptions;
}

export interface RecoverHoldingsOptions extends Omit<ScanHoldingsOptions, 'address' | 'viewingKeys'> {
  /** Omit to use the viewing key retained in private state. Historical keys may be supplied explicitly. */
  viewingKeys?: Uint8Array[];
  /** Default false. Apply only individually verified live/spent observations. */
  apply?: boolean;
}

/** The recovery artefacts an account is born with (recovery MIP section 8).
 *  The deployer hashes P = s·G locally before passing it to the SDK. */
export interface RecoveryBirth {
  recoveryPk: JubjubPoint;
  wrap: Uint8Array;
  vetoWindowSeconds: bigint;
}

function recoveryAtBirth(recovery?: RecoveryBirth) {
  // Without caller-supplied recovery, discard a fresh secret. Recovery then
  // requires a live device to publish a session after deployment.
  const { recoveryPk, wrap, vetoWindowSeconds } = recovery ?? {
    recoveryPk: JubjubDevice.generate().pk,
    wrap: new Uint8Array(64),
    vetoWindowSeconds: 3n * 24n * 3600n,
  };
  // The constructor sees only the hash. Validate and hash the same point
  // locally, before either deployment can submit its first wave.
  const point = checkedJubjubPoint(recoveryPk, 'birth recovery key');
  return { keyHash: recoveryKeyHash(point.toAffine()), wrap, vetoWindowSeconds };
}

export interface DeployOptions {
  /** Optional fixed checkpoint and expected chain identity for account deployment. */
  network?: BootstrapNetworkConfig;
  /** See wave-deploy's authority note; the default retires it. */
  retireAuthority?: boolean;
  recovery?: RecoveryBirth;
  durableChanges?: DurableChangesOptions;
}

export interface SignedBootstrapClientOptions {
  network: BootstrapNetworkConfig;
  rpId: string;
  origin: string;
  /** Used for approval and the installed device's later signatures. Supply it
   * again after reconnecting; callbacks are never part of the saved record.
   * Defaults to the browser provider for the retained credential ID. */
  assertionProvider?: AssertionProvider;
  /** Read chain identity/genesis and the configured fixed checkpoint from a
   * trusted chain adapter. Called before deployment and every approval/retry. */
  observeNetwork: () => Promise<BootstrapNetworkConfig>;
  /** Verify the complete on-chain verifier roster against trusted artefacts,
   * and the configured maintenance-authority retirement policy. */
  verifyDeployment: (account: CustodyAccount) => Promise<void>;
  /** Durable protected storage. Rejection stops progress before submission.
   * Integrators must also reserve onboarding atomically per account across
   * processes/tabs. In-process registration reservations cover sessions that
   * share this record object; separate deserialisations need the store lock. */
  persist: (record: SignedBootstrapRecord) => Promise<void>;
  /** Required by integrations that persist b: delete its protected copy after
   * confirmed activation/recovery retirement. The JS key is erased as well. */
  eraseTemporaryKey?: () => Promise<void>;
}

export interface SignedBootstrapSession {
  account: CustodyAccount;
  address: string;
  userId: Uint8Array;
  record: SignedBootstrapRecord;
  /** Available after successful activation/inspection. Normal account calls
   * still check current device membership; a later failed inspection clears it. */
  readonly device: EnrolledDevice<P256Device> | undefined;
  registerBrowserCredential(userName: string, creation?: Omit<CreateCredentialOptions, 'userId' | 'onCreated'>): Promise<BrowserCredentialMetadata>;
  retainCredential(credential: BootstrapCredential): Promise<void>;
  /** An explicit provider becomes the session's device signer, including when
   * an existing approval is reused without requesting another assertion. */
  approve(provider?: AssertionProvider): Promise<RetainedSignedBootstrapApproval>;
  activate(): Promise<CustodyAccount>;
  inspect(): Promise<boolean>;
}

/** Bootstrap was consumed by recovery, or its installed device epoch was
 * subsequently replaced. Resume the recovery flow rather than onboarding. */
export class BootstrapRecoveryReplacedError extends Error {
  constructor(readonly epoch: bigint) {
    super('bootstrap authority was consumed or replaced by recovery');
    this.name = 'BootstrapRecoveryReplacedError';
  }
}

// A reservation belongs to the onboarding record, not an individual session.
// Keep it across network checks, navigator.create and durable metadata writes.
const bootstrapRegistrations = new WeakSet<SignedBootstrapRecord>();

export interface TxResult {
  txId: string;
}

export interface DeviceEnrolmentResult extends TxResult {
  deviceId: bigint;
}

export interface DeviceRemovalResult extends TxResult {
  deviceId: bigint;
}

/** Targets captured from one ledger snapshot. Pass it unchanged to removeUnknownDevices. */
export interface UnknownDeviceRemovalPlan {
  /** The targets hold for this account, network and authorising ID only. */
  account: string;
  networkContext: string;
  deviceId: bigint;
  /** Recovery restarts ID allocation, so the targets hold for this epoch only. */
  epoch: bigint;
  /** IDs at or above this did not exist at the snapshot. */
  nextDeviceId: bigint;
  /** Live IDs outside the known set, without the caller, in ascending order. */
  targets: bigint[];
}

export interface UnknownDeviceRemovalResult {
  removed: DeviceRemovalResult[];
  /** Planned targets still live on the final read, and IDs enrolled after the plan. */
  remaining: bigint[];
}

export interface RecoverCancelResult extends TxResult {
  /** Failed attempts rebuilt before this one landed. */
  rebuilds: number;
}

/** JSON-safe allocation observed before submission. It is not a receipt. */
export interface PendingDeviceEnrolment {
  readonly networkContext: string;
  readonly account: string;
  readonly epoch: string;
  readonly deviceId: string;
}

export interface DeviceEnrolmentOptions {
  /** Save the observed allocation durably. A rejection prevents submission. */
  beforeSubmit?: (pending: PendingDeviceEnrolment) => void | Promise<void>;
}

export const DEVICE_ROTATION_WARNING =
  'Rotation keeps existing spending and sign-in grants, including those issued with a stolen key. '
  + 'Use a trusted device to remove the compromised enrolment and re-add the device with a fresh key, '
  + 'or call revokeAllGrants (revoke_all_grants) first to revoke grants from every issuer. '
  + 'A stolen key can issue new grants until removed or replaced. Once all enrolments are secure, '
  + 'revoke all grants to catch any issued in the meantime.';

export interface DeviceRotationOptions {
  /** Show the warning before signing. Without a UI callback the SDK logs it. */
  confirm?: (notice: { account: string; deviceId: bigint; warning: string }) => boolean | Promise<boolean>;
}

export interface EnrolledDeviceResult<D extends AnyDevice> extends DeviceEnrolmentResult {
  /** Use this signer for the assigned ID. The input credential remains unchanged. */
  readonly device: EnrolledDevice<D>;
}

export interface SpendOutcome extends TxResult {
  /** The surviving change coin returned by the circuit (private channel). */
  change: ShieldedCoin | null;
  /** Durable capture and recovery status, when configured. */
  capture?: ChangeJournalEntry;
}

export interface DirectSpendOutcome extends SpendOutcome {
  /** The coin sent to the recipient contract — the payee's claim argument. */
  sent: ShieldedCoin;
}

/** The reference wallet deliberately permits same-account key reuse under
 * the draft amendment. Accepted MIP-0033 GR-2 requires authorisers to refuse it. */
export const GRANT_PROFILE = 'Passport schema 10 (draft amendment to MIP-0033 GR-2)';

// An owner can enrol a grant key before or after consent. Scanning current
// device commitments cannot guarantee that a key has only one role.
const KEY_REUSE_WARNING = `${GRANT_PROFILE} permits key reuse. `
  + 'If this key is also enrolled as a device, the holder of its secret can sign as both owner and grantee. '
  + 'Removing a device only invalidates grants it issued. Never give an app your device secret.';

/** Maximum membership probes in one discovery page, including hints. */
const COUNTER_PAGE_LIMIT = 4096;
const MAX_USE_COUNTER = (1n << 64n) - 1n;
// Enough for one counter across the full Uint16 roster. Never drop an ID
// to stay within the budget, even when the caller asks for a large page.
const DEVICE_ID_PROBE_LIMIT = 65536;

export interface DeviceIdSearchOptions {
  fromCounter?: bigint;
  /** Up to 4096 counters, default 256. A large roster shortens the page. */
  maxCounters?: number;
}

export interface DeviceIdMatch {
  deviceId: bigint;
  highestCounter: bigint;
  /** At least one retained issuer link, possibly for a revoked grant. */
  hasIssuedGrants: boolean;
}

export interface DeviceIdSearchResult {
  epoch: bigint;
  fromCounter: bigint;
  toCounter: bigint;
  nextCounter: bigint | null;
  matches: DeviceIdMatch[];
}

/** Serialisable, untrusted position hint. Membership is always rechecked. */
export interface DeviceCounterHint {
  version: 1;
  account: string;
  credential: string;
  deviceId: string;
  epoch: string;
  counter: string;
}

/** Resume only against the same account, enrolment, credential and epoch. */
export interface DeviceCounterCursor {
  version: 1;
  account: string;
  credential: string;
  deviceId: string;
  epoch: string;
  nextCounter: string;
}

export interface DeviceCounterSearchOptions {
  /** A saved page cursor. A changed device epoch requires restart. */
  cursor?: DeviceCounterCursor;
  /** A persisted hint, checked before a fresh scan. Cannot accompany a cursor. */
  hint?: DeviceCounterHint;
  /** Membership probes for this call, from 1 through 4096. */
  maxProbes?: number;
}

export interface DeviceCounterFound {
  status: 'found';
  counter: bigint;
  epoch: bigint;
  entry: Uint8Array;
  probes: number;
  hint: DeviceCounterHint;
}

export interface DeviceCounterExhausted {
  status: 'exhausted';
  epoch: bigint;
  /** Contiguous scan range, with an exclusive end; hint/forward probes are separate. */
  fromCounter: bigint;
  toCounter: bigint;
  probes: number;
  /** Null means the scan reached Uint64's end, not proof of non-registration. */
  cursor: DeviceCounterCursor | null;
}

export type DeviceCounterSearchResult = DeviceCounterFound | DeviceCounterExhausted;

export class DeviceCounterSearchExhaustedError extends Error {
  constructor(readonly result: DeviceCounterExhausted) {
    super('device counter search exhausted its bounded page; registration is undetermined');
    this.name = 'DeviceCounterSearchExhaustedError';
  }
}

/** A removal pass that stopped early. `removed` holds the receipts of the
 *  completed removals. `deviceId` is the interrupted target, or null when the
 *  read after the last target failed. A failed submission may still have
 *  removed that target. */
export class UnknownDeviceRemovalError extends Error {
  constructor(readonly removed: DeviceRemovalResult[], readonly deviceId: bigint | null, cause: unknown) {
    super(`device removal stopped ${deviceId === null ? 'after its last target' : `at ID ${deviceId}`} with ${removed.length} removed: ${
      cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'UnknownDeviceRemovalError';
  }
}

export class DeviceCounterCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceCounterCursorError';
  }
}

function txId(r: any): string {
  const id = r?.public?.txId ?? r?.public?.transactionHash;
  if (!id) throw new Error('contract call returned without a transaction id');
  return id;
}

/** The circuit's declared return value travels in the call result's private
 *  section; probe the surfaces the midnight-js versions disagree on. */
function circuitResult(r: any): any {
  for (const v of [r?.private?.result, r?.private?.circuitResult, r?.private?.returnValue, r?.result]) {
    if (v !== undefined) return v;
  }
  return undefined;
}

function changeOf(r: any): ShieldedCoin | null {
  const value = circuitResult(r);
  return value && value.is_some ? (value.value as ShieldedCoin) : null;
}

/** The `[sent, change]` pair a direct (contract-recipient) spend returns. */
function directOutcomeOf(r: any, name: string): { sent: ShieldedCoin; change: ShieldedCoin | null } {
  const result = circuitResult(r);
  if (!Array.isArray(result) || !result[0]?.nonce) {
    throw new Error(`${name}: [sent, change] result not found on the call surface`);
  }
  const maybeChange = result[1];
  return {
    sent: result[0] as ShieldedCoin,
    change: maybeChange?.is_some ? (maybeChange.value as ShieldedCoin) : null,
  };
}

export class CustodyAccount {
  readonly grantProfile = GRANT_PROFILE;

  /** Account, epoch, enrolment and credential identify each checked roster hint. */
  private readonly counters = new Map<string, DeviceCounterHint>();
  private counterEpoch: bigint | undefined;
  private readonly changeCoordinator?: DurableChangeCoordinator;
  private readonly durableAdapter?: DurableTransactionAdapter;

  private constructor(
    readonly address: string,
    readonly addressBytes: Uint8Array,
    readonly providers: any,
    readonly privateStateId: string,
    private readonly handle: any,
    private readonly compiledContract?: any,
    durableChanges?: DurableChangesOptions,
    private readonly storedDeploymentNetwork?: StoredBootstrapNetwork,
  ) {
    if (durableChanges) {
      if (!durableChanges.networkId?.trim() || !durableChanges.journalStore || !durableChanges.adapter) {
        throw new Error('durable changes require a network identity, journal store, and transaction adapter');
      }
      this.durableAdapter = typeof durableChanges.adapter === 'function'
        ? durableChanges.adapter({ providers, compiledContract, address, privateStateId }) : durableChanges.adapter;
      const scope = JSON.stringify([durableChanges.networkId, address, privateStateId]);
      this.changeCoordinator = new DurableChangeCoordinator(scope, durableChanges.journalStore, {
        observe: ids => this.durableAdapter!.observe(ids),
        qualify: (change, ids) => this.durableAdapter!.qualify(change, ids),
        adopt: async (input, change) => {
          const raw = await providers.privateStateProvider.forContract(address).get(privateStateId);
          const current = migrateCoinStore(raw ?? emptyCoinStore());
          let next = migrateCoinStore({ ...current, spentCoins: { ...current.spentCoins, [coinId(input)]: true } });
          if (change) next = withCoin(next, { ...change, mtIndex: change.mt_index });
          // History replay may run after a later spend has pinned its input.
          // Preserve that exact live selection; retiring it still clears it.
          if (raw?.selectedCoin) {
            const selectedId = `${raw.selectedCoin.nonceHex}:${raw.selectedCoin.colorHex}:${raw.selectedCoin.value}`;
            if (next.coins[selectedId] && Object.entries(raw.selectedCoin).every(([key, value]) => next.coins[selectedId][key] === value)) {
              next = withSelectedCoin(next, selectCoin(next, hexToBytes(raw.selectedCoin.colorHex), selectedId));
            }
          }
          await providers.privateStateProvider.forContract(address).set(privateStateId, next);
        },
        viewingKey: () => this.encKey(),
        seal: async (change, key) => sealInboxEntry(key, change),
        findInboxEntry: async entry => {
          const state = await this.ledgerState();
          const expected = bytesToHex(entry);
          for (let i = 0n; i < state.inbox_count; i++) {
            if (state.inbox.member(i) && bytesToHex(state.inbox.lookup(i)) === expected) return true;
          }
          return false;
        },
        verifyInboxEntry: async (entry, change) => {
          const secret = (await this.readCoinStore()).encSecretKeyHex;
          if (!secret) return false;
          if (bytesToHex(deriveEncPublicKey(hexToBytes(secret))) !== bytesToHex(await this.encKey())) return false;
          const opened = openInboxEntry(hexToBytes(secret), entry);
          if (!opened || coinId(opened) !== coinId(change)) throw new Error('recovery entry does not decrypt to the captured change');
          return true;
        },
      });
    }
  }

  /** Public preimage of the sealed network context, reusable when connecting another wallet. */
  get deploymentNetwork(): BootstrapNetworkConfig | undefined {
    return this.storedDeploymentNetwork && readStoredBootstrapNetwork(this.storedDeploymentNetwork);
  }

  static async deploy(
    providers: any,
    compiledContract: any,
    initialDevice: AnyDevice,
    encKeys: EncKeyPair,
    /** See wave-deploy's authority note; the default retires it. */
    opts?: DeployOptions,
  ): Promise<CustodyAccount> {
    const dormant = await CustodyAccount.deployDormant(
      providers, compiledContract, initialDevice, encKeys, opts,
    );
    await dormant.activate(initialDevice, dormant.salt);
    return dormant.finish();
  }

  /**
   * Deploy without activating (MIP-0013 §3 bootstrap). The account is
   * dormant — empty device set, boot commitment stored — until
   * `activate` installs the initial entry; `finish` then wraps the
   * handle. Split out so the bootstrap conformance probes (test 10) can
   * exercise the pre-activation faults. The initial device's arm selects
   * the boot commitment's DST, and thereby which arm's activation circuit
   * can match it.
   */
  static async deployDormant(
    providers: any,
    compiledContract: any,
    initialDevice: AnyDevice,
    encKeys: EncKeyPair,
    opts?: DeployOptions,
  ): Promise<{
    address: string;
    salt: Uint8Array;
    activate: (device: AnyDevice, salt: Uint8Array) => Promise<unknown>;
    finish: () => CustodyAccount;
  }> {
    // The device derives its own boot commitment, and a device from another
    // build may not check its envelope.
    if (initialDevice.arm === 'k256') requireK256DeviceEnvelope(initialDevice);
    const birth = recoveryAtBirth(opts?.recovery);
    return withProviderLock(providers.privateStateProvider, async () => {
      const privateStateId = freshPrivateStateId();
      const network = await verifiedFixedAccountNetwork(providers, opts?.network);
      const initialPrivateState = { ...emptyCoinStore(encKeys.secretKey), deploymentNetwork: storeBootstrapNetwork(network.configuration) };
      // kernel.self() is not available in the constructor, so the initial
      // entry cannot be inserted at deploy time; the constructor stores a
      // salted boot commitment and the arm's activate_initial_device inserts
      // the real address-bound entry immediately after (see the contract's
      // `boot` cell for the full rationale).
      const salt = new Uint8Array(32);
      globalThis.crypto.getRandomValues(salt);
      const boot = initialDevice.bootCommitment(salt);
      // The full deploy exceeds per-block limits, so the account deploys in
      // waves: the initial device's arm first, the other arm's verifier keys
      // by maintenance update (see wave-deploy.ts).
      const address = await deployAccountInWaves(providers, compiledContract, {
        firstArm: initialDevice.arm,
        args: [boot, encKeys.publicKey, birth.keyHash, birth.wrap, birth.vetoWindowSeconds, 0n, new Uint8Array(32),
          network.domain],
        privateStateId,
        initialPrivateState,
        retireAuthority: opts?.retireAuthority,
      });
      const found = await (findDeployedContract as any)(providers, {
        contractAddress: address,
        compiledContract,
        privateStateId,
        initialPrivateState,
      });
      const account = new CustodyAccount(address, addressToBytes(address), providers, privateStateId, found, compiledContract,
        opts?.durableChanges, initialPrivateState.deploymentNetwork);
      account.registerDevice(deviceAtId(initialDevice, 0n), 0n);
      return { address, salt,
        activate: (device, s) => account.activateInitialDevice(device, s),
        finish: () => account,
      };
    });
  }

  /** Low-level activation call against a live account (bootstrap probes). */
  activateInitialDevice(device: AnyDevice, salt: Uint8Array): Promise<unknown> {
    const name = `activate_initial_device_with_${device.arm}`;
    return submitWithDustRetry(name, () => this.dispatch(name, ...activationArgs(device, salt)));
  }

  /** Deploy mode 1 without a passkey. The returned raw address can now be its
   * user.id. The caller retains the independent temporary secret in protected
   * storage before calling this method; it never reaches deployment/proving. */
  static async deployPasskeyDormant(
    providers: any, compiledContract: any, temporaryKey: TemporaryBootstrapKey, encKeys: EncKeyPair,
    options: SignedBootstrapClientOptions & DeployOptions,
  ) {
    const birth = recoveryAtBirth(options.recovery);
    const policy = signedBootstrapPolicy(options.rpId, options.origin);
    const configuration = structuredClone(options.network);
    const network = assertBootstrapNetwork(configuration, await options.observeNetwork());
    const boot = pureCircuits.derive_signed_boot_commitment(network, temporaryKey.Q, policy);
    return withProviderLock(providers.privateStateProvider, async () => {
      const privateStateId = freshPrivateStateId();
      const initialPrivateState = { ...emptyCoinStore(encKeys.secretKey), deploymentNetwork: storeBootstrapNetwork(configuration) };
      let record: SignedBootstrapRecord;
      const address = await deployAccountInWaves(providers, compiledContract, {
        firstArm: 'p256', args: [boot, encKeys.publicKey, birth.keyHash, birth.wrap, birth.vetoWindowSeconds, 1n, network, network],
        privateStateId, initialPrivateState, retireAuthority: options.retireAuthority,
        onPrepared: async checkpoint => {
          record = createSignedBootstrapRecord(network, addressToBytes(checkpoint.address), boot, temporaryKey.Q, policy);
          record.deployment = checkpoint;
          await options.persist(record);
        },
      });
      const found = await (findDeployedContract as any)(providers, { contractAddress: address, compiledContract, privateStateId, initialPrivateState });
      const account = new CustodyAccount(address, addressToBytes(address), providers, privateStateId, found, compiledContract,
        options.durableChanges, initialPrivateState.deploymentNetwork);
      await options.persist(record);
      return account.signedBootstrapSession(record, options, temporaryKey);
    });
  }

  /** Recover after a crash during verifier-wave deployment. The deployment
   * record was persisted before first submission; privateStateProvider must
   * retain its independent maintenance key and viewing/private state. */
  static async resumePasskeyDeployment(providers: any, compiledContract: any, record: SignedBootstrapRecord,
    options: SignedBootstrapClientOptions & DeployOptions, temporaryKey?: TemporaryBootstrapKey) {
    if (!record.deployment || record.retired) throw new Error('no resumable bootstrap deployment');
    const policy = signedBootstrapPolicy(options.rpId, options.origin);
    if (!equalBytes(policy.origin, record.policy.origin) || !equalBytes(policy.rp_id_hash, record.policy.rp_id_hash)) throw new Error('bootstrap RP policy mismatch');
    if (!equalBytes(addressToBytes(record.deployment.address), record.address)) throw new Error('bootstrap checkpoint belongs to another account');
    const configuration = structuredClone(options.network);
    const network = assertBootstrapNetwork(configuration, await options.observeNetwork());
    if (!equalBytes(network, record.network)) throw new Error('bootstrap record network mismatch');
    createSignedBootstrapRecord(record.network, record.address, record.boot, record.Q, record.policy);
    const birth = readAccountLedger(ContractState.deserialize(record.deployment.initialState).data);
    accountExecutable(compiledContract);
    if (birth.bootstrap_mode !== 1n || !equalBytes(birth.bootstrap_network, network) || !equalBytes(birth.boot, record.boot) ||
        birth.booted || birth.device_count !== 0n || birth.devices.size() !== 0n || birth.device_epoch !== 0n || !birth.device_nonces.isEmpty()) {
      throw new Error('bootstrap record does not match deployment constructor state');
    }
    return withProviderLock(providers.privateStateProvider, async () => {
      const address = await resumeAccountInWaves(providers, record.deployment!);
      const privateStateId = record.deployment!.privateStateId;
      const stored = await providers.privateStateProvider.forContract(address).get(privateStateId);
      if (!stored) throw new Error('missing retained account private state');
      const initialPrivateState = { ...stored, deploymentNetwork: storeBootstrapNetwork(configuration) };
      const found = await (findDeployedContract as any)(providers, { contractAddress: address, compiledContract, privateStateId, initialPrivateState });
      const account = new CustodyAccount(address, addressToBytes(address), providers, privateStateId, found, compiledContract,
        options.durableChanges, initialPrivateState.deploymentNetwork);
      await options.persist(record);
      return account.signedBootstrapSession(record, options, temporaryKey);
    });
  }

  /** Resume from durable metadata after reconnecting with the same account and
   * viewing state. Retained approvals can be submitted without the temporary
   * secret. Registration and signing remain unavailable after retirement. */
  signedBootstrapSession(record: SignedBootstrapRecord, options: SignedBootstrapClientOptions, temporaryKey?: TemporaryBootstrapKey): SignedBootstrapSession {
    if (!equalBytes(record.address, this.addressBytes)) throw new Error('onboarding record belongs to another account');
    const policy = signedBootstrapPolicy(options.rpId, options.origin);
    if (!equalBytes(policy.origin, record.policy.origin) || !equalBytes(policy.rp_id_hash, record.policy.rp_id_hash)) throw new Error('bootstrap RP policy mismatch');
    let assertionProvider = options.assertionProvider;
    let completedDevice: EnrolledDevice<P256Device> | undefined;
    const check = async (onObservationFailure?: (error: unknown) => never) => {
      completedDevice = undefined;
      const observe = async <T>(read: () => Promise<T>): Promise<T> => {
        try { return await read(); }
        catch (error) { if (onObservationFailure) onObservationFailure(error); throw error; }
      };
      const network = assertBootstrapNetwork(options.network, await observe(() => options.observeNetwork()));
      if (!equalBytes(network, record.network)) throw new Error('bootstrap record network mismatch');
      await observe(() => options.verifyDeployment(this));
      const state = await observe(() => this.ledgerState());
      if (state.bootstrap_mode !== 1n || !equalBytes(state.bootstrap_network, network)) throw new Error('deployed bootstrap mode/network mismatch');
      return state;
    };
    const dormant = (state: Ledger) => {
      if (record.retired || state.booted || !equalBytes(state.boot, record.boot) ||
          state.device_count !== 0n || state.device_epoch !== 0n || !state.device_nonces.isEmpty() || state.devices.size() !== 0n) {
        throw new Error('account is no longer the expected dormant bootstrap');
      }
    };
    const complete = async (state: Ledger, recheck = check,
      onObservationFailure?: (error: unknown) => never): Promise<boolean> => {
      if (!state.booted) return false;
      if (!state.boot.every(b => b === 0)) throw new Error('booted account retains an unexpected bootstrap commitment');
      const expected = record.credential && pureCircuits.derive_device_entry_with_p256(
        { bytes: this.addressBytes }, record.credential.pk, record.policy, 0n, 0n);
      const credentialId = record.credential && new Uint8Array(record.credential.credentialId);
      const network = new Uint8Array(record.network), boot = new Uint8Array(record.boot);
      // Recovery finalisation also retires bootstrap. Never infer successful
      // onboarding solely from booted=true or retain a usable old secret.
      record.retired = true; temporaryKey?.erase();
      await options.eraseTemporaryKey?.(); await options.persist(record);
      if (state.device_epoch > 0n) throw new BootstrapRecoveryReplacedError(state.device_epoch);
      if (!expected) throw new Error('bootstrap credential metadata is required to verify activation');
      const initialInstallation = (s: Ledger) => s.booted && s.boot.every(b => b === 0) &&
        s.bootstrap_mode === 1n && equalBytes(s.bootstrap_network, network) &&
        s.device_epoch === 0n && s.device_nonces.member(0n) && s.device_nonces.lookup(0n) === 0n && s.device_count === 1n &&
        s.devices.size() === 1n && entryMatcher(s, 0n)?.(expected);
      if (!initialInstallation(state)) {
        // Device use rolls its entry; adding/removing devices changes the live
        // roster. Verify the first consumed-bootstrap state, not today's
        // counters or membership. A retained approval/tx ID alone is no receipt.
        const provider = this.providers.publicDataProvider;
        const historyUnavailable = (error: unknown): never => {
          if (onObservationFailure) onObservationFailure(error);
          throw error;
        };
        if (typeof provider?.contractStateObservable !== 'function') {
          historyUnavailable(new Error('bootstrap activation history unavailable; retry with a history-capable provider'));
        }
        const installed = await firstValueFrom(defer((): Observable<PositionedRecord<ContractStateRead>> =>
          provider.contractStateObservable(this.address, { type: 'all' })).pipe(
          // Catch only source/transport failures, before semantic history
          // checks. A contradictory history must keep its own rejection.
          catchError(error => historyUnavailable(error)),
          map(({ value }): Ledger => {
            const historical = readAccountLedger(decodeContractState(value).data);
            if (historical.bootstrap_mode !== 1n || !equalBytes(historical.bootstrap_network, network) ||
                (!historical.booted && !equalBytes(historical.boot, boot))) {
              throw new Error('bootstrap activation history does not match the onboarding record');
            }
            return historical;
          }),
          filter((historical: Ledger) => historical.booted),
          timeout({ first: 15_000, with: () => historyUnavailable(new Error('bootstrap activation history timed out')) }),
        ), { defaultValue: undefined });
        if (!installed) historyUnavailable(new Error('bootstrap activation history unavailable; no installed state observed'));
        if (installed.device_epoch > 0n) throw new BootstrapRecoveryReplacedError(installed.device_epoch);
        if (!initialInstallation(installed)) throw new Error('bootstrap activated an unexpected initial device');
      }
      // Recovery can also land while the immediate-success path persists its
      // record. Recheck after every awaited path, including that fast path.
      const current = await recheck();
      if (!current.booted || !current.boot.every(b => b === 0)) throw new Error('bootstrap state changed during activation inspection');
      if (current.device_epoch > 0n) throw new BootstrapRecoveryReplacedError(current.device_epoch);
      if (!record.credential || !equalBytes(record.network, network) || !equalBytes(record.boot, boot) ||
          !equalBytes(record.credential.credentialId, credentialId!) || !equalBytes(expected,
            pureCircuits.derive_device_entry_with_p256({ bytes: this.addressBytes }, record.credential.pk, record.policy, 0n, 0n))) {
        throw new Error('bootstrap onboarding target changed during activation inspection');
      }
      // This registers metadata/a counter hint, not spending authority. Normal
      // counter discovery still checks the current roster before any use.
      const device = deviceAtId(new P256Device(record.credential!.pk, options.rpId, options.origin,
        assertionProvider ?? browserAssertionProvider(record.credential!.credentialId, options.rpId)), 0n);
      this.registerDevice(device, 0n);
      completedDevice = device;
      return true;
    };
    return {
      account: this, address: this.address, userId: new Uint8Array(this.addressBytes), record,
      get device() { return completedDevice; },
      registerBrowserCredential: async (userName: string, creation: Omit<CreateCredentialOptions, 'userId' | 'onCreated'> = {}) => {
        if (bootstrapRegistrations.has(record)) throw new Error('bootstrap registration already in progress');
        bootstrapRegistrations.add(record);
        try {
          assertBootstrapRegistrationAllowed(record);
          dormant(await check());
          // The awaited chain checks can yield to another metadata writer.
          // Recheck immediately before touching an authenticator.
          assertBootstrapRegistrationAllowed(record);
          return await createBrowserCredential(options.rpId, options.origin, userName, {
            ...creation, userId: this.addressBytes,
            onCreated: async credential => { retainBootstrapCredential(record, credential); await options.persist(record); },
          });
        } finally { bootstrapRegistrations.delete(record); }
      },
      /** For an external registration service or software conformance fixture. */
      retainCredential: async (credential: BootstrapCredential) => {
        if (bootstrapRegistrations.has(record)) throw new Error('bootstrap registration already in progress');
        dormant(await check());
        if (bootstrapRegistrations.has(record)) throw new Error('bootstrap registration already in progress');
        retainBootstrapCredential(record, credential); await options.persist(record);
      },
      approve: async (provider?: AssertionProvider) => {
        if (bootstrapRegistrations.has(record)) throw new Error('bootstrap registration already in progress');
        // Share the reservation through chain checks and signing, including
        // the browser registration's outstanding trial assertion.
        bootstrapRegistrations.add(record);
        try {
          dormant(await check());
          if (!record.credential) throw new Error('persist a credential before approval');
          const selectedProvider = provider ?? assertionProvider ?? browserAssertionProvider(record.credential.credentialId, options.rpId);
          if (record.approval) validateRetainedApproval(record);
          else {
            if (!temporaryKey) throw new Error('temporary key or retained approval is required');
            await prepareSignedBootstrapActivation(record, temporaryKey, selectedProvider);
          }
          assertionProvider = selectedProvider;
          await options.persist(record);
          return record.approval!;
        } finally { bootstrapRegistrations.delete(record); }
      },
      activate: async () => {
        const state = await check();
        if (await complete(state)) return this;
        dormant(state); validateRetainedApproval(record);
        // Persist the complete exact approval before any proof/submission.
        await options.persist(record);
        validateRetainedApproval(record);
        const args = signedBootstrapActivationArgs(record.approval!);
        let lastSubmissionFailure: { error: unknown; observationFailed: boolean } | undefined;
        const preserveFailure = (): never => {
          lastSubmissionFailure!.observationFailed = true;
          throw lastSubmissionFailure!.error;
        };
        const submitted = await submitWithDustRetry('activate_initial_passkey', async () => {
          if (lastSubmissionFailure) {
            const original = lastSubmissionFailure.error;
            lastSubmissionFailure.observationFailed = false;
            const observeBeforeRetry = () => check(preserveFailure);
            const retryState = await observeBeforeRetry();
            if (await complete(retryState, observeBeforeRetry, preserveFailure)) return { completed: true };
            // The deployment/network must still be trusted after the retry
            // delay. An unavailable observation must never permit dispatch.
            dormant(retryState); validateRetainedApproval(record);
            if (!isDustRace(original)) throw original;
          }
          try { return { result: await this.dispatch('activate_initial_passkey', ...args) }; }
          catch (error) {
            // Inclusion can win a race with the reply, another tab, or a
            // relayer. Inspect before attempting another proof/submission.
            lastSubmissionFailure = { error, observationFailed: false };
            const observeAfterFailure = () => check(preserveFailure);
            // Keep definitive completion failures (wrong device/recovery)
            // distinct, but preserve retry classification if a provider
            // observation fails, including completion's final recheck.
            // Synchronous network/mode validation still reports its own error.
            if (await complete(await observeAfterFailure(), observeAfterFailure, preserveFailure)) return { completed: true };
            throw error;
          }
        }, error => isDustRace(error) || (
          // A lost submission reply may require another read to confirm inclusion.
          lastSubmissionFailure?.observationFailed === true && error === lastSubmissionFailure.error
          && isSubmissionFailure(error) && !isNodeRefusal(error)
        ));
        // A lost reply supplies no trustworthy transaction ID. The verified
        // state is sufficient for completion; never manufacture an ID.
        if ('completed' in submitted) return this;
        const observedId = [submitted.result?.public?.txId, submitted.result?.public?.transactionHash]
          .find(id => typeof id === 'string' && id.length > 0);
        if (observedId !== undefined) { record.transactionId = observedId; await options.persist(record); }
        if (!await complete(await check())) throw new Error('activation not yet confirmed; retain approval and inspect state before retry');
        return this;
      },
      inspect: async () => complete(await check()),
    };
  }

  static async connect(
    providers: any,
    compiledContract: any,
    address: string,
    initialState: CoinStorePrivateState = emptyCoinStore(),
    options: ConnectOptions = {},
  ): Promise<CustodyAccount> {
    if (options.durableChanges && !options.privateStateId) throw new Error('durable reconnect requires a stable privateStateId');
    const privateStateId = options.privateStateId ?? freshPrivateStateId();
    const suppliedNetwork = structuredClone(options.deploymentNetwork);
    // Verify the live layout and the local ABI before the SDK seeds private
    // state, even for a reconnect without a saved network checkpoint.
    const live = await queryContractState(providers.publicDataProvider, address);
    if (!live) throw new Error(`no contract state found at ${address}`);
    readAccountLedger(live.data);
    accountExecutable(compiledContract);
    // Identify the required bundle before opening the private store. The SDK
    // still verifies the keys against its own snapshot during attachment.
    await checkAccountBundle(live, id => providers.zkConfigProvider.getVerifierKey(id));
    return withProviderLock(providers.privateStateProvider, async () => {
      const stored = options.privateStateId ? await providers.privateStateProvider.forContract(address).get(privateStateId) : null;
      const initialPrivateState = migrateCoinStore(stored ?? initialState);
      const retainedNetwork = initialPrivateState.deploymentNetwork;
      const deployment = suppliedNetwork ?? (retainedNetwork && readStoredBootstrapNetwork(retainedNetwork));
      if (deployment) {
        // findDeployedContract seeds private state. Check the preimage before it can write.
        const birth = await providers.publicDataProvider.queryDeployContractState(address);
        const account = birth && readAccountLedger(decodeContractState(birth).data);
        if (!account || !equalBytes(deriveBootstrapNetwork(deployment), account.network_context)) {
          throw new Error('deployment network context mismatch');
        }
        initialPrivateState.deploymentNetwork = storeBootstrapNetwork(deployment);
      }
      const found = await (findDeployedContract as any)(providers, {
        contractAddress: address,
        compiledContract,
        privateStateId,
        initialPrivateState,
      });
      return new CustodyAccount(address, addressToBytes(address), providers, privateStateId, found, compiledContract,
        options.durableChanges, initialPrivateState.deploymentNetwork);
    });
  }

  // ── Ledger reads ──────────────────────────────────────────────────────────

  /** The ledger at the indexer's latest block, or at `at`. */
  async ledgerState(at?: BlockHashConfig): Promise<Ledger> {
    const state = await queryContractState(this.providers.publicDataProvider, this.address, ...(at ? [at] : []));
    if (!state) throw new Error(`no contract state found at ${this.address}${at ? ` in block ${at.blockHash}` : ''}`);
    return readAccountLedger(state.data);
  }

  /** The signing context for the next authorised call (MIP-0013 §5.1). */
  async callContext(device: Pick<EnrolledDevice, 'deviceId'> | bigint) {
    const id = checkedDeviceId(typeof device === 'bigint' ? device : device?.deviceId);
    return deviceCallContext(this.addressBytes, await this.ledgerState(), id);
  }

  // ── Device roster (MIP-0013 S11) ──────────────────────────────────────────

  /** Check every live ID over one inclusive counter page. Cache a position
   *  for each match, without choosing an enrolment or prompting a signer. */
  async findDeviceIds(credential: AnyDevice, options: DeviceIdSearchOptions = {}): Promise<DeviceIdSearchResult> {
    const { fromCounter = 0n, maxCounters = 256 } = options;
    if (typeof fromCounter !== 'bigint' || fromCounter < 0n || fromCounter > MAX_USE_COUNTER) {
      throw new RangeError('fromCounter must be a Uint64');
    }
    if (!Number.isSafeInteger(maxCounters) || maxCounters < 1 || maxCounters > COUNTER_PAGE_LIMIT) {
      throw new RangeError('maxCounters must be an integer from 1 through 4096');
    }
    const state = await this.ledgerState();
    const epoch = state.device_epoch;
    // The live map enumerates every occupied ID below next_device_id and
    // skips holes left by removals. Pending replacements cannot match.
    const remaining = new Map<bigint, Uint8Array>();
    const nextId = state.next_device_id;
    for (const [id, entry] of state.devices) {
      if (id >= nextId) throw new Error('device ID outside the allocated range');
      remaining.set(id, entry);
    }
    const count = Math.min(maxCounters, Math.floor(DEVICE_ID_PROBE_LIMIT / Math.max(1, remaining.size)));
    const end = fromCounter + BigInt(count - 1);
    const toCounter = end < MAX_USE_COUNTER ? end : MAX_USE_COUNTER;
    const found = new Map<bigint, DeviceIdMatch>();
    // Searching downwards makes the first match for each ID the highest.
    for (let n = toCounter; n >= fromCounter && remaining.size > 0; n--) {
      const inner = deviceInnerEntry(credential, this.addressBytes, epoch, n);
      for (const [deviceId, entry] of remaining) {
        if (!equalBytes(entry, pureCircuits.bind_device_entry(deviceId, inner))) continue;
        found.set(deviceId, { deviceId, highestCounter: n, hasIssuedGrants: false });
        remaining.delete(deviceId);
      }
    }
    if (found.size) {
      for (const [, issuer] of state.grant_issuers) {
        const match = found.get(issuer);
        if (match) match.hasIssuedGrants = true;
      }
    }
    const matches = [...found.values()].sort((a, b) => Number(a.deviceId - b.deviceId));
    this.syncCounterEpoch(epoch);
    for (const { deviceId, highestCounter } of matches) {
      const device = deviceAtId(credential, deviceId);
      this.counters.set(counterKey(this.addressBytes, device, epoch),
        counterHint(this.addressBytes, device, epoch, highestCounter));
    }
    const nextCounter = toCounter === MAX_USE_COUNTER ? null : toCounter + 1n;
    return { epoch, fromCounter, toCounter, nextCounter, matches };
  }

  /**
   * The device's current use counter: a checked roster hint, or one bounded
   * S11 discovery page. Catch DeviceCounterSearchExhaustedError and resume
   * with its result.cursor to continue beyond that page.
   */
  async resolveUseCounter(device: EnrolledDevice, options: DeviceCounterSearchOptions = {}): Promise<bigint> {
    return (await this.requireUseCounter(device, options)).counter;
  }

  /**
   * Search one bounded page against one ledger snapshot. Save an exhausted
   * result's cursor to continue in this or another process. A page never
   * establishes that a credential is unregistered.
   */
  async discoverUseCounter(
    device: EnrolledDevice,
    options: DeviceCounterSearchOptions = {},
  ): Promise<DeviceCounterSearchResult> {
    return this.findUseCounter(device, options);
  }

  private syncCounterEpoch(epoch: bigint): void {
    if (this.counterEpoch !== epoch) {
      this.counters.clear();
      this.counterEpoch = epoch;
    }
  }

  private async findUseCounter(device: EnrolledDevice, options: DeviceCounterSearchOptions, snapshot?: Ledger): Promise<DeviceCounterSearchResult> {
    const id = checkedDeviceId(device.deviceId);
    const maxProbes = options.maxProbes ?? COUNTER_PAGE_LIMIT;
    if (!Number.isSafeInteger(maxProbes) || maxProbes < 1 || maxProbes > COUNTER_PAGE_LIMIT) {
      throw new RangeError('maxProbes must be an integer from 1 through 4096');
    }
    if (options.cursor && options.hint) {
      throw new DeviceCounterCursorError('supply a cursor or a hint, not both');
    }
    const l = snapshot ?? await this.ledgerState();
    const epoch = l.device_epoch;
    const account = bytesToHex(this.addressBytes);
    const credential = credentialKey(device);
    const deviceId = id.toString();
    this.syncCounterEpoch(epoch);
    const key = counterKey(this.addressBytes, device, epoch);
    let fromCounter = 0n;
    let hint: DeviceCounterHint | undefined;
    if (options.cursor) {
      const cursor = options.cursor;
      checkCounterScope(cursor, account, credential, deviceId);
      if (parseCounterUint(cursor.epoch, 0xffffffffn, 'cursor epoch') !== epoch) {
        throw new DeviceCounterCursorError('device epoch changed; restart device counter discovery');
      }
      fromCounter = parseCounterUint(cursor.nextCounter, MAX_USE_COUNTER, 'next counter');
    } else if (options.hint) {
      checkCounterScope(options.hint, account, credential, deviceId);
      const hintEpoch = parseCounterUint(options.hint.epoch, 0xffffffffn, 'hint epoch');
      parseCounterUint(options.hint.counter, MAX_USE_COUNTER, 'hint counter');
      if (hintEpoch === epoch) hint = options.hint;
    } else {
      hint = this.counters.get(key);
    }
    const matches = entryMatcher(l, id);
    if (!matches) {
      // A missing public ID rules out every use counter for this epoch.
      this.forgetDeviceId(id);
      throw new Error('unknown device entry');
    }
    let probes = 0;
    const tried = new Set<bigint>();
    const probe = (counter: bigint): DeviceCounterFound | undefined => {
      if (tried.has(counter)) return undefined;
      tried.add(counter);
      probes++;
      const entry = device.entryAt(this.addressBytes, epoch, counter);
      if (!matches(entry)) return undefined;
      const foundHint = counterHint(this.addressBytes, device, epoch, counter);
      this.counters.set(key, foundHint);
      return { status: 'found', counter, epoch, entry, probes, hint: { ...foundHint } };
    };
    if (hint) {
      const triedHint = BigInt(hint.counter);
      const found = probe(triedHint);
      if (found) return found;
      this.counters.delete(key);
      if (triedHint > 0n && probes < maxProbes) {
        // Recovery or re-enrolment can reset a previously advanced key.
        const reset = probe(0n);
        if (reset) return reset;
        // Other sessions commonly advance the same chain. Preserve bounded
        // forward resynchronisation while reserving work for lower counters.
        const forwardBudget = Math.floor((maxProbes - probes) / 2);
        for (let offset = 1n; offset <= BigInt(forwardBudget) && triedHint + offset <= MAX_USE_COUNTER; offset++) {
          const advanced = probe(triedHint + offset);
          if (advanced) return advanced;
        }
      }
    }
    let nextCounter = fromCounter;
    while (nextCounter <= MAX_USE_COUNTER) {
      if (tried.has(nextCounter)) { nextCounter++; continue; }
      if (probes >= maxProbes) break;
      const candidate = nextCounter++;
      const found = probe(candidate);
      if (found) return found;
    }
    return {
      status: 'exhausted', epoch, fromCounter, toCounter: nextCounter, probes,
      cursor: nextCounter > MAX_USE_COUNTER ? null : {
        version: 1, account, credential, deviceId, epoch: epoch.toString(),
        nextCounter: nextCounter.toString(),
      },
    };
  }

  /** Export a JSON-safe hint for caller-owned storage; this contains no secret. */
  deviceCounterHint(device: EnrolledDevice): DeviceCounterHint | undefined {
    checkedDeviceId(device.deviceId);
    if (this.counterEpoch === undefined) return undefined;
    const hint = this.counters.get(counterKey(this.addressBytes, device, this.counterEpoch));
    return hint ? { ...hint } : undefined;
  }

  private async requireUseCounter(
    device: EnrolledDevice,
    options: DeviceCounterSearchOptions = {},
    snapshot?: Ledger,
  ): Promise<DeviceCounterFound> {
    const result = await this.findUseCounter(device, options, snapshot);
    if (result.status === 'exhausted') throw new DeviceCounterSearchExhaustedError(result);
    return result;
  }

  private advanceCounter(device: EnrolledDevice, used: bigint, epoch: bigint): void {
    if (this.counterEpoch !== epoch) return;
    const key = counterKey(this.addressBytes, device, epoch);
    if (used === MAX_USE_COUNTER) this.counters.delete(key);
    else this.counters.set(key, counterHint(this.addressBytes, device, epoch, used + 1n));
  }

  /** Record fresh enrolment at counter zero. Public-key-only legacy calls
   *  invalidate hints because a public key alone does not identify a profile. */
  registerDevice(device: EnrolledDevice | { x: bigint; y: bigint }, epoch = this.counterEpoch): void {
    if (!('arm' in device)) {
      // Legacy callers provide no profile. Dropping hints preserves their
      // reset-to-zero behaviour without assigning the key to the wrong arm.
      const x = device.x.toString(16), y = device.y.toString(16);
      for (const [key, hint] of this.counters) {
        const [, cachedX, cachedY] = hint.credential.split(':');
        if (cachedX === x && cachedY === y) this.counters.delete(key);
      }
      return;
    }
    checkedDeviceId(device.deviceId);
    if (epoch !== undefined && (this.counterEpoch === undefined || this.counterEpoch === epoch)) {
      this.counterEpoch = epoch;
      this.counters.set(counterKey(this.addressBytes, device, epoch), counterHint(this.addressBytes, device, epoch, 0n));
    }
  }

  // ── Wallet-local coin store (MIP-0012 §6.5) ───────────────────────────────

  async coinStore(): Promise<CoinStorePrivateState> {
    return this.withStoreGuard(() => this.readCoinStore());
  }

  private get privateStates() {
    return this.providers.privateStateProvider.forContract(this.address);
  }

  private async readCoinStore(): Promise<CoinStorePrivateState> {
    const s = await this.privateStates.get(this.privateStateId);
    return migrateCoinStore(s ?? emptyCoinStore());
  }

  private async withStoreGuard<T>(action: () => Promise<T>): Promise<T> {
    return withProviderLock(this.providers.privateStateProvider, action);
  }

  private async clearStoredSelection(): Promise<void> {
    const state = await this.privateStates.get(this.privateStateId);
    if (state?.selectedCoin) {
      await this.privateStates.set(this.privateStateId, migrateCoinStore(state));
    }
  }

  /** Every SDK call shares the same private-state guard, even when its circuit
   * does not use held_coin. A stale selection from an interrupted call is not
   * inherited by a later operation. */
  private dispatch(name: string, ...args: unknown[]): Promise<any> {
    return this.withStoreGuard(async () => {
      if (this.changeCoordinator && name.startsWith('withdraw_shielded')) throw new Error('durable shielded spends require a typed account method');
      await this.clearStoredSelection();
      if (name.startsWith('rotate_enc_key_with_')) {
        const snapshot = viewingSnapshot(this.address, await this.ledgerState());
        if (!(args[0] instanceof Uint8Array) || bytesToHex(args[0]) !== bytesToHex(snapshot.encKey)) {
          // Invalidate before submission, including when its acknowledgement is
          // lost. A later failed rotation may leave a conservative warning.
          const current = await this.readCoinStore();
          await this.privateStates.set(this.privateStateId,
            { ...current, viewingWrapVerification: viewingWrapVerification(snapshot, 'invalidated') });
        }
      } else if (name.startsWith('publish_recovery_session_with_')) {
        const { viewingWrapVerification: _old, ...current } = await this.readCoinStore();
        // Opaque publication provides no evidence that the new wrap is current.
        await this.privateStates.set(this.privateStateId, current);
      }
      return this.handle.callTx[name](...args);
    });
  }

  /** Read-only freshness diagnostics. A current local key is not, by itself,
   * evidence that the published guardian backup can restore that key. */
  async viewingRecoveryStatus(): Promise<ViewingRecoveryStatus> {
    return this.withStoreGuard(async () => {
      const snapshot = viewingSnapshot(this.address, await this.ledgerState());
      const state = await this.readCoinStore();
      assertViewingSnapshot(snapshot, viewingSnapshot(this.address, await this.ledgerState()));
      return viewingRecoveryStatus(snapshot, state.encSecretKeyHex, state.viewingWrapVerification);
    });
  }

  /** Restore only an authenticated wrap whose key matches current enc_key.
   * The caller retains its recovery material until this durable acknowledgement. */
  async restoreViewingKey(secret: Uint8Array, options: ViewingRecoveryOptions): Promise<ViewingKeyPersistenceResult> {
    const copy = secret instanceof Uint8Array ? secret.slice() : secret;
    try {
      return await this.withStoreGuard(async () => {
        const snapshot = viewingSnapshot(this.address, await this.ledgerState());
        const key = openCurrentViewingKey(copy, snapshot);
        try { return await this.persistCurrentViewingKey(key, options, snapshot, viewingWrapVerification(snapshot)); }
        finally { key.fill(0); }
      });
    } finally { if (copy instanceof Uint8Array) copy.fill(0); }
  }

  async restoreViewingKeyFromGuardians(input: GuardianRecoveryInput, options: ViewingRecoveryOptions): Promise<ViewingKeyPersistenceResult> {
    const checked = validateGuardianInput(input);
    return this.withStoreGuard(async () => {
      const snapshot = viewingSnapshot(this.address, await this.ledgerState());
      const secret = reconstructRecoverySecret(snapshot, checked);
      try {
        const key = openCurrentViewingKey(secret, snapshot);
        try { return await this.persistCurrentViewingKey(key, options, snapshot, viewingWrapVerification(snapshot)); }
        finally { key.fill(0); }
      } finally { secret.fill(0); }
    });
  }

  /** Persist caller-held current viewing material, without asserting wrap validity. */
  async persistViewingKey(key: Uint8Array, options: ViewingRecoveryOptions): Promise<ViewingKeyPersistenceResult> {
    const copy = key instanceof Uint8Array ? key.slice() : key;
    try {
      return await this.withStoreGuard(async () => this.persistCurrentViewingKey(copy, options,
        viewingSnapshot(this.address, await this.ledgerState())));
    } finally { if (copy instanceof Uint8Array) copy.fill(0); }
  }

  /** Reopen the durable vault in a fresh process and verify against current chain
   * state before making its key available to holdings reconstruction. */
  async loadViewingKey(options: ViewingRecoveryOptions): Promise<ViewingKeyPersistenceResult> {
    return this.withStoreGuard(async () => {
      const scope = validateViewingKeyScope({ networkId: options?.networkId, address: this.address });
      if (!options?.store || typeof options.store.get !== 'function' || typeof options.store.set !== 'function') {
        throw new ViewingRecoveryError('invalid-input', 'an explicit durable viewing key store is required');
      }
      const snapshot = viewingSnapshot(this.address, await this.ledgerState());
      let record;
      try {
        record = await options.store.get(scope);
        if (!record) throw new Error('missing key');
        record = validatePersistedViewingKey(record, scope);
      } catch { throw new ViewingRecoveryError('persistence-unconfirmed', 'persisted viewing key could not be verified'); }
      const key = hexToBytes(record.encSecretKeyHex);
      try { return await this.persistCurrentViewingKey(key, options, snapshot, undefined, false); }
      finally { key.fill(0); }
    });
  }

  private async persistCurrentViewingKey(key: Uint8Array, options: ViewingRecoveryOptions,
    snapshot: ViewingRecoverySnapshot, marker?: ViewingWrapVerification, writeVault = true): Promise<ViewingKeyPersistenceResult> {
    const scope = validateViewingKeyScope({ networkId: options?.networkId, address: this.address });
    const store = options?.store;
    if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
      throw new ViewingRecoveryError('invalid-input', 'an explicit durable viewing key store is required');
    }
    const record = persistedViewingKey(scope, key);
    if (record.encPublicKeyHex !== bytesToHex(snapshot.encKey)) {
      throw new ViewingRecoveryError('viewing-key-mismatch', 'viewing material does not match the current encryption public key');
    }
    assertViewingSnapshot(snapshot, viewingSnapshot(this.address, await this.ledgerState()));
    // The durable copy must exist before private state can expose the recovered
    // key. A lost acknowledgement remains an error; a later load can retry.
    try {
      if (writeVault) await store.set(record);
      const persisted = validatePersistedViewingKey(await store.get(scope), scope);
      if (persisted.encSecretKeyHex !== record.encSecretKeyHex || persisted.encPublicKeyHex !== record.encPublicKeyHex) throw new Error('key changed');
    } catch { throw new ViewingRecoveryError('persistence-unconfirmed', 'durable viewing key write was not confirmed; retain recovery material'); }
    assertViewingSnapshot(snapshot, viewingSnapshot(this.address, await this.ledgerState()));
    let confirmed: CoinStorePrivateState;
    try {
      const current = await this.readCoinStore();
      const next = { ...current, encSecretKeyHex: record.encSecretKeyHex,
        ...(marker ? { viewingWrapVerification: marker } : {}) };
      await this.privateStates.set(this.privateStateId, next);
      confirmed = await this.readCoinStore();
      if (confirmed.encSecretKeyHex !== record.encSecretKeyHex
        || (marker && JSON.stringify(confirmed.viewingWrapVerification) !== JSON.stringify(marker))) throw new Error('private key changed');
    } catch { throw new ViewingRecoveryError('persistence-unconfirmed', 'private viewing key write was not confirmed; the durable copy can be reloaded'); }
    const after = viewingSnapshot(this.address, await this.ledgerState());
    assertViewingSnapshot(snapshot, after);
    return { ...viewingRecoveryStatus(after, confirmed.encSecretKeyHex, confirmed.viewingWrapVerification), networkId: scope.networkId, persisted: true };
  }

  /** Publish a complete fresh guardian session around the retained current key.
   * Shares must be freshly obtained for this session from the full roster. */
  async publishViewingRecoverySession(device: EnrolledDevice, options: PublishViewingRecoveryOptions): Promise<TxResult & { viewingRecovery: ViewingRecoveryStatus }> {
    const copied = { ...validateGuardianInput(options, true), sessionNonce: options.sessionNonce?.slice(),
      recoverySecret: options.recoverySecret?.slice() };
    try {
      return await this.withStoreGuard(async () => {
        const snapshot = viewingSnapshot(this.address, await this.ledgerState());
        const prepared = prepareViewingRecoverySession(snapshot, copied);
        const stored = await this.readCoinStore();
        if (viewingRecoveryStatus(snapshot, stored.encSecretKeyHex).localKey !== 'current') {
          throw new ViewingRecoveryError('viewing-key-mismatch', 'persist the current viewing key before publishing its guardian backup');
        }
        const key = hexToBytes(stored.encSecretKeyHex!);
        let wrap: Uint8Array;
        try { wrap = sealWrap(copied.recoverySecret, this.addressBytes, key); } finally { key.fill(0); }
        const slots: [bigint, bigint, bigint, bigint] = [0n, 0n, 0n, 0n];
        prepared.phi.forEach((value, index) => { slots[index] = value; });
        const ctx = await this.callContext(device);
        const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
        const auth = device.arm === 'jubjub'
          ? device.sign(jubjubChallenges.publishRecoverySession(ctx, device.pk, prepared.recoveryPk,
              prepared.sessionNonce, slots, BigInt(prepared.phi.length), wrap), counter)
          : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).publishRecoverySession(ctx, device.pk,
              prepared.recoveryPk, prepared.sessionNonce, slots, BigInt(prepared.phi.length), wrap), counter);
        assertViewingSnapshot(snapshot, viewingSnapshot(this.address, await this.ledgerState()));
        const { viewingWrapVerification: _old, ...before } = await this.readCoinStore();
        await this.privateStates.set(this.privateStateId, before);
        const name = `publish_recovery_session_with_${auth.arm}`;
        const result = await submitWithDustRetry(name, async () => {
          assertViewingSnapshot(snapshot, viewingSnapshot(this.address, await this.ledgerState()));
          return this.handle.callTx[name](prepared.recoveryPk, prepared.sessionNonce,
            slots[0], slots[1], slots[2], slots[3], BigInt(prepared.phi.length), wrap, ...authArgs(auth));
        });
        this.advanceCounter(device, counter, epoch);
        const after = viewingSnapshot(this.address, await this.ledgerState());
        assertViewingSnapshot({ ...snapshot, recoveryKeyHash: recoveryKeyHash(prepared.recoveryPk), recoverySession: prepared.sessionNonce,
          phi: prepared.phi, recoveryWrap: wrap }, after);
        const current = await this.readCoinStore();
        if (viewingRecoveryStatus(after, current.encSecretKeyHex).localKey !== 'current') {
          throw new ViewingRecoveryError('viewing-key-mismatch', 'local viewing key changed during session publication');
        }
        const marker = viewingWrapVerification(after);
        await this.privateStates.set(this.privateStateId, { ...current, viewingWrapVerification: marker });
        const confirmed = await this.readCoinStore();
        if (JSON.stringify(confirmed.viewingWrapVerification) !== JSON.stringify(marker)) {
          throw new ViewingRecoveryError('persistence-unconfirmed', 'recovery verification history was not persisted');
        }
        assertViewingSnapshot(after, viewingSnapshot(this.address, await this.ledgerState()));
        return { txId: txId(result), viewingRecovery: viewingRecoveryStatus(after, confirmed.encSecretKeyHex, marker) };
      });
    } finally { copied.recoverySecret?.fill(0); }
  }

  async putCoin(coin: CoinIdentity & { mtIndex: bigint }): Promise<void> {
    await this.withStoreGuard(async () => {
      await this.privateStates.set(this.privateStateId, withCoin(await this.readCoinStore(), coin));
    });
  }

  /** Retire exactly one locally known coin. Repeated retirement is harmless. */
  async dropCoin(coin: CoinIdentity | string): Promise<void> {
    await this.withStoreGuard(async () => {
      await this.privateStates.set(this.privateStateId, withoutCoin(await this.readCoinStore(), coin));
    });
  }

  /** A colour with several live inputs requires an explicit stable coin ID. */
  async heldCoin(color: Uint8Array, id?: string): Promise<QualifiedCoin> {
    return selectCoin(await this.coinStore(), color, id);
  }

  /** Detached journal diagnostics, including uncertain input reservations. */
  async changeJournal(): Promise<ChangeJournalEntry[]> {
    return this.changeCoordinator?.list() ?? [];
  }

  /** Reconstruct a bounded, pinned page using viewing capability and chain data.
   * Reports are private and describe one snapshot, not a promise of future spendability.
   * Unknown retained inventory stays local, but never contributes to verifiedSubtotal. */
  async recoverHoldings(adapter: ChainRecoveryAdapter, options: RecoverHoldingsOptions): Promise<HoldingsRecoveryReport> {
    return this.withStoreGuard(async () => {
      const stored = await this.readCoinStore();
      const viewingKeys = options.viewingKeys ?? (stored.encSecretKeyHex ? [hexToBytes(stored.encSecretKeyHex)] : []);
      // Explicit candidate continuations come first so callers can prioritise a
      // previously unfinished search over the account's retained descriptions.
      const candidates: ChainRecoveryCandidate[] = [...(options.candidates ?? [])];
      for (const coin of Object.values(stored.coins)) {
        const qualified = restoreJournalCoin(coin);
        candidates.push({ coin: qualified, hints: [qualified.mt_index], source: 'local' });
      }
      for (const entry of await this.changeJournal()) {
        candidates.push({ coin: restoreJournalCoin(entry.input), hints: [BigInt(entry.input.mtIndex!)], source: 'journal' });
        if (entry.change) {
          const change = entry.qualifiedChange ?? entry.change;
          candidates.push({ coin: restoreJournalCoin(change), hints: change.mtIndex === undefined ? [] : [BigInt(change.mtIndex)], source: 'journal' });
        }
      }
      const report = await scanHoldings(adapter, { ...options, address: this.address, viewingKeys, candidates });
      if (!options.apply) return report;
      // Re-read the latest snapshot and merge exact identities. Neither a page
      // boundary nor an unknown classification authorises deleting a sibling.
      let next = await this.readCoinStore();
      const localSpentConflicts: string[] = [];
      let importedLive = 0, recordedSpent = 0;
      for (const holding of report.holdings) {
        if (holding.status === 'spent') {
          next = migrateCoinStore({ ...next, spentCoins: { ...next.spentCoins, [holding.id]: true } });
          recordedSpent++;
        } else if (holding.status === 'live') {
          if (next.spentCoins?.[holding.id]) { localSpentConflicts.push(holding.id); continue; }
          next = withCoin(next, { ...holding.qualifiedCoin!, mtIndex: holding.qualifiedCoin!.mt_index });
          importedLive++;
        }
      }
      if (importedLive || recordedSpent) await this.privateStates.set(this.privateStateId, next);
      report.application = { importedLive, recordedSpent, localSpentConflicts };
      if (localSpentConflicts.length) {
        report.coverage.complete = false;
        report.verifiedSubtotal = recoverySubtotal(report.holdings, new Set(localSpentConflicts));
      }
      return report;
    });
  }

  /** Resume capture and owner recovery publication without resending a spend. */
  async reconcileChanges(device?: EnrolledDevice): Promise<ChangeJournalEntry[]> {
    if (!this.changeCoordinator) throw new Error('durable changes are not configured');
    return this.withStoreGuard(async () => {
      await this.clearStoredSelection();
      return this.changeCoordinator!.reconcile(device ? this.prepareChangeBackfill(device) : undefined);
    });
  }

  private prepareChangeBackfill(device: EnrolledDevice): PrepareBackfill {
    return async (entry, viewingKey) => {
      const ctx = await this.callContext(device);
      // A newer signing snapshot must never bless an older ciphertext.
      if (bytesToHex(ctx.snapshot.enc_key) !== bytesToHex(viewingKey)) {
        throw new Error('Viewing key changed before inbox signing. Reconcile the captured change again.');
      }
      const { counter } = await this.requireUseCounter(device, {}, ctx.snapshot);
      const auth = device.arm === 'jubjub'
        ? device.sign(jubjubChallenges.appendInbox(ctx, device.pk, entry), counter)
        : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).appendInbox(ctx, device.pk, entry), counter);
      return this.durableAdapter!.prepare(`append_inbox_with_${auth.arm}`, [entry, ...authArgs(auth)]);
    };
  }

  private withSelectedSpend<T>(
    color: Uint8Array,
    selected: string | QualifiedCoin | undefined,
    action: (coin: QualifiedCoin, submit: SelectedSubmit) => Promise<T>,
    recoveryDevice?: EnrolledDevice,
  ): Promise<T> {
    return this.withStoreGuard(async () => {
      await this.changeCoordinator?.assertAvailable();
      const state = await this.readCoinStore();
      const coin = typeof selected === 'object'
        ? selected : selectCoin(state, color, selected);
      if (bytesToHex(coin.color) !== bytesToHex(color)) throw new Error('selected coin colour mismatch');
      const pinned = withSelectedCoin(state, coin);
      // Copy the input before any asynchronous signing code can run.
      const input = selectCoin(pinned, color, coinId(coin));
      const pin = { ...pinned.selectedCoin! };
      await this.privateStates.set(this.privateStateId, pinned);
      const matches = (value: any) => value && Object.entries(pin).every(([key, v]) => value[key] === v);
      let failed = false;
      let capture: ChangeJournalEntry | undefined;
      try {
        const submit: SelectedSubmit = async (name, args, retry = false) => {
          const invoke = async () => {
            const current = await this.privateStates.get(this.privateStateId);
            if (!matches(current?.selectedCoin)) throw new Error('selected coin changed before submission');
            withSelectedCoin(current, input);
            if (this.changeCoordinator) {
              const grant = name.includes('_with_grant_');
              const outcome = await this.changeCoordinator.execute({
                circuitId: name, input,
                recipient: (args[0] as { bytes: Uint8Array }).bytes,
                amount: args[2] as bigint,
                recovery: grant ? { mode: 'grant', entry: args[3] as Uint8Array } : { mode: 'owner' },
              }, () => this.durableAdapter!.prepare(name, args));
              capture = outcome.entry;
              return outcome.result;
            }
            return this.handle.callTx[name](...args);
          };
          return retry && !this.changeCoordinator ? submitWithDustRetry(name, invoke) : invoke();
        };
        const result = await action(input, submit);
        if (capture && recoveryDevice) {
          const entries = await this.changeCoordinator!.reconcile(this.prepareChangeBackfill(recoveryDevice));
          capture = entries.find(entry => entry.id === capture!.id)!;
        }
        return capture ? { ...result, capture } : result;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        try {
          // Read the latest state: never restore the old snapshot over spent
          // tombstones or other updates committed by the SDK.
          const current = await this.privateStates.get(this.privateStateId);
          if (matches(current?.selectedCoin)) {
            await this.privateStates.set(this.privateStateId, migrateCoinStore(current));
          }
        } catch (cleanupError) {
          if (!failed) throw cleanupError;
        }
      }
    });
  }

  // ── Permissionless surface ────────────────────────────────────────────────

  async depositUnshielded(color: Uint8Array, amount: bigint): Promise<TxResult> {
    const r = await submitWithDustRetry('deposit_unshielded', () => this.dispatch('deposit_unshielded', color, amount));
    return { txId: txId(r) };
  }

  async depositShielded(coin: ShieldedCoin, entry: Uint8Array): Promise<TxResult> {
    const r = await submitWithDustRetry('deposit_shielded', () => this.dispatch('deposit_shielded', coin, entry));
    return { txId: txId(r) };
  }

  // ── Authorised surface (high level: sign with a device, then call) ───────

  async withdrawUnshielded(
    device: EnrolledDevice,
    color: Uint8Array,
    amount: bigint,
    recipient: Uint8Array,
  ): Promise<TxResult> {
    const ctx = await this.callContext(device);
    const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.withdrawUnshielded(ctx, device.pk, color, amount, recipient), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).withdrawUnshielded(ctx, device.pk, color, amount, recipient), counter);
    const r = await this.withdrawUnshieldedWithAuth(color, amount, recipient, auth);
    this.advanceCounter(device, counter, epoch);
    return r;
  }

  /**
   * Rebuild both payment calls against current state after approval. A later
   * write to either balance of this colour can still cost a fee and prevent
   * settlement. Resolve uncertain outcomes before trying again.
   */
  async withdrawUnshieldedToContract(device: EnrolledDevice, color: Uint8Array, amount: bigint, recipient: Uint8Array): Promise<TxResult> {
    const deviceId = checkedDeviceId(device.deviceId);
    if (device.arm === 'k256' && device.envelope !== 0n) {
      throw new Error('unsupported_scheme: K256 contract payment requires envelope 0');
    }
    const pay = await prepareContractPayment(this.providers, this.address, recipient, color, amount,
      `withdraw_unshielded_to_contract_with_${device.arm}`, this.compiledContract);
    const ctx = deviceCallContext(this.addressBytes, pay.payerLedger, deviceId);
    const { counter, epoch, entry } = await this.requireUseCounter(device, {}, pay.payerLedger);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.withdrawUnshieldedToContract(ctx, device.pk, pay.color, amount, pay.recipient), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges)
        .withdrawUnshieldedToContract(ctx, device.pk, pay.color, amount, pay.recipient), counter);
    const result = await pay.submit(authArgs(auth), async current => {
      if (deviceApprovalChange(current, deviceId, epoch, ctx.authNonce, entry)) {
        throw new Error('device authorisation changed before payment submission');
      }
    });
    this.advanceCounter(device, counter, epoch);
    return result;
  }

  async withdrawShielded(
    device: EnrolledDevice,
    recipient: Uint8Array,
    color: Uint8Array,
    amount: bigint,
    selectedCoinId?: string,
  ): Promise<SpendOutcome> {
    return this.withSelectedSpend(color, selectedCoinId, async (coin, submit) => {
      if (amount > coin.value) throw new Error('selected coin has insufficient value for this spend');
      const ctx = await this.callContext(device);
      const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
      const auth = device.arm === 'jubjub'
        ? device.sign(jubjubChallenges.withdrawShielded(ctx, device.pk, recipient, color, amount, coin), counter)
        : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).withdrawShielded(ctx, device.pk, recipient, color, amount, coin), counter);
      const name = `withdraw_shielded_with_${auth.arm}`;
      const r = await submit(name, [{ bytes: recipient }, color, amount, ...authArgs(auth)], true);
      this.advanceCounter(device, counter, epoch);
      return { txId: txId(r), change: changeOf(r) };
    }, device);
  }

  async withdrawShieldedToContract(
    device: EnrolledDevice,
    recipient: Uint8Array,
    color: Uint8Array,
    amount: bigint,
    selectedCoinId?: string,
  ): Promise<DirectSpendOutcome> {
    return this.withSelectedSpend(color, selectedCoinId, async (coin, submit) => {
      if (amount > coin.value) throw new Error('selected coin has insufficient value for this spend');
      const ctx = await this.callContext(device);
      const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
      const auth = device.arm === 'jubjub'
        ? device.sign(jubjubChallenges.withdrawShieldedToContract(ctx, device.pk, recipient, color, amount, coin), counter)
        : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).withdrawShieldedToContract(ctx, device.pk, recipient, color, amount, coin), counter);
      const name = `withdraw_shielded_to_contract_with_${auth.arm}`;
      const r = await submit(name, [{ bytes: recipient }, color, amount, ...authArgs(auth)], true);
      this.advanceCounter(device, counter, epoch);
      return { txId: txId(r), ...directOutcomeOf(r, name) };
    }, device);
  }

  /** Pass the public key used by sealInboxEntry. Compare it to the same
   * snapshot that supplies the signing nonce and viewing revision. */
  async appendInbox(device: EnrolledDevice, entry: Uint8Array, sealedTo: Uint8Array): Promise<TxResult> {
    if (sealedTo?.length !== 32) throw new Error('The viewing key used to seal the coin entry is required');
    const ctx = await this.callContext(device);
    if (bytesToHex(ctx.snapshot.enc_key) !== bytesToHex(sealedTo)) {
      throw new Error('Viewing key changed before inbox signing. Seal the entry again.');
    }
    return this.submitInboxAppend(device, entry, ctx);
  }

  /** For opaque payloads such as envelopes encrypted to a separate reader.
   * The caller checks the recipient. Use appendInbox for coin descriptions. */
  async appendOpaqueInbox(device: EnrolledDevice, entry: Uint8Array): Promise<TxResult> {
    return this.submitInboxAppend(device, entry, await this.callContext(device));
  }

  private async submitInboxAppend(device: EnrolledDevice, entry: Uint8Array, ctx: CallContext): Promise<TxResult> {
    const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.appendInbox(ctx, device.pk, entry), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).appendInbox(ctx, device.pk, entry), counter);
    const r = await this.appendInboxWithAuth(entry, auth);
    this.advanceCounter(device, counter, epoch);
    return r;
  }

  async rotateEncKey(device: EnrolledDevice, newKey: Uint8Array): Promise<TxResult> {
    const ctx = await this.callContext(device);
    const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.rotateEncKey(ctx, device.pk, newKey), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).rotateEncKey(ctx, device.pk, newKey), counter);
    const r = await this.rotateEncKeyWithAuth(newKey, auth);
    this.advanceCounter(device, counter, epoch);
    return r;
  }

  /** Enrol a credential without mutating it. Use the returned device to sign. */
  async addDevice<D extends AnyDevice>(device: EnrolledDevice, newDevice: D,
    options?: DeviceEnrolmentOptions): Promise<EnrolledDeviceResult<D>> {
    const state = await this.ledgerState();
    const entry = deviceEnrolmentEntry(newDevice, this.addressBytes, state.device_epoch);
    const result = await this.enrolDevice(device, entry, state, options);
    const enrolled = deviceAtId(newDevice, result.deviceId);
    this.registerDevice(enrolled, state.device_epoch);
    return { ...result, device: enrolled };
  }

  /** Cross-client enrolment takes the inner entry at the current epoch.
   *  The entry is opaque, so its envelope cannot be checked here. */
  async addDeviceEntry(device: EnrolledDevice, newEntry: Uint8Array,
    options?: DeviceEnrolmentOptions): Promise<DeviceEnrolmentResult> {
    return this.enrolDevice(device, new Uint8Array(newEntry), await this.ledgerState(), options);
  }

  private async enrolDevice(device: EnrolledDevice, newEntry: Uint8Array, state: Ledger,
    options?: DeviceEnrolmentOptions): Promise<DeviceEnrolmentResult> {
    const deviceId = state.next_device_id;
    if (deviceId > 0xffffn) throw new RangeError('device IDs exhausted');
    // The approval binds the observed allocation cursor, even if another device adds first.
    const ctx = deviceCallContext(this.addressBytes, state, checkedDeviceId(device.deviceId));
    const { counter, epoch } = await this.requireUseCounter(device, {}, state);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.addDevice(ctx, device.pk, newEntry), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).addDevice(ctx, device.pk, newEntry), counter);
    await options?.beforeSubmit?.({
      networkContext: bytesToHex(state.network_context), account: this.address,
      epoch: state.device_epoch.toString(), deviceId: deviceId.toString(),
    });
    const r = await this.submitDeviceEnrolment(newEntry, auth, deviceId);
    this.advanceCounter(device, counter, epoch);
    return r;
  }

  private async warnBeforeRotation(deviceId: bigint, options?: DeviceRotationOptions): Promise<void> {
    if (!options?.confirm) {
      console.warn(DEVICE_ROTATION_WARNING);
      return;
    }
    if (await options.confirm({ account: this.address, deviceId, warning: DEVICE_ROTATION_WARNING }) !== true) {
      throw new Error('user_rejected: device rotation declined');
    }
  }

  /** Rotation preserves grants, including those issued with a stolen key.
   *  Remove and re-add with a fresh key, or call revokeAllGrants first.
   *  Secure every exposed ID and revoke any grants issued in the meantime. */
  async proposeRotation(device: EnrolledDevice, replacement: AnyDevice,
    options?: DeviceRotationOptions): Promise<DeviceEnrolmentResult> {
    const state = await this.ledgerState();
    const entry = deviceEnrolmentEntry(replacement, this.addressBytes, state.device_epoch);
    return this.submitRotationProposal(device, entry, state, options);
  }

  /** Cross-client handoff sends only the inner entry at the live epoch, counter zero.
   *  The entry is opaque, so its envelope cannot be checked here. */
  async proposeRotationEntry(device: EnrolledDevice, entry: Uint8Array,
    options?: DeviceRotationOptions): Promise<DeviceEnrolmentResult> {
    const copy = new Uint8Array(entry);
    return this.submitRotationProposal(device, copy, await this.ledgerState(), options);
  }

  async cancelRotation(device: EnrolledDevice): Promise<TxResult> {
    return this.submitRotationProposal(device, undefined, await this.ledgerState());
  }

  private async submitRotationProposal(device: EnrolledDevice, candidate: Uint8Array | undefined,
    state: Ledger, options?: DeviceRotationOptions): Promise<DeviceEnrolmentResult> {
    const deviceId = checkedDeviceId(device.deviceId);
    const ctx = deviceCallContext(this.addressBytes, state, deviceId);
    if (candidate === undefined) {
      if (!state.pending_rotations.member(deviceId)) throw new Error('no pending rotation');
    } else if (candidate.length !== 32 || candidate.every(b => b === 0)) {
      throw new Error('expected a nonzero 32-byte rotation entry');
    }
    const entry = candidate ?? new Uint8Array(32);
    const { counter, epoch } = await this.requireUseCounter(device, {}, state);
    if (candidate !== undefined) await this.warnBeforeRotation(deviceId, options);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.proposeRotation(ctx, device.pk, entry), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).proposeRotation(ctx, device.pk, entry), counter);
    const result = await this.proposeRotationWithAuth(entry, auth);
    this.advanceCounter(device, counter, epoch);
    return { ...result, deviceId };
  }

  /** Confirm a routine replacement without revoking grants issued by this ID. */
  async confirmRotation<D extends AnyDevice>(replacement: EnrolledDevice<D>,
    options?: DeviceRotationOptions): Promise<EnrolledDeviceResult<D>> {
    const deviceId = checkedDeviceId(replacement.deviceId);
    const state = await this.ledgerState();
    this.syncCounterEpoch(state.device_epoch);
    const ctx = deviceCallContext(this.addressBytes, state, deviceId);
    if (!state.pending_rotations.member(deviceId)) throw new Error('no pending rotation');
    const pending = state.pending_rotations.lookup(deviceId);
    if (!equalBytes(pending, replacement.entryAt(this.addressBytes, state.device_epoch, 0n))) {
      throw new Error('rotation credential mismatch');
    }
    await this.warnBeforeRotation(deviceId, options);
    const auth = replacement.arm === 'jubjub'
      ? replacement.sign(jubjubChallenges.confirmRotation(ctx, replacement.pk, pending), 0n)
      : await replacement.sign((replacement.arm === 'p256' ? p256Challenges : k256Challenges)
        .confirmRotation(ctx, replacement.pk, pending), 0n);
    const result = await this.confirmRotationWithAuth(auth);
    this.advanceCounter(replacement, 0n, state.device_epoch);
    return { ...result, deviceId, device: replacement };
  }

  /** Remove an enrolment and retire its grants without the target key or counter. */
  async removeDeviceById(device: EnrolledDevice, targetId: bigint): Promise<TxResult> {
    const state = await this.ledgerState();
    return this.removeTarget(device, targetId, state);
  }

  private async removeTarget(device: EnrolledDevice, target: bigint, state: Ledger): Promise<TxResult> {
    checkedDeviceId(target);
    const callerId = checkedDeviceId(device.deviceId);
    if (target === callerId) throw new Error('cannot remove the authorising device');
    if (!state.devices.member(target)) throw new Error('unknown device entry');
    const intent = pureCircuits.device_removal_intent(target);
    const ctx = deviceCallContext(this.addressBytes, state, callerId);
    const { counter, epoch } = await this.requireUseCounter(device, {}, state);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.removeDevice(ctx, device.pk, intent), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).removeDevice(ctx, device.pk, intent), counter);
    const result = await this.removeDeviceByIdWithAuth(target, auth);
    this.advanceCounter(device, counter, epoch);
    return result;
  }

  /** Verify the current credential and rolling entry. Schema 10 requires an
   * explicit enrolment even for ID 0 because a credential can occur twice. */
  async removeDevice(device: EnrolledDevice, target: EnrolledDevice, search: DeviceCounterSearchOptions = {}): Promise<TxResult> {
    checkedDeviceId(device.deviceId);
    const id = target.deviceId;
    if (id === undefined) {
      throw new Error('removal requires an explicit target device ID. Use deviceAtId or removeDeviceById');
    }
    const state = await this.ledgerState();
    await this.requireUseCounter(target, search, state);
    return this.removeTarget(device, id, state);
  }

  /** Resolve a current bound entry on the same snapshot used for signing. */
  async removeDeviceEntry(device: EnrolledDevice, entry: Uint8Array): Promise<TxResult> {
    const state = await this.ledgerState();
    const target = deviceIdForEntry(state, entry);
    return this.removeTarget(device, target, state);
  }

  /** Capture every live ID outside `known`, without the caller, from one
   *  snapshot. An empty `known` targets every other device. Supply `known`
   *  from the owner's own records: the wallet's counter cache is not a device list. */
  async planUnknownDeviceRemoval(device: Pick<EnrolledDevice, 'deviceId'>,
    known: readonly bigint[] | ReadonlySet<bigint>): Promise<UnknownDeviceRemovalPlan> {
    const deviceId = checkedDeviceId(device.deviceId);
    const keep = knownIds(known).add(deviceId);
    const state = await this.ledgerState();
    return {
      account: this.address, networkContext: bytesToHex(state.network_context), deviceId,
      epoch: state.device_epoch, nextDeviceId: state.next_device_id, targets: liveIds(state).filter(id => !keep.has(id)),
    };
  }

  /** Remove the plan's targets in order, one signed transaction each. IDs
   *  enrolled after the plan are reported in `remaining` and stay live, as is
   *  a target the final read still shows. A failure, a new device epoch or a
   *  snapshot older than the plan stops the pass with UnknownDeviceRemovalError.
   *  A plan made for another account, network or authorising ID is refused. */
  async removeUnknownDevices(device: EnrolledDevice, plan: UnknownDeviceRemovalPlan): Promise<UnknownDeviceRemovalResult> {
    const { networkContext, epoch, nextDeviceId, targets } = checkedRemovalPlan(plan, this.address, checkedDeviceId(device.deviceId));
    const removed: DeviceRemovalResult[] = [];
    const readInEpoch = async () => {
      const state = await this.ledgerState();
      if (bytesToHex(state.network_context) !== networkContext) throw new Error('removal plan belongs to another network');
      if (state.device_epoch !== epoch) throw new Error('device epoch changed since the removal plan');
      // An older snapshot can lack a planned target, which would read as already removed.
      if (state.next_device_id < nextDeviceId) throw new Error('ledger snapshot is older than the removal plan');
      return state;
    };
    for (const deviceId of targets) {
      try {
        // Each removal advances the caller's nonce, so sign against a fresh snapshot.
        const state = await readInEpoch();
        if (!state.devices.member(deviceId)) continue;
        removed.push({ ...await this.removeTarget(device, deviceId, state), deviceId });
      } catch (cause) {
        throw new UnknownDeviceRemovalError(removed, deviceId, cause);
      }
    }
    try {
      return { removed, remaining: liveIds(await readInEpoch()).filter(id => id >= nextDeviceId || targets.includes(id)) };
    } catch (cause) {
      throw new UnknownDeviceRemovalError(removed, null, cause);
    }
  }

  private forgetDeviceId(id: bigint): void {
    for (const [key, hint] of this.counters) {
      if (hint.deviceId === id.toString()) this.counters.delete(key);
    }
  }

  // ── Authorised surface (low level: caller supplies the Authorisation) ────
  //
  // The Authorisation's arm selects the `_with_<arm>` circuit; its fields
  // expand to the arm's trailing arguments (authArgs).

  async withdrawUnshieldedWithAuth(
    color: Uint8Array,
    amount: bigint,
    recipient: Uint8Array,
    a: Authorisation,
  ): Promise<TxResult> {
    const name = `withdraw_unshielded_with_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name,
      color, amount, { bytes: recipient }, ...authArgs(a),
    ));
    return { txId: txId(r) };
  }

  async withdrawShieldedWithAuth(
    recipient: Uint8Array,
    color: Uint8Array,
    amount: bigint,
    a: Authorisation,
    expectedCoin?: QualifiedCoin,
  ): Promise<SpendOutcome> {
    return this.withSelectedSpend(color, expectedCoin, async (_coin, submit) => {
      const name = `withdraw_shielded_with_${a.arm}`;
      const r = await submit(name, [{ bytes: recipient }, color, amount, ...authArgs(a)], true);
      return { txId: txId(r), change: changeOf(r) };
    });
  }

  async withdrawShieldedToContractWithAuth(
    recipient: Uint8Array,
    color: Uint8Array,
    amount: bigint,
    a: Authorisation,
    expectedCoin?: QualifiedCoin,
  ): Promise<DirectSpendOutcome> {
    return this.withSelectedSpend(color, expectedCoin, async (_coin, submit) => {
      const name = `withdraw_shielded_to_contract_with_${a.arm}`;
      const r = await submit(name, [{ bytes: recipient }, color, amount, ...authArgs(a)], true);
      return { txId: txId(r), ...directOutcomeOf(r, name) };
    });
  }

  async appendInboxWithAuth(entry: Uint8Array, a: Authorisation): Promise<TxResult> {
    const name = `append_inbox_with_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name, entry, ...authArgs(a)));
    return { txId: txId(r) };
  }

  async rotateEncKeyWithAuth(newKey: Uint8Array, a: Authorisation): Promise<TxResult> {
    const name = `rotate_enc_key_with_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name, newKey, ...authArgs(a)));
    return { txId: txId(r) };
  }

  /** Save the signing snapshot's next_device_id before submitting. The
   *  wallet's own view may lag behind an external signer. */
  async addDeviceWithAuth(newEntry: Uint8Array, a: Authorisation): Promise<DeviceEnrolmentResult> {
    return this.submitDeviceEnrolment(new Uint8Array(newEntry), a);
  }

  private async submitDeviceEnrolment(newEntry: Uint8Array, a: Authorisation,
    signedId?: bigint): Promise<DeviceEnrolmentResult> {
    const name = `add_device_with_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name, newEntry, ...authArgs(a)));
    const receipt = txId(r);
    // External approvals carry no readable allocation. Only this call's
    // successor advances its signed cursor by exactly one.
    if (signedId === undefined && !r.public.nextContractState) {
      throw new Error(`Missing enrolment state for transaction ${receipt}. Check findDeviceIds before retrying.`);
    }
    const deviceId = signedId ?? checkedDeviceId(readAccountLedger(r.public.nextContractState).next_device_id - 1n);
    return { txId: receipt, deviceId };
  }

  /** Show DEVICE_ROTATION_WARNING before signing a proposal. An all-zero
   *  entry is a signed cancellation. */
  async proposeRotationWithAuth(newEntry: Uint8Array, a: Authorisation): Promise<TxResult> {
    const name = `propose_rotation_with_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name, newEntry, ...authArgs(a)));
    return { txId: txId(r) };
  }

  /** Show DEVICE_ROTATION_WARNING before signing the confirmation. */
  async confirmRotationWithAuth(a: Authorisation): Promise<TxResult> {
    const name = `confirm_rotation_with_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name, ...authArgs(a)));
    this.forgetDeviceId(a.device_id);
    return { txId: txId(r) };
  }

  /** Submit the ID signed in device_removal_intent. The target's rolling
   *  entry may have changed since signing, even if its key is unchanged. */
  async removeDeviceByIdWithAuth(targetId: bigint, a: Authorisation): Promise<TxResult> {
    checkedDeviceId(targetId);
    const name = `remove_device_with_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name, targetId, ...authArgs(a)));
    this.forgetDeviceId(targetId);
    return { txId: txId(r) };
  }

  // ── Recovery (recovery MIP): the session, the gate, the veto ─────────────

  /** Publish one artefact set (recovery MIP section 5), gated by any
   *  enrolled owner arm. `phi` carries 1..4 public shares; unused slots are zero.
   *  `recoveryPk` is P = s·G for the session's fresh secret. */
  async publishRecoverySession(
    device: EnrolledDevice,
    artefacts: {
      recoveryPk: JubjubPoint;
      sessionNonce: Uint8Array;
      phi: bigint[];
      wrap: Uint8Array;
    },
  ): Promise<TxResult> {
    if (artefacts.phi.length < 1 || artefacts.phi.length > 4) {
      throw new Error(`phi carries ${artefacts.phi.length} entries; the slot bound admits 1..4`);
    }
    if (artefacts.sessionNonce.length !== 32 || artefacts.sessionNonce.every((b) => b === 0)) {
      throw new Error('session identifier must be 32 non-zero bytes; an all-zero identifier is a broken generator (REC-4)');
    }
    const slots: [bigint, bigint, bigint, bigint] = [0n, 0n, 0n, 0n];
    artefacts.phi.forEach((p, i) => {
      slots[i] = p;
    });
    const phiLen = BigInt(artefacts.phi.length);
    // Sign and submit the checked copy even if the caller mutates the
    // artefacts while the wallet is waiting for an authenticator.
    const recoveryPk = checkedJubjubPoint(artefacts.recoveryPk, 'session recovery key').toAffine();
    const ctx = await this.callContext(device);
    if (equalBytes(recoveryKeyHash(recoveryPk), ctx.snapshot.recovery_key_hash)) {
      throw new Error('session recovery key must differ from the current recovery key');
    }
    const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.publishRecoverySession(
          ctx, device.pk, recoveryPk, artefacts.sessionNonce, slots, phiLen, artefacts.wrap,
        ), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).publishRecoverySession(
          ctx, device.pk, recoveryPk, artefacts.sessionNonce, slots, phiLen, artefacts.wrap,
        ), counter);
    const name = `publish_recovery_session_with_${auth.arm}`;
    const r = await submitWithDustRetry(name, () =>
      this.dispatch(name,
        recoveryPk, artefacts.sessionNonce,
        slots[0], slots[1], slots[2], slots[3], phiLen, artefacts.wrap,
        ...authArgs(auth),
      ));
    this.advanceCounter(device, counter, epoch);
    return { txId: txId(r) };
  }

  /** Submit a recovery (recovery MIP section 6 steps 1 to 4) through the
   *  signature gate. The recovery secret signs the submission challenge
   *  here and is not retained (REC-6); the successor device co-signs it.
   *  The prover receives the public keys and signatures, but neither
   *  signing scalar (REC-11). The successor is a JubJub device. The contract
   *  precomputes its entry at the post-bump epoch.
   *
   *  `nowUpperSeconds` is the submission deadline in Unix seconds, and the
   *  veto window starts at that value. The contract accepts a deadline from
   *  block time up to `RECOVERY_SUBMIT_LEAD_SECONDS()` ahead of it. With
   *  `timing`, a deadline outside that range, or one too close to cover
   *  proving and admission, is refused with `RecoveryDeadlineError`. The
   *  check runs after the ledger read, before the recovery secret is used,
   *  and again before each dispatch attempt. Without `timing` the circuit's
   *  asserts are the only check. */
  async recoverSubmit(
    recoverySecret: bigint | Uint8Array,
    successor: JubjubDevice,
    successorRecoveryKey: JubjubPoint,
    nowUpperSeconds: bigint,
    timing?: GrantPreflightOptions,
  ): Promise<TxResult> {
    const successorRecoveryPk = checkedJubjubPoint(successorRecoveryKey, 'successor recovery key').toAffine();
    const checkDeadline = async () => {
      if (timing) await checkRecoveryDeadline(nowUpperSeconds, pureCircuits.RECOVERY_SUBMIT_LEAD_SECONDS(), timing);
    };
    const l = await this.ledgerState();
    // After the read, so its latency cannot age the check.
    await checkDeadline();
    const recovery = recoveryKey(recoverySecret);
    if (!equalBytes(recoveryKeyHash(recovery.pk), l.recovery_key_hash)) {
      throw new Error('recovery key mismatch');
    }
    if (equalBytes(recoveryKeyHash(successorRecoveryPk), l.recovery_key_hash)) {
      throw new Error('successor recovery key equals the key being consumed; sample a fresh recovery secret (recovery MIP section 5)');
    }
    const ctx = { contractAddress: this.addressBytes, authNonce: l.recovery_revision, snapshot: l };
    const auth = signRecoverSubmit(
      recovery,
      successor,
      recoverSubmitChallenge(
        ctx, recovery.pk, successor.pk, successorRecoveryPk, l.device_epoch + 1n, nowUpperSeconds,
      ),
      {
        successorRecoveryPk,
        expectedEpoch: l.device_epoch,
        expectedNonce: l.recovery_revision,
        nowUpper: nowUpperSeconds,
      },
    );
    const r = await submitWithDustRetry('recover_submit', async () => {
      // Signing and each DUST wait take time, so every attempt checks again.
      await checkDeadline();
      return this.dispatch('recover_submit', ...recoverSubmitArgs(auth));
    });
    return { txId: txId(r) };
  }

  /**
   * Veto a pending recovery (recovery MIP section 6 step 5), device-gated on
   * any owner arm. Signs once. After an attempt the node recorded as failed,
   * rebuilds while the state the approval is signed over is unchanged, up to
   * `maxRebuilds` times (default 8: a cap of 9 charged attempts, not a
   * bound on what deposits can force). Each attempt runs inside the DUST
   * retry, so it can build more than once. Other refusals and transport
   * errors are rethrown unchanged. The local counter advances on success only.
   * - CallRebuildExhausted: the approval is unconsumed; call again.
   * - CallApprovalConsumed: `change` names what moved. After 'epoch' or
   *   'removed' this device is no longer enrolled. After any other change,
   *   call again if `pending_recovery` is true.
   * - CallGuardFailed: the ledger at the failed attempt's block could not be
   *   read; nothing was resubmitted.
   */
  async recoverCancel(device: EnrolledDevice, options: RebuildOptions = {}): Promise<RecoverCancelResult> {
    const deviceId = checkedDeviceId(device.deviceId);
    const settings = rebuildSettings(options, 8);
    const ctx = await this.callContext(device);
    const { counter, epoch, entry } = await this.requireUseCounter(device, {}, ctx.snapshot);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.recoverCancel(ctx, device.pk), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).recoverCancel(ctx, device.pk), counter);
    const name = `recover_cancel_with_${auth.arm}`;
    const approvalChange = async ({ blockHash }: FailedBlock): Promise<ApprovalChange | undefined> => {
      // At the failed receipt's block: the indexer's latest read can lag behind it.
      const current = await this.ledgerState({ type: 'blockHash', blockHash });
      // The challenge also binds the signing-time recovery revision. Checked
      // after the device's own fields, so this device's landed cancel stays 'nonce'.
      return deviceApprovalChange(current, deviceId, epoch, ctx.authNonce, entry)
        ?? (current.recovery_revision !== ctx.snapshot.recovery_revision ? 'revision' : undefined);
    };
    const { result, rebuilds } = await submitWithRebuild(name, () => this.dispatch(name, ...authArgs(auth)),
      approvalChange, { ...options, ...settings });
    this.advanceCounter(device, counter, epoch);
    return { txId: txId(result), rebuilds };
  }

  /** Finalise a recovery whose veto window has closed (permissionless). */
  async recoverFinalise(): Promise<TxResult> {
    const r = await submitWithDustRetry('recover_finalise', () => this.dispatch('recover_finalise'));
    this.counters.clear();
    this.counterEpoch = undefined;
    return { txId: txId(r) };
  }

  // ── Scoped grants (scoped-grants MIP): ledger reads ──────────────────────

  /** The record under a grant id, or null when the map has no entry (a
   *  revoked grant is a record with `active == false`, not null). */
  async grantRecord(grantId: Uint8Array): Promise<GrantRecord | null> {
    const l = await this.ledgerState();
    return l.grants.member(grantId) ? l.grants.lookup(grantId) : null;
  }

  /** The signing context of the next call under a grant (section 6.3):
   *  the record's `issued_at` and `nonce` as the ledger holds them now. */
  async grantContext(grantId: Uint8Array): Promise<GrantContext> {
    const g = await this.grantRecord(grantId);
    if (!g) throw new Error(`no grant record under ${bytesToHex(grantId)}`);
    return { contractAddress: this.addressBytes, grantId, issuedAt: g.issued_at, grantNonce: g.nonce };
  }

  /** Keep liveness and signing inputs on one ledger snapshot. The raw
   * grantContext remains available for deliberate conformance faults. */
  private async checkedGrant(grantId: Uint8Array, options?: GrantPreflightOptions, snapshot?: Ledger): Promise<{
    context: GrantContext; record: GrantRecord; encKey: Uint8Array; epoch: bigint; generation: bigint;
  }> {
    const l = snapshot ?? await this.ledgerState();
    if (!l.grants.member(grantId)) throw new GrantPreflightError('missing', 'unknown grant');
    const g = l.grants.lookup(grantId);
    if (!g.active) throw new GrantPreflightError('inactive', 'grant revoked');
    if (g.epoch !== l.device_epoch) throw new GrantPreflightError('stale_epoch', 'grant epoch stale');
    if (g.gen !== l.grant_generation) throw new GrantPreflightError('stale_generation', 'grant generation stale');
    if (!hasLiveGrantIssuer(l, grantId)) throw new GrantPreflightError('inactive', 'grant issuer removed');
    await checkGrantExpiry(g.scope.expires_at, options);
    return {
      context: { contractAddress: this.addressBytes, grantId, issuedAt: g.issued_at, grantNonce: g.nonce },
      record: g, encKey: l.enc_key, epoch: l.device_epoch, generation: l.grant_generation,
    };
  }

  /** A slow authenticator can outlive the checked horizon. Refuse changed
   * state before dispatch; never silently request a replacement signature. */
  private async recheckGrant(
    before: Awaited<ReturnType<CustodyAccount['checkedGrant']>>,
    options?: GrantPreflightOptions,
    encKey?: Uint8Array,
    snapshot?: Ledger,
  ): Promise<void> {
    const after = await this.checkedGrant(before.context.grantId, options, snapshot);
    if (after.context.issuedAt !== before.context.issuedAt || after.context.grantNonce !== before.context.grantNonce
      || after.epoch !== before.epoch || after.generation !== before.generation) {
      throw new GrantPreflightError('state_changed', 'grant signing state changed; read current state before a new authorisation');
    }
    if (encKey && bytesToHex(after.encKey) !== bytesToHex(encKey)) {
      throw new GrantPreflightError('encryption_key_changed', 'account encryption key changed before grant submission');
    }
  }

  /** The `grant_generation` cell, bumped only by `revoke_all_grants`. */
  async grantGeneration(): Promise<bigint> {
    const l = await this.ledgerState();
    return l.grant_generation;
  }

  /** The id of a grantee at this account for an origin and slot, on the
   *  grantee's own arm. */
  grantIdOf(grantee: AnyGrantee, originHash: Uint8Array, slot: bigint): Uint8Array {
    return grantee.grantId(this.addressBytes, originHash, slot);
  }

  // ── Scoped grants: lifecycle (device-gated, high level) ──────────────────
  //
  // Device-signed on the device's arm over the caller nonce, advancing the roster
  // counter like every other gated call. The issue challenge binds the
  // salted scope digest, not the plaintext fields (section 6.1).

  /**
   * Issue a grant: `grantId` is the grantee's identity (`grantIdOf`), the
   * scope the plaintext of section 4.2, `scopeSalt` 32 fresh random bytes
   * the caller keeps for the grantee's opening and never reuses. The issue
   * rules are checked client-side first so a refused scope never reaches a
   * device signature.
   */
  async issueGrant(device: EnrolledDevice, target: Uint8Array | ContractPaymentGrantTarget, scope: PlainScope,
    scopeSalt: Uint8Array, options?: GrantPreflightOptions): Promise<TxResult> {
    checkedDeviceId(device.deviceId);
    assertIssueRules(scope);
    // Retain the exact terms and salt through capability checks, consent, and asynchronous signing.
    scope = structuredClone(scope);
    if (scope.opWithdrawShieldedToContract && scope.recipientKind === RECIPIENT_CONTRACT_ADDRESS) {
      checkShieldedGrantContractRecipient(scope.recipient, this.addressBytes);
    }
    scopeSalt = new Uint8Array(scopeSalt);
    const digest = scopeDigest(scopeSalt, scope);
    const issue = scope.opWithdrawUnshieldedToContract ? 'issueGrantV3' : 'issueGrant';
    const name = `${scope.opWithdrawUnshieldedToContract ? 'issue_grant_v3' : 'issue_grant'}_with_${device.arm}`;
    let grantId: Uint8Array;
    if (scope.opWithdrawUnshieldedToContract) {
      if (target instanceof Uint8Array || typeof target.confirm !== 'function') {
        throw new Error('invalid_scope: contract payments require a grantee credential and explicit consent');
      }
      grantId = contractPaymentGrantId(this.addressBytes, target, scope);
      const payer = await queryContractState(this.providers.publicDataProvider, this.address);
      await Promise.all([name, `withdraw_unshielded_to_contract_with_grant_${target.grantee.arm}`].map(id =>
        requirePaymentOperation(this.providers, this.address, id, 'payer', payer)));
      if (scope.recipientKind === 3n) {
        const payee = bytesToHex(scope.recipient);
        await requirePaymentOperation(this.providers, payee, 'deposit_unshielded', 'recipient',
          await queryContractState(this.providers.publicDataProvider, payee));
      }
      await checkGrantExpiry(scope.expiresAt, options);
      if (await target.confirm({ permission: CONTRACT_PAYMENT_PERMISSION, payer: this.address, grantId: bytesToHex(grantId),
        scope: structuredClone(scope), recipientDescription: describeContractGrantRecipient(scope),
        keyReuseWarning: KEY_REUSE_WARNING }) !== true) {
        throw new Error('user_rejected: contract payment grant declined');
      }
    } else {
      if (!(target instanceof Uint8Array)) throw new Error('expected grantId for ordinary issuance');
      grantId = new Uint8Array(target);
    }
    const ctx = await this.callContext(device);
    const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
    await checkGrantExpiry(scope.expiresAt, options);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges[issue](ctx, device.pk, grantId, digest, scope.read), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges)[issue](ctx, device.pk, grantId, digest, scope.read), counter);
    await checkGrantExpiry(scope.expiresAt, options);
    const submitted = await this.dispatch(name, grantId, ...scopeArgs(scope), scopeSalt, ...authArgs(auth));
    this.advanceCounter(device, counter, epoch);
    return { txId: txId(submitted) };
  }

  /** Verified profiles and issuing arms at the selected account and chain. */
  async authenticationGrantCapabilities(configuration: AuthenticationNetwork) {
    const state = await queryContractState(this.providers.publicDataProvider, this.address);
    const capabilities = await authenticationCapabilities(state, id => this.providers.zkConfigProvider.getVerifierKey(id),
      configuration, this.deploymentNetwork);
    return { ...capabilities, grantProfile: GRANT_PROFILE };
  }

  /** Direct issuance and transported requests share the approval and attenuation checks. */
  async issueAuthenticationGrant(device: EnrolledDevice, request: AuthenticationGrantRequest,
    configuration: AuthenticationNetwork, timing?: GrantPreflightOptions): Promise<TxResult & AuthenticationGrantReceipt> {
    const deviceId = checkedDeviceId(device.deviceId);
    const { clientId } = request;
    const element = structuredClone(request.element);
    checkAuthenticationRequest(element);
    const key = request.grantee;
    // A caller may supply a software signer. Copy only public data to the consent screen.
    const pk = { x: key.pk.x, y: key.pk.y };
    const grantee: AuthenticationCredential = key.arm === 'jubjub' ? { arm: key.arm, pk }
      : { arm: key.arm, pk: { ...pk, identity: key.pk.identity }, envelope: key.envelope };
    const { id } = authenticationIdentity(this.addressBytes, grantee, clientId, element.slot);
    const context: AuthenticationNetwork = { network: structuredClone(configuration.network),
      observeNetwork: height => configuration.observeNetwork(height) };
    const read = async () => {
      const available = await this.authenticationGrantCapabilities(context);
      if (!available.profiles.includes(grantee.arm)) throw new Error('unsupported_scheme: grantee verifier unavailable');
      if (!available.issuers.includes(device.arm)) throw new Error('account_not_capable: owner issuer unavailable');
      const state = available.snapshot;
      for (const records of [state.auth_grants, state.grants]) {
        if (!records.member(id)) continue;
        const g = records.lookup(id);
        // Expiry limits use, while an active id in this epoch/generation still occupies its slot.
        if (g.active && g.epoch === state.device_epoch && g.gen === state.grant_generation && hasLiveGrantIssuer(state, id)) {
          throw new Error('grant_occupied: revoke the current grant before reissue');
        }
      }
      return available;
    };
    const { chain } = await read();
    await checkGrantExpiry(BigInt(element.bounds.expires_at), timing);
    const approved = await request.confirm({ permission: AUTHENTICATE, clientId, chain, account: this.address,
      grantee: structuredClone(grantee), slot: element.slot, scope: structuredClone(element.bounds), keyReuseWarning: KEY_REUSE_WARNING });
    if (approved === false) throw new Error('access_denied: authentication grant declined');
    const scope = structuredClone(approved);
    checkAuthenticationApproval(element.bounds, scope);
    const expiresAt = BigInt(scope.expires_at);
    const { snapshot, network } = await read();
    const { counter, epoch } = await this.requireUseCounter(device, {}, snapshot);
    const salt = randomBytes32();
    const { operation, count, c0, c1, policy } = authenticationPolicy(this.addressBytes, scope, salt);
    const digest = pureCircuits.derive_auth_grant_scope_digest({ bytes: this.addressBytes }, network, policy, expiresAt);
    await checkGrantExpiry(expiresAt, timing);
    const ctx = deviceCallContext(this.addressBytes, snapshot, deviceId);
    const auth = await signAuthenticationIssue(device, ctx, id, digest, counter);
    await checkGrantExpiry(expiresAt, timing);
    const r = await this.dispatch(`issue_auth_grant_with_${device.arm}`, id, operation, count, c0, c1, expiresAt, salt, ...authArgs(auth));
    this.advanceCounter(device, counter, epoch);
    return { txId: txId(r), grant_id: bytesToHex(id), scope_salt: bytesToHex(salt), scope };
  }

  /** Prepare a signed invocation. batchPosition counts earlier uses of this
   * same grant in the transaction, starting at zero for each grant. */
  async prepareGrantAuthentication(grantee: AuthenticationGrantee, clientId: string,
    request: AuthenticationRequestElement, receipt: AuthenticationGrantReceipt,
    caller: Uint8Array, argsHash: Uint8Array, configuration: AuthenticationNetwork, timing?: GrantPreflightOptions, batchPosition = 0n) {
    request = structuredClone(request);
    receipt = structuredClone(receipt);
    caller = new Uint8Array(caller);
    argsHash = new Uint8Array(argsHash);
    const { snapshot, network, profiles } = await this.authenticationGrantCapabilities(configuration);
    if (!profiles.includes(grantee.arm)) throw new Error('unsupported_scheme: grantee verifier unavailable');
    const checked = await confirmAuthenticationGrant(this.addressBytes, snapshot, grantee, clientId, request, receipt, timing);
    return signAuthenticationUse(this.addressBytes, network, grantee, checked, caller, argsHash, batchPosition);
  }

  /** Revoke one grant: the record becomes a tombstone (`active == false`)
   *  and the id may be re-issued later under a fresh salt. */
  async revokeGrant(device: EnrolledDevice, grantId: Uint8Array): Promise<TxResult> {
    const ctx = await this.callContext(device);
    const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.revokeGrant(ctx, device.pk, grantId), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).revokeGrant(ctx, device.pk, grantId), counter);
    const r = await this.revokeGrantWithAuth(grantId, auth);
    this.advanceCounter(device, counter, epoch);
    return r;
  }

  /** Revoke all spending and sign-in grants across every issuer. Enrolled
   *  devices retain owner authority and can issue new grants. */
  async revokeAllGrants(device: EnrolledDevice): Promise<TxResult> {
    const ctx = await this.callContext(device);
    const { counter, epoch } = await this.requireUseCounter(device, {}, ctx.snapshot);
    const auth = device.arm === 'jubjub'
      ? device.sign(jubjubChallenges.revokeAllGrants(ctx, device.pk), counter)
      : await device.sign((device.arm === 'p256' ? p256Challenges : k256Challenges).revokeAllGrants(ctx, device.pk), counter);
    const r = await this.revokeAllGrantsWithAuth(auth);
    this.advanceCounter(device, counter, epoch);
    return r;
  }

  // ── Scoped grants: lifecycle (low level: caller supplies the Authorisation)

  async issueGrantWithAuth(grantId: Uint8Array, scope: PlainScope, scopeSalt: Uint8Array, a: Authorisation): Promise<TxResult> {
    const name = `${scope.opWithdrawUnshieldedToContract ? 'issue_grant_v3' : 'issue_grant'}_with_${a.arm}`;
    if (scope.opWithdrawUnshieldedToContract) {
      await requirePaymentOperation(this.providers, this.address, name, 'payer',
        await queryContractState(this.providers.publicDataProvider, this.address));
    } else {
      await this.ledgerState();
    }
    const r = await submitWithDustRetry(name, () => this.dispatch(name,
      grantId, ...scopeArgs(scope), scopeSalt, ...authArgs(a),
    ));
    return { txId: txId(r) };
  }

  async revokeGrantWithAuth(grantId: Uint8Array, a: Authorisation): Promise<TxResult> {
    const name = `revoke_grant_with_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name, grantId, ...authArgs(a)));
    return { txId: txId(r) };
  }

  async revokeAllGrantsWithAuth(a: Authorisation): Promise<TxResult> {
    const name = `revoke_all_grants_with_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name, ...authArgs(a)));
    return { txId: txId(r) };
  }

  // ── Scoped grants: the grant twins (grantee-signed, high level) ──────────
  //
  // Each call reads the record's context (issued_at, nonce) under the id
  // the grantee and opening determine, collects the witness value the
  // shielded twins will consume (the held coin, AUTH-10), builds the arm's
  // challenge, has the grantee sign it, and targets
  // `<operation>_with_grant_<arm>`. The opening's `spentPrev` must equal
  // the cumulative value released so far; the caller advances it by
  // `amount` after a successful call. Device nonces and the device roster
  // are untouched by a grant call (GR-5).
  //
  // The shielded twins take the change entry the grantee pre-encrypted to
  // the account's `enc_key` (appended in the same circuit when the send
  // produces change): the caller supplies `changeEntry`; no helper
  // precomputes it here, since whether the change coin's nonce is
  // predictable before the call is a question the E2 suite tests. `encPk`
  // defaults to the live `enc_key` cell; a stale value aborts the call
  // in-circuit rather than orphaning the change.

  async withdrawUnshieldedWithGrant(
    grantee: AnyGrantee,
    opening: GrantOpening,
    color: Uint8Array,
    amount: bigint,
    recipient: Uint8Array,
    options?: GrantPreflightOptions,
  ): Promise<TxResult> {
    const checked = await this.checkedGrant(this.grantIdOf(grantee, opening.originHash, opening.slot), options);
    const g = checked.context;
    const auth = grantee.arm === 'jubjub'
      ? grantee.sign(jubjubGrantChallenges.withdrawUnshielded(g, grantee.pk, color, amount, recipient))
      : await grantee.sign((grantee.arm === 'p256' ? p256GrantChallenges : k256GrantChallenges).withdrawUnshielded(g, grantee.pk, color, amount, recipient));
    await this.recheckGrant(checked, options);
    // One dispatch only. A refused attempt must re-enter this method, reread
    // state and head time, and request a fresh authorisation if still usable.
    const name = `withdraw_unshielded_with_grant_${auth.arm}`;
    const r = await this.dispatch(name, color, amount, { bytes: recipient }, ...grantAuthArgs(opening, auth));
    return { txId: txId(r) };
  }

  /** Pay through a grant with the same balance contention as {@link withdrawUnshieldedToContract}. */
  async withdrawUnshieldedToContractWithGrant(grantee: AnyGrantee, opening: GrantOpening, color: Uint8Array,
    amount: bigint, recipient: Uint8Array, options?: GrantPreflightOptions): Promise<TxResult> {
    opening = structuredClone(opening);
    const pay = await prepareContractPayment(this.providers, this.address, recipient, color, amount,
      `withdraw_unshielded_to_contract_with_grant_${grantee.arm}`, this.compiledContract);
    const checked = await this.checkedGrant(this.grantIdOf(grantee, opening.originHash, opening.slot), options, pay.payerLedger);
    checkContractGrantPayment(checked.record, opening, grantee, pay.color, amount, pay.recipient);
    const g = checked.context;
    const auth = grantee.arm === 'jubjub'
      ? grantee.sign(jubjubGrantChallenges.withdrawUnshieldedToContract(g, grantee.pk, pay.color, amount, pay.recipient))
      : await grantee.sign((grantee.arm === 'p256' ? p256GrantChallenges : k256GrantChallenges)
        .withdrawUnshieldedToContract(g, grantee.pk, pay.color, amount, pay.recipient));
    return pay.submit(grantAuthArgs(opening, auth), current => this.recheckGrant(checked, options, undefined, current));
  }

  async withdrawShieldedWithGrant(
    grantee: AnyGrantee,
    opening: GrantOpening,
    recipient: Uint8Array,
    color: Uint8Array,
    amount: bigint,
    changeEntry: Uint8Array,
    encPk?: Uint8Array,
    options?: ShieldedGrantOptions,
  ): Promise<SpendOutcome> {
    checkShieldedGrantAmount(amount);
    return this.withSelectedSpend(color, options?.coinId, async (coin, submit) => {
      if (amount > coin.value) throw new Error('selected coin has insufficient value for this spend');
      const checked = await this.checkedGrant(this.grantIdOf(grantee, opening.originHash, opening.slot), grantTiming(options));
      const g = checked.context;
      const enc = encPk ?? checked.encKey;
      if (bytesToHex(enc) !== bytesToHex(checked.encKey)) {
        throw new GrantPreflightError('encryption_key_changed', 'supplied change encryption key is not current');
      }
      const auth = grantee.arm === 'jubjub'
        ? grantee.sign(jubjubGrantChallenges.withdrawShielded(g, grantee.pk, recipient, color, amount, changeEntry, enc, coin))
        : await grantee.sign((grantee.arm === 'p256' ? p256GrantChallenges : k256GrantChallenges).withdrawShielded(g, grantee.pk, recipient, color, amount, changeEntry, enc, coin));
      await this.recheckGrant(checked, grantTiming(options), enc);
      const name = `withdraw_shielded_with_grant_${auth.arm}`;
      const r = await submit(name, [{ bytes: recipient }, color, amount, changeEntry, enc, ...grantAuthArgs(opening, auth)]);
      return { txId: txId(r), change: changeOf(r) };
    });
  }

  async withdrawShieldedToContractWithGrant(
    grantee: AnyGrantee,
    opening: GrantOpening,
    recipient: Uint8Array,
    color: Uint8Array,
    amount: bigint,
    changeEntry: Uint8Array,
    encPk?: Uint8Array,
    options?: ShieldedGrantOptions,
  ): Promise<DirectSpendOutcome> {
    checkShieldedGrantAmount(amount);
    recipient = new Uint8Array(recipient);
    checkShieldedGrantContractRecipient(recipient, this.addressBytes);
    return this.withSelectedSpend(color, options?.coinId, async (coin, submit) => {
      if (amount > coin.value) throw new Error('selected coin has insufficient value for this spend');
      const checked = await this.checkedGrant(this.grantIdOf(grantee, opening.originHash, opening.slot), grantTiming(options));
      const g = checked.context;
      const enc = encPk ?? checked.encKey;
      if (bytesToHex(enc) !== bytesToHex(checked.encKey)) {
        throw new GrantPreflightError('encryption_key_changed', 'supplied change encryption key is not current');
      }
      const auth = grantee.arm === 'jubjub'
        ? grantee.sign(jubjubGrantChallenges.withdrawShieldedToContract(g, grantee.pk, recipient, color, amount, changeEntry, enc, coin))
        : await grantee.sign((grantee.arm === 'p256' ? p256GrantChallenges : k256GrantChallenges).withdrawShieldedToContract(g, grantee.pk, recipient, color, amount, changeEntry, enc, coin));
      await this.recheckGrant(checked, grantTiming(options), enc);
      const name = `withdraw_shielded_to_contract_with_grant_${auth.arm}`;
      const r = await submit(name, [{ bytes: recipient }, color, amount, changeEntry, enc, ...grantAuthArgs(opening, auth)]);
      return { txId: txId(r), ...directOutcomeOf(r, name) };
    });
  }

  /** The live encryption key used to seal change entries. */
  async encKey(): Promise<Uint8Array> {
    const l = await this.ledgerState();
    return l.enc_key;
  }

  // ── Scoped grants: the grant twins (low level, for fault injection) ──────
  //
  // The authorisation's arm selects the `_with_grant_<arm>` circuit; the
  // opening and the authorisation expand to the section 6.1 trailer
  // (grantAuthArgs). Conformance tests inject faults here: a stale grant
  // nonce, a wrong spent_prev, a foreign key, a mismatched salt.

  async withdrawUnshieldedWithGrantAuth(
    color: Uint8Array,
    amount: bigint,
    recipient: Uint8Array,
    opening: GrantOpening,
    a: GrantAuthorisation,
  ): Promise<TxResult> {
    const name = `withdraw_unshielded_with_grant_${a.arm}`;
    const r = await submitWithDustRetry(name, () => this.dispatch(name,
      color, amount, { bytes: recipient }, ...grantAuthArgs(opening, a),
    ));
    return { txId: txId(r) };
  }

  async withdrawShieldedWithGrantAuth(
    recipient: Uint8Array,
    color: Uint8Array,
    amount: bigint,
    changeEntry: Uint8Array,
    encPk: Uint8Array,
    opening: GrantOpening,
    a: GrantAuthorisation,
    expectedCoin?: QualifiedCoin,
  ): Promise<SpendOutcome> {
    return this.withSelectedSpend(color, expectedCoin, async (_coin, submit) => {
      const name = `withdraw_shielded_with_grant_${a.arm}`;
      const r = await submit(name, [{ bytes: recipient }, color, amount, changeEntry, encPk, ...grantAuthArgs(opening, a)], true);
      return { txId: txId(r), change: changeOf(r) };
    });
  }

  async withdrawShieldedToContractWithGrantAuth(
    recipient: Uint8Array,
    color: Uint8Array,
    amount: bigint,
    changeEntry: Uint8Array,
    encPk: Uint8Array,
    opening: GrantOpening,
    a: GrantAuthorisation,
    expectedCoin?: QualifiedCoin,
  ): Promise<DirectSpendOutcome> {
    return this.withSelectedSpend(color, expectedCoin, async (_coin, submit) => {
      const name = `withdraw_shielded_to_contract_with_grant_${a.arm}`;
      const r = await submit(name, [{ bytes: recipient }, color, amount, changeEntry, encPk, ...grantAuthArgs(opening, a)], true);
      return { txId: txId(r), ...directOutcomeOf(r, name) };
    });
  }

  /** Raw call-tx surface, for tests that need shapes not modelled above. */
  get callTx(): any {
    return new Proxy(this.handle.callTx, {
      get: (target, name) => typeof name === 'string' && typeof target[name] === 'function'
        ? (...args: unknown[]) => this.dispatch(name, ...args) : target[name],
    });
  }
}

/**
 * The arm's activation arguments. The k256 activation takes the reserved
 * envelope selector (0 for a device) as a third argument, because the boot
 * commitment and the entry it derives both bind it
 * (`derive_boot_commitment_with_k256(salt, pk, envelope)`); the jubjub arm
 * has no envelope. Passing only `(pk, salt)` on the k256 arm fails before a
 * transaction exists with `activate_initial_device_with_k256: expected 4
 * arguments (as invoked from Typescript), received 3`.
 */
function activationArgs(device: AnyDevice, salt: Uint8Array): unknown[] {
  if (device.arm === 'p256') return [device.pk, salt, device.policy];
  return device.arm === 'k256' ? [device.pk, salt, requireK256DeviceEnvelope(device)] : [device.pk, salt];
}

/* Read the slot once for an entire counter search. */
function entryMatcher(state: Ledger, id: bigint): ((candidate: Uint8Array) => boolean) | undefined {
  if (!state.devices.member(id)) return undefined;
  const current = state.devices.lookup(id);
  return entry => equalBytes(current, entry);
}

function knownIds(known: readonly bigint[] | ReadonlySet<bigint>): Set<bigint> {
  // A single-use iterator is empty on its second read, which would target every device.
  if (!Array.isArray(known) && !(known instanceof Set)) throw new TypeError('known device IDs must be an array or a Set');
  const ids = new Set<bigint>();
  for (const id of known) ids.add(checkedDeviceId(id));
  return ids;
}

function checkedRemovalPlan(plan: UnknownDeviceRemovalPlan, account: string, callerId: bigint): UnknownDeviceRemovalPlan {
  if (typeof plan?.account !== 'string' || typeof plan.networkContext !== 'string' || typeof plan.deviceId !== 'bigint'
    || typeof plan.epoch !== 'bigint' || typeof plan.nextDeviceId !== 'bigint' || !Array.isArray(plan.targets)) {
    throw new TypeError('removal needs a plan from planUnknownDeviceRemoval');
  }
  if (plan.account !== account) throw new Error('removal plan belongs to another account');
  if (plan.deviceId !== callerId) throw new Error('removal plan belongs to another authorising device');
  const targets = plan.targets.map(checkedDeviceId);
  if (targets.includes(callerId)) throw new Error('cannot remove the authorising device');
  return { ...plan, targets };
}

function liveIds(state: Ledger): bigint[] {
  const ids: bigint[] = [];
  for (const [id] of state.devices) ids.push(id);
  return ids.sort((a, b) => Number(a - b));
}

/** The first device field a device approval is signed over that differs in `current`, or undefined. */
export function deviceApprovalChange(current: Ledger, deviceId: bigint, epoch: bigint, authNonce: bigint,
  entry: Uint8Array): Exclude<ApprovalChange, 'revision'> | undefined {
  if (current.device_epoch !== epoch) return 'epoch';
  const matches = entryMatcher(current, deviceId);
  if (!matches || !current.device_nonces.member(deviceId)) return 'removed';
  if (current.device_nonces.lookup(deviceId) !== authNonce) return 'nonce';
  return matches(entry) ? undefined : 'entry';
}

function deviceIdForEntry(state: Ledger, entry: Uint8Array): bigint {
  for (const [id, current] of state.devices) {
    if (equalBytes(current, entry)) return id;
  }
  throw new Error('unknown device entry');
}

function credentialKey(device: AnyDevice): string {
  const point = `${device.pk.x.toString(16)}:${device.pk.y.toString(16)}`;
  const profile = device.arm === 'k256' ? device.envelope.toString()
    : device.arm === 'p256' ? `${bytesToHex(device.policy.rp_id_hash)}:${bytesToHex(device.policy.origin)}`
      : '';
  return `${device.arm}:${point}:${profile}`;
}

function counterKey(address: Uint8Array, device: EnrolledDevice, epoch: bigint): string {
  return `${bytesToHex(address)}:${epoch}:${device.deviceId}:${credentialKey(device)}`;
}

function counterHint(address: Uint8Array, device: EnrolledDevice, epoch: bigint, counter: bigint): DeviceCounterHint {
  return { version: 1, account: bytesToHex(address), credential: credentialKey(device),
    deviceId: device.deviceId.toString(), epoch: epoch.toString(), counter: counter.toString() };
}

function checkCounterScope(
  value: DeviceCounterHint | DeviceCounterCursor,
  account: string,
  credential: string,
  deviceId: string,
): void {
  if (value.version !== 1 || value.account !== account || value.credential !== credential || value.deviceId !== deviceId) {
    throw new DeviceCounterCursorError('counter cursor or hint belongs to a different account or credential or device ID');
  }
}

function parseCounterUint(value: unknown, maximum: bigint, label: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || value.length > 20) {
    throw new DeviceCounterCursorError(`${label} must be a canonical unsigned decimal string`);
  }
  const parsed = BigInt(value);
  if (parsed > maximum) throw new DeviceCounterCursorError(`${label} is out of range`);
  return parsed;
}

// ContractAddress circuit arguments are { bytes: Bytes<32> }; the hex form
// of a deployed address maps to those bytes directly (validated by the
// contract-to-contract transfer experiment).
function addressToBytes(address: string): Uint8Array {
  return hexToBytes(address.replace(/^0x/, ''));
}

function freshPrivateStateId(): string {
  const rand = new Uint8Array(8);
  globalThis.crypto.getRandomValues(rand);
  return `account-${bytesToHex(rand)}`;
}
