import { generateEncKeyPair } from '../wallet/inbox.js';
import type { PublicDevice } from '../wallet/device-identity.js';
// In-process simulator for the reference contract over
// @midnight-ntwrk/compact-runtime. Executes circuits (witness evaluation
// included) against a local QueryContext — no node, indexer, or proof
// server — with explicit wall-clock control, which is what makes the veto
// window testable offline: every call builds its CircuitContext at the
// simulator's current block time, and advanceTime moves that clock.
//
// The seam is driven exactly as a wallet drives it: a JubJub device signs
// the per-circuit challenge over the observed auth_nonce, and the simulator
// tracks each device's use counter for the rolling entry (AUTH-9). The
// simulator drives the JubJub arm only; the k256 twins of the recovery
// operations share the same `do_*` chips and are exercised on node.

import { randomBytes } from 'node:crypto';
import {
  ChargedState,
  CompactTypeUnsignedInteger,
  StateValue,
  createConstructorContext,
  createCircuitContext,
  sampleContractAddress,
  proofDataIntoSerializedPreimage,
} from '@midnight-ntwrk/compact-runtime';

import { Contract, type Ledger, type JubjubPoint } from '../wallet/contract.js';
import {
  recoveryKey,
  signRecoverSubmit,
  recoverSubmitArgs,
  recoverSubmitChallenge,
} from '../wallet/recovery-gate.js';
import {
  makeWitnesses,
  emptyCoinStore,
  type CoinStorePrivateState,
} from '../wallet/witnesses.js';
import { JubjubDevice, jubjubChallenges, type CallContext, type ChallengeBuilder } from '../wallet/signer.js';
import { hexToBytes } from '../wallet/hex.js';
import { readAccountLedger } from '../wallet/account-ledger.js';

export interface SimOptions {
  /** Original schema-5 bundle for historical payment compatibility tests. */
  schema5Contract?: typeof import('passport-reference-account-schema5').Contract;
  vetoWindowSeconds: bigint;
  initialRecoveryPk: JubjubPoint;
  initialWrap: Uint8Array;
  /** Simulated wall clock at deploy, seconds since epoch. */
  time?: number;
  bootstrapMode?: bigint;
  bootstrapNetwork?: Uint8Array;
  networkContext?: Uint8Array;
}

export class AccountSim {
  readonly contract: any;
  readonly impure: Record<string, (...a: any[]) => Promise<any>>;
  readonly addressHex: string = sampleContractAddress();
  readonly address: Uint8Array;
  readonly coinPk = { bytes: new Uint8Array(randomBytes(32)) };
  readonly device: JubjubDevice;
  readonly initialDeviceSalt = new Uint8Array(randomBytes(32));
  state: any;
  privateState: CoinStorePrivateState;
  now: number;
  lastProofPreimage?: Uint8Array;
  private counters = new Map<JubjubDevice, bigint>();

  private constructor(opts: SimOptions) {
    const witnesses = makeWitnesses();
    this.contract = opts.schema5Contract ? new opts.schema5Contract(witnesses) : new Contract(witnesses);
    this.impure = this.contract.impureCircuits;
    this.device = JubjubDevice.generate();
    this.address = hexToBytes(this.addressHex.replace(/^0x/, ''));
    this.now = opts.time ?? 1_800_000_000;
    this.privateState = emptyCoinStore();
  }

  /** Deploy (constructor + wave-free) and activate the initial device. */
  static async create(opts: SimOptions): Promise<AccountSim> {
    const sim = await AccountSim.createDormant(opts);
    await sim.call('activate_initial_device_with_jubjub', sim.device.pk, sim.initialDeviceSalt);
    sim.counters.set(sim.device, 0n);
    return sim;
  }

  /** Deploy without activation. A supplied commitment can select any arm;
   *  the caller retains the matching device and salt for later activation. */
  static async createDormant(opts: SimOptions, initialDeviceBoot?: Uint8Array): Promise<AccountSim> {
    const sim = new AccountSim(opts);
    const boot = initialDeviceBoot ?? sim.device.bootCommitment(sim.initialDeviceSalt);
    const init = await sim.contract.initialState(
      createConstructorContext(sim.privateState, sim.coinPk),
      boot,
      generateEncKeyPair().publicKey, // a live X25519 viewing key
      opts.initialRecoveryPk,
      opts.initialWrap,
      opts.vetoWindowSeconds,
      opts.bootstrapMode ?? 0n,
      opts.bootstrapNetwork ?? new Uint8Array(32),
      ...(opts.schema5Contract ? [] : [opts.networkContext ?? (opts.bootstrapMode === 1n ? opts.bootstrapNetwork : new Uint8Array(32).fill(1))]),
    );
    sim.state = init.currentContractState.data;
    return sim;
  }

  /** Move the simulated wall clock; state carries over. */
  advanceTime(seconds: number): void {
    this.now += seconds;
  }

  async call(circuit: string, ...args: unknown[]): Promise<unknown> {
    const ctx = createCircuitContext<CoinStorePrivateState>({
      circuitId: circuit,
      contractAddress: this.addressHex,
      coinPublicKeyOrZswapState: this.coinPk,
      contractState: this.state,
      privateState: this.privateState,
      time: this.now,
    });
    const r = await this.impure[circuit](ctx, ...args);
    const proof = r.context.callProofDataTrace.at(-1);
    if (proof) this.lastProofPreimage = proofDataIntoSerializedPreimage(
      proof.input, proof.output, proof.publicTranscript, proof.privateTranscriptOutputs, circuit,
    );
    this.state = r.context.callContext.currentQueryContext.state;
    if (r.context.callContext.currentPrivateState !== undefined) {
      this.privateState = r.context.callContext.currentPrivateState;
    }
    return r.result;
  }

  ledger(): Ledger {
    return readAccountLedger(this.state);
  }

  /** Set a counter directly for boundary tests, preserving the rest of the ledger. */
  setSchema6Counter(field: 'auth_nonce' | 'device_epoch' | 'grant_generation' | 'device_count', value: bigint): void {
    const [index, width] = { device_count: [8, 1], auth_nonce: [9, 8], device_epoch: [7, 4], grant_generation: [15, 4] }[field];
    const type = new CompactTypeUnsignedInteger((1n << BigInt(width * 8)) - 1n, width);
    const cell = StateValue.newCell({ alignment: type.alignment(), value: type.toValue(value) });
    const root = (this.state as ChargedState).state.asArray()!;
    const array = (items: StateValue[]) => items.reduce((a, item) => a.arrayPush(item), StateValue.newArray());
    let offset = 0;
    this.state = new ChargedState(array(root.map(row => {
      const fields = row.asArray()!;
      if (index >= offset && index < offset + fields.length) fields[index - offset] = cell;
      offset += fields.length;
      return array(fields);
    })));
  }

  callContext(): CallContext {
    return { contractAddress: this.address, authNonce: this.ledger().auth_nonce };
  }

  /** Sign and place a seam-gated call as `device` (default: the initial
   *  one). `circuit` is the operation's base name; the simulator drives the
   *  JubJub arm, so it calls `<circuit>_with_jubjub`. */
  async authorised(
    circuit: string,
    build: (ctx: CallContext, device: JubjubDevice) => ChallengeBuilder,
    args: unknown[],
    device: JubjubDevice = this.device,
  ): Promise<unknown> {
    const counter = this.counters.get(device) ?? 0n;
    const auth = device.sign(build(this.callContext(), device), counter);
    const result = await this.call(
      `${circuit}_with_jubjub`,
      ...args,
      auth.pk,
      auth.use_counter,
      auth.sig_r,
      auth.sig_s,
      auth.grind_nonce,
    );
    this.counters.set(device, counter + 1n);
    return result;
  }

  /** The entry a fresh device enrols under: the live epoch, counter 0. */
  entryFor(device: JubjubDevice): Uint8Array {
    return device.entryAt(this.address, this.ledger().device_epoch, 0n);
  }

  /** Enrol under a typed target circuit; the owner may be any tracked
   *  Jubjub signer, including a successor installed by recovery. */
  async addDeviceWithJubjub(entry: Uint8Array, target: PublicDevice, owner = this.device) {
    const counter = this.counters.get(owner) ?? 0n;
    const signature = owner.sign(jubjubChallenges.addDevice(this.callContext(), owner.pk, entry), counter);
    const targetArgs = target.arm === 'jubjub' ? [target.pk]
      : target.arm === 'k256' ? [target.pk, target.envelope] : [target.pk, target.policy];
    const result = await this.call(`add_device_with_jubjub_target_${target.arm}`,
      entry, ...targetArgs, signature.pk, signature.use_counter,
      signature.sig_r, signature.sig_s, signature.grind_nonce);
    this.counters.set(owner, counter + 1n);
    return result;
  }

  async enrolDevice(): Promise<JubjubDevice> {
    const fresh = JubjubDevice.generate();
    await this.addDeviceWithJubjub(this.entryFor(fresh), fresh);
    this.counters.set(fresh, 0n);
    return fresh;
  }

  /**
   * The arguments of one recovery submission (recovery MIP §6 step 4): the
   * recovery key signs the challenge, the successor co-signs it. `override`
   * lets a drill build a submission against stale state; `mutate` lets it
   * tamper with the signed arguments after signing.
   */
  recoverSubmitArgs(
    recoverySecret: bigint | JubjubDevice,
    successor: JubjubDevice,
    successorRecoveryPk: JubjubPoint,
    nowUpper: bigint,
    override?: { epoch?: bigint; nonce?: bigint },
  ): unknown[] {
    const l = this.ledger();
    const epoch = override?.epoch ?? l.device_epoch;
    const nonce = override?.nonce ?? l.auth_nonce;
    const ctx: CallContext = { contractAddress: this.address, authNonce: nonce };
    const auth = signRecoverSubmit(
      typeof recoverySecret === 'bigint' ? recoveryKey(recoverySecret) : recoverySecret,
      successor,
      recoverSubmitChallenge(ctx, l.recovery_pk, successor.pk, successorRecoveryPk, epoch + 1n, nowUpper),
      { successorRecoveryPk, expectedEpoch: epoch, expectedNonce: nonce, nowUpper },
    );
    return recoverSubmitArgs(auth);
  }

  async recoverSubmit(
    recoverySecret: bigint | JubjubDevice,
    successor: JubjubDevice,
    successorRecoveryPk: JubjubPoint,
    nowUpper: bigint,
    mutate?: (args: unknown[]) => unknown[],
  ): Promise<unknown> {
    let args = this.recoverSubmitArgs(recoverySecret, successor, successorRecoveryPk, nowUpper);
    if (mutate) args = mutate(args);
    return this.call('recover_submit', ...args);
  }

  /** Register a device that recover_finalise enrolled (counter starts at 0). */
  adoptRecoveredDevice(device: JubjubDevice): void {
    this.counters.set(device, 0n);
  }
}
