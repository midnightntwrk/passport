// In-process simulator for the reference contract over
// @midnight-ntwrk/compact-runtime. Executes circuits (witness evaluation
// included) against a local QueryContext — no node, indexer, or proof
// server — with explicit wall-clock control, which is what makes the veto
// window testable offline: every call builds its CircuitContext at the
// simulator's current block time, and advanceTime moves that clock.
//
// The seam is driven exactly as a wallet drives it: a JubJub device signs
// the per-circuit challenge over its enrolment nonce, and the simulator
// tracks each device's use counter for the rolling entry (AUTH-9). The
// simulator drives the JubJub arm only; the k256 twins of the recovery
// operations share the same `do_*` chips and are exercised on node.

import { randomBytes } from 'node:crypto';
import {
  ChargedState,
  CompactTypeUnsignedInteger,
  type EncodedZswapLocalState,
  StateValue,
  type CallProofData,
  createConstructorContext,
  createCircuitContext,
  sampleContractAddress,
  proofDataIntoSerializedPreimage,
} from '@midnight-ntwrk/compact-runtime';

import { Contract, type Ledger, type JubjubPoint, type Witnesses } from '../wallet/contract.js';
import {
  recoveryKey,
  recoveryKeyHash,
  signRecoverSubmit,
  recoverSubmitArgs,
  recoverSubmitChallenge,
} from '../wallet/recovery-gate.js';
import {
  makeWitnesses,
  emptyCoinStore,
  type CoinStorePrivateState,
} from '../wallet/witnesses.js';
import { authArgs, deviceCallContext, deviceAtId, JubjubDevice, jubjubChallenges, type CallContext, type ChallengeBuilder, type EnrolledDevice } from '../wallet/signer.js';
import { hexToBytes } from '../wallet/hex.js';
import { readAccountLedger } from '../wallet/account-ledger.js';

export interface SimOptions {
  vetoWindowSeconds: bigint;
  initialRecoveryPk: JubjubPoint;
  initialWrap: Uint8Array;
  /** Simulated wall clock at deploy, seconds since epoch. */
  time?: number;
  bootstrapMode?: bigint;
  bootstrapNetwork?: Uint8Array;
  networkContext?: Uint8Array;
}

export interface Prepared {
  circuit: string;
  /** The state the call was built on. */
  snapshot: ChargedState;
  frame: CallProofData;
}

export class AccountSim {
  readonly contract: any;
  readonly impure: Record<string, (...a: any[]) => Promise<any>>;
  readonly addressHex: string = sampleContractAddress();
  readonly address: Uint8Array;
  readonly coinPk = { bytes: new Uint8Array(randomBytes(32)) };
  readonly device: EnrolledDevice<JubjubDevice>;
  readonly initialDeviceSalt = new Uint8Array(randomBytes(32));
  state: any;
  privateState: CoinStorePrivateState;
  now: number;
  lastProofPreimage?: Uint8Array;
  lastPublicTranscript?: unknown;
  lastZswap?: EncodedZswapLocalState;
  private counters = new Map<JubjubDevice, bigint>();

  private constructor(opts: SimOptions) {
    this.contract = new Contract(makeWitnesses());
    this.impure = this.contract.impureCircuits;
    this.device = deviceAtId(JubjubDevice.generate(), 0n);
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
      new Uint8Array(randomBytes(32)), // enc_key (X25519 pk; opaque here)
      recoveryKeyHash(opts.initialRecoveryPk),
      opts.initialWrap,
      opts.vetoWindowSeconds,
      opts.bootstrapMode ?? 0n,
      opts.bootstrapNetwork ?? new Uint8Array(32),
      opts.networkContext ?? (opts.bootstrapMode === 1n ? opts.bootstrapNetwork : new Uint8Array(32).fill(1)),
    );
    sim.state = init.currentContractState.data;
    return sim;
  }

  /** Move the simulated wall clock; state carries over. */
  advanceTime(seconds: number): void {
    this.now += seconds;
  }

  /** Simulate a prover ignoring the requested colour. Keep normal coin
   * selection and consumption for the actual coin, scoped to this call. */
  async withWitnessColor<T>(color: Uint8Array, call: () => Promise<T>): Promise<T> {
    const witnesses: Witnesses<CoinStorePrivateState> = this.contract.witnesses;
    const original = witnesses.held_coin;
    witnesses.held_coin = ctx => original(ctx, color);
    try {
      return await call();
    } finally {
      witnesses.held_coin = original;
    }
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
    this.lastZswap = r.context.callContext.currentZswapLocalState;
    const proof = r.context.callProofDataTrace.at(-1);
    this.lastPublicTranscript = proof?.publicTranscript;
    this.lastProofPreimage = proof ? proofDataIntoSerializedPreimage(
      proof.input, proof.output, proof.publicTranscript, proof.privateTranscriptOutputs, circuit,
    ) : undefined;
    this.state = r.context.callContext.currentQueryContext.state;
    if (r.context.callContext.currentPrivateState !== undefined) {
      this.privateState = r.context.callContext.currentPrivateState;
    }
    return r.result;
  }

  /** Build a call on the current state without applying it. See replay.ts. */
  async prepare(circuit: string, ...args: unknown[]): Promise<Prepared> {
    const r = await this.impure[circuit](createCircuitContext<CoinStorePrivateState>({
      circuitId: circuit,
      contractAddress: this.addressHex,
      coinPublicKeyOrZswapState: this.coinPk,
      contractState: this.state,
      privateState: this.privateState,
      time: this.now,
    }), ...args);
    const trace = r.context.callProofDataTrace;
    if (trace.length !== 1) throw new Error(`${circuit} produced ${trace.length} call frames`);
    return { circuit, snapshot: this.state, frame: trace[0] };
  }

  /** Sign as the initial device and build a seam-gated JubJub call without applying it. */
  async prepareApproval(
    circuit: string,
    build: (ctx: CallContext, device: JubjubDevice) => ChallengeBuilder,
    args: unknown[],
  ): Promise<Prepared> {
    const device = this.device;
    const auth = device.sign(build(this.callContext(device), device), this.counters.get(device) ?? 0n);
    return this.prepare(`${circuit}_with_jubjub`, ...args, ...authArgs(auth));
  }

  /** Take a replayed state as the account's state. */
  adopt(state: ChargedState): void {
    this.state = state;
  }

  ledger(): Ledger {
    return readAccountLedger(this.state);
  }

  /** Set an unsigned field directly for boundary tests, preserving the rest of the ledger. */
  setCounter(field: 'spec_version' | 'device_nonce' | 'round' | 'device_epoch' | 'grant_generation' | 'next_device_id' | 'grant_issuance' | 'view_revision' | 'recovery_revision', value: bigint): void {
    const [index, width] = {
      spec_version: [5, 4], device_nonce: [9, 8], round: [0, 8], device_epoch: [7, 4], grant_generation: [15, 4], next_device_id: [29, 4],
      view_revision: [31, 8], recovery_revision: [32, 8], grant_issuance: [34, 8],
    }[field];
    const type = new CompactTypeUnsignedInteger((1n << BigInt(width * 8)) - 1n, width);
    const cell = StateValue.newCell({ alignment: type.alignment(), value: type.toValue(value) });
    const root = (this.state as ChargedState).state.asArray()!;
    const array = (items: StateValue[]) => items.reduce((a, item) => a.arrayPush(item), StateValue.newArray());
    let offset = 0;
    this.state = new ChargedState(array(root.map(row => {
      const fields = row.asArray()!;
      if (index >= offset && index < offset + fields.length) {
        const i = index - offset;
        if (field === 'device_nonce') {
          const id = new CompactTypeUnsignedInteger(65535n, 2);
          fields[i] = StateValue.newMap(fields[i].asMap()!.insert({ alignment: id.alignment(), value: id.toValue(0n) }, cell));
        } else fields[i] = cell;
      }
      offset += fields.length;
      return array(fields);
    })));
  }

  callContext(device: { readonly deviceId: bigint } | bigint = 0n): CallContext {
    const id = typeof device === 'bigint' ? device : device.deviceId;
    return deviceCallContext(this.address, this.ledger(), id);
  }

  /** Sign and place a seam-gated call as `device` (default: the initial
   *  one). `circuit` is the operation's base name; the simulator drives the
   *  JubJub arm, so it calls `<circuit>_with_jubjub`. */
  async authorised(
    circuit: string,
    build: (ctx: CallContext, device: JubjubDevice) => ChallengeBuilder,
    args: unknown[],
    device: EnrolledDevice<JubjubDevice> = this.device,
  ): Promise<unknown> {
    const counter = this.counters.get(device) ?? 0n;
    const auth = device.sign(build(this.callContext(device), device), counter);
    return this.submitApproval(circuit, args, device, auth);
  }

  /** Apply a retained signature, advancing the credential hint only on success. */
  async submitApproval(circuit: string, args: unknown[], device: JubjubDevice, auth: ReturnType<JubjubDevice['sign']>) {
    const result = await this.call(`${circuit}_with_jubjub`, ...args, ...authArgs(auth));
    this.counters.set(device, auth.use_counter + 1n);
    return result;
  }

  /** The entry a fresh device enrols under: the live epoch, counter 0. */
  entryFor(device: EnrolledDevice<JubjubDevice>): Uint8Array {
    return device.entryAt(this.address, this.ledger().device_epoch, 0n);
  }

  /** Submit the inner entry, then bind the signer to its allocated ID. */
  async enrolDevice(): Promise<EnrolledDevice<JubjubDevice>> {
    const fresh = JubjubDevice.generate();
    const id = this.ledger().next_device_id;
    const entry = this.entryFor(deviceAtId(fresh, 0n));
    await this.authorised(
      'add_device',
      (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, entry),
      [entry],
    );
    const enrolled = deviceAtId(fresh, id);
    this.counters.set(enrolled, 0n);
    return enrolled;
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
    const nonce = override?.nonce ?? l.recovery_revision;
    const ctx: CallContext = { contractAddress: this.address, authNonce: nonce, snapshot: l };
    const recovery = typeof recoverySecret === 'bigint' ? recoveryKey(recoverySecret) : recoverySecret;
    const auth = signRecoverSubmit(
      recovery,
      successor,
      recoverSubmitChallenge(ctx, recovery.pk, successor.pk, successorRecoveryPk, epoch + 1n, nowUpper),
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
  adoptRecoveredDevice(device: EnrolledDevice<JubjubDevice>): void {
    this.counters.set(device, 0n);
  }
}
