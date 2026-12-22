// Off-node execution of the scoped-grants seam (`spec_version = 10`) through
// the compact-runtime local simulator. Only the manual proof lane also
// proves account calls. Zswap inputs and outputs are simulated. Block time
// is the simulator's `time` parameter, which is what
// makes the `expires_at` items expressible here at all.
//
// This is the suite the stage-one harness became (GRANTS-E1.md section 10,
// "move local-exec.ts into a suite"). Every check of that harness survives,
// with the same abort-message needles, and every one of them now runs on
// both authorisation arms:
//
//   - the lifecycle (issue rules, issue, re-issue refusal, revoke,
//     tombstone, re-issue over a tombstone, revoke_all reset and
//     generation) once behind a k256 device and once behind a jubjub
//     device;
//   - the unshielded grant twin and its rejection matrix once for a k256
//     grantee and once for a jubjub grantee.
//
// Also exercise weak-key and cross-arm negatives and execute all six
// shielded grant circuits for JubJub, k256 and P-256 grantees.
//
// Two carried-forward expectations changed, both recorded where they are
// asserted:
//
//   - the k256 wrong-envelope item. Stage one expected "unknown grant" (the
//     envelope enters `grant_id`, so a mismatched envelope names a record
//     that does not exist); review finding F1 then moved the
//     `envelope == 0` assert to the head of
//     `authenticate_grant_with_k256`, so the seam now refuses the call
//     before it derives an identity at all (GRANTS-E1.md section 8
//     item 15). The item moved to the arm-specific negatives, needle
//     "envelope not admitted for a spend grant".
//   - the stale-nonce item on the jubjub arm, which has two refusal paths
//     rather than one: see `badSignatureNeedles`.
//
// Everything is driven through the wallet surface of `src/wallet/signer.ts`
// (the grantee signers, the grant challenge builders, `scopeArgs`,
// `grantAuthArgs`) rather than hand-rolled argument arrays, so a change to
// the argument order of a circuit breaks this suite in the same place it
// breaks the wallet. The exceptions are the weak-key negatives, whose whole
// point is a public key no signer will construct.

import { recoveryKeyHash } from '../wallet/recovery-gate.js';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  createCircuitContext,
  createConstructorContext,
  sampleContractAddress,
} from '@midnight-ntwrk/compact-runtime';

import { Contract, ledger, pureCircuits } from '../wallet/contract.js';
import type { JubjubPoint, Ledger, QualifiedCoin, Secp256k1Point } from '../wallet/contract.js';
import { hexToBytes } from '../wallet/hex.js';
import { makeWitnesses, emptyCoinStore, coinId, withCoin, withSelectedCoin, type CoinStorePrivateState } from '../wallet/witnesses.js';
import {
  deviceAtId, assertIssueRules,
  authArgs,
  grantAuthArgs,
  jubjubChallenges,
  jubjubGrantChallenges,
  JubjubDevice,
  JubjubGrantee,
  k256Challenges,
  k256GrantChallenges,
  p256GrantChallenges,
  K256Device,
  K256Grantee,
  K256_ENVELOPE_CONNECTOR,
  K256_ENVELOPE_NONE,
  openingOf,
  originHash,
  readOnlyScope,
  RECIPIENT_CONTRACT_ADDRESS,
  RECIPIENT_USER_ADDRESS,
  RECIPIENT_ZSWAP_COIN_PUBLIC_KEY,
  scopeArgs,
  scopeDigest,
  spendScope,
  type AnyDevice,
  type AnyGrantee,
  type Arm,
  type Authorisation,
  type CallContext,
  type ChallengeBuilder,
  type GrantAuthorisation,
  type GrantContext,
  type GrantOpening,
  type PlainScope,
} from '../wallet/signer.js';
import { generateEncKeyPair, openInboxEntry, sealInboxEntry, type PlainCoin } from '../wallet/inbox.js';
import { AccountSim } from './sim.js';
import { proveWithdrawal } from './withdrawal-proofs.js';
import { predictChangeCoin, predictSentCoin } from './grant-coins.js';
import { softwarePasskey, TEST_ORIGIN } from './p256-fixtures.js';
import { k256GrantIdFixture } from './k256-fixtures.js';

// ─────────────────────────────────────────────────────────────────────────────
// Reporting
// ─────────────────────────────────────────────────────────────────────────────

const rnd = (n: number): Uint8Array => new Uint8Array(randomBytes(n));
const ZERO32 = new Uint8Array(32);
const eq = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

let pass = 0;
let fail = 0;

function ok(condition: boolean, label: string): void {
  if (condition) pass++;
  else fail++;
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}`);
}

/**
 * Assert that a call aborts, optionally with a given message needle. A list
 * of needles means any one of them satisfies the check: the jubjub arm has
 * two refusal paths for a signature presented over the wrong challenge, and
 * which one fires is decided by the challenge bytes (see the note on the
 * stale-nonce item).
 */
async function expectAbort(
  label: string,
  f: () => Promise<unknown>,
  needle?: string | string[],
): Promise<void> {
  const needles = needle === undefined ? [] : Array.isArray(needle) ? needle : [needle];
  try {
    await f();
    ok(false, `${label} (did not abort)`);
  } catch (e: any) {
    const message = String(e?.message ?? e);
    const hit = needles.length === 0 || needles.some((n) => message.includes(n));
    const wanted = needles.map((n) => `"${n}"`).join(' or ');
    ok(
      hit,
      `${label} aborts${needles.length === 0 ? `: ${message.slice(0, 80)}` : ` with ${wanted}`}` +
        `${hit ? '' : `: got ${message.slice(0, 120)}`}`,
    );
  }
}

/**
 * The refusals a grant twin may give when a signature is presented over a
 * challenge other than the one it was made for.
 *
 * On the k256 arm the challenge is a message, so the ECDSA verify fails and
 * the seam says so. On the jubjub arm the challenge is cast to `Field`
 * before the Schnorr equation is evaluated (`settle_grant_with_jubjub`), and
 * a challenge the signer did not grind below the JubJub subgroup order is
 * only about 45 per cent likely to be a canonical field element at all, so
 * about half of these calls are refused by the cast's range check rather
 * than by the assert. Both are refusals of the same replay; which one fires
 * is a property of the challenge bytes, not of the seam, so the item admits
 * either.
 */
const badSignatureNeedles = (arm: Arm): string[] =>
  arm === 'jubjub' ? ['invalid grant signature', 'range error'] : ['invalid grant signature'];

/** Assert that a client-side helper refuses a scope before a device signs. */
function expectRefusal(label: string, f: () => unknown, needle: string): void {
  try {
    f();
    ok(false, `${label} (accepted)`);
  } catch (e: any) {
    const message = String(e?.message ?? e);
    ok(message.includes(needle), `${label} refused client-side with "${needle}"`);
  }
}

interface Mark {
  label: string;
  pass: number;
  fail: number;
}

const tally: Array<{ label: string; passed: number; failed: number }> = [];

function section(label: string): Mark {
  console.log(`\n── ${label}`);
  return { label, pass, fail };
}

function endSection(m: Mark): void {
  tally.push({ label: m.label, passed: pass - m.pass, failed: fail - m.fail });
}

// ─────────────────────────────────────────────────────────────────────────────
// The simulated account
// ─────────────────────────────────────────────────────────────────────────────

type PrivateState = CoinStorePrivateState;

interface Snapshot {
  state: unknown;
  useCounter: bigint;
}

interface Account {
  /** The account's contract address, raw bytes. */
  address: Uint8Array;
  owner: AnyDevice;
  /** The live ledger view. */
  L(): Ledger;
  /** Invoke an impure circuit at the current simulated block time. */
  call(name: string, ...args: unknown[]): Promise<any>;
  /** Device-signed `issue_grant_with_<arm>` over the current device nonce. */
  issue(scope: PlainScope, grantId: Uint8Array, scopeSalt: Uint8Array): Promise<void>;
  revoke(grantId: Uint8Array): Promise<void>;
  revokeAll(): Promise<void>;
  /** Sign a device-arm challenge as the owner, without calling. */
  deviceAuth(jubjub: () => ChallengeBuilder, k256: () => Uint8Array): Authorisation;
  callContext(): CallContext;
  snapshot(): Snapshot;
  restore(s: Snapshot): void;
  setTime(t: number): void;
  time(): number;
}

/** Deploy an account into the simulator and activate its initial device. */
async function openAccount(deviceArm: Arm): Promise<Account> {
  const contract = new Contract<PrivateState>(makeWitnesses());
  const impure = contract.impureCircuits as unknown as Record<string, (...a: any[]) => Promise<any>>;
  const coinPk = { bytes: rnd(32) };
  const addressHex: string = sampleContractAddress();
  const address = hexToBytes(addressHex);

  const owner = deviceAtId(deviceArm === 'jubjub' ? JubjubDevice.generate() : K256Device.generate(), 0n);
  const salt = rnd(32);
  const init = await contract.initialState(
    createConstructorContext<PrivateState>(emptyCoinStore(), coinPk),
    owner.bootCommitment(salt),
    rnd(32),
    recoveryKeyHash(JubjubDevice.generate().pk), // birth recovery key hash
    new Uint8Array(64),  // birth wrap
    259_200n,            // veto window, seconds
    0n, new Uint8Array(32), new Uint8Array(32).fill(1), // fixed bootstrap, simulated D_NET
  );

  let state: any = init.currentContractState.data;
  let useCounter = 0n;
  let time = 1_800_000_000; // simulated block time, whole seconds

  const L = (): Ledger => ledger(state);

  async function call(name: string, ...args: unknown[]): Promise<any> {
    const ctx = createCircuitContext<PrivateState>({
      circuitId: name,
      contractAddress: addressHex,
      coinPublicKeyOrZswapState: coinPk,
      contractState: state,
      privateState: emptyCoinStore(),
      time,
    });
    const res = await impure[name](ctx, ...args);
    state = res.context.callContext.currentQueryContext.state;
    return res.result;
  }

  const callContext = (): CallContext => ({ contractAddress: address, authNonce: L().device_nonces.lookup(0n), snapshot: L() });

  // The owner's arm decides which challenge is built; both are thunks so
  // the wrong arm's builder is never evaluated with the wrong key type.
  const deviceAuth = (jubjub: () => ChallengeBuilder, k256: () => Uint8Array): Authorisation =>
    owner.arm === 'jubjub'
      ? owner.sign(jubjub(), useCounter)
      : owner.sign(k256(), useCounter);

  await call(
    `activate_initial_device_with_${owner.arm}`,
    ...(owner.arm === 'jubjub'
      ? [(owner as JubjubDevice).pk, salt]
      : [(owner as K256Device).pk, salt, (owner as K256Device).envelope]),
  );

  async function issue(scope: PlainScope, grantId: Uint8Array, scopeSalt: Uint8Array): Promise<void> {
    const digest = scopeDigest(scopeSalt, scope);
    const ctx = callContext();
    const a = deviceAuth(
      () => jubjubChallenges.issueGrant(ctx, owner.pk as JubjubPoint, grantId, digest, scope.read),
      () => k256Challenges.issueGrant(ctx, owner.pk as Secp256k1Point, grantId, digest, scope.read),
    );
    await call(`issue_grant_with_${owner.arm}`, grantId, ...scopeArgs(scope), scopeSalt, ...authArgs(a));
    useCounter += 1n;
  }

  async function revoke(grantId: Uint8Array): Promise<void> {
    const ctx = callContext();
    const a = deviceAuth(
      () => jubjubChallenges.revokeGrant(ctx, owner.pk as JubjubPoint, grantId),
      () => k256Challenges.revokeGrant(ctx, owner.pk as Secp256k1Point, grantId),
    );
    await call(`revoke_grant_with_${owner.arm}`, grantId, ...authArgs(a));
    useCounter += 1n;
  }

  async function revokeAll(): Promise<void> {
    const ctx = callContext();
    const a = deviceAuth(
      () => jubjubChallenges.revokeAllGrants(ctx, owner.pk as JubjubPoint),
      () => k256Challenges.revokeAllGrants(ctx, owner.pk as Secp256k1Point),
    );
    await call(`revoke_all_grants_with_${owner.arm}`, ...authArgs(a));
    useCounter += 1n;
  }

  return {
    address,
    owner,
    L,
    call,
    issue,
    revoke,
    revokeAll,
    deviceAuth,
    callContext,
    snapshot: () => ({ state, useCounter }),
    restore: (s: Snapshot) => {
      state = s.state;
      useCounter = s.useCounter;
    },
    setTime: (t: number) => {
      time = t;
    },
    time: () => time,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// The unshielded grant twin
// ─────────────────────────────────────────────────────────────────────────────

interface SpendOptions {
  /** The signing grantee. Omitted only when `auth` is supplied by hand. */
  grantee?: Exclude<AnyGrantee, { arm: 'p256' }>;
  /** The record the challenge names. */
  grantId: Uint8Array;
  color: Uint8Array;
  amount: bigint;
  recipient: Uint8Array;
  /** The opening presented to the seam; `spentPrev` is caller-advanced. */
  opening: GrantOpening;
  /** Override the record nonce the challenge binds (the stale-nonce item). */
  nonce?: bigint;
  /** k256 only: the envelope presented in the trailer, signature aside. */
  envelope?: bigint;
  /** jubjub only: the grind nonce presented in the trailer, signature aside. */
  grindNonce?: bigint;
  /** A prebuilt authorisation, for keys no signer will construct. */
  auth?: GrantAuthorisation;
}

/** Call `withdraw_unshielded_with_grant_<arm>` for the grantee's arm. */
async function grantSpend(acc: Account, o: SpendOptions): Promise<unknown> {
  const l = acc.L() as any;
  const live = l.grants.member(o.grantId) ? l.grants.lookup(o.grantId) : { issued_at: 0n, nonce: 0n };
  const g: GrantContext = {
    contractAddress: acc.address,
    grantId: o.grantId,
    issuedAt: live.issued_at,
    grantNonce: o.nonce ?? live.nonce,
  };

  let a: GrantAuthorisation;
  if (o.auth) {
    a = o.auth;
  } else if (o.grantee.arm === 'k256') {
    a = o.grantee.sign(
      k256GrantChallenges.withdrawUnshielded(g, o.grantee.pk, o.color, o.amount, o.recipient),
    );
  } else {
    a = o.grantee.sign(
      jubjubGrantChallenges.withdrawUnshielded(g, o.grantee.pk, o.color, o.amount, o.recipient),
    );
  }

  if (o.envelope !== undefined && a.arm === 'k256') a = { ...a, envelope: o.envelope as 0n | 1n };
  if (o.grindNonce !== undefined && a.arm === 'jubjub') a = { ...a, grind_nonce: o.grindNonce };

  return acc.call(
    `withdraw_unshielded_with_grant_${a.arm}`,
    o.color,
    o.amount,
    { bytes: o.recipient },
    ...grantAuthArgs(o.opening, a),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Lifecycle and unshielded twin, once per arm pairing
// ─────────────────────────────────────────────────────────────────────────────

async function scenario(deviceArm: Arm, granteeArm: Arm): Promise<void> {
  const tag = `[dev ${deviceArm}/grantee ${granteeArm}]`;
  const acc = await openAccount(deviceArm);
  const L = () => acc.L() as any;

  ok(L().spec_version === 10n, `${tag} spec_version is 10`);
  ok(L().grant_generation === 0n && L().grants.isEmpty(), `${tag} grant state starts empty at generation 0`);

  const grantee: AnyGrantee = granteeArm === 'jubjub' ? JubjubGrantee.generate() : K256Grantee.generate();
  const origin = originHash('https://bank.example');
  const slot = 0n;
  const scopeSalt = rnd(32);
  const color = rnd(32);
  const recipient = rnd(32);

  // The stage-one fixture: unshielded spend, per-call 300, cap 450, coin
  // bound 300, pinned to one UserAddress.
  const scope = spendScope({
    expiresAt: 0n,
    withdrawUnshielded: true,
    color,
    cap: 450n,
    perCallCap: 300n,
    maxCoinValue: 300n,
    recipientKind: RECIPIENT_USER_ADDRESS,
    recipient,
  });
  const gid = grantee.grantId(acc.address, origin, slot);

  // ── Issue rules (section 5.1): each rejected before any write ────────────
  const beforeCaller = acc.snapshot();
  const caller = rnd(32);
  await acc.issue({ ...scope, caller }, gid, scopeSalt);
  ok(eq(L().grants.lookup(gid).scope.caller_commit,
    pureCircuits.derive_grant_caller_commit(scopeSalt, { is_some: true, value: { bytes: caller } })),
    `${tag} device signs and stores caller pin`);
  acc.restore(beforeCaller);
  const issueContext = acc.callContext();
  const unsignedPin = acc.deviceAuth(
    () => jubjubChallenges.issueGrant(issueContext, acc.owner.pk as JubjubPoint, gid, scopeDigest(scopeSalt, scope), scope.read),
    () => k256Challenges.issueGrant(issueContext, acc.owner.pk as Secp256k1Point, gid, scopeDigest(scopeSalt, scope), scope.read));
  await expectAbort(`${tag} caller pin cannot be added to signed unrestricted scope`,
    () => acc.call(`issue_grant_with_${acc.owner.arm}`, gid, ...scopeArgs({ ...scope, caller }), scopeSalt, ...authArgs(unsignedPin)),
    ['invalid signature', 'range error']);
  await expectAbort(`${tag} read-only grant cannot restrict caller`,
    () => acc.issue({ ...readOnlyScope({ expiresAt: 0n, readPkHash: rnd(32) }), caller }, gid, scopeSalt),
    'read-only grant cannot restrict caller');

  // Built as PlainScope literals, not through `spendScope`, because the
  // circuit is what is under test here; `assertIssueRules` refuses the same
  // scopes client-side and is checked separately at the end of the run.
  await expectAbort(
    `${tag} empty scope`,
    () =>
      acc.issue(
        { ...scope, opWithdrawUnshielded: false, cap: 0n, perCallCap: 0n, recipientKind: 0n, color: ZERO32, recipient: ZERO32 },
        gid,
        scopeSalt,
      ),
    'empty scope',
  );
  await expectAbort(
    `${tag} shielded without read`,
    () => acc.issue({ ...scope, opWithdrawShielded: true, maxCoinValue: 300n }, gid, scopeSalt),
    'shielded spend requires read',
  );
  await expectAbort(
    `${tag} per_call_cap > cap`,
    () => acc.issue({ ...scope, perCallCap: 501n }, gid, scopeSalt),
    'per-call cap above cap',
  );
  await expectAbort(
    `${tag} spend with max_coin_value < per_call_cap`,
    () =>
      acc.issue({ ...scope, opWithdrawShielded: true, read: true, readPkHash: rnd(32), maxCoinValue: 1n }, gid, scopeSalt),
    'coin bound below per-call cap',
  );
  await expectAbort(
    `${tag} read without delegate key`,
    () => acc.issue({ ...scope, read: true }, gid, scopeSalt),
    'read without delegate key',
  );
  await expectAbort(
    `${tag} window bounds reserved`,
    () => acc.issue({ ...scope, windowLen: 1n }, gid, scopeSalt),
    'window bounds reserved',
  );
  await expectAbort(
    `${tag} read-only grant with object fields`,
    () =>
      acc.issue(
        { ...scope, opWithdrawUnshielded: false, read: true, readPkHash: rnd(32), cap: 0n, perCallCap: 0n,
          recipientKind: 0n, recipient: new Uint8Array(32) },
        gid,
        scopeSalt,
      ),
    'read-only grant carries object fields',
  );
  ok(
    L().grants.isEmpty() && L().device_nonces.lookup(0n) === 0n,
    `${tag} no record written by a refused issue (local abort leaves state untouched)`,
  );

  // ── Issue over an absent id ──────────────────────────────────────────────
  await acc.issue(scope, gid, scopeSalt);
  const g0 = L().grants.lookup(gid);
  ok(L().grants.member(gid), `${tag} issue over an absent id writes the record`);
  ok(
    g0.epoch === 0n && g0.gen === 0n && g0.active === true && g0.nonce === 0n,
    `${tag} record epoch/gen/active/nonce as specified`,
  );
  ok(
    g0.issued_at === 1n && L().grant_issuance === 1n,
    `${tag} issued_at is the issuance serial`,
  );
  ok(eq(g0.spent_commit, pureCircuits.derive_grant_spent_commit(scopeSalt, 0n)), `${tag} spent_commit commits to 0`);
  ok(
    eq(
      g0.scope.object_commit,
      pureCircuits.derive_grant_object_commit(scopeSalt, color, RECIPIENT_USER_ADDRESS, recipient, 300n),
    ),
    `${tag} object_commit as derived`,
  );
  ok(eq(g0.scope.rp_commit, pureCircuits.derive_grant_rp_commit(scopeSalt, ZERO32)), `${tag} rp_commit as derived`);
  ok(
    g0.scope.per_call_cap === 300n && g0.scope.cap === 450n && g0.scope.expires_at === 0n,
    `${tag} clear scope fields written`,
  );

  await expectAbort(`${tag} re-issue over a live id`, () => acc.issue(scope, gid, scopeSalt), 'grant already active');
  await expectAbort(`${tag} revoke of an absent id`, () => acc.revoke(rnd(32)), 'unknown grant');

  // A read-only grant under another slot: every object field zero (rule 7).
  const roScope = readOnlyScope({ expiresAt: 0n, readPkHash: rnd(32) });
  const gidRo = grantee.grantId(acc.address, origin, 1n);
  await acc.issue(roScope, gidRo, rnd(32));
  ok(
    L().grants.member(gidRo) && L().grants.lookup(gidRo).scope.read === true,
    `${tag} read-only grant under slot 1 issued`,
  );

  // ── The unshielded grant twin ────────────────────────────────────────────
  await acc.call('deposit_unshielded', color, 1_000n);
  ok(L().unshielded_balances.lookup(color) === 1_000n, `${tag} mirror funded off-node (receiveUnshielded simulated)`);

  const opening = openingOf(scope, scopeSalt, origin, slot);
  const spend = (amount: bigint, extra: Partial<SpendOptions> = {}) =>
    grantSpend(acc, {
      grantee,
      grantId: gid,
      color,
      amount,
      recipient,
      opening,
      ...extra,
    });

  const authBefore = L().device_nonces.lookup(0n);
  const roundBefore = L().round;
  const devicesBefore = L().device_count;

  await spend(200n);
  opening.spentPrev = 200n;
  const g1 = L().grants.lookup(gid);
  ok(g1.nonce === 1n, `${tag} grant call advances the record nonce`);
  ok(
    eq(g1.spent_commit, pureCircuits.derive_grant_spent_commit(scopeSalt, 200n)),
    `${tag} spent_commit re-commits to the cumulative spend`,
  );
  ok(L().device_nonces.lookup(0n) === authBefore, `${tag} device nonce unchanged by a grant call (GR-5)`);
  ok(L().round === roundBefore + 1n, `${tag} round advanced exactly once (GR-13)`);
  ok(L().device_count === devicesBefore, `${tag} device_count untouched (GR-12)`);
  ok(L().unshielded_balances.lookup(color) === 800n, `${tag} mirror debited by the custody chip`);

  // ── Rejection matrix; each item leaves state unchanged ───────────────────
  const snapshot = acc.snapshot();

  await expectAbort(
    `${tag} identical resubmission (stale nonce)`,
    () => spend(200n, { nonce: 0n }),
    badSignatureNeedles(granteeArm),
  );
  await expectAbort(`${tag} over per_call_cap`, () => spend(301n), 'amount above per-call cap');
  await expectAbort(
    `${tag} over cumulative cap (200 + 300 > 450)`,
    () => spend(300n),
    'cumulative cap exceeded',
  );
  await expectAbort(
    `${tag} wrong spent_prev opening`,
    () => spend(100n, { opening: { ...opening, spentPrev: 0n } }),
    'spent opening mismatch',
  );
  await expectAbort(`${tag} wrong recipient under pin`, () => spend(100n, { recipient: rnd(32) }), 'recipient not admitted by pin');
  await expectAbort(
    `${tag} recipient-kind mismatch (opening 2 against committed 1)`,
    () => spend(100n, { opening: { ...opening, recipientKind: RECIPIENT_ZSWAP_COIN_PUBLIC_KEY } }),
    'scope object mismatch',
  );
  await expectAbort(
    `${tag} wrong scope_salt`,
    () => spend(100n, { opening: { ...opening, scopeSalt: rnd(32) } }),
    'scope object mismatch',
  );
  await expectAbort(
    `${tag} foreign key (no record)`,
    () =>
      spend(100n, {
        grantee: granteeArm === 'jubjub' ? JubjubGrantee.generate() : K256Grantee.generate(),
      }),
    'unknown grant',
  );
  await expectAbort(
    `${tag} out-of-scope operation`,
    async () => {
      // A second grant carrying only the shielded flag, exercised through
      // the unshielded twin.
      const shieldedOnly = spendScope({
        expiresAt: 0n,
        withdrawShielded: true,
        color,
        cap: 450n,
        perCallCap: 300n,
        maxCoinValue: 300n,
        recipientKind: RECIPIENT_ZSWAP_COIN_PUBLIC_KEY,
        recipient,
        readPkHash: rnd(32),
      });
      const gid2 = grantee.grantId(acc.address, origin, 2n);
      const salt2 = rnd(32);
      await acc.issue(shieldedOnly, gid2, salt2);
      await grantSpend(acc, {
        grantee,
        grantId: gid2,
        color,
        amount: 10n,
        recipient,
        opening: openingOf(shieldedOnly, salt2, origin, 2n),
      });
    },
    'operation not in scope',
  );

  acc.restore(snapshot);
  ok(
    L().grants.lookup(gid).nonce === 1n && L().unshielded_balances.lookup(color) === 800n,
    `${tag} state restored to the post-success snapshot for the next items`,
  );

  // A grantee key holds no device entry, so the device seam refuses it.
  await expectAbort(
    `${tag} grantee key against the device seam`,
    async () => {
      const newKey = rnd(32);
      const ctx = acc.callContext();
      if (grantee.arm === 'jubjub') {
        const a = grantee.sign(jubjubChallenges.rotateEncKey(ctx, grantee.pk, newKey));
        await acc.call(
          'rotate_enc_key_with_jubjub',
          newKey,
          ...authArgs({ arm: 'jubjub', pk: a.pk, device_id: 0n, use_counter: 0n, sig_r: a.sig_r, sig_s: a.sig_s, grind_nonce: a.grind_nonce }),
        );
      } else {
        const a = grantee.sign(k256Challenges.rotateEncKey(ctx, grantee.pk, newKey));
        await acc.call(
          'rotate_enc_key_with_k256',
          newKey,
          ...authArgs({ arm: 'k256', pk: a.pk, device_id: 0n, use_counter: 0n, sig: a.sig, envelope: K256_ENVELOPE_NONE }),
        );
      }
    },
    'unknown device entry',
  );

  // ── Expiry, through the simulated block time ─────────────────────────────
  const expScope = spendScope({
    withdrawUnshielded: true,
    color,
    cap: 450n,
    perCallCap: 300n,
    maxCoinValue: 300n,
    recipientKind: RECIPIENT_USER_ADDRESS,
    recipient,
    expiresAt: BigInt(acc.time() + 100),
  });
  const gidExp = grantee.grantId(acc.address, origin, 3n);
  const saltExp = rnd(32);
  await acc.issue(expScope, gidExp, saltExp);
  const expOpening = openingOf(expScope, saltExp, origin, 3n);
  const spendExp = () =>
    grantSpend(acc, { grantee, grantId: gidExp, color, amount: 10n, recipient, opening: expOpening });

  await spendExp();
  ok(L().grants.lookup(gidExp).nonce === 1n, `${tag} grant call before expires_at executes (blockTimeLessThan true)`);
  expOpening.spentPrev = 10n;
  acc.setTime(acc.time() + 200);
  await expectAbort(`${tag} grant call after expires_at`, () => spendExp(), 'grant expired');
  acc.setTime(acc.time() - 200);

  await spend(10n);
  opening.spentPrev = 210n;
  ok(true, `${tag} expires_at = 0 never expires (second call on the open-ended grant)`);

  // ── Revoke, tombstone, re-issue ──────────────────────────────────────────
  await acc.revoke(gid);
  ok(
    L().grants.lookup(gid).active === false && L().grants.lookup(gid).nonce === 2n,
    `${tag} revoke writes a tombstone, other fields kept`,
  );
  await expectAbort(`${tag} grant call against a tombstone`, () => spend(10n), 'grant revoked');
  await expectAbort(`${tag} revoke of a tombstone`, () => acc.revoke(gid), 'grant not live');

  const saltNew = rnd(32);
  await acc.issue(scope, gid, saltNew);
  const gNew = L().grants.lookup(gid);
  ok(
    gNew.active && gNew.nonce === 0n && gNew.issued_at > g0.issued_at,
    `${tag} re-issue over a tombstone yields a fresh incarnation`,
  );
  await expectAbort(
    `${tag} prior-incarnation opening against the re-issue`,
    () => spend(10n, { opening: { ...opening, spentPrev: 0n } }),
    'scope object mismatch',
  );

  // ── Stale generation and the reset ───────────────────────────────────────
  const openingNew = openingOf(scope, saltNew, origin, slot);
  const liveBefore = [...(L().grants as any)].length;
  await acc.revokeAll();
  ok(L().grant_generation === 1n, `${tag} revoke_all bumps grant_generation`);
  ok(L().grants.isEmpty(), `${tag} revoke_all resets the map (${liveBefore} records cleared)`);
  await expectAbort(
    `${tag} grant call after revoke_all (record absent)`,
    () => spend(10n, { opening: openingNew }),
    'unknown grant',
  );
  await acc.issue(scope, gid, saltNew);
  ok(L().grants.lookup(gid).gen === 1n, `${tag} re-issue under the new generation records gen = 1`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Arm-specific negatives
// ─────────────────────────────────────────────────────────────────────────────

/** The JubJub base field modulus, the BLS12-381 scalar field. */
const JUBJUB_Q = BigInt('0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001');

async function armNegatives(): Promise<void> {
  const acc = await openAccount('k256');
  const L = () => acc.L() as any;
  const origin = originHash('https://weak.example');
  const color = rnd(32);
  const recipient = rnd(32);
  const scope = spendScope({
    expiresAt: 0n,
    withdrawUnshielded: true,
    color,
    cap: 450n,
    perCallCap: 300n,
    maxCoinValue: 300n,
    recipientKind: RECIPIENT_USER_ADDRESS,
    recipient,
  });
  await acc.call('deposit_unshielded', color, 1_000n);

  // A dummy signature: every item below aborts before verification.
  const dummyEcdsa = { r: 1n, s: 1n };
  const dummySigR = pureCircuits.compute_public_point_with_jubjub(1n);

  // ── k256: the point at infinity ──────────────────────────────────────────
  // Plant the legacy opaque id with the byte recipe: Compact 0.35's point
  // accessors already reject the identity when using the generated helper.
  // Authorisation must reject it even when the record is present.
  {
    const idPk: Secp256k1Point = { x: 0n, y: 0n, identity: true };
    const salt = rnd(32);
    const id = k256GrantIdFixture(acc.address, idPk, K256_ENVELOPE_NONE, origin, 10n);
    await acc.issue(scope, id, salt);
    await expectAbort(
      '[k256] grantee at the point at infinity',
      () =>
        grantSpend(acc, {
                    grantId: id,
          color,
          amount: 10n,
          recipient,
          opening: openingOf(scope, salt, origin, 10n),
          auth: { arm: 'k256', pk: idPk, envelope: K256_ENVELOPE_NONE, sig: dummyEcdsa },
        }),
      'identity point',
    );
  }

  // ── k256: the envelope ───────────────────────────────────────────────────
  // A live envelope-0 grant, presented with envelope 1 in the trailer. In
  // stage one this named a record that does not exist ("unknown grant");
  // finding F1 moved the envelope assert to the head of the seam.
  const grantee = K256Grantee.generate();
  const salt0 = rnd(32);
  const gid0 = grantee.grantId(acc.address, origin, 0n);
  await acc.issue(scope, gid0, salt0);
  await expectAbort(
    '[k256] wrong envelope in the trailer (grant_id mismatch)',
    () =>
      grantSpend(acc, {
        grantee,
        grantId: gid0,
        color,
        amount: 10n,
        recipient,
        opening: openingOf(scope, salt0, origin, 0n),
        envelope: K256_ENVELOPE_CONNECTOR,
      }),
    'envelope not admitted for a spend grant',
  );

  // An envelope-1 grantee is a distinct identity, and its grant issues, but
  // the connector `signData` surface is a blind signing oracle, so the seam
  // admits no spend from it (MIP sections 3.2 and 6.2 step 1).
  {
    const connector = new K256Grantee(grantee.sk, K256_ENVELOPE_CONNECTOR);
    const salt = rnd(32);
    const id = connector.grantId(acc.address, origin, 11n);
    await acc.issue(scope, id, salt);
    ok(!eq(id, gid0), '[k256] an envelope-1 grantee is a different grant identity from the same key at envelope 0');
    await expectAbort(
      '[k256] envelope-1 grantee spending',
      () =>
        grantSpend(acc, {
          grantee: connector,
          grantId: id,
          color,
          amount: 10n,
          recipient,
          opening: openingOf(scope, salt, origin, 11n),
        }),
      'envelope not admitted for a spend grant',
    );
  }

  // ── jubjub: weak keys ────────────────────────────────────────────────────
  // The identity (0, 1) has coordinates and yields a well-formed grant_id
  // (GRANTS-E1.md section 8 item 3), so the cofactor-clearing guard of
  // `authenticate_grant_with_jubjub` is the only thing that rejects it.
  {
    const idPk = { x: 0n, y: 1n } as JubjubPoint;
    const salt = rnd(32);
    const id = pureCircuits.derive_grant_id_with_jubjub({ bytes: acc.address }, idPk, origin, 12n);
    await acc.issue(scope, id, salt);
    await expectAbort(
      '[jubjub] grantee at the identity (0, 1)',
      () =>
        grantSpend(acc, {
                    grantId: id,
          color,
          amount: 10n,
          recipient,
          opening: openingOf(scope, salt, origin, 12n),
          auth: { arm: 'jubjub', pk: idPk, sig_r: dummySigR, sig_s: 0n, grind_nonce: 0n },
        }),
      'grantee key has small order',
    );
  }

  // The order-2 point (0, -1) is on the curve and hashes to a well-formed
  // grant_id, but the runtime's curve built-ins refuse to operate on a
  // point outside the prime-order subgroup at all, so the call traps in
  // `ecMul` before the guard's comparison is reached. Off-node the
  // rejection is therefore the runtime's, not the assert's; the needle is
  // left open because the trap message is a runtime detail. On a node the
  // proof would not be produced for the same reason.
  {
    const smallOrder = { x: 0n, y: JUBJUB_Q - 1n } as JubjubPoint;
    const salt = rnd(32);
    const id = pureCircuits.derive_grant_id_with_jubjub({ bytes: acc.address }, smallOrder, origin, 13n);
    await acc.issue(scope, id, salt);
    await expectAbort(
      '[jubjub] grantee at the order-2 point (0, -1)',
      () =>
        grantSpend(acc, {
                    grantId: id,
          color,
          amount: 10n,
          recipient,
          opening: openingOf(scope, salt, origin, 13n),
          auth: { arm: 'jubjub', pk: smallOrder, sig_r: dummySigR, sig_s: 0n, grind_nonce: 0n },
        }),
    );
  }

  // ── jubjub: the grind nonce is bound by the challenge ────────────────────
  const jGrantee = JubjubGrantee.generate();
  const saltJ = rnd(32);
  const gidJ = jGrantee.grantId(acc.address, origin, 4n);
  await acc.issue(scope, gidJ, saltJ);
  const openingJ = openingOf(scope, saltJ, origin, 4n);
  await expectAbort(
    '[jubjub] signature presented under the wrong grind nonce',
    () =>
      grantSpend(acc, {
        grantee: jGrantee,
        grantId: gidJ,
        color,
        amount: 10n,
        recipient,
        opening: openingJ,
        grindNonce: 99n,
      }),
    badSignatureNeedles('jubjub'),
  );

  // ── Cross-arm: the two rosters never mix ─────────────────────────────────
  // A record issued on one grantee arm is invisible to the other arm's
  // twin, because each arm derives its own identity from its own key type.
  await expectAbort(
    '[cross-arm] a jubjub grantee against a k256 grant',
    () =>
      grantSpend(acc, {
        grantee: jGrantee,
        grantId: gid0,
        color,
        amount: 10n,
        recipient,
        opening: openingOf(scope, salt0, origin, 0n),
      }),
    'unknown grant',
  );
  await expectAbort(
    '[cross-arm] a k256 grantee against a jubjub grant',
    () =>
      grantSpend(acc, {
        grantee,
        grantId: gidJ,
        color,
        amount: 10n,
        recipient,
        opening: { ...openingJ, slot: 4n },
      }),
    'unknown grant',
  );

  ok(L().grant_generation === 0n, '[negatives] no negative disturbed the grant generation');
}

// ─────────────────────────────────────────────────────────────────────────────
// Shielded grant spends through the real coin store and generated circuits
// ─────────────────────────────────────────────────────────────────────────────

async function shieldedSpends(grantee: AnyGrantee, toContract: boolean): Promise<string> {
  const sim = await AccountSim.create({
    initialRecoveryPk: JubjubDevice.generate().pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n,
  });
  const circuit = `withdraw_shielded${toContract ? '_to_contract' : ''}_with_grant_${grantee.arm}`;
  const method = toContract ? 'withdrawShieldedToContract' : 'withdrawShielded';
  const origin = originHash(TEST_ORIGIN), color = rnd(32), recipient = rnd(32);
  const staleKey = sim.ledger().enc_key;
  const { publicKey, secretKey } = generateEncKeyPair();
  await sim.authorised('rotate_enc_key', (ctx, d) => jubjubChallenges.rotateEncKey(ctx, d.pk, publicKey), [publicKey]);

  async function issue(slot: bigint, options: { pin?: Uint8Array; toContract?: boolean; signer?: AnyGrantee } = {}) {
    const contract = options.toContract ?? toContract, signer = options.signer ?? grantee;
    const scope = spendScope({
      withdrawShielded: !contract, withdrawShieldedToContract: contract,
      color, cap: 10n, perCallCap: 6n, maxCoinValue: 10n, expiresAt: 0n, readPkHash: rnd(32),
      rpIdHash: signer.arm === 'p256' ? signer.policy.rp_id_hash : undefined,
      ...(options.pin ? {
        recipientKind: contract ? RECIPIENT_CONTRACT_ADDRESS : RECIPIENT_ZSWAP_COIN_PUBLIC_KEY,
        recipient: options.pin,
      } : {}),
    });
    const id = signer.grantId(sim.address, origin, slot), salt = rnd(32);
    await sim.authorised('issue_grant',
      (ctx, d) => jubjubChallenges.issueGrant(ctx, d.pk, id, scopeDigest(salt, scope), scope.read),
      [id, ...scopeArgs(scope), salt]);
    return { id, signer, opening: openingOf(scope, salt, origin, slot) };
  }
  const grant = await issue(0n);

  // The simulator has no commitment tree. Assign distinct indices to the
  // deposited inputs and the returned change as each becomes available.
  async function deposit(value: bigint, mt_index: bigint): Promise<QualifiedCoin> {
    const coin = { nonce: rnd(32), color, value, mt_index };
    await sim.call('deposit_shielded', coin, sealInboxEntry(publicKey, coin));
    sim.privateState = withCoin(sim.privateState, { ...coin, mtIndex: mt_index });
    return coin;
  }

  async function spend(coin: QualifiedCoin, amount: bigint, options: {
    reject?: string; grant?: typeof grant; recipient?: Uint8Array; encPk?: Uint8Array; signedColor?: Uint8Array;
  } = {}) {
    const { id, signer, opening } = options.grant ?? grant;
    const dest = options.recipient ?? recipient, encPk = options.encPk ?? publicKey;
    const signedColor = options.signedColor ?? color;
    const hasChange = coin.value > amount;
    const entry = hasChange ? sealInboxEntry(encPk, predictChangeCoin(coin, amount)) : new Uint8Array(192);
    const before = sim.ledger(), record = before.grants.lookup(id);
    const ctx = { contractAddress: sim.address, grantId: id, issuedAt: record.issued_at, grantNonce: record.nonce };
    const inputs = [dest, signedColor, amount, entry, encPk, coin] as const;
    const auth = signer.arm === 'jubjub'
      ? signer.sign(jubjubGrantChallenges[method](ctx, signer.pk, ...inputs))
      : await signer.sign((signer.arm === 'k256' ? k256GrantChallenges : p256GrantChallenges)
        [method](ctx, signer.pk, ...inputs));
    sim.privateState = withSelectedCoin(sim.privateState, coin);
    const call = () => sim.call(circuit, { bytes: dest }, signedColor, amount, entry, encPk, ...grantAuthArgs(opening, auth));

    if (options.reject) {
      const state = sim.state.state.encode(), store = structuredClone(sim.privateState);
      // Bypass only the wallet's colour guard. The grant scope matches the
      // real coin and the signature covers both it and the different colour.
      await assert.rejects(options.signedColor ? () => sim.withWitnessColor(coin.color, call) : call,
        { name: 'CompactError', message: `failed assert: ${options.reject}` }, circuit);
      // AccountSim commits only on success. These snapshots catch in-place
      // mutation in the simulator, not rollback on a live ledger.
      assert.deepEqual(sim.state.state.encode(), state, circuit);
      assert.deepEqual(sim.privateState, store, circuit);
      return;
    }

    type Change = { is_some: boolean; value: PlainCoin };
    const result = await call() as Change | [PlainCoin, Change];
    if (!options.grant) await proveWithdrawal(sim, circuit, hasChange);
    const zswap = sim.lastZswap;
    assert.ok(zswap);
    assert.deepEqual(zswap.inputs, [coin]);
    assert.equal(zswap.outputs.length, hasChange ? 2 : 1);
    const [sent, returned] = zswap.outputs;
    assert.deepEqual(sent.coinInfo, predictSentCoin(coin, amount));
    assert.equal(sent.recipient.is_left, !toContract);
    assert.deepEqual((toContract ? sent.recipient.right : sent.recipient.left).bytes, dest);
    assert.equal(Array.isArray(result), toContract);
    if (Array.isArray(result)) assert.deepEqual(result[0], sent.coinInfo);
    const change = Array.isArray(result) ? result[1] : result;
    const after = sim.ledger(), updated = after.grants.lookup(id);
    opening.spentPrev += amount;
    assert.equal(updated.nonce, record.nonce + 1n);
    assert.deepEqual(updated.spent_commit, pureCircuits.derive_grant_spent_commit(opening.scopeSalt, opening.spentPrev));
    assert.equal(after.round, before.round + 1n);
    assert.equal(after.device_nonces.lookup(0n), before.device_nonces.lookup(0n));
    assert.ok(sim.privateState.spentCoins[coinId(coin)]);
    assert.equal(change.is_some, hasChange);
    assert.equal(after.inbox_count, before.inbox_count + (hasChange ? 1n : 0n));
    assert.equal(after.inbox.member(before.inbox_count), hasChange);
    if (hasChange) {
      assert.equal(returned.recipient.is_left, false);
      assert.deepEqual(returned.recipient.right.bytes, sim.address);
      assert.deepEqual(returned.coinInfo, change.value);
      const appended = after.inbox.lookup(before.inbox_count);
      assert.deepEqual(appended, entry);
      assert.deepEqual(openInboxEntry(secretKey, appended), change.value);
      return change.value;
    }
  }

  const oversized = await deposit(11n, 1n), exact = await deposit(6n, 2n), partial = await deposit(10n, 3n);
  const small = await deposit(3n, 4n), pinned = await issue(1n, { pin: recipient });
  await spend(small, 3n, { grant: await issue(2n, { toContract: !toContract }), reject: 'operation not in scope' });
  await spend(small, 3n, { grant: pinned, recipient: rnd(32), reject: 'recipient not admitted by pin' });
  await spend(small, 4n, { reject: 'result of subtraction would be negative' });
  if (grantee.arm === 'k256') {
    const connector = new K256Grantee(grantee.sk, K256_ENVELOPE_CONNECTOR);
    await spend(small, 3n, { grant: await issue(3n, { signer: connector }), reject: 'envelope not admitted for a spend grant' });
  }
  await spend(small, 3n, { grant: pinned });
  await spend(oversized, 4n, { reject: 'coin above max_coin_value' });
  await spend(exact, 6n, { reject: 'stale encryption key', encPk: staleKey });
  await spend(partial, 4n, { reject: 'stale encryption key', encPk: staleKey });
  await spend(partial, 4n, { reject: 'shielded coin color mismatch', signedColor: rnd(32) });
  await spend(partial, 0n, { reject: 'shielded grant amount must be positive' });
  if (toContract) {
    const self = { reject: 'shielded grant recipient is self', recipient: sim.address };
    for (const scope of [grant, await issue(4n, { pin: sim.address })]) {
      await spend(exact, 6n, { ...self, grant: scope });
      await spend(partial, 4n, { ...self, grant: scope });
    }
  }

  await spend(exact, 6n);
  const change = await spend(partial, 4n);
  assert.ok(change);
  // Even after exhausting the cap, zero must not churn the change coin.
  sim.privateState = withCoin(sim.privateState, { ...change, mtIndex: 5n });
  await spend({ ...change, mt_index: 5n }, 0n, { reject: 'shielded grant amount must be positive' });
  ok(sim.ledger().grants.lookup(grant.id).nonce === 2n, `${circuit} accepts exact and partial spends only`);
  return circuit;
}

// ─────────────────────────────────────────────────────────────────────────────
// Client-side issue rules
// ─────────────────────────────────────────────────────────────────────────────

function clientIssueRules(): void {
  const readPkHash = rnd(32);
  expectRefusal(
    'issue rule 3 (per_call_cap above cap)',
    () => spendScope({ expiresAt: 0n, withdrawUnshielded: true, color: ZERO32, cap: 10n, perCallCap: 11n }),
    'rule 3',
  );
  expectRefusal(
    'issue rule 4 (max_coin_value below per_call_cap)',
    () => spendScope({ expiresAt: 0n, withdrawShielded: true, color: ZERO32, cap: 10n, maxCoinValue: 1n, readPkHash }),
    'rule 4',
  );
  expectRefusal(
    'issue rule 5 (shielded without a delegate key hash)',
    () => spendScope({ expiresAt: 0n, withdrawShielded: true, color: ZERO32, cap: 10n }),
    'rule 5',
  );
  ok(
    spendScope({ expiresAt: 0n, withdrawShielded: true, color: ZERO32, cap: 10n, readPkHash }).read === true,
    'issue rule 2 (a shielded flag implies read)',
  );
  expectRefusal(
    'issue rule 1 (no operation flag and no read)',
    () => assertIssueRules({ ...readOnlyScope({ expiresAt: 0n, readPkHash }), read: false }),
    'rule 1',
  );
  expectRefusal(
    'issue rule 6 (window bounds are reserved)',
    () => assertIssueRules({ ...readOnlyScope({ expiresAt: 0n, readPkHash }), windowLen: 1n }),
    'rule 6',
  );
  expectRefusal(
    'issue rule 7 (a read-only grant carrying object fields)',
    () => assertIssueRules({ ...readOnlyScope({ expiresAt: 0n, readPkHash }), cap: 1n }),
    'rule 7',
  );
}

// ─────────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  let m = section('[dev k256 / grantee k256] lifecycle and the unshielded grant twin');
  await scenario('k256', 'k256');
  endSection(m);

  m = section('[dev jubjub / grantee jubjub] lifecycle and the unshielded grant twin');
  await scenario('jubjub', 'jubjub');
  endSection(m);

  m = section('arm-specific negatives');
  await armNegatives();
  endSection(m);

  m = section('shielded grant spends');
  const shieldedCircuits = new Set<string>();
  for (const grantee of [JubjubGrantee.generate(), K256Grantee.generate(), softwarePasskey().grantee]) {
    for (const toContract of [false, true]) {
      shieldedCircuits.add(await shieldedSpends(grantee, toContract));
    }
  }
  endSection(m);

  m = section('client-side issue rules');
  clientIssueRules();
  endSection(m);

  console.log('');
  for (const t of tally) console.log(`  ${String(t.passed).padStart(3)} passed, ${t.failed} failed  ${t.label}`);
  console.log(`\n${pass} passed, ${fail} failed (${shieldedCircuits.size} shielded grant circuits)`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
