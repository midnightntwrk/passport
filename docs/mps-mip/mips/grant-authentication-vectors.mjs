// Install dependencies in contract/ with npm ci. Run this file from any directory.
// Emits signing and refusal vectors as JSON.
// The scalar and Schnorr nonce here are public test fixtures.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const requireFromContract = createRequire(new URL('../../../contract/package.json', import.meta.url));
const { ecMulGenerator, ecAdd, ecMul } = requireFromContract('@midnight-ntwrk/compact-runtime');
const { jubjub: { Point: Jubjub } } = requireFromContract('@noble/curves/misc.js');
const { secp256k1 } = requireFromContract('@noble/curves/secp256k1.js');
const sha256 = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();
const hex = bytes => bytes.toString('hex');

function padAscii(value, width = 32) {
  const input = Buffer.from(value, 'ascii');
  assert(input.length <= width);
  const bytes = Buffer.alloc(width);
  input.copy(bytes);
  return bytes;
}

function proposedDomain(label, width) {
  assert.match(label, /^mip-0033:grant:[a-z0-9-]+(?::[a-z0-9]+)?\[v1\]$/);
  const bytes = Buffer.from(label, 'ascii');
  assert.equal(bytes.length, width);
  return bytes;
}

function alternateDomainPrefixes(tag) {
  const padded = padAscii(tag.toString('ascii'), 64);
  return [sha256(tag), padded, sha256(padded)];
}

function le(value, width) {
  assert(Number.isSafeInteger(width) && width > 0, 'width must be a positive integer');
  assert(typeof value === 'bigint' || Number.isSafeInteger(value), 'value must be an exact integer');
  const digits = value.toString(16);
  assert(value >= 0 && digits.length <= 2 * width, 'unsigned value out of range for width');
  return Buffer.from(digits.padStart(2 * width, '0'), 'hex').reverse();
}

assert.equal(hex(le(0, 1)), '00');
assert.equal(hex(le(0x1234, 2)), '3412');
assert.equal(hex(le((1n << 64n) - 1n, 8)), 'ffffffffffffffff');
assert.throws(() => le(256, 1), /out of range/);
assert.throws(() => le(1n << 64n, 8), /out of range/);
assert.throws(() => le(-1n, 8), /out of range/);
assert.throws(() => le(1.5, 8), /exact integer/);
assert.throws(() => le(Number.MAX_SAFE_INTEGER + 1, 8), /exact integer/);
assert.throws(() => le(1, 0), /positive integer/);
assert.throws(() => le(1, 1.5), /positive integer/);

function pointBytes(point) {
  return Buffer.concat([le(point.x, 32), le(point.y, 32)]);
}

const origin = 'https://names.example';
const originHash = sha256(padAscii('midnight:account:grant:origin:v1'), Buffer.from(origin));
const self = Buffer.alloc(32, 0x11);
const caller = Buffer.alloc(32, 0x66);
// Reuse the synthetic network context in contract/evidence/signed-bootstrap/independent-vectors.json.
const networkId = 'midnight:undeployed';
const genesis = Buffer.alloc(32, 0x11);
const anchorHeight = 123;
const anchorHash = Buffer.alloc(32, 0x13);
const networkPreimage = Buffer.concat([
  Buffer.from('mip-0013:boot:net[v1]'), le(networkId.length, 1), padAscii(networkId, 41),
  genesis, le(anchorHeight, 8), anchorHash,
]);
const deploymentTag = sha256(networkPreimage);
assert.equal(hex(deploymentTag), 'f0668d5250b745d6010c083dd69fbc1bcf33febbf144ca960074454b6eef8f9c');
const operation = padAscii('registry:set_resolver:v1');
const name = padAscii('alice');
const next = Buffer.alloc(32, 0x77);
const argsHash = sha256(padAscii('registry:set_resolver:args:v1'), name, next);
const issuedAt = 257;
const nonce = 2;
const slot = 1;
const secret = 1n;
const { n: jubjubOrder, p: jubjubField } = Jubjub.CURVE();
const intLE = bytes => BigInt('0x' + Buffer.from(bytes).reverse().toString('hex'));

function checkedOperation(bytes) {
  assert(bytes.length === 32 && bytes.some(byte => byte !== 0), 'operation must be 32 bytes and nonzero');
  return bytes;
}

function jubjubPointError({ x, y }) {
  if (x < 0n || x >= jubjubField || y < 0n || y >= jubjubField) return 'noncanonical coordinate';
  const point = Jubjub.fromAffine({ x, y });
  if (point.is0()) return 'identity';
  try {
    point.assertValidity();
  } catch {
    return 'off curve';
  }
  return point.isTorsionFree() ? null : 'outside prime-order subgroup';
}

const useTags = { v1: 'mip-0033:grant:use-auth:jj[v1]', k1: 'mip-0033:grant:use-auth:k1[v1]' };

function usePreimage(arm, { pk, R, grantId, immediateCaller, grind_nonce }) {
  const parts = [proposedDomain(useTags[arm], 30), self];
  if (arm === 'v1') parts.push(pointBytes(R));
  parts.push(
    pointBytes(pk), grantId, le(issuedAt, 8), deploymentTag, immediateCaller,
    checkedOperation(operation), argsHash, le(nonce, 8),
  );
  if (arm === 'v1') parts.push(le(grind_nonce, 8));
  return Buffer.concat(parts);
}

function jubjubVerificationError(inputs) {
  const { pk, R, s } = inputs;
  if (s < 0n || s >= jubjubOrder) return 's outside scalar range';
  for (const [role, point] of Object.entries({ pk, R })) {
    const error = jubjubPointError(point);
    if (error) return role + ': ' + error;
  }
  const c = intLE(sha256(usePreimage('v1', inputs)));
  if (c >= jubjubOrder) return 'derived challenge outside scalar range';
  if (!pointBytes(ecMulGenerator(s)).equals(pointBytes(ecAdd(R, ecMul(pk, c))))) return 'invalid signature';
  return null;
}

const { p: k256Field, n: k256Order } = secp256k1.Point.CURVE();

function k256VerificationError(pk, message, signature) {
  if (signature.length !== 64) return 'invalid signature length';
  const r = BigInt('0x' + hex(signature.subarray(0, 32)));
  const s = BigInt('0x' + hex(signature.subarray(32)));
  if (pk.x < 0n || pk.x >= k256Field || pk.y < 0n || pk.y >= k256Field) return 'noncanonical coordinate';
  const point = secp256k1.Point.fromAffine(pk);
  if (pk.identity === true || point.is0()) return 'identity';
  try {
    point.assertValidity();
  } catch {
    return 'off curve';
  }
  if (r < 1n || r >= k256Order) return 'r outside scalar range';
  if (s < 1n || s >= k256Order) return 's outside scalar range';
  const jwk = {
    kty: 'EC', crv: 'secp256k1',
    x: le(pk.x, 32).reverse().toString('base64url'),
    y: le(pk.y, 32).reverse().toString('base64url'),
  };
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  return verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, signature) ? null : 'invalid signature';
}

function checkAlternateK256Challenge(pk, sk, canonical, alternate) {
  const signature = Buffer.from(secp256k1.sign(sha256(alternate), sk, { prehash: false }));
  assert.equal(k256VerificationError(pk, alternate, signature), null);
  assert.equal(k256VerificationError(pk, canonical, signature), 'invalid signature');
}

function checkAlternateJubjubDomains(inputs, tag) {
  for (const [index, prefix] of alternateDomainPrefixes(tag).entries()) {
    // Distinct public nonce scalars for these three fixture signatures.
    const signingNonce = 10n + BigInt(index);
    const R = ecMulGenerator(signingNonce);
    for (let grind = 0; ; grind++) {
      assert(grind < 65536, 'fixture search exhausted before both domain challenges were in range');
      const invocation = { ...inputs, R, grind_nonce: grind };
      const canonical = usePreimage('v1', invocation);
      const alternate = intLE(sha256(prefix, canonical.subarray(tag.length)));
      // Keep both challenges in range so the canonical verifier reaches the signature equation.
      if (alternate >= jubjubOrder || intLE(sha256(canonical)) >= jubjubOrder) continue;
      const s = (signingNonce + alternate * secret) % jubjubOrder;
      assert.deepEqual(ecMulGenerator(s), ecAdd(R, ecMul(inputs.pk, alternate)));
      assert.equal(jubjubVerificationError({ ...invocation, s }), 'invalid signature');
      break;
    }
  }
}

function signVector(arm) {
  const jubjub = arm === 'v1';
  const marker = jubjub ? '' : 'k1:';
  const tag = useTags[arm];
  const tagBytes = proposedDomain(tag, 30);
  const pk = jubjub ? ecMulGenerator(secret) : secp256k1.Point.BASE.toAffine();
  const key = pointBytes(pk);
  const idTag = padAscii('midnight:account:grant:id:' + marker + 'v1');
  const envelope = jubjub ? Buffer.alloc(0) : Buffer.of(0);
  const grantId = sha256(idTag, self, key, envelope, originHash, Buffer.of(slot));

  const nonceScalar = 2n;
  const announcement = jubjub ? ecMulGenerator(nonceScalar) : null;
  const inputs = { pk, R: announcement, grantId, immediateCaller: caller };

  let grindNonce = 0;
  let bytes = usePreimage(arm, { ...inputs, grind_nonce: grindNonce });
  let h = sha256(bytes);
  while (jubjub && intLE(h) >= jubjubOrder) {
    grindNonce++;
    bytes = usePreimage(arm, { ...inputs, grind_nonce: grindNonce });
    h = sha256(bytes);
  }
  assert.equal(bytes.length, jubjub ? 374 : 302);

  const otherCaller = Buffer.alloc(32, 0x67);
  const otherInputs = { ...inputs, immediateCaller: otherCaller, grind_nonce: grindNonce };
  const wrongChallenge = sha256(usePreimage(arm, otherInputs));
  const vector = {
    arm, tag, tag_hex: hex(tagBytes), pk_xy_le: hex(key), grant_id: hex(grantId),
    preimage: hex(bytes), challenge: hex(h),
    substituted_caller: hex(otherCaller), substituted_caller_challenge: hex(wrongChallenge),
  };
  if (jubjub) {
    const response = (nonceScalar + intLE(h) * secret) % jubjubOrder;
    const signedInputs = { ...inputs, grind_nonce: grindNonce, s: response };
    assert.equal(jubjubVerificationError(signedInputs), null);
    assert.notEqual(jubjubVerificationError({ ...otherInputs, s: response }), null);
    assert.equal(jubjubVerificationError({ ...signedInputs, s: (response + 1n) % jubjubOrder }), 'invalid signature');
    checkAlternateJubjubDomains(inputs, tagBytes);
    Object.assign(vector, {
      test_nonce_scalar: Number(nonceScalar), R_xy_le: hex(pointBytes(announcement)),
      grind_nonce: grindNonce, s_le: hex(le(response, 32)),
    });
  } else {
    const digest = sha256(h);
    const sk = le(secret, 32).reverse();
    const signature = Buffer.from(secp256k1.sign(digest, sk, { prehash: false, lowS: true }));
    const high = Buffer.from(secp256k1.sign(digest, sk, { prehash: false, lowS: false }));
    const sigLow = secp256k1.Signature.fromBytes(signature);
    const sigHigh = secp256k1.Signature.fromBytes(high);
    assert(!sigLow.hasHighS() && sigHigh.hasHighS());
    assert.equal(sigHigh.r, sigLow.r);
    assert.equal(sigHigh.s + sigLow.s, k256Order);
    for (const form of [signature, high]) {
      assert(secp256k1.verify(form, digest, secp256k1.getPublicKey(sk), { prehash: false, lowS: false }));
      assert.equal(k256VerificationError(pk, h, form), null);  // OpenSSL hashes the challenge independently.
    }
    assert.equal(k256VerificationError(pk, wrongChallenge, signature), 'invalid signature');
    const body = bytes.subarray(tagBytes.length);
    for (const prefix of alternateDomainPrefixes(tagBytes)) {
      checkAlternateK256Challenge(pk, sk, h, sha256(prefix, body));
    }
    Object.assign(vector, {
      scenario: 'Independent k1 issuance at device nonce 256 and use at grant nonce 2',
      envelope: 0, signed_digest: hex(digest),
      r_le: hex(le(sigLow.r, 32)), s_le: hex(le(sigLow.s, 32)),
      high_s_signature: { r_le: hex(le(sigHigh.r, 32)), s_le: hex(le(sigHigh.s, 32)) },
    });
  }
  return vector;
}

const fixture = {
  network: { id: networkId, genesis: hex(genesis), anchor_height: anchorHeight, anchor_hash: hex(anchorHash) },
  self: hex(self), deployment_tag: hex(deploymentTag), immediate_caller: hex(caller),
  operation: hex(operation), name: hex(name), next: hex(next), args_hash: hex(argsHash),
  client_id: origin, origin_hash: hex(originHash), slot, issued_at: issuedAt, nonce,
  test_secret_scalar: Number(secret),
};
function verifyIssuance(grant) {
  const url = new URL('grant-authentication-issuance-vector.json', import.meta.url);
  const { network, self: account, grantee, scope, owner, issuance } = JSON.parse(readFileSync(url, 'utf8'));
  const bytes = value => Buffer.from(value, 'hex');
  assert.deepEqual(network, {
    ...fixture.network, preimage: hex(networkPreimage), deployment_tag: fixture.deployment_tag,
  });
  assert.equal(account, fixture.self);
  assert.deepEqual(grantee, {
    arm: grant.arm, test_secret_scalar: fixture.test_secret_scalar, pk_xy_le: grant.pk_xy_le,
    client_id: fixture.client_id, origin_hash: fixture.origin_hash, slot, grant_id: grant.grant_id,
  });

  const scopeOperation = checkedOperation(bytes(scope.operation));
  assert.equal(hex(scopeOperation), fixture.operation);
  assert.equal(scope.caller0, fixture.immediate_caller);
  assert.equal(scope.caller_count, 2);
  assert(bytes(scope.caller0).compare(bytes(scope.caller1)) < 0);
  const policyTag = proposedDomain('mip-0033:grant:auth-policy[v1]', 30);
  const policyBody = Buffer.concat([
    self, bytes(scope.scope_salt), scopeOperation,
    le(scope.caller_count, 1), caller, bytes(scope.caller1),
  ]);
  const policy = Buffer.concat([policyTag, policyBody]);
  assert.equal(scope.policy_preimage, hex(policy));
  assert.equal(scope.auth_policy, hex(sha256(policy)));
  const scopeTag = proposedDomain('mip-0033:grant:auth-scope[v1]', 29);
  const scopeBody = policyHash => Buffer.concat([self, deploymentTag, policyHash, le(scope.expires_at, 8)]);
  const issueScope = Buffer.concat([scopeTag, scopeBody(sha256(policy))]);
  assert.equal(scope.scope_preimage, hex(issueScope));
  assert.equal(scope.scope_digest, hex(sha256(issueScope)));

  assert.equal(owner.arm, 'k1');
  assert.equal(owner.envelope, 0);
  const pk = secp256k1.Point.BASE.multiply(BigInt(owner.test_secret_scalar)).toAffine();
  const key = pointBytes(pk);
  assert.equal(owner.pk_xy_le, hex(key));
  assert.equal(owner.device_entry, hex(sha256(
    padAscii('midnight:account:device:k1:v2'), self, key, le(owner.envelope, 1),
    le(owner.device_epoch, 4), le(owner.use_counter, 8),
  )));
  assert.equal(issuance.tag, 'mip-0033:grant:issue-auth:k1[v1]');
  const tagBytes = proposedDomain(issuance.tag, 32);
  assert.equal(issuance.tag_hex, hex(tagBytes));
  const issueBody = scopeHash => Buffer.concat([self, key, bytes(grant.grant_id), scopeHash, le(owner.auth_nonce, 8)]);
  const preimage = Buffer.concat([tagBytes, issueBody(sha256(issueScope))]);
  const challenge = sha256(preimage);
  assert.equal(issuance.preimage, hex(preimage));
  assert.equal(issuance.challenge, hex(challenge));
  assert.equal(issuance.signed_digest, hex(sha256(challenge)));
  const signature = Buffer.concat([bytes(issuance.r_le).reverse(), bytes(issuance.s_le).reverse()]);
  assert.equal(k256VerificationError(pk, challenge, signature), null);
  // Change one separator per signature, propagating the policy and scope hashes through issuance.
  const ownerSk = le(owner.test_secret_scalar, 32).reverse();
  for (const prefix of alternateDomainPrefixes(policyTag)) {
    const policyHash = sha256(prefix, policyBody);
    const scopeHash = sha256(scopeTag, scopeBody(policyHash));
    checkAlternateK256Challenge(pk, ownerSk, challenge, sha256(tagBytes, issueBody(scopeHash)));
  }
  for (const prefix of alternateDomainPrefixes(scopeTag)) {
    const scopeHash = sha256(prefix, scopeBody(sha256(policy)));
    checkAlternateK256Challenge(pk, ownerSk, challenge, sha256(tagBytes, issueBody(scopeHash)));
  }
  for (const prefix of alternateDomainPrefixes(tagBytes)) {
    checkAlternateK256Challenge(pk, ownerSk, challenge, sha256(prefix, issueBody(sha256(issueScope))));
  }

  // The Jubjub and P-256 owner fixtures specify challenges only.
  const ownerVectors = new URL('grant-authentication-hashcheck/owner-hash-vectors.json', import.meta.url);
  for (const vector of JSON.parse(readFileSync(ownerVectors, 'utf8')).vectors) {
    const tag = proposedDomain(vector.tag_ascii, 32);
    const original = bytes(vector.preimage);
    assert.deepEqual(original.subarray(0, tag.length), tag);
    assert.equal(hex(sha256(original)), vector.challenge);
    for (const prefix of alternateDomainPrefixes(tag)) {
      assert.notEqual(hex(sha256(prefix, original.subarray(tag.length))), vector.challenge);
    }
  }
  assert.equal(issuance.issued_at, owner.auth_nonce + 1);
  assert.equal(issuance.issued_at, fixture.issued_at);
  assert.equal(issuance.initial_grant_nonce, 0);
}

// Apply each wire substitution to the low-S k1 vector. The Compact key witness
// has a separate identity flag in addition to its affine coordinates.
function k256Refusals(vector) {
  const xy = Buffer.from(vector.pk_xy_le, 'hex');
  const base = {
    pk: { x: intLE(xy.subarray(0, 32)), y: intLE(xy.subarray(32)), identity: false },
    r: intLE(Buffer.from(vector.r_le, 'hex')), s: intLE(Buffer.from(vector.s_le, 'hex')),
  };
  const cases = [
    ['noncanonical x', 'pk', { ...base.pk, x: k256Field }, 'noncanonical coordinate'],
    ['noncanonical y', 'pk', { ...base.pk, y: k256Field }, 'noncanonical coordinate'],
    ['identity flag on a finite key', 'pk', { ...base.pk, identity: true }, 'identity'],
    ['affine identity with clear flag', 'pk', { x: 0n, y: 0n, identity: false }, 'identity'],
    ['off-curve affine pair', 'pk', { x: 1n, y: 1n, identity: false }, 'off curve'],
    ['zero r', 'r', 0n, 'r outside scalar range'],
    ['r equals the group order', 'r', k256Order, 'r outside scalar range'],
    ['zero s', 's', 0n, 's outside scalar range'],
    ['s equals the group order', 's', k256Order, 's outside scalar range'],
  ];
  const challenge = Buffer.from(vector.challenge, 'hex');
  return cases.map(([name, field, replacement, expected_error]) => {
    const { pk, r, s } = { ...base, [field]: replacement };
    const raw = Buffer.concat([le(r, 32).reverse(), le(s, 32).reverse()]);
    assert.equal(k256VerificationError(pk, challenge, raw), expected_error, name);
    if (field === 'pk') {
      return { name, field, replacement_le: hex(pointBytes(pk)), identity: pk.identity, expected_error };
    }
    return { name, field, replacement_le: hex(le(replacement, 32)), expected_error };
  });
}

// Exercise the amendment’s three-doubling relation separately from Noble’s subgroup predicate.
function checkCofactorRootRelation({ pk, R }) {
  const inverseCofactor = Jubjub.Fn.inv(8n);
  const orderTwo = Jubjub.fromAffine({ x: 0n, y: jubjubField - 1n });
  for (const original of [pk, R]) {
    const point = Jubjub.fromAffine(original);
    point.assertValidity();
    assert(!point.is0());
    const root = point.multiply(inverseCofactor);
    root.assertValidity();
    const recovered = root.double().double().double().toAffine();
    assert.deepEqual(recovered, original);
    const mixed = point.add(orderTwo);
    mixed.assertValidity();
    assert(!mixed.is0());
    const candidate = mixed.multiply(inverseCofactor);
    assert.deepEqual(candidate.double().double().double().toAffine(), original);
    assert.notDeepEqual(recovered, mixed.toAffine());
  }
}

function jubjubRefusals(vector) {
  const point = xy => {
    const raw = Buffer.from(xy, 'hex');
    assert.equal(raw.length, 64);
    return { x: intLE(raw.subarray(0, 32)), y: intLE(raw.subarray(32)) };
  };
  const base = {
    pk: point(vector.pk_xy_le), R: point(vector.R_xy_le),
    s: intLE(Buffer.from(vector.s_le, 'hex')), grind_nonce: BigInt(vector.grind_nonce),
    grantId: Buffer.from(vector.grant_id, 'hex'), immediateCaller: caller,
  };
  assert.equal(hex(sha256(usePreimage('v1', base))), vector.challenge);
  assert.equal(jubjubVerificationError(base), null);
  checkCofactorRootRelation(base);
  const cases = [];
  function check(name, field, replacement, expectedError) {
    assert.equal(jubjubVerificationError({ ...base, [field]: replacement }), expectedError, name);
    const width = field === 'grind_nonce' ? 8 : 32;
    const encoded = typeof replacement === 'bigint' ? le(replacement, width) : pointBytes(replacement);
    cases.push({ name, field, replacement_le: hex(encoded), expected_error: expectedError });
  }
  check('s equals the subgroup order', 's', jubjubOrder, 's outside scalar range');
  check('s aliases the valid response modulo the subgroup order', 's', base.s + jubjubOrder, 's outside scalar range');
  check('grind nonce yields an out-of-range challenge', 'grind_nonce', 1n, 'derived challenge outside scalar range');

  const orderTwo = Jubjub.fromAffine({ x: 0n, y: jubjubField - 1n });
  for (const role of ['pk', 'R']) {
    const valid = base[role];
    const mixed = Jubjub.fromAffine(valid).add(orderTwo);
    // The mixed point is on curve and survives cofactor clearing.
    mixed.assertValidity();
    assert(!mixed.isSmallOrder());
    if (role === 'pk') {
      // Group arithmetic only. Evaluate the bare equation on the same mixed
      // public key that the verifier must reject in the refusal case below.
      const testChallenge = 2n;
      const response = (BigInt(vector.test_nonce_scalar) + testChallenge * secret) % jubjubOrder;
      const lhs = Jubjub.fromAffine(ecMulGenerator(response));
      const rhs = Jubjub.fromAffine(base.R).add(mixed.multiply(testChallenge));
      assert(lhs.equals(rhs), 'bare Schnorr equation with a mixed-order public key');
    }
    const badPoints = [
      ['noncanonical x', { x: valid.x + jubjubField, y: valid.y }, 'noncanonical coordinate'],
      ['noncanonical y', { x: valid.x, y: valid.y + jubjubField }, 'noncanonical coordinate'],
      ['off curve', { x: 0n, y: 0n }, 'off curve'],
      ['identity', { x: 0n, y: 1n }, 'identity'],
      ['order two', orderTwo.toAffine(), 'outside prime-order subgroup'],
      ['mixed order', mixed.toAffine(), 'outside prime-order subgroup'],
    ];
    for (const [name, replacement, error] of badPoints) {
      check(role + ' ' + name, role, replacement, role + ': ' + error);
    }
  }
  return cases;
}

// Model only the ordinary-map predicate of base MIP-0033 §10 on hand-built snapshots.
// auth_grants provides scenario context; this model reads only grants[id].
// Assume message, origin, signature, time-of-message, and relying-party nonce checks have passed.
function legacySignInState(ledger, grantId, incarnation, now) {
  const g = ledger.grants[grantId];
  return !!g && g.active && g.epoch === ledger.device_epoch && g.gen === ledger.grant_generation &&
    (g.scope.expires_at === 0 || now < g.scope.expires_at) && g.issued_at === incarnation;
}

function checkLegacySignInLookup(grantId) {
  const now = 1800000000;
  const old = { active: true, epoch: 2, gen: 3, scope: { expires_at: now + 1 }, issued_at: 255 };
  const authOnly = { active: true, epoch: 2, gen: 3, expires_at: now + 1, issued_at: 257 };
  const next = { ...old, issued_at: 259 };
  const ledger = (ordinary, auth, epoch = 2, generation = 3) => ({
    device_epoch: epoch, grant_generation: generation,
    grants: ordinary ? { [grantId]: ordinary } : {},
    auth_grants: auth ? { [grantId]: auth } : {},
  });
  // An ordinary record can be absent when this id was first issued for authentication.
  const freshAuth = ledger(null, authOnly);
  // At this id: issue ordinary (255), revoke (256), issue auth (257), revoke (258), issue ordinary (259).
  // Each issue writes only its own map, preserving the other map's tombstone.
  const revokedOld = { ...old, active: false };
  const revokedAuth = { ...authOnly, active: false };
  const authAfterOrdinary = ledger(revokedOld, authOnly);
  const ordinaryAfterAuth = ledger(next, revokedAuth);
  const staleEpoch = ledger({ ...old, epoch: 1 }, authOnly);
  const staleGeneration = ledger({ ...old, gen: 2 }, authOnly);
  const checks = [
    [freshAuth, authOnly.issued_at, false, 'fresh auth grant, ordinary record absent'],
    [ledger(old), old.issued_at, true, 'original ordinary grant'],
    [ledger(revokedOld), old.issued_at, false, 'ordinary grant revoked before auth issuance'],
    [authAfterOrdinary, old.issued_at, false, 'retained ordinary tombstone after auth issuance'],
    [authAfterOrdinary, authOnly.issued_at, false, 'live auth incarnation alongside ordinary tombstone'],
    [ledger(revokedOld, revokedAuth), authOnly.issued_at, false, 'both grants revoked before ordinary reissue'],
    [ordinaryAfterAuth, next.issued_at, true, 'new ordinary incarnation alongside auth tombstone'],
    [ordinaryAfterAuth, authOnly.issued_at, false, 'earlier auth incarnation after ordinary reissue'],
    [ordinaryAfterAuth, old.issued_at, false, 'earlier ordinary incarnation after ordinary reissue'],
    [staleEpoch, old.issued_at, false, 'stale ordinary epoch alongside live auth grant'],
    [staleEpoch, authOnly.issued_at, false, 'auth incarnation alongside stale ordinary epoch'],
    [staleGeneration, old.issued_at, false, 'stale ordinary generation alongside live auth grant'],
    [staleGeneration, authOnly.issued_at, false, 'auth incarnation alongside stale ordinary generation'],
    [ledger({ ...next, active: false }), next.issued_at, false, 'revoked ordinary grant'],
    [ledger(next, null, 3), next.issued_at, false, 'recovery changed device epoch'],
    [ledger(next, null, 2, 4), next.issued_at, false, 'revoke-all changed grant generation'],
    [ledger({ ...next, scope: { expires_at: now } }), next.issued_at, false, 'expiry at the current second'],
    [ledger({ ...next, scope: { expires_at: 0 } }), next.issued_at, true, 'unbounded ordinary grant'],
  ];
  for (const [snapshot, incarnation, expected, name] of checks) {
    assert.equal(legacySignInState(snapshot, grantId, incarnation, now), expected, name);
  }
}

const vectors = ['v1', 'k1'].map(signVector);
checkLegacySignInLookup(vectors[0].grant_id);
verifyIssuance(vectors[0]);
const operation_refusals = [Buffer.alloc(32), Buffer.alloc(31, 1)].map(bytes => {
  assert.throws(() => checkedOperation(bytes), /operation must be 32 bytes and nonzero/);
  return { operation: hex(bytes), expected_error: 'operation must be 32 bytes and nonzero' };
});
console.log(JSON.stringify({ fixture, vectors, jubjub_refusals: jubjubRefusals(vectors[0]), k1_refusals: k256Refusals(vectors[1]), operation_refusals }, null, 2));
