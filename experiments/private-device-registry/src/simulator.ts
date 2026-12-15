import {
  createConstructorContext, createCircuitContext, sampleContractAddress,
  type CircuitContext, type CircuitResults, type ChargedState,
} from '@midnight-ntwrk/compact-runtime';
import {
  Contract, ledger, pureCircuits as pure,
  type DeviceRow, type DeviceAuth, type ImpureCircuits, type Link,
} from '../contracts/managed/registry/contract/index.js';
import { Device, freshBytes } from './signing.js';

export { pure };
export type { DeviceRow, DeviceAuth };
export const cloneRows = (rows: DeviceRow[]) => structuredClone(rows);
const emptyLinks = () => Array.from({ length: 8 }, () => pure.empty_link());
type RemovalTarget = Pick<Device, 'pk'> | Uint8Array;

/** An in-process caller of the actual compiled circuits; not a model of them. */
export class Simulator {
  readonly contract = new Contract<{}>({});
  readonly addressHex = sampleContractAddress();
  readonly address = { bytes: new Uint8Array(Buffer.from(this.addressHex, 'hex')) };
  readonly coinPk = { bytes: freshBytes() };
  readonly owner = new Device();
  readonly recovery = new Device();
  readonly bootSalt = freshBytes();
  blind: Uint8Array = freshBytes();
  rows: DeviceRow[] = [];
  links: Link[] = emptyLinks();
  linksBlind: Uint8Array = new Uint8Array(32);
  state!: ChargedState;
  results: { operation: string; result: CircuitResults<{}, []> }[] = [];

  static async create(activate = true) {
    const sim = new Simulator();
    const boot = pure.derive_boot(sim.owner.pk, sim.owner.policy, sim.blind, sim.bootSalt);
    const initial = await sim.contract.initialState(
      createConstructorContext({}, sim.coinPk), boot, sim.recovery.pk,
    );
    sim.state = initial.currentContractState.data;
    sim.rows = pure.singleton_rows(sim.address, sim.owner.pk, sim.owner.policy, 0n, 0n);
    if (activate) await sim.call('activate', sim.owner.pk, sim.owner.policy, sim.bootSalt, sim.blind);
    return sim;
  }

  ledger() { return ledger(this.state); }
  identity(device: Pick<Device, 'pk'>) { return pure.derive_identity(this.address, device.pk); }
  deviceId(device: Pick<Device, 'pk'>) {
    const key = this.identity(device);
    return this.rows.find(row => row.active && Buffer.from(row.identity).equals(key))?.device_id;
  }
  root(rows: DeviceRow[], blind: Uint8Array, epoch = this.ledger().epoch) {
    return pure.derive_root(this.address, epoch, rows, blind);
  }

  linkRoot(links = this.links, blind = this.linksBlind) {
    return pure.derive_links(this.address, this.ledger().epoch, links, blind);
  }

  async call(name: keyof ImpureCircuits<{}>, ...args: unknown[]) {
    const context = createCircuitContext<{}>({
      circuitId: name, contractAddress: this.addressHex,
      coinPublicKeyOrZswapState: this.coinPk, contractState: this.state,
      privateState: {}, time: 1_800_000_000,
    });
    const circuit = this.contract.impureCircuits[name] as
      (ctx: CircuitContext<{}>, ...values: unknown[]) => Promise<CircuitResults<{}, []>>;
    const result = await circuit(context, ...args);
    this.state = result.context.callContext.currentQueryContext.state;
    if (name === 'recover') {
      this.links = emptyLinks();
      this.linksBlind = new Uint8Array(32);
    }
    this.results.push({ operation: name, result });
    return result;
  }

  auth(device: Device, policy = device.policy): DeviceAuth {
    const l = this.ledger();
    return { ...device.sign((r, grind) => pure.challenge_authorise(
      this.address, device.pk, r, policy, l.root, l.epoch, l.auth_nonce, grind,
    )), policy };
  }

  async authorise(device: Device) {
    return this.call('authorise', this.rows, this.blind, this.auth(device));
  }

  addArgs(caller: Device, target: Device, options: {
    rows?: DeviceRow[]; blind?: Uint8Array; policy?: Uint8Array;
  } = {}) {
    const rows = options.rows ?? cloneRows(this.rows);
    const blind = options.blind ?? freshBytes();
    const policy = options.policy ?? target.policy;
    const l = this.ledger();
    if (!options.rows) {
      const slot = rows.findIndex(r => !r.active);
      if (slot < 0) throw new Error('test roster is full');
      const identity = this.identity(target);
      const device_id = pure.derive_device_id(this.address, identity, l.epoch, l.auth_nonce);
      rows[slot] = { active: true, identity, device_id, policy };
    }
    const auth = caller.sign((r, grind) => pure.challenge_add_device(
      this.address, caller.pk, r, caller.policy, l.root, this.root(rows, blind),
      target.pk, policy, l.epoch, l.auth_nonce, grind,
    ));
    const args = [this.rows, this.blind, rows, blind, target.pk, policy, auth];
    return { rows, blind, args };
  }

  async add(caller: Device, target: Device) {
    const change = this.addArgs(caller, target);
    const result = await this.call('add_device', ...change.args);
    this.rows = change.rows;
    this.blind = change.blind;
    return result;
  }

  rotateKeyArgs(old: Device, next: Device) {
    const l = this.ledger();
    const blind = freshBytes();
    const rows = pure.rotate_rows(this.rows, this.identity(old), this.identity(next));
    const nextRoot = this.root(rows, blind);
    const approval = (device: Device, successor: boolean) => ({
      ...device.sign((r, grind) => pure.challenge_rotate_key(
        this.address, old.pk, next.pk, r, old.policy, l.root, nextRoot,
        l.epoch, l.auth_nonce, grind, successor,
      )),
      policy: old.policy,
    });
    return { rows, blind, args: [this.rows, this.blind, blind, approval(old, false), approval(next, true)] };
  }

  async rotateKey(old: Device, next: Device) {
    const change = this.rotateKeyArgs(old, next);
    const result = await this.call('rotate_key', ...change.args);
    this.rows = change.rows;
    this.blind = change.blind;
    next.policy.set(old.policy);
    return result;
  }

  issueArgs(caller: Device, id: Uint8Array, authentication: boolean) {
    const issuer = this.deviceId(caller);
    if (!issuer) throw new Error('unknown device');
    const links = pure.insert_link(this.links, { id: new Uint8Array(id), issuer, authentication });
    const linksBlind = freshBytes();
    const nextLinkRoot = this.linkRoot(links, linksBlind);
    const l = this.ledger();
    const auth = caller.sign((r, grind) => pure.challenge_issue_grant(
      this.address, caller.pk, r, caller.policy, l.root, l.link_root,
      nextLinkRoot, id, authentication, l.epoch, l.auth_nonce, grind,
    ));
    return { links, linksBlind, args: [this.rows, this.blind, this.links, this.linksBlind,
      linksBlind, id, authentication, auth] };
  }

  async issue(caller: Device, id: Uint8Array, authentication: boolean) {
    const change = this.issueArgs(caller, id, authentication);
    const result = await this.call('issue_grant', ...change.args);
    this.links = change.links;
    this.linksBlind = change.linksBlind;
    return result;
  }

  removeArgs(caller: Device, target: RemovalTarget, options: {
    rows?: DeviceRow[]; blind?: Uint8Array;
  } = {}) {
    // Let unknown-target scenarios reach the contract, using an absent ID.
    const id = target instanceof Uint8Array ? target : this.deviceId(target) ?? this.identity(target);
    // Generated helpers can share unchanged rows with their inputs.
    const rows = options.rows ?? cloneRows(pure.remove_rows(this.rows, id));
    const blind = options.blind ?? freshBytes();
    const links = this.links.map(link =>
      Buffer.from(link.issuer).equals(id) ? pure.empty_link() : structuredClone(link));
    const linksBlind = freshBytes();
    const nextRoot = this.root(rows, blind);
    const nextLinkRoot = this.linkRoot(links, linksBlind);
    const l = this.ledger();
    const auth = caller.sign((r, grind) => pure.challenge_remove_device(
      this.address, caller.pk, r, caller.policy, l.root, nextRoot,
      l.link_root, nextLinkRoot, id, l.epoch, l.auth_nonce, grind,
    ));
    return { rows, blind, links, linksBlind, args: [this.rows, this.blind, blind,
      id, this.links, this.linksBlind, linksBlind, auth] };
  }

  async remove(caller: Device, target: RemovalTarget) {
    const change = this.removeArgs(caller, target);
    const result = await this.call('remove_device', ...change.args);
    this.rows = change.rows;
    this.blind = change.blind;
    this.links = change.links;
    this.linksBlind = change.linksBlind;
    return result;
  }

  recoveryArgs(successor: Device, signer = this.recovery) {
    const l = this.ledger();
    const blind = freshBytes();
    const rows = pure.singleton_rows(this.address, successor.pk, successor.policy, l.epoch + 1n, l.auth_nonce);
    const auth = signer.sign((r, grind) => pure.challenge_recover(
      this.address, l.recovery_pk, r, l.root, this.root(rows, blind, l.epoch + 1n),
      successor.pk, successor.policy, l.epoch + 1n, l.auth_nonce, grind,
    ));
    return { rows, blind, args: [successor.pk, successor.policy, blind,
      auth.sig_r, auth.sig_s, auth.grind_nonce] };
  }
}
