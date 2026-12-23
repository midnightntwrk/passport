// Envelope admission on the k256 owner arm, against the generated account runtime.
//
// A k256 device approves under envelope 0 only. Connector signatures come from
// k256-fixtures, never from the wallet. No proof is generated: a refusal here
// is a failed circuit assertion.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { approvalDomain, type CallContext } from '../wallet/approval.js';
import { pureCircuits as c, type Secp256k1Point } from '../wallet/contract.js';
import {
  authArgs, deviceAtId, grantAuthArgs, JubjubDevice, jubjubChallenges, K256Device, k256Challenges, k256GrantChallenges,
  openingOf, originHash, p256Challenges, RECIPIENT_CONTRACT_ADDRESS, scopeArgs, scopeDigest, SECP256K1_N, spendScope,
  type K256Envelope, type PlainScope,
} from '../wallet/signer.js';
import { coinId, withCoin, withSelectedCoin } from '../wallet/witnesses.js';
import { k256DeviceEntryFixture, k256PlainSignatureFixture as plain, k256SignDataFixture as connector } from './k256-fixtures.js';
import { softwarePasskey } from './p256-fixtures.js';
import { AccountSim } from './sim.js';

const SEAM = 'envelope not admitted for a device';
const PAYMENT = 'K256 contract payment requires envelope 0';
const GRANT = 'envelope not admitted for a spend grant';
const UNKNOWN = 'unknown device entry';
const MISMATCH = 'rotation credential mismatch';
const SIGNATURE = 'invalid signature';

const refuses = (call: () => Promise<unknown>, reason: string) =>
  assert.rejects(call, { message: `failed assert: ${reason}` });

// ── Keys, approvals and accounts ─────────────────────────────────────────────

const keyOf = (secret: bigint) => ({ secret, pk: c.compute_public_point_with_k256(secret) });
type Key = ReturnType<typeof keyOf>;
const owner = keyOf(101n), holder = keyOf(103n), candidate = keyOf(107n), attacker = keyOf(109n);
const recovery = new JubjubDevice(113n), nextRecovery = new JubjubDevice(127n);

const OWNER = 0n, LIVE = 1n;
const WINDOW = 10n;
const bytes = (value: number, length = 32) => new Uint8Array(length).fill(value);
const SALT = bytes(1), COLOR = bytes(2), PAYEE = bytes(3), VIEW_KEY = bytes(4), COIN_NONCE = bytes(5);
const ORIGIN = originHash('https://attacker.example');

type Sign = typeof plain;
interface Presented { counter?: bigint; envelope?: bigint; sign?: Sign }

/** The trailing arguments of a k256 owner circuit. */
function approval(key: Key, id: bigint, challenge: Uint8Array, { counter = 0n, envelope = 0n, sign = plain }: Presented = {}) {
  return [key.pk, counter, sign(key.secret, c.bind_device_challenge(id, challenge)), envelope, id];
}

const deploy = (boot: Uint8Array, mode: { bootstrapMode?: bigint; bootstrapNetwork?: Uint8Array } = {}) =>
  AccountSim.createDormant({ vetoWindowSeconds: WINDOW, initialRecoveryPk: recovery.pk, initialWrap: bytes(0, 64), ...mode }, boot);
const bootUnder = (envelope: bigint) => c.derive_boot_commitment_with_k256(SALT, owner.pk, envelope);
const activate = (sim: AccountSim, envelope: bigint, pk: Secp256k1Point = owner.pk) =>
  sim.call('activate_initial_device_with_k256', pk, SALT, envelope);

async function account() {
  const sim = await deploy(bootUnder(0n));
  await activate(sim, 0n);
  return sim;
}

const entryOf = (sim: AccountSim, key: Key, envelope: bigint, counter = 0n) =>
  c.derive_device_entry_with_k256({ bytes: sim.address }, key.pk, envelope, sim.ledger().device_epoch, counter);

/** An owner call, plain under envelope 0 unless `presented` says otherwise. The
 *  use counter defaults to the nonce, which it equals until a rotation. */
function act(sim: AccountSim, key: Key, id: bigint, circuit: string, args: unknown[],
  challenge: (ctx: CallContext, pk: Secp256k1Point) => Uint8Array, presented: Presented = {}) {
  const ctx = sim.callContext(id);
  return sim.call(circuit, ...args, ...approval(key, id, challenge(ctx, key.pk), { counter: ctx.authNonce, ...presented }));
}

/** The owner stores `key` under `envelope`. The circuit sees opaque bytes. */
async function enrol(sim: AccountSim, key: Key, envelope: bigint, counter = 0n) {
  const id = sim.ledger().next_device_id, entry = entryOf(sim, key, envelope, counter);
  await act(sim, owner, OWNER, 'add_device_with_k256', [entry], (ctx, pk) => k256Challenges.addDevice(ctx, pk, entry));
  return id;
}

const propose = (sim: AccountSim, key: Key, id: bigint, entry: Uint8Array) =>
  act(sim, key, id, 'propose_rotation_with_k256', [entry], (ctx, pk) => k256Challenges.proposeRotation(ctx, pk, entry));

const confirmationHash = (sim: AccountSim, key: Key, id: bigint) =>
  k256Challenges.confirmRotation(sim.callContext(id), key.pk, sim.ledger().pending_rotations.lookup(id));
const confirm = (sim: AccountSim, key: Key, id: bigint, presented: Presented) =>
  sim.call('confirm_rotation_with_k256', ...approval(key, id, confirmationHash(sim, key, id), presented));

const rotateViewKey = (sim: AccountSim, key: Key, id: bigint, presented: Presented = {}) =>
  act(sim, key, id, 'rotate_enc_key_with_k256', [VIEW_KEY], (ctx, pk) => k256Challenges.rotateEncKey(ctx, pk, VIEW_KEY), presented);
const remove = (sim: AccountSim, key: Key, id: bigint, target: bigint, presented: Presented = {}) =>
  act(sim, key, id, 'remove_device_with_k256', [target],
    (ctx, pk) => k256Challenges.removeDevice(ctx, pk, c.device_removal_intent(target)), presented);
const withdraw = (sim: AccountSim, key: Key, id: bigint, amount: bigint, presented: Presented = {}) =>
  act(sim, key, id, 'withdraw_unshielded_with_k256', [COLOR, amount, { bytes: PAYEE }],
    (ctx, pk) => k256Challenges.withdrawUnshielded(ctx, pk, COLOR, amount, PAYEE), presented);

const fund = (sim: AccountSim, amount: bigint) => sim.call('deposit_unshielded', COLOR, amount);
const balance = (sim: AccountSim) => sim.ledger().unshielded_balances.lookup(COLOR);

async function holdCoin(sim: AccountSim, value: bigint) {
  const coin = { nonce: COIN_NONCE, color: COLOR, value, mt_index: 1n };
  await sim.call('deposit_shielded', { nonce: coin.nonce, color: coin.color, value }, bytes(6, 192));
  sim.privateState = withSelectedCoin(withCoin(sim.privateState, { ...coin, mtIndex: coin.mt_index }), coin);
  return coin;
}
const spentCoins = (sim: AccountSim) => Object.keys(sim.privateState.spentCoins ?? {});

async function issue(sim: AccountSim, key: Key, id: bigint, grant: Uint8Array, scope: PlainScope) {
  const v3 = scope.opWithdrawUnshieldedToContract, digest = scopeDigest(SALT, scope);
  await act(sim, key, id, v3 ? 'issue_grant_v3_with_k256' : 'issue_grant_with_k256', [grant, ...scopeArgs(scope), SALT],
    (ctx, pk) => (v3 ? k256Challenges.issueGrantV3 : k256Challenges.issueGrant)(ctx, pk, grant, digest, scope.read));
}
const grantOf = (sim: AccountSim, key: Key, envelope = 0n) =>
  c.derive_grant_id_with_k256({ bytes: sim.address }, key.pk, envelope, ORIGIN, 0n);
const unlimited = (contract: boolean) => spendScope({ color: COLOR, cap: 1000n, expiresAt: 0n,
  ...(contract ? { withdrawUnshieldedToContract: true, recipient: PAYEE } : { withdrawUnshielded: true }) });

// ── The 17 owner circuits ────────────────────────────────────────────────────

/** One call `holder` is asked to approve, and the state it writes. */
interface Operation {
  args: unknown[];
  challenge: Uint8Array;
  read: () => unknown;
  before: unknown;
  after: unknown;
}

function issuance(v3: boolean) {
  return (sim: AccountSim): Operation => {
    const grant = grantOf(sim, attacker), scope = unlimited(v3);
    const build = v3 ? k256Challenges.issueGrantV3 : k256Challenges.issueGrant;
    return { args: [grant, ...scopeArgs(scope), SALT],
      challenge: build(sim.callContext(LIVE), holder.pk, grant, scopeDigest(SALT, scope), scope.read),
      read: () => [sim.ledger().grants.member(grant), [...sim.ledger().grant_issuers]],
      before: [false, []], after: [true, [[grant, LIVE]]] };
  };
}
function shieldedWithdrawal(contract: boolean) {
  return async (sim: AccountSim): Promise<Operation> => {
    const coin = await holdCoin(sim, 5n);
    const build = contract ? k256Challenges.withdrawShieldedToContract : k256Challenges.withdrawShielded;
    return { args: [{ bytes: PAYEE }, COLOR, 5n],
      challenge: build(sim.callContext(LIVE), holder.pk, PAYEE, COLOR, 5n, coin),
      read: () => spentCoins(sim), before: [], after: [coinId(coin)] };
  };
}
async function ownerGrant(sim: AccountSim) {
  const grant = grantOf(sim, candidate);
  await issue(sim, owner, OWNER, grant, unlimited(false));
  return grant;
}

const CONFIRM = 'confirm_rotation_with_k256', PAY_CONTRACT = 'withdraw_unshielded_to_contract_with_k256';
const operations: Record<string, (sim: AccountSim) => Operation | Promise<Operation>> = {
  withdraw_unshielded_with_k256: async sim => {
    await fund(sim, 1000n);
    return { args: [COLOR, 1000n, { bytes: PAYEE }],
      challenge: k256Challenges.withdrawUnshielded(sim.callContext(LIVE), holder.pk, COLOR, 1000n, PAYEE),
      read: () => balance(sim), before: 1000n, after: 0n };
  },
  [PAY_CONTRACT]: async sim => {
    await fund(sim, 1000n);
    return { args: [COLOR, 1000n, { bytes: PAYEE }],
      challenge: k256Challenges.withdrawUnshieldedToContract(sim.callContext(LIVE), holder.pk, COLOR, 1000n, PAYEE),
      read: () => balance(sim), before: 1000n, after: 0n };
  },
  append_inbox_with_k256: sim => {
    const entry = bytes(7, 192);
    return { args: [entry], challenge: k256Challenges.appendInbox(sim.callContext(LIVE), holder.pk, entry),
      read: () => [...sim.ledger().inbox], before: [], after: [[0n, entry]] };
  },
  withdraw_shielded_with_k256: shieldedWithdrawal(false),
  withdraw_shielded_to_contract_with_k256: shieldedWithdrawal(true),
  rotate_enc_key_with_k256: sim => ({
    args: [VIEW_KEY], challenge: k256Challenges.rotateEncKey(sim.callContext(LIVE), holder.pk, VIEW_KEY),
    read: () => sim.ledger().enc_key, before: sim.ledger().enc_key, after: VIEW_KEY,
  }),
  add_device_with_k256: sim => {
    const entry = entryOf(sim, attacker, 0n), id = sim.ledger().next_device_id;
    return { args: [entry], challenge: k256Challenges.addDevice(sim.callContext(LIVE), holder.pk, entry),
      read: () => [sim.ledger().device_count, sim.ledger().next_device_id, sim.ledger().devices.member(id)],
      before: [id, id, false], after: [id + 1n, id + 1n, true] };
  },
  propose_rotation_with_k256: sim => {
    const entry = entryOf(sim, attacker, 0n);
    return { args: [entry], challenge: k256Challenges.proposeRotation(sim.callContext(LIVE), holder.pk, entry),
      read: () => [...sim.ledger().pending_rotations], before: [], after: [[LIVE, c.bind_device_entry(LIVE, entry)]] };
  },
  [CONFIRM]: sim => ({
    args: [], challenge: confirmationHash(sim, candidate, LIVE),
    read: () => [sim.ledger().devices.lookup(LIVE), sim.ledger().pending_rotations.isEmpty()],
    before: [c.bind_device_entry(LIVE, entryOf(sim, holder, 0n, sim.callContext(LIVE).authNonce)), false],
    after: [c.bind_device_entry(LIVE, entryOf(sim, candidate, 0n, 1n)), true],
  }),
  remove_device_with_k256: sim => {
    const count = sim.ledger().device_count;
    return { args: [OWNER],
      challenge: k256Challenges.removeDevice(sim.callContext(LIVE), holder.pk, c.device_removal_intent(OWNER)),
      read: () => [sim.ledger().device_count, sim.ledger().devices.member(OWNER)],
      before: [count, true], after: [count - 1n, false] };
  },
  issue_grant_with_k256: issuance(false),
  issue_grant_v3_with_k256: issuance(true),
  revoke_grant_with_k256: async sim => {
    const grant = await ownerGrant(sim);
    return { args: [grant], challenge: k256Challenges.revokeGrant(sim.callContext(LIVE), holder.pk, grant),
      read: () => sim.ledger().grants.lookup(grant).active, before: true, after: false };
  },
  revoke_all_grants_with_k256: async sim => {
    await ownerGrant(sim);
    return { args: [], challenge: k256Challenges.revokeAllGrants(sim.callContext(LIVE), holder.pk),
      read: () => [sim.ledger().grants.size(), sim.ledger().grant_generation], before: [1n, 0n], after: [0n, 1n] };
  },
  publish_recovery_session_with_k256: sim => {
    const next = nextRecovery.pk, session = bytes(8), wrap = bytes(9, 64), phi = [1n, 2n, 0n, 0n] as const;
    return { args: [next, session, ...phi, 2n, wrap],
      challenge: k256Challenges.publishRecoverySession(sim.callContext(LIVE), holder.pk, next, session, phi, 2n, wrap),
      read: () => sim.ledger().recovery_key_hash,
      before: c.recovery_key_hash_with_jubjub(recovery.pk), after: c.recovery_key_hash_with_jubjub(next) };
  },
  recover_cancel_with_k256: async sim => {
    await sim.recoverSubmit(recovery, new JubjubDevice(131n), nextRecovery.pk, BigInt(sim.now));
    return { args: [], challenge: k256Challenges.recoverCancel(sim.callContext(LIVE), holder.pk),
      read: () => sim.ledger().pending_recovery, before: true, after: false };
  },
  issue_auth_grant_with_k256: sim => {
    const self = { bytes: sim.address }, nobody = { bytes: bytes(0) }, caller = { bytes: PAYEE };
    const grant = grantOf(sim, attacker), operation = bytes(10), ctx = sim.callContext(LIVE);
    const policy = c.derive_auth_grant_policy(self, SALT, operation, 1n, caller, nobody);
    const digest = c.derive_auth_grant_scope_digest(self, sim.ledger().network_context, policy, 0n);
    return { args: [grant, operation, 1n, caller, nobody, 0n, SALT],
      challenge: c.challenge_issue_auth_grant_with_k256(approvalDomain(ctx, 'grant', grant), holder.pk, grant, digest, ctx.authNonce),
      read: () => [sim.ledger().auth_grants.member(grant), [...sim.ledger().grant_issuers]],
      before: [false, []], after: [true, [[grant, LIVE]]] };
  },
};

/**
 * `holder` is live as device 1 under envelope 0. A nonzero `envelope` also
 * stores the same key under it, so the refused call and the accepted one share
 * every operation argument and the same challenge. On the confirmation circuit
 * the credential under test is the pending replacement of device 1.
 */
async function stage(circuit: string, envelope: bigint) {
  const sim = await account();
  await enrol(sim, holder, 0n);
  const confirming = circuit === CONFIRM;
  const id = confirming || envelope === 0n ? LIVE : await enrol(sim, holder, envelope);
  const signer = confirming ? candidate : holder;
  if (confirming) await propose(sim, holder, LIVE, entryOf(sim, candidate, envelope));
  let operation = await operations[circuit](sim);
  const submit = (device: bigint, presented: Presented) =>
    sim.call(circuit, ...operation.args, ...approval(signer, device, operation.challenge, presented));
  const stored = id === LIVE ? 2n : 3n, credential = c.bind_device_entry(id, entryOf(sim, signer, envelope));
  return {
    async refuses(presented: Presented, reason: string) {
      await refuses(() => submit(id, presented), reason);
      const l = sim.ledger();
      assert.deepEqual(operation.read(), operation.before);
      assert.deepEqual([l.device_count, l.next_device_id], [stored, stored]);
      assert.deepEqual([...l.pending_rotations], confirming ? [[LIVE, credential]] : []);
      if (!confirming) assert.deepEqual(l.devices.lookup(id), credential);
      assert.equal(l.device_nonces.lookup(id), confirming ? 1n : 0n);
    },
    async approvesUnderEnvelope0() {
      if (confirming && envelope !== 0n) {
        await propose(sim, holder, LIVE, entryOf(sim, candidate, 0n));
        operation = await operations[circuit](sim);
      }
      const nonce = sim.ledger().device_nonces.lookup(LIVE);
      await submit(LIVE, {});
      assert.deepEqual(operation.read(), operation.after);
      assert.equal(sim.ledger().device_nonces.lookup(LIVE), nonce + 1n);
    },
  };
}

for (const circuit of Object.keys(operations)) {
  const notAdmitted = circuit === PAY_CONTRACT ? PAYMENT : SEAM;
  const notStored = circuit === PAY_CONTRACT ? PAYMENT : circuit === CONFIRM ? MISMATCH : UNKNOWN;

  test(`${circuit} refuses a connector signature from a key stored under envelope 1`, async () => {
    const s = await stage(circuit, 1n);
    await s.refuses({ envelope: 1n, sign: connector }, notAdmitted);
    await s.approvesUnderEnvelope0();
  });

  test(`${circuit} refuses a key stored under envelope 1 even when it signs without the prefix`, async () => {
    const s = await stage(circuit, 1n);
    await s.refuses({ envelope: 1n }, notAdmitted);
    await s.approvesUnderEnvelope0();
  });

  for (const envelope of [2n, 255n]) {
    test(`${circuit} refuses a key stored under envelope ${envelope}`, async () => {
      const s = await stage(circuit, envelope);
      await s.refuses({ envelope }, notAdmitted);
      await s.approvesUnderEnvelope0();
    });
  }

  test(`${circuit} does not recognise an envelope-0 key presented under another envelope`, async () => {
    const s = await stage(circuit, 0n);
    await s.refuses({ envelope: 1n, sign: connector }, notStored);
    for (const envelope of [1n, 2n, 255n]) await s.refuses({ envelope }, notStored);
    await s.approvesUnderEnvelope0();
  });

  test(`${circuit} refuses a connector signature from an envelope-0 key`, async () => {
    const s = await stage(circuit, 0n);
    await s.refuses({ sign: connector }, SIGNATURE);
    await s.approvesUnderEnvelope0();
  });
}

// ── The compiled contract ────────────────────────────────────────────────────

const managed = new URL('../../contracts/managed/account/', import.meta.url);
const compiled = readdirSync(new URL('zkir/', managed)).filter(file => file.endsWith('.zkir')).sort()
  .map(file => ({ circuit: file.slice(0, -'.zkir'.length), zkir: readFileSync(new URL(`zkir/${file}`, managed), 'utf8') }));
const stateChanging: string[] = JSON.parse(readFileSync(new URL('compiler/contract-info.json', managed), 'utf8'))
  .circuits.filter((circuit: { pure: boolean }) => !circuit.pure).map((circuit: { name: string }) => circuit.name).sort();

const ACTIVATE = 'activate_initial_device_with_k256';
/** Takes no envelope. Its connector refusal is in grant-authentication-use.ts. */
const AUTHENTICATE = 'authenticate_with_grant_k256';
const grantTwins = ['withdraw_unshielded', 'withdraw_unshielded_to_contract', 'withdraw_shielded', 'withdraw_shielded_to_contract']
  .map(operation => `${operation}_with_grant_k256`);

/** The tag every owner challenge is hashed under, without the words other tags share. */
const APPROVAL_TAG = ':approval:v7';

/** Circuits holding any 8-byte run of `text`, in either byte order. A constant
 *  split across field elements still has one. "midnight" alone is excluded
 *  because most domain tags start with it. */
function circuitsHolding(text: string) {
  const forward = Buffer.from(text, 'ascii');
  const runs = Array.from({ length: forward.length - 7 }, (_, i) => forward.subarray(i, i + 8))
    .filter(run => run.toString('ascii') !== 'midnight')
    .flatMap(run => [run.toString('hex'), Buffer.from(run).reverse().toString('hex')]);
  return compiled.filter(({ zkir }) => runs.some(run => zkir.includes(run))).map(({ circuit }) => circuit);
}

test('every compiled k256 circuit is one of the 17 owner circuits, activation, the 4 spend-grant twins or the authentication grant', () => {
  assert.deepEqual(compiled.map(({ circuit }) => circuit), stateChanging);
  const owners = Object.keys(operations).sort();
  assert.equal(owners.length, 17);
  assert.deepEqual(stateChanging.filter(name => name.endsWith('_with_k256') && name !== ACTIVATE), owners);
  // By content, so a circuit outside the naming scheme is found too.
  const k256 = compiled.filter(({ zkir }) => zkir.includes('Secp256k1')).map(({ circuit }) => circuit);
  assert.deepEqual(k256, [...owners, ACTIVATE, ...grantTwins, AUTHENTICATE].sort());
  const approving = new Set(circuitsHolding(APPROVAL_TAG));
  assert.deepEqual(k256.filter(name => approving.has(name)), owners);
});

// Evidence of the compiled circuit's shape. No key is generated and nothing is proved.
test('every compiled circuit with an envelope input asserts that the envelope is 0', () => {
  interface Instruction { op: string; a?: string; b?: string; output?: string; cond?: string }
  const gated = [...Object.keys(operations), ACTIVATE, ...grantTwins].sort();
  const withEnvelope = compiled.filter(({ zkir }) => zkir.includes('"%envelope.'));
  assert.deepEqual(withEnvelope.map(({ circuit }) => circuit), gated);
  for (const { circuit, zkir } of withEnvelope) {
    const { inputs, instructions }: { inputs: { name: string }[]; instructions: Instruction[] } = JSON.parse(zkir);
    const envelopes = inputs.filter(({ name }) => name.startsWith('%envelope.')).map(({ name }) => name);
    assert.equal(envelopes.length, 1, circuit);
    const isZero = instructions.filter(i => i.op === 'test_eq' && i.a === envelopes[0] && i.b === '0x00').map(i => i.output);
    assert.ok(instructions.some(i => i.op === 'assert' && isZero.includes(i.cond)), `${circuit} does not assert envelope == 0`);
  }
});

test('no compiled circuit contains the connector prefix', () => {
  assert.deepEqual(compiled.map(({ circuit }) => circuit), stateChanging);
  // The search does find a tag in the circuits known to hash it.
  const approving = circuitsHolding(APPROVAL_TAG);
  assert.deepEqual(approving.filter(name => name.endsWith('_with_k256')), Object.keys(operations).sort());
  assert.deepEqual(circuitsHolding('midnight_signed_message:32:'), []);
});

// ── Activation ───────────────────────────────────────────────────────────────

for (const envelope of [1n, 2n, 255n]) {
  test(`an account committed to envelope ${envelope} does not activate`, async () => {
    const sim = await deploy(bootUnder(envelope));
    await refuses(() => activate(sim, envelope), SEAM);
    const l = sim.ledger();
    assert.equal(l.booted, false);
    assert.equal(l.device_count, 0n);
    assert.deepEqual(l.boot, bootUnder(envelope));
  });
}

test('an envelope-0 commitment activates under envelope 0 only, whatever else is presented first', async () => {
  const sim = await deploy(bootUnder(0n));
  for (const envelope of [1n, 2n, 255n]) await refuses(() => activate(sim, envelope), SEAM);
  await refuses(() => activate(sim, 1n, attacker.pk), SEAM);
  await refuses(() => activate(sim, 0n, attacker.pk), 'boot commitment mismatch');
  assert.equal(sim.ledger().booted, false);
  await activate(sim, 0n);
  assert.equal(sim.ledger().booted, true);
  assert.equal(sim.ledger().device_count, 1n);
});

test('activation checks the mode, the booted flag and the key before the envelope', async () => {
  const signed = await deploy(bootUnder(1n), { bootstrapMode: 1n, bootstrapNetwork: bytes(12) });
  for (const envelope of [0n, 1n]) await refuses(() => activate(signed, envelope), 'legacy bootstrap mode required');
  assert.equal(signed.ledger().booted, false);

  const booted = await account();
  for (const envelope of [0n, 1n]) await refuses(() => activate(booted, envelope), 'already activated');
  assert.equal(booted.ledger().device_count, 1n);

  const sim = await deploy(bootUnder(1n));
  // The key check reads the coordinates, which the runtime refuses for the identity.
  await assert.rejects(() => activate(sim, 1n, { x: 0n, y: 0n, identity: true }),
    { message: 'cannot extract the x-coordinate of the secp256k1 identity point' });
  assert.equal(sim.ledger().booted, false);
});

test('recovery releases the funds of an account committed to envelope 1', async () => {
  const sim = await deploy(bootUnder(1n));
  await fund(sim, 1000n);
  await refuses(() => activate(sim, 1n), SEAM);
  assert.equal(balance(sim), 1000n);
  const successor = deviceAtId(new JubjubDevice(131n), 0n);
  await sim.recoverSubmit(recovery, successor, nextRecovery.pk, BigInt(sim.now));
  sim.advanceTime(Number(WINDOW));
  await sim.call('recover_finalise');
  sim.adoptRecoveredDevice(successor);
  await refuses(() => activate(sim, 1n), 'already activated');
  await sim.authorised('withdraw_unshielded', (ctx, device) => jubjubChallenges.withdrawUnshielded(ctx, device.pk, COLOR, 1000n, PAYEE),
    [COLOR, 1000n, { bytes: PAYEE }], successor);
  assert.equal(balance(sim), 0n);
});

// ── What a hostile site can ask a connector to sign ──────────────────────────

for (const [envelope, reason] of [[1n, SEAM], [0n, SIGNATURE]] as const) {
  test(`opaque site messages cannot withdraw funds or enrol an attacker (connector key stored under envelope ${envelope})`, async () => {
    const sim = await account(), id = await enrol(sim, holder, envelope);
    await fund(sim, 1000n);
    // The site needs only public state to build both 32-byte messages.
    const ctx = sim.callContext(id), entry = entryOf(sim, attacker, 0n);
    const drain = c.bind_device_challenge(id, k256Challenges.withdrawUnshielded(ctx, holder.pk, COLOR, 1000n, PAYEE));
    const takeover = c.bind_device_challenge(id, k256Challenges.addDevice(ctx, holder.pk, entry));
    const drainSignature = connector(holder.secret, drain), takeoverSignature = connector(holder.secret, takeover);

    await refuses(() => sim.call('withdraw_unshielded_with_k256', COLOR, 1000n, { bytes: PAYEE },
      holder.pk, 0n, drainSignature, envelope, id), reason);
    await refuses(() => sim.call('add_device_with_k256', entry, holder.pk, 0n, takeoverSignature, envelope, id), reason);
    // Activation, enrolment and the deposit are the only recorded changes.
    const l = sim.ledger();
    assert.equal(l.round, 3n);
    assert.equal(balance(sim), 1000n);
    assert.equal(l.device_count, 2n);
    assert.equal(l.next_device_id, 2n);
    assert.equal(l.device_nonces.lookup(id), 0n);

    await withdraw(sim, owner, OWNER, 1000n);
    assert.equal(balance(sim), 0n);
    assert.equal(await enrol(sim, attacker, 0n), 2n);
  });
}

test('the connector fixture verifies under envelope 1 only, and the plain fixture under envelope 0 only', () => {
  const message = bytes(13), pk = secp256k1.Point.fromAffine(holder.pk).toBytes();
  const verifies = ({ r, s }: ReturnType<Sign>, envelope: bigint) => secp256k1.verify(
    new secp256k1.Signature(r, s).toBytes('compact'), c.envelope_digest(envelope, message), pk, { prehash: false });
  assert.deepEqual([0n, 1n].map(envelope => verifies(connector(holder.secret, message), envelope)), [false, true]);
  assert.deepEqual([0n, 1n].map(envelope => verifies(plain(holder.secret, message), envelope)), [true, false]);
});

test('a connector payload of any length signs nothing the device check accepts', async () => {
  const sim = await account();
  await enrol(sim, holder, 0n);
  // Six bytes make the prefixed message 32 bytes long, the width of a challenge.
  const payloads: ((message: Uint8Array) => Uint8Array)[] = [
    m => m.slice(26), m => m.slice(0, 31), m => m, m => new Uint8Array([...m, 0]), m => new Uint8Array([...m, ...m]),
  ];
  assert.deepEqual(payloads.map(payload => payload(bytes(0)).length), [6, 31, 32, 33, 64]);
  for (const payload of payloads) {
    await refuses(() => rotateViewKey(sim, holder, LIVE, { sign: (secret, message) => connector(secret, payload(message)) }), SIGNATURE);
  }
  assert.equal(sim.ledger().device_nonces.lookup(LIVE), 0n);
  await rotateViewKey(sim, holder, LIVE);
  assert.deepEqual(sim.ledger().enc_key, VIEW_KEY);
});

test('the high-S twin of a connector signature is refused like the original', async () => {
  const highS = (sign: Sign): Sign => (secret, message) => {
    const { r, s } = sign(secret, message);
    return { r, s: SECP256K1_N - s };
  };
  const sim = await account();
  await enrol(sim, holder, 0n);
  const stored = await enrol(sim, holder, 1n);
  for (const sign of [connector, highS(connector)]) {
    await refuses(() => rotateViewKey(sim, holder, stored, { envelope: 1n, sign }), SEAM);
    await refuses(() => rotateViewKey(sim, holder, LIVE, { sign }), SIGNATURE);
  }
  // Both S forms of an ordinary signature are accepted.
  await rotateViewKey(sim, holder, LIVE, { sign: highS(plain) });
  assert.deepEqual(sim.ledger().enc_key, VIEW_KEY);
});

test('device 0 signs an unbound challenge and is held to the same rule', async () => {
  const sim = await account();
  await fund(sim, 1000n);
  assert.deepEqual(c.bind_device_challenge(OWNER, bytes(13)), bytes(13));
  await refuses(() => withdraw(sim, owner, OWNER, 1000n, { sign: connector }), SIGNATURE);
  await propose(sim, owner, OWNER, entryOf(sim, candidate, 1n));
  for (const sign of [connector, plain]) await refuses(() => confirm(sim, candidate, OWNER, { envelope: 1n, sign }), SEAM);
  assert.equal(balance(sim), 1000n);
  await withdraw(sim, owner, OWNER, 1000n);
  assert.equal(balance(sim), 0n);
  await propose(sim, owner, OWNER, bytes(0));
  assert.equal(sim.ledger().pending_rotations.isEmpty(), true);
});

// ── Stored entries under another envelope ────────────────────────────────────

const challenges = { jubjub: jubjubChallenges, k256: k256Challenges, p256: p256Challenges };
for (const arm of ['jubjub', 'k256', 'p256'] as const) {
  test(`an entry a ${arm} owner stored under envelope 1 never approves, and the owner removes it`, async () => {
    const device = deviceAtId(arm === 'jubjub' ? new JubjubDevice(137n) : arm === 'k256' ? new K256Device(owner.secret)
      : softwarePasskey().device, OWNER);
    const sim = await deploy(device.bootCommitment(SALT));
    await sim.call(`activate_initial_device_with_${arm}`, device.pk, SALT,
      ...(device.arm === 'jubjub' ? [] : [device.arm === 'k256' ? 0n : device.policy]));
    let counter = 0n;
    const ownerCall = async (circuit: string, build: keyof typeof jubjubChallenges, arg: unknown, signed = arg) => {
      const challenge = (challenges[arm][build] as any)(sim.callContext(OWNER), device.pk, signed);
      await sim.call(`${circuit}_with_${arm}`, arg, ...authArgs(await (device.sign as any)(challenge, counter++)));
    };
    await fund(sim, 1000n);
    const dead = entryOf(sim, holder, 1n), added = entryOf(sim, attacker, 0n);
    await ownerCall('add_device', 'addDevice', dead);
    await ownerCall('propose_rotation', 'proposeRotation', dead);

    for (const sign of [connector, plain]) {
      await refuses(() => withdraw(sim, holder, LIVE, 1000n, { envelope: 1n, sign }), SEAM);
      await refuses(() => act(sim, holder, LIVE, 'add_device_with_k256', [added],
        (ctx, pk) => k256Challenges.addDevice(ctx, pk, added), { envelope: 1n, sign }), SEAM);
      await refuses(() => confirm(sim, holder, OWNER, { envelope: 1n, sign }), SEAM);
    }
    assert.equal(balance(sim), 1000n);
    assert.deepEqual([...sim.ledger().devices], [
      [OWNER, device.entryAt(sim.address, 0n, 2n)], [LIVE, c.bind_device_entry(LIVE, dead)],
    ]);

    await ownerCall('rotate_enc_key', 'rotateEncKey', VIEW_KEY);
    assert.deepEqual(sim.ledger().enc_key, VIEW_KEY);
    await ownerCall('propose_rotation', 'proposeRotation', bytes(0));
    assert.equal(sim.ledger().pending_rotations.isEmpty(), true);
    await ownerCall('remove_device', 'removeDevice', LIVE, c.device_removal_intent(LIVE));
    assert.equal(sim.ledger().device_count, 1n);
    assert.equal(sim.ledger().devices.member(LIVE), false);
  });
}

test('the envelope, not the use counter, stops an entry stored at counter 3', async () => {
  const sim = await account();
  const usable = await enrol(sim, holder, 0n, 3n), dead = await enrol(sim, holder, 1n, 3n);
  for (const sign of [connector, plain]) {
    await refuses(() => rotateViewKey(sim, holder, dead, { counter: 3n, envelope: 1n, sign }), SEAM);
    await refuses(() => rotateViewKey(sim, holder, dead, { counter: 0n, envelope: 1n, sign }), UNKNOWN);
  }
  await rotateViewKey(sim, holder, usable, { counter: 3n });
  assert.deepEqual(sim.ledger().devices.lookup(usable), c.bind_device_entry(usable, entryOf(sim, holder, 0n, 4n)));
  assert.deepEqual(sim.ledger().devices.lookup(dead), c.bind_device_entry(dead, entryOf(sim, holder, 1n, 3n)));
});

test('one key stored under both envelopes acts through its envelope-0 entry only', async () => {
  const sim = await account();
  await enrol(sim, holder, 0n);
  const dead = await enrol(sim, holder, 1n);
  await fund(sim, 10n);
  await withdraw(sim, holder, LIVE, 4n);
  assert.equal(balance(sim), 6n);
  for (const sign of [connector, plain]) {
    await refuses(() => withdraw(sim, holder, dead, 6n, { envelope: 1n, sign }), SEAM);
    await refuses(() => remove(sim, holder, dead, LIVE, { envelope: 1n, sign }), SEAM);
  }
  await refuses(() => withdraw(sim, holder, dead, 6n), UNKNOWN);
  assert.equal(sim.ledger().device_count, 3n);

  const spend = await stageGrant(sim, 'withdraw_unshielded_with_grant_k256', 0n, holder, LIVE);
  await remove(sim, holder, LIVE, dead);
  assert.equal(sim.ledger().device_count, 2n);
  await spend.submit({});
  assert.equal(balance(sim), 1n);
});

test('the only usable device cannot remove itself beside an entry stored under envelope 1', async () => {
  const sim = await account(), dead = await enrol(sim, holder, 1n);
  await refuses(() => remove(sim, owner, OWNER, OWNER), 'cannot remove the authorising device');
  assert.equal(sim.ledger().device_count, 2n);
  await remove(sim, owner, OWNER, dead);
  assert.deepEqual([...sim.ledger().devices].map(([id]) => id), [OWNER]);
  assert.equal(sim.ledger().next_device_id, 2n);
});

// ── Rotation ─────────────────────────────────────────────────────────────────

test('a replacement proposed under envelope 1 confirms under no envelope', async () => {
  const sim = await account();
  await enrol(sim, holder, 0n);
  await propose(sim, holder, LIVE, entryOf(sim, candidate, 1n));
  for (const sign of [connector, plain]) {
    for (const envelope of [0n, 2n]) await refuses(() => confirm(sim, candidate, LIVE, { envelope, sign }), MISMATCH);
    await refuses(() => confirm(sim, candidate, LIVE, { envelope: 1n, sign }), SEAM);
  }
  await rotateViewKey(sim, holder, LIVE);
  assert.deepEqual(sim.ledger().devices.lookup(LIVE), c.bind_device_entry(LIVE, entryOf(sim, holder, 0n, 2n)));
});

test('a replacement proposed under envelope 1 leaves the device live and can be cancelled or superseded', async () => {
  const sim = await account();
  await enrol(sim, holder, 0n);
  await propose(sim, holder, LIVE, entryOf(sim, candidate, 1n));
  const retained = approval(candidate, LIVE, confirmationHash(sim, candidate, LIVE), { envelope: 1n, sign: connector });
  await refuses(() => sim.call(CONFIRM, ...retained), SEAM);
  await rotateViewKey(sim, holder, LIVE);
  assert.deepEqual(sim.ledger().enc_key, VIEW_KEY);

  await propose(sim, holder, LIVE, bytes(0));
  assert.equal(sim.ledger().pending_rotations.isEmpty(), true);
  await refuses(() => sim.call(CONFIRM, ...retained), 'no pending rotation');

  await propose(sim, holder, LIVE, entryOf(sim, candidate, 1n));
  await propose(sim, holder, LIVE, entryOf(sim, candidate, 0n));
  await refuses(() => confirm(sim, candidate, LIVE, { envelope: 1n }), MISMATCH);
  await confirm(sim, candidate, LIVE, {});
  assert.deepEqual(sim.ledger().devices.lookup(LIVE), c.bind_device_entry(LIVE, entryOf(sim, candidate, 0n, 1n)));
  assert.equal(sim.ledger().pending_rotations.isEmpty(), true);
});

test('activation, use and rotation store entries derived under envelope 0', async () => {
  const sim = await account();
  const expected = (id: bigint, key: Key, counter: bigint) =>
    c.bind_device_entry(id, k256DeviceEntryFixture(sim.address, key.pk, 0n, 0n, counter));
  assert.deepEqual([...sim.ledger().devices], [[OWNER, expected(OWNER, owner, 0n)]]);
  await rotateViewKey(sim, owner, OWNER);
  assert.deepEqual([...sim.ledger().devices], [[OWNER, expected(OWNER, owner, 1n)]]);
  await propose(sim, owner, OWNER, entryOf(sim, candidate, 0n));
  await confirm(sim, candidate, OWNER, {});
  assert.deepEqual([...sim.ledger().devices], [[OWNER, expected(OWNER, candidate, 1n)]]);
});

// ── Spend grants ─────────────────────────────────────────────────────────────

/** `issuer` grants `attacker`, known under `envelope`, a 5-unit spend through
 *  `circuit`. The account must already hold the asset. */
async function stageGrant(sim: AccountSim, circuit: string, envelope: bigint, issuer = owner, id = OWNER) {
  const contract = circuit.includes('_to_contract'), shielded = circuit.includes('_shielded');
  const grant = grantOf(sim, attacker, envelope);
  const scope = spendScope({ color: COLOR, cap: 5n, expiresAt: 0n, recipient: PAYEE,
    recipientKind: contract ? RECIPIENT_CONTRACT_ADDRESS : shielded ? 2n : 1n,
    ...(shielded ? { readPkHash: bytes(14), ...(contract ? { withdrawShieldedToContract: true } : { withdrawShielded: true }) }
      : contract ? { withdrawUnshieldedToContract: true } : { withdrawUnshielded: true }) });
  await issue(sim, issuer, id, grant, scope);
  const record = () => sim.ledger().grants.lookup(grant);
  const target = { contractAddress: sim.address, grantId: grant, issuedAt: record().issued_at, grantNonce: record().nonce };
  const change = bytes(15, 192), encKey = sim.ledger().enc_key;
  const coin = { nonce: COIN_NONCE, color: COLOR, value: 5n, mt_index: 1n };
  const challenge = shielded
    ? (contract ? k256GrantChallenges.withdrawShieldedToContract : k256GrantChallenges.withdrawShielded)(
      target, attacker.pk, PAYEE, COLOR, 5n, change, encKey, coin)
    : (contract ? k256GrantChallenges.withdrawUnshieldedToContract : k256GrantChallenges.withdrawUnshielded)(
      target, attacker.pk, COLOR, 5n, PAYEE);
  const args = shielded ? [{ bytes: PAYEE }, COLOR, 5n, change, encKey] : [COLOR, 5n, { bytes: PAYEE }];
  return {
    submit: ({ envelope: presented = envelope, sign = plain }: Presented) => sim.call(circuit, ...args,
      ...grantAuthArgs(openingOf(scope, SALT, ORIGIN, 0n), { arm: 'k256', pk: attacker.pk,
        envelope: presented as K256Envelope, sig: sign(attacker.secret, challenge) })),
    spent: () => [record().nonce, record().spent_commit],
  };
}
const spentUnits = (nonce: bigint, units: bigint) => [nonce, c.derive_grant_spent_commit(SALT, units)];

for (const circuit of grantTwins) {
  test(`${circuit} refuses every envelope but 0, and every connector signature`, async () => {
    const shielded = circuit.includes('_shielded'), sim = await account();
    if (shielded) await holdCoin(sim, 5n); else await fund(sim, 5n);
    const held = () => shielded ? spentCoins(sim).length : balance(sim);
    const unspent = held();
    const usable = await stageGrant(sim, circuit, 0n);
    for (const envelope of [1n, 2n, 255n]) {
      const readOnly = await stageGrant(sim, circuit, envelope);
      for (const sign of [connector, plain]) {
        await refuses(() => readOnly.submit({ sign }), GRANT);
        await refuses(() => usable.submit({ envelope, sign }), GRANT);
      }
      assert.deepEqual(readOnly.spent(), spentUnits(0n, 0n));
    }
    await refuses(() => usable.submit({ sign: connector }), 'invalid grant signature');
    assert.deepEqual([usable.spent(), held()], [spentUnits(0n, 0n), unspent]);

    await usable.submit({});
    assert.deepEqual([usable.spent(), held()], [spentUnits(1n, 5n), shielded ? 1 : 0n]);
  });
}
