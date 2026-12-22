// Draft hash vectors for sections 3–5. Node.js 22, no package installation.
// Inputs are public encoding fixtures. No signatures or contract execution.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const fixture = JSON.parse(readFileSync(new URL('./per-device-authorisation-vectors.json', import.meta.url), 'utf8'));
const { input: x } = fixture;
const hash = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();
const hex = b => b.toString('hex');
const ascii = s => Buffer.from(s, 'ascii');

function raw(s, width = 32) {
  assert.match(s, /^[a-f0-9]+$/);
  assert.equal(s.length, width * 2);
  return Buffer.from(s, 'hex');
}
function le(value, width) {
  const n = BigInt(value);
  assert(n >= 0n && n < (1n << BigInt(8 * width)));
  return Buffer.from(n.toString(16).padStart(2 * width, '0'), 'hex').reverse();
}
function domain(name) {
  const tag = ascii('mip-xxxx:' + name + '[v1]');
  assert(tag.length <= 32);
  return tag;
}

const N = raw(x.network), A = raw(x.account);
const credential = (...descriptor) => hash(domain('device:credential'), N, A, ...descriptor);
const profiles = {
  jj: credential(le(0, 1), raw(x.jubjub, 64)),
  k1_0: credential(le(1, 1), raw(x.k1, 64), le(0, 1)),
  k1_1: credential(le(1, 1), raw(x.k1, 64), le(1, 1)),
  r1: credential(le(2, 1), raw(x.r1, 64), raw(x.rp_hash), ascii(x.origin)),
};
assert.equal(ascii(x.origin).length, 21);

function grind(...parts) {
  const order = 0x0e7db4ea6533afa906673b0101343b00a6682093ccc81082d0970e5ed6f72cb7n;
  for (let i = 0; i < 1024; i++) {
    const h = hash(...parts, le(i, 8));
    if (BigInt('0x' + hex(Buffer.from(h).reverse())) < order) return { grind_nonce: i, h: hex(h) };
  }
  throw Error('Fixture exceeded the grinding limit');
}

function header({ epoch, caller, nonce }) {
  return Buffer.concat([N, A, le(epoch, 4), le(caller, 2), le(nonce, 8)]);
}
function remove(profile, state = x) {
  const C = profiles[profile], U = header(state);
  const record = { credential: hex(C), entry: hex(hash(domain('device:entry'), U, C)) };
  const args = [le(9, 1), le(state.target, 2)];
  if (profile === 'jj') {
    return { ...record, ...grind(domain('device:jj'), U, C, raw(x.sig_r, 64), ...args) };
  }
  if (profile === 'r1') {
    const h = hash(domain('device:r1'), U, C, ...args);
    return { ...record, h: hex(h), webauthn_challenge: h.toString('base64url') };
  }
  const h = hash(domain('device:k1'), U, C, ...args);
  const digest = profile === 'k1_0' ? hash(h) : hash(ascii('midnight_signed_message:32:'), h);
  // Envelope 1 keeps its encoding. A device approval under it is refused.
  return { ...record, h: hex(h), digest: hex(digest), ...(profile === 'k1_1' && { device_approval: 'refuse' }) };
}

const owner = (op, ...payload) =>
  hash(domain('device:k1'), header(x), profiles.k1_0, le(op, 1), ...payload);
const revoke = (s, kind) =>
  hex(owner(13, le(s.generation, 4), raw(s.grant_id), le(kind, 1), le(s.issued_at, 8)));
const cancel = revision => hex(owner(16, le(revision, 8)));
function submit(s) {
  const { p, r_p, q, r_q, p_next } = s.recovery;
  return grind(domain('recovery:submit'), N, A, ...[p, r_p, q, r_q, p_next].map(p => raw(p, 64)),
    le(s.epoch + 1, 4), le(s.recovery_revision, 8), le(s.view_revision, 8), le(s.now_upper, 8));
}

// In the worked example the target B proposes with k1. At B's next nonce
// either its old key cancels or the replacement passkey confirms.
const proposing = { ...x, caller: x.target, nonce: BigInt(x.target_nonce) };
const pending = { ...proposing, nonce: proposing.nonce + 1n };
const propose = (state, candidate) =>
  hash(domain('device:k1'), header(state), profiles.k1_0, le(8, 1), candidate);
const confirm = state => hash(domain('device:r1'), header(state), profiles.r1, le(17, 1));
const expected = {
  remove: Object.fromEntries(Object.keys(profiles).map(profile => [profile, remove(profile)])),
  rotation: {
    k1_propose_r1: hex(propose(proposing, profiles.r1)),
    k1_cancel_rotation: hex(propose(pending, Buffer.alloc(32))),
    r1_confirm_rotation: hex(confirm(pending)),
  },
  k1_0: {
    revoke_ordinary: revoke(x, 0),
    revoke_authentication: revoke(x, 1),
    cancel_pending: cancel(x.recovery_revision),
  },
  recovery_submit: submit(x),
};

// Two independent snapshots for the approval in the worked example.
const before = { ...x, round: 80, target_nonce: proposing.nonce, grant_nonce: 8 };
const after = { ...x, round: 83, target_nonce: pending.nonce + 1n, grant_nonce: 9 };
for (const field of ['caller', 'nonce', 'epoch']) {
  assert.notDeepEqual(confirm(pending), confirm({ ...pending, [field]: BigInt(pending[field]) + 1n }));
}
for (const profile of Object.keys(profiles)) {
  const { h } = remove(profile, before);
  assert.equal(remove(profile, after).h, h);
  for (const field of ['caller', 'nonce', 'epoch', 'target']) {
    assert.notEqual(remove(profile, { ...x, [field]: BigInt(x[field]) + 1n }).h, h);
  }
}
assert.notEqual(expected.remove.k1_0.h, expected.remove.k1_1.h);
for (const kind of [0, 1]) {
  assert.equal(revoke(before, kind), revoke(after, kind));
  assert.notEqual(revoke(x, kind), revoke({ ...x, issued_at: BigInt(x.issued_at) + 1n }, kind));
  assert.notEqual(revoke(x, kind), revoke({ ...x, generation: x.generation + 1 }, kind));
  assert.notEqual(revoke(x, kind), revoke(x, 1 - kind));
}
const next = BigInt(x.recovery_revision) + 1n;
assert.notEqual(cancel(x.recovery_revision), cancel(next));
assert.notEqual(submit({ ...x, recovery_revision: next }).h, submit(x).h);
assert.notEqual(submit({ ...x, view_revision: BigInt(x.view_revision) + 1n }).h, submit(x).h);
assert.deepEqual(submit(before), submit(after));
assert.throws(() => le(1n << 64n, 8));
assert.throws(() => le(65536, 2));

// Pass the compiled hashcheck module to compare the hand-encoded bytes
// above with independent Compact tuples. Never import the account SDK here.
function checkCompact(c) {
  const asLE = bytes => BigInt('0x' + hex(Buffer.from(bytes).reverse()));
  const pair = pk => [raw(pk.slice(0, 64)), raw(pk.slice(64))];
  const point = pk => {
    const [x, y] = pair(pk).map(asLE);
    return { x, y };
  };
  const head = [N, { bytes: A }];
  const at = state => [...head, BigInt(state.epoch), BigInt(state.caller), BigInt(state.nonce)];
  const context = at(x);
  const keys = {
    jj: c.jj_key(...head, point(x.jubjub)),
    k1_0: c.k1_key(...head, ...pair(x.k1), 0n),
    k1_1: c.k1_key(...head, ...pair(x.k1), 1n),
    r1: c.r1_key(...head, ...pair(x.r1), raw(x.rp_hash), ascii(x.origin)),
  };
  let checked = 0;
  function compare(actual, reference) {
    assert.equal(hex(Buffer.from(actual)), reference);
    checked++;
  }
  for (const [name, key] of Object.entries(keys)) {
    const vector = expected.remove[name];
    compare(key, vector.credential);
    compare(c.entry_hash(...context, key), vector.entry);
    const target = BigInt(x.target);
    if (name === 'jj') {
      compare(c.jj_remove(...context, key, point(x.sig_r), target, BigInt(vector.grind_nonce)), vector.h);
    } else {
      const remove = name === 'r1' ? c.r1_remove : c.k1_remove;
      compare(remove(...context, key, target), vector.h);
    }
  }
  const sender = [...context, keys.k1_0];
  compare(c.k1_propose_rotation(...at(proposing), keys.k1_0, keys.r1), expected.rotation.k1_propose_r1);
  compare(c.k1_propose_rotation(...at(pending), keys.k1_0, Buffer.alloc(32)), expected.rotation.k1_cancel_rotation);
  compare(c.r1_confirm_rotation(...at(pending), keys.r1), expected.rotation.r1_confirm_rotation);
  compare(c.k1_cancel(...sender, BigInt(x.recovery_revision)), expected.k1_0.cancel_pending);
  for (const kind of [0, 1]) {
    compare(c.k1_revoke(...sender, BigInt(x.generation), raw(x.grant_id), BigInt(kind), BigInt(x.issued_at)),
      kind === 0 ? expected.k1_0.revoke_ordinary : expected.k1_0.revoke_authentication);
  }
  const { p, r_p, q, r_q, p_next } = x.recovery;
  compare(c.submit_rec(...head, ...[p, r_p, q, r_q, p_next].map(point), BigInt(x.epoch) + 1n,
    BigInt(x.recovery_revision), BigInt(x.view_revision), BigInt(x.now_upper),
    BigInt(expected.recovery_submit.grind_nonce)), expected.recovery_submit.h);
  console.log('PASS', checked, 'Compact hash comparisons');
}

if (process.argv[2] === '--emit') {
  console.log(JSON.stringify({ ...fixture, expected }, null, 2));
} else {
  assert.deepEqual(expected, fixture.expected);
  console.log('PASS device, grant revocation, and recovery challenge vectors');
  if (process.argv[2]) checkCompact((await import(pathToFileURL(process.argv[2]))).pureCircuits);
}
