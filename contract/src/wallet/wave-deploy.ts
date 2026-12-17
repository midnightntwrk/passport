// Budget-driven wave deployment of the account contract.
//
// The original grant roster at `spec_version = 2` exported 30 impure
// circuits (2 deposits, 8 device circuits per arm, 3 grant twins per arm,
// and 3 grant-lifecycle circuits per arm), and a deploy carrying all of
// their verifier keys exceeds the ledger-9 per-block limits. The 18-circuit
// roster measured 53,076 bytes_written against a 50,000 budget and 2.011 s
// of compute against 2.000 s, so it can never be included in a block, and
// the ledger fee computation refuses it up front ("exceeded block limit in
// transaction fee computation"). The 30-circuit roster prices at 74,286
// verifier bytes and is refused by a wider margin. The account therefore
// deploys in budgeted waves (70 circuits for new schema-6 deployments):
//
//   wave 1  a prefix of the deposits + initial device's arm, the
//           constructor's ledger state, and the maintenance authority;
//   wave 2  and every wave after it, the remaining verifier keys packed
//           greedily under a per-update payload budget and added by batched
//           contract maintenance updates signed by the authority key wave 1
//           stored locally. The LAST of those updates also retires that
//           authority (see the note on deployAccountInWaves for why the
//           default is to retire it).
//
// The earlier 25 KB budget fit the 30-circuit roster into three waves. Node
// 2.1.0-rc.4 refuses that deployment batch; the 15 KB budget applies to every
// wave; it planned the pre-P-256 36-circuit roster as seven waves. The plan is computed
// from the real artefacts, so a roster or key-size change re-plans itself.
//
// The maintenance waves are not a workaround detail: adding circuits to a
// LIVE account by maintenance update is how additional arms can reach older
// accounts with a live authority. Note the tension that
// creates, and which the retirement resolves in favour of custody: an
// authority able to add an arm is equally able to replace an existing arm's
// verifier key, which is a path around the seam. The block-limit finding is
// upstream-report material (any contract with this many entry points is
// undeployable in one transaction under the current parameters).

import {
  ContractDeploy,
  ContractMaintenanceAuthority,
  ContractOperationVersionedVerifierKey,
  ContractState,
  Intent,
  MaintenanceUpdate,
  ReplaceAuthority,
  Transaction,
  VerifierKeyInsert,
  signData,
  signatureVerifyingKey,
  type SingleUpdate,
} from '@midnightntwrk/ledger-v9';
import {
  createUnprovenDeployTx,
  submitTx,
} from '@midnight-ntwrk/midnight-js-contracts';
import { getNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import { ContractState as RuntimeContractState } from '@midnight-ntwrk/compact-runtime';

import type { Arm } from './signer.js';
import { equalBytes } from './webauthn.js';
import { readAccountLedger } from './account-ledger.js';

const GATED_BASES = [
  'withdraw_unshielded',
  'withdraw_unshielded_to_contract',
  'append_inbox',
  'withdraw_shielded',
  'withdraw_shielded_to_contract',
  'rotate_enc_key',
  'add_device',
  'remove_device',
  'remove_compromised_device',
] as const;

/** The asset-releasing circuits that have a grantee twin (MIP 6.1). */
const GRANT_TWIN_BASES = [
  'withdraw_unshielded',
  'withdraw_unshielded_to_contract',
  'withdraw_shielded',
  'withdraw_shielded_to_contract',
] as const;

/** The grant-lifecycle circuits, authorised on a device arm (MIP 7). */
const LIFECYCLE_BASES = [
  'issue_grant',
  'issue_grant_v3',
  'revoke_grant',
  'revoke_all_grants',
] as const;

/** Every impure circuit of one arm, activation included. */
export const armCircuits = (arm: Arm): string[] =>
  ['activate_initial_device', ...GATED_BASES].map((base) => `${base}_with_${arm}`);

/** The grantee twins of one arm: `<op>_with_grant_<arm>`. */
export const grantTwins = (arm: Arm): string[] =>
  GRANT_TWIN_BASES.map((base) => `${base}_with_grant_${arm}`);

/** The grant-lifecycle circuits of one arm: `<op>_with_<arm>`. */
export const lifecycleCircuits = (arm: Arm): string[] =>
  LIFECYCLE_BASES.map((base) => `${base}_with_${arm}`);

/** The recovery operations gated on a device arm (recovery MIP 5, 6). */
const RECOVERY_GATED_BASES = [
  'publish_recovery_session',
  'recover_cancel',
] as const;

/** The seam-gated recovery circuits of one arm: `<op>_with_<arm>`. */
export const recoveryCircuits = (arm: Arm): string[] =>
  RECOVERY_GATED_BASES.map((base) => `${base}_with_${arm}`);

/** The two permissionless deposits, shared by all arms. */
export const SHARED_CIRCUITS = ['deposit_unshielded', 'deposit_shielded'];
export const SIGNED_BOOTSTRAP_CIRCUITS = ['activate_initial_passkey'];

/** The recovery gate itself: secret-gated submission and the permissionless
 *  finalisation, arm-independent (recovery MIP 6). */
export const RECOVERY_SHARED_CIRCUITS = ['recover_submit', 'recover_finalise'];

export const ARMS: readonly Arm[] = ['k256', 'jubjub', 'p256'];

const AUTHENTICATION_CIRCUITS = [
  ...ARMS.map(arm => `issue_auth_grant_with_${arm}`),
  'authenticate_with_grant_jubjub', 'authenticate_with_grant_k256',
];
const availableInSchema = (name: string, version: bigint, checkpointVersion: WaveDeploymentCheckpoint['version']) => {
  if (name.startsWith('remove_compromised_device_')) return version === 6n && checkpointVersion === 2;
  return version >= 5n || (!name.startsWith('withdraw_unshielded_to_contract_') && !name.startsWith('issue_grant_v3_'));
};

/** Account operation roster for deployment and resumption with matching keys. */
export const allCircuits = (version = 6n, checkpointVersion: WaveDeploymentCheckpoint['version'] = 2): string[] => [
  ...SHARED_CIRCUITS,
  ...SIGNED_BOOTSTRAP_CIRCUITS,
  ...ARMS.flatMap(armCircuits),
  ...ARMS.flatMap(arm => [...grantTwins(arm), ...lifecycleCircuits(arm)]),
  ...RECOVERY_SHARED_CIRCUITS,
  ...ARMS.flatMap(recoveryCircuits),
  ...(version === 6n ? AUTHENTICATION_CIRCUITS : []),
].filter(id => availableInSchema(id, version, checkpointVersion));

/**
 * Verifier-byte budget for each deploy or maintenance wave.
 *
 * HISTORICAL measurement (probe:wave-ceiling, node 2.1.0-2e92c4ae642c;
 * evidence/wave-ceiling.json). Throwaway wave-1 accounts were given one
 * hand-built maintenance update apiece and the payload bisected:
 *
 *   12 keys, 29,484 verifier bytes  ACCEPTED (lands, SucceedEntirely)
 *   13 keys, 32,229 verifier bytes  REFUSED
 *   14 keys, 34,974 verifier bytes  REFUSED
 *   16 keys, 39,600 verifier bytes  REFUSED
 *
 * so the per-update ceiling sits in (29,484, 32,229] verifier bytes, closed
 * to one key. Two independent runs of the probe produced the same bracket.
 *
 * WHICH MECHANISM BOUNDS AN UPDATE. The two refusals in this file are not the
 * same refusal, and only one of them applies here:
 *
 *   the client fee computation bounds a DEPLOY. The ledger prices the
 *   transaction against the block limits before anything is handed to the
 *   node, and throws ("exceeded block limit in transaction fee computation");
 *   no transaction reaches the mempool. That is what the all-operations
 *   deploy hits.
 *
 *   the NODE bounds a MAINTENANCE UPDATE, at submission, with `1010: Invalid
 *   Transaction: Transaction would exhaust the block limits`. The client
 *   priced every refused payload above without complaint: `cost` returned
 *   (for the 16-key update) blockUsage 40,135 and bytesWritten 40,312,
 *   `normalizeFullness` did not throw, and `fees` returned a figure. Nothing
 *   client-side says no. The refusal is the node's alone, and it arrives only
 *   after the transaction has been built, balanced, and submitted.
 *
 * THE OLD DEFAULT. 25,000 verifier bytes is the largest accepted payload (29,484)
 * less a safety margin of 4,484 bytes, about 15 per cent, rounded down to a
 * round number. The margin covers what the measurement cannot: the Dust spend
 * the wallet adds when it balances the update (the figures above price the
 * update alone), block fullness at submission time, and the fee-price
 * adjustment the chain applies per block. At this default the roster's
 * largest maintenance batch is 24,858 verifier bytes, which is 4,626 below
 * the measured ceiling, or about two jubjub verifier keys of headroom.
 *
 * On node 2.1.0-rc.4 the old 25,434-byte wave-1 deploy is refused at
 * submission with ExhaustsResources. Pack the deploy as well as maintenance
 * updates, using a smaller 15,000-byte budget. A byte budget is a packing
 * heuristic, not a replacement for the node's weight/fee checks; the older
 * ceiling above must not be applied to the new node.
 *
 * Overridable through the environment variable of the same name.
 */
export const VERIFIER_BYTE_BUDGET = Number(process.env.VERIFIER_BYTE_BUDGET ?? '15000');

/** One planned wave: the deploy, or one batched maintenance update. */
export interface Wave {
  /** 1-based, in submission order. */
  index: number;
  /** The deploy carries wave 1; every later wave is a maintenance update. */
  kind: 'deploy' | 'maintenance';
  /** Operation ids carried by this wave, in insertion order. */
  circuits: string[];
  /** Sum of this wave's verifier key lengths, in bytes. */
  verifierBytes: number;
  /** Only the last maintenance wave retires the maintenance authority. */
  retiresAuthority: boolean;
}

/**
 * The wave plan for a roster, computed from measured verifier key lengths.
 *
 * Pure, so a suite can print the plan without a node: pass the lengths of
 * `getVerifierKey(id)` for every id of `allCircuits()`.
 *
 * Pack every wave under `VERIFIER_BYTE_BUDGET`, starting with the deposits
 * and initial device's arm, then the other device arms, grants, and recovery.
 * Each mode prioritises only its usable activation circuit. The full roster
 * is retained, but activation circuits disabled by that mode are deferred
 * so they cannot displace usable first-arm operations in wave 1.
 * The deploy may carry only a prefix of the first arm. Activation happens
 * after all waves complete. Authority retirement rides on the last
 * maintenance wave, which is the last operation that needs the authority.
 */
export function planWaves(
  sizes: Map<string, number>,
  firstArm: Arm,
  retireAuthority = true,
  bootstrapMode: bigint = 0n,
  version = 6n,
  checkpointVersion: WaveDeploymentCheckpoint['version'] = 2,
): Wave[] {
  if (bootstrapMode !== 0n && bootstrapMode !== 1n) throw new Error('unsupported bootstrap mode for wave planning');
  const sizeOf = (id: string): number => {
    const n = sizes.get(id);
    if (n === undefined) throw new Error(`no verifier key size for '${id}'`);
    return n;
  };
  const total = (ids: string[]): number => ids.reduce((sum, id) => sum + sizeOf(id), 0);
  if (!Number.isFinite(VERIFIER_BYTE_BUDGET) || VERIFIER_BYTE_BUDGET <= 0) {
    throw new Error('VERIFIER_BYTE_BUDGET must be a positive finite number');
  }

  const others = ARMS.filter(arm => arm !== firstArm);
  const usableArm = (arm: Arm) => (bootstrapMode === 1n ? armCircuits(arm).slice(1) : armCircuits(arm))
    .filter(id => availableInSchema(id, version, checkpointVersion));
  const deferredActivation = bootstrapMode === 1n
    ? ARMS.map(arm => armCircuits(arm)[0]) : SIGNED_BOOTSTRAP_CIRCUITS;
  const first = [...SHARED_CIRCUITS, ...(bootstrapMode === 1n ? SIGNED_BOOTSTRAP_CIRCUITS : []), ...usableArm(firstArm)];
  const waveOne: string[] = [];
  for (const id of first) {
    if (total(waveOne) + sizeOf(id) > VERIFIER_BYTE_BUDGET) break;
    waveOne.push(id);
  }
  if (waveOne.length === 0) throw new Error('deploy verifier key exceeds the per-wave budget');
  const waves: Wave[] = [{
    index: 1,
    kind: 'deploy',
    circuits: waveOne,
    verifierBytes: total(waveOne),
    retiresAuthority: false,
  }];

  const remaining = [
    ...first.slice(waveOne.length),
    ...others.flatMap(usableArm),
    ...grantTwins(firstArm),
    ...lifecycleCircuits(firstArm),
    ...others.flatMap(arm => [...grantTwins(arm), ...lifecycleCircuits(arm)]),
    ...(version === 6n ? AUTHENTICATION_CIRCUITS : []),
    ...deferredActivation,
    // Recovery last: the gate and the first arm's session and cancel, then
    // the other arm's. An account is functional without them; they are the
    // last thing the authority installs before retiring.
    ...RECOVERY_SHARED_CIRCUITS,
    ...recoveryCircuits(firstArm),
    ...others.flatMap(recoveryCircuits),
  ].filter(id => availableInSchema(id, version, checkpointVersion));

  let current: string[] = [];
  let bytes = 0;
  const flush = (): void => {
    if (current.length === 0) return;
    waves.push({
      index: waves.length + 1,
      kind: 'maintenance',
      circuits: current,
      verifierBytes: bytes,
      retiresAuthority: false,
    });
    current = [];
    bytes = 0;
  };
  for (const id of remaining) {
    const size = sizeOf(id);
    if (size > VERIFIER_BYTE_BUDGET) {
      throw new Error(`verifier key for '${id}' (${size} bytes) exceeds the per-update budget`);
    }
    if (bytes + size > VERIFIER_BYTE_BUDGET) flush();
    current.push(id);
    bytes += size;
  }
  flush();

  if (retireAuthority) waves[waves.length - 1].retiresAuthority = true;
  return waves;
}

async function withDustRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const dustRace = /SubmissionError|Invalid Transaction|DustDoubleSpend|NotNormalized/.test(msg);
      if (!dustRace || attempt >= 3) throw e;
      console.log(`  (${label}: submission rejected — dust-state race; retrying in 10s)`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

/**
 * The maintenance authority counter AS IT STANDS ON CHAIN.
 *
 * A maintenance update must carry the counter the chain expects, and that
 * counter advances with every applied update, so each wave reads it rather
 * than assuming the deploy-time value. The public data provider hands back a
 * compact-runtime `ContractState`; the ledger's class reads the authority,
 * and the two bridge by serialisation.
 */
async function onChainAuthorityCounter(providers: any, address: string): Promise<bigint> {
  const state: any = await providers.publicDataProvider.queryContractState(address);
  if (!state) throw new Error(`no contract state found at ${address}`);
  const ledgerState: ContractState = ContractState.deserialize(state.serialize());
  return ledgerState.maintenanceAuthority.counter as bigint;
}

/** Blocks until the chain shows the counter a wave has advanced to. */
async function awaitAuthorityCounter(
  providers: any,
  address: string,
  expected: bigint,
): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const seen = await onChainAuthorityCounter(providers, address);
    if (seen >= expected) return;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`authority counter never reached ${expected} at ${address}`);
}

/** Public deployment recovery data. The corresponding maintenance signing
 * key and private state must live in a durable privateStateProvider. */
export interface WaveDeploymentCheckpoint {
  /** v1 preserves the original roster for schemas 4–6. v2 adds the three
   * compromise operations without changing the schema-6 ledger layout. */
  version: 1 | 2;
  address: string;
  initialState: Uint8Array;
  /** Serialised intent retains the deployment randomness/address. */
  deploymentIntent: Uint8Array;
  privateStateId: string;
  firstArm: Arm;
  retireAuthority: boolean;
}

export interface WaveDeployOptions {
  /** The initial device's arm — prioritised in the wave roster. */
  firstArm: Arm;
  /** Constructor arguments (boot commitment, encryption key, recovery settings). */
  args: unknown[];
  privateStateId: string;
  initialPrivateState: unknown;
  /**
   * Retire the contract maintenance authority in the LAST maintenance wave
   * (default true). See the authority note on `deployAccountInWaves`: while an
   * authority is live it sits ABOVE the MIP-0013 seam, so the reference posture
   * is to retire it. Pass false only for an account that must remain open to a
   * future arm, and only having accepted that the authority key is then
   * equivalent to full custody of the account.
   */
  retireAuthority?: boolean;
  /** Called after protected key/state persistence, before the first submit. */
  onPrepared?: (checkpoint: WaveDeploymentCheckpoint) => Promise<void>;
}

/**
 * Deploys the account contract in a planned sequence of waves and returns its
 * address. On return the contract carries the full verifier roster and the
 * constructor state.
 *
 * The maintenance authority, and why this retires it by default.
 * ---------------------------------------------------------------
 * Deploying a contract mints a maintenance authority and stores its signing
 * key locally; midnight-js's own `deployContract` does the same, so this is
 * inherited rather than introduced here. What the authority can do is total:
 * a remove-and-insert update REPLACES an operation's verifier key, and a
 * `ContractOperation` carries nothing but that key, so whoever holds the
 * signing key can substitute their own relation for `withdraw_shielded_with_*`
 * and release the account's assets with no device signature and no auth_nonce
 * advance. That is a path around the seam the contract header calls the gate
 * on every asset-releasing circuit, and a single key holding it contradicts
 * the 1-of-n device model MIP-0013 specifies.
 *
 * The maintenance waves need the authority (they are how the second arm and
 * the grant circuits get in), so the update that LAST needs it also retires
 * it: that batch ends with a `ReplaceAuthority` installing an unsatisfiable
 * authority (empty committee, threshold 1), after which no maintenance update
 * can ever be signed for this contract.
 *
 * The cost is explicit: a retired account can never receive a future arm's
 * circuits, so the secp256r1 arm will reach it only by migrating to a new
 * account. The maintenance waves still demonstrate the mechanism by which an
 * arm reaches a LIVE account; `retireAuthority: false` keeps that door open
 * for a deployer who has weighed the custody risk above.
 */
export async function deployAccountInWaves(
  providers: any,
  compiledContract: any,
  options: WaveDeployOptions,
): Promise<string> {
  // Run the constructor and collect the full operation roster through
  // the standard pipeline; its transaction is discarded (it cannot fit a
  // block), its state and authority are re-used.
  const deployData: any = await createUnprovenDeployTx(providers, {
    compiledContract,
    privateStateId: options.privateStateId,
    initialPrivateState: options.initialPrivateState,
    args: options.args,
  } as any);
  // The pipeline hands back a compact-runtime ContractState; the ledger's
  // deploy needs the ledger's class, and the two bridge by serialisation
  // (the same conversion midnight-js performs internally).
  const full: ContractState = ContractState.deserialize(
    deployData.public.initialContractState.serialize(),
  );

  // The plan is computed from the compiled artefacts: every roster id's real
  // verifier key length, not the measurement table.
  const verifierKeys = new Map<string, Uint8Array>();
  const sizes = new Map<string, number>();
  for (const id of allCircuits()) {
    const vk: Uint8Array = await providers.zkConfigProvider.getVerifierKey(id);
    if (!vk) throw new Error(`compiled contract has no verifier key for '${id}'`);
    verifierKeys.set(id, vk);
    sizes.set(id, vk.length);
  }
  const retire = options.retireAuthority !== false;
  const waves = planWaves(sizes, options.firstArm, retire,
    readAccountLedger(RuntimeContractState.deserialize(full.serialize()).data).bootstrap_mode);
  console.log(
    `  wave plan: ${waves.length} waves for ${allCircuits().length} circuits ` +
    `(budget ${VERIFIER_BYTE_BUDGET} verifier bytes per wave)`,
  );
  for (const wave of waves) {
    console.log(
      `    wave ${wave.index} (${wave.kind}): ${wave.circuits.length} circuits, ` +
      `${wave.verifierBytes} verifier bytes` +
      (wave.retiresAuthority ? ', retires the maintenance authority' : ''),
    );
  }

  // Wave 1: same ledger data and maintenance authority, operations
  // restricted to the budgeted prefix of the initial roster.
  const [waveOne, ...maintenanceWaves] = waves;
  const wave1 = new ContractState();
  wave1.data = full.data;
  wave1.maintenanceAuthority = full.maintenanceAuthority;
  for (const id of waveOne.circuits) {
    const op = full.operation(id);
    if (!op) throw new Error(`compiled contract has no operation '${id}'`);
    wave1.setOperation(id, op);
  }
  const deploy = new ContractDeploy(wave1);
  const address = String(deploy.address);
  const ttl = new Date(Date.now() + Number(process.env.TX_TTL_MS ?? '60000'));
  const deploymentIntent = Intent.new(ttl).addDeploy(deploy);
  const persistDeployment = async () => {
    if (typeof providers.privateStateProvider.setContractAddress === 'function') {
      await providers.privateStateProvider.setContractAddress(address);
    }
    await providers.privateStateProvider.setSigningKey(address, deployData.private.signingKey);
    await providers.privateStateProvider.set(options.privateStateId, deployData.private.initialPrivateState);
  };
  // Only checkpointed deployments retain recovery material before submission.
  // A crash after submission must leave that flow able to finish its roster;
  // callers without a checkpoint retain the legacy post-acceptance writes.
  if (options.onPrepared) {
    await persistDeployment();
    await options.onPrepared({ version: 2, address, initialState: wave1.serialize(), deploymentIntent: deploymentIntent.serialize(), privateStateId: options.privateStateId,
      firstArm: options.firstArm, retireAuthority: retire });
  }
  const unprovenTx = Transaction.fromParts(
    getNetworkId(), undefined, undefined, deploymentIntent,
  );

  console.log(
    `  wave 1: deploying ${waveOne.circuits.length} operations ` +
    `(${options.firstArm}-first roster, ${waveOne.verifierBytes} verifier bytes)`,
  );
  const finalized: any = await withDustRetry('wave-1 deploy', () =>
    (submitTx as any)(providers, { unprovenTx }));
  if (finalized.status && String(finalized.status).toLowerCase().includes('fail')) {
    throw new Error(`wave-1 deploy failed: ${JSON.stringify(finalized.status)}`);
  }
  if (!options.onPrepared) await persistDeployment();

  // The maintenance waves: each carries its batch of verifier keys in ONE
  // hand-built maintenance update, signed with the stored authority key.
  // midnight-js's published per-circuit maintenance interface cannot be used
  // here: compact-js 3.0.0-rc.3's ledger-9 binding hardcodes version 'v3',
  // whose raw keys carry the 'midnight:verifier-key[v6]:' header, while
  // compactc 0.35.0 with ZKIR v3 emits v7-headed keys (tag 'v4') — the
  // insert throws before a transaction exists. A version-matrix gap in the
  // published stack; upstream-report candidate.
  for (const wave of maintenanceWaves) {
    // The counter as it stands on chain at THIS point: it advances with each
    // applied update, so the deploy-time value is right for the first
    // maintenance wave only. Waiting for the previous wave to be visible in
    // this read is also what keeps the waves ordered.
    const counter = await onChainAuthorityCounter(providers, address);
    const updates: SingleUpdate[] = [];
    for (const id of wave.circuits) {
      const vk = verifierKeys.get(id)!;
      updates.push(new VerifierKeyInsert(id, new ContractOperationVersionedVerifierKey('v4', vk)));
    }

    // Retire the authority in the update that last needs it. An empty
    // committee with threshold 1 can never be satisfied, so this contract
    // accepts no further maintenance update — the seam becomes the only way
    // to move the account's assets. The replacement authority carries the
    // counter this update's application will expect: one past the counter
    // the update itself is built against.
    if (wave.retiresAuthority) {
      updates.push(new ReplaceAuthority(new ContractMaintenanceAuthority([], 1, counter + 1n)));
    }
    console.log(
      `  wave ${wave.index}: one maintenance update inserting ${wave.circuits.length} ` +
      `verifier keys (${wave.verifierBytes} verifier bytes, authority counter ${counter})` +
      (wave.retiresAuthority
        ? ', then retiring the maintenance authority'
        : ''),
    );

    const signingKey = deployData.private.signingKey;
    const bare = new MaintenanceUpdate(address, updates, counter);
    const signedUpdate = bare.addSignature(0n, signData(signingKey, bare.dataToSign));
    const waveTtl = new Date(Date.now() + Number(process.env.TX_TTL_MS ?? '60000'));
    const waveTx = Transaction.fromParts(
      getNetworkId(), undefined, undefined, Intent.new(waveTtl).addMaintenanceUpdate(signedUpdate),
    );
    const waveFinal: any = await withDustRetry(`wave-${wave.index} maintenance`, () =>
      (submitTx as any)(providers, { unprovenTx: waveTx }));
    if (waveFinal.status && String(waveFinal.status).toLowerCase().includes('fail')) {
      throw new Error(`wave-${wave.index} maintenance failed: ${JSON.stringify(waveFinal.status)}`);
    }
    // Do not build the next update until the chain shows this one applied:
    // the next counter read must be the advanced value, not the stale one.
    await awaitAuthorityCounter(providers, address, counter + 1n);
  }

  if (!retire) {
    console.log('  authority left LIVE (retireAuthority: false)');
  }

  return address;
}

export interface WaveResumeOptions {
  /** Grace period for pending deployment/indexer propagation, before and after
   * a possible re-submission. A timed-out resume retains its checkpoint. */
  observationTimeoutMs?: number;
  pollIntervalMs?: number;
}

/** Resume an interrupted deployment, including an uncertain first submission.
 * Inspect actual verifier keys instead of trusting a saved wave counter. Keys
 * that exist but differ from trusted local artefacts abort recovery. */
export async function resumeAccountInWaves(providers: any, checkpoint: WaveDeploymentCheckpoint,
  options: WaveResumeOptions = {}): Promise<string> {
  const observationTimeoutMs = options.observationTimeoutMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  if (!Number.isFinite(observationTimeoutMs) || observationTimeoutMs < 0 ||
      !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) throw new Error('invalid deployment observation timing');
  if ((checkpoint.version !== 1 && checkpoint.version !== 2) || !ARMS.includes(checkpoint.firstArm) || !checkpoint.privateStateId ||
      typeof checkpoint.retireAuthority !== 'boolean') throw new Error('invalid deployment checkpoint');
  const retainedIntent = Intent.deserialize('signature', 'pre-proof', 'pre-binding', checkpoint.deploymentIntent);
  if (retainedIntent.actions.length !== 1 || !(retainedIntent.actions[0] instanceof ContractDeploy)) throw new Error('checkpoint must contain exactly one deployment');
  const deploy = retainedIntent.actions[0];
  const initial = deploy.initialState;
  if (!equalBytes(initial.serialize(), checkpoint.initialState)) throw new Error('deployment checkpoint initial state mismatch');
  if (String(deploy.address) !== checkpoint.address) throw new Error('deployment checkpoint address mismatch');
  const birthLedger = readAccountLedger(RuntimeContractState.deserialize(checkpoint.initialState).data);
  const version = birthLedger.spec_version;
  const supported = checkpoint.version === 1 ? [4n, 5n, 6n].includes(version) : version === 6n;
  if (!supported) throw new Error('unsupported deployment checkpoint schema');
  const roster = allCircuits(version, checkpoint.version);
  const keys = new Map<string, Uint8Array>(), sizes = new Map<string, number>();
  for (const id of roster) {
    const vk = await providers.zkConfigProvider.getVerifierKey(id);
    if (!vk) throw new Error(`missing trusted verifier key ${id}`);
    keys.set(id, vk); sizes.set(id, vk.length);
  }
  const read = async (): Promise<ContractState | undefined> => {
    const state = await providers.publicDataProvider.queryContractState(checkpoint.address);
    return state ? ContractState.deserialize(state.serialize()) : undefined;
  };
  const observe = async (): Promise<ContractState | undefined> => {
    const deadline = Date.now() + observationTimeoutMs;
    for (;;) {
      const state = await read();
      if (state) return state;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
    }
  };
  if (typeof providers.privateStateProvider.setContractAddress === 'function') await providers.privateStateProvider.setContractAddress(checkpoint.address);
  const signingKey = await providers.privateStateProvider.getSigningKey(checkpoint.address);
  const birthAuthority = initial.maintenanceAuthority;
  if (birthAuthority.counter !== 0n || birthAuthority.threshold !== 1 || birthAuthority.committee.length !== 1) {
    throw new Error('checkpoint does not contain the expected deployment maintenance authority');
  }
  if (signingKey) {
    const vk = signatureVerifyingKey(signingKey);
    if (birthAuthority.committee[0].tag !== vk.tag || birthAuthority.committee[0].value !== vk.value) {
      throw new Error('retained maintenance key does not match deployment checkpoint');
    }
  }
  // Infer the sealed mode from the original intent rather than extending or
  // trusting mutable checkpoint metadata. Earlier checkpoints remain usable
  // even when their first wave had the old, mode-independent ordering.
  const waves = planWaves(sizes, checkpoint.firstArm, checkpoint.retireAuthority,
    birthLedger.bootstrap_mode, version, checkpoint.version);
  const verify = (state: ContractState) => {
    for (const id of state.operations()) {
      if (typeof id !== 'string' || !keys.has(id) || !equalBytes(state.operation(id)!.verifierKey, keys.get(id)!)) {
        throw new Error(`unexpected deployed verifier ${String(id)}`);
      }
    }
    const authority = state.maintenanceAuthority;
    const retired = authority.threshold > authority.committee.length;
    if (retired) {
      if (!checkpoint.retireAuthority || authority.committee.length !== 0 || authority.threshold !== 1) throw new Error('unexpected retired maintenance authority');
    } else if (authority.threshold !== birthAuthority.threshold || authority.committee.length !== 1 ||
        authority.committee[0].tag !== birthAuthority.committee[0].tag || authority.committee[0].value !== birthAuthority.committee[0].value) {
      throw new Error('deployed maintenance authority does not match checkpoint');
    }
  };
  verify(initial);
  // A missing indexer result does not establish that the original deploy
  // failed. Give an in-flight transaction time to appear before re-submitting.
  let state = await observe();
  if (!state) {
    if (!signingKey) throw new Error('missing retained maintenance key; cannot resume deployment');
    const ttl = new Date(Date.now() + Number(process.env.TX_TTL_MS ?? '60000'));
    const unprovenTx = Transaction.fromParts(getNetworkId(), undefined, undefined, Intent.new(ttl).addDeploy(deploy));
    let submissionFailure: unknown;
    try {
      // Do not blindly retry duplicate-deploy rejections as dust races. The
      // original transaction can settle while this attempt is being built.
      const result: any = await (submitTx as any)(providers, { unprovenTx });
      if (result.status && String(result.status).toLowerCase().includes('fail')) {
        submissionFailure = new Error(`resumed deployment failed: ${String(result.status)}`);
      }
    } catch (error) { submissionFailure = error; }
    // A duplicate rejection or a failed duplicate transaction is harmless
    // only if the intended address appears and passes the checks below.
    state = await observe();
    if (!state) {
      if (submissionFailure !== undefined) throw submissionFailure;
      throw new Error('deployment not yet observed; retain checkpoint and retry');
    }
    verify(state);
  }
  for (let index = 0; index < waves.length; index++) {
    state = (await observe())!;
    if (!state) throw new Error('deployed state unavailable');
    verify(state);
    const missing = waves[index].circuits.filter(id => !state!.operation(id));
    const authority = state.maintenanceAuthority;
    const retired = authority.threshold > authority.committee.length;
    const retireNow = checkpoint.retireAuthority && index === waves.length - 1 && !retired;
    if (!missing.length && !retireNow) continue;
    if (retired || !signingKey) throw new Error('incomplete deployment has no usable maintenance authority');
    const vk = signatureVerifyingKey(signingKey);
    if (authority.threshold !== 1 || authority.committee.length !== 1 || authority.committee[0].tag !== vk.tag || authority.committee[0].value !== vk.value) {
      throw new Error('maintenance authority does not match retained deployment key');
    }
    const updates: SingleUpdate[] = missing.map(id => new VerifierKeyInsert(id, new ContractOperationVersionedVerifierKey('v4', keys.get(id)!)));
    if (retireNow) updates.push(new ReplaceAuthority(new ContractMaintenanceAuthority([], 1, authority.counter + 1n)));
    const bare = new MaintenanceUpdate(checkpoint.address, updates, authority.counter);
    const signed = bare.addSignature(0n, signData(signingKey, bare.dataToSign));
    const ttl = new Date(Date.now() + Number(process.env.TX_TTL_MS ?? '60000'));
    const unprovenTx = Transaction.fromParts(getNetworkId(), undefined, undefined, Intent.new(ttl).addMaintenanceUpdate(signed));
    const result: any = await withDustRetry('resume maintenance', () => (submitTx as any)(providers, { unprovenTx }));
    if (result.status && String(result.status).toLowerCase().includes('fail')) throw new Error('resumed maintenance failed');
    await awaitAuthorityCounter(providers, checkpoint.address, authority.counter + 1n);
  }
  state = await observe();
  if (!state) throw new Error('resumed deployment state unavailable');
  verify(state);
  if (roster.some(id => !state!.operation(id))) throw new Error('resumed verifier roster is incomplete');
  if (checkpoint.retireAuthority && state.maintenanceAuthority.committee.length !== 0) throw new Error('maintenance authority retirement was not observed');
  return checkpoint.address;
}
