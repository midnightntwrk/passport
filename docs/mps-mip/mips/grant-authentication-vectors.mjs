// Run from contract/ after npm ci. Emits signing and refusal vectors as JSON.
// The scalar and Schnorr nonce here are public test fixtures.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const requireFromContract = createRequire(resolve('package.json'));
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

function le(value, width) {
  return Buffer.from(BigInt(value).toString(16).padStart(2 * width, '0'), 'hex').reverse();
}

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

function jubjubInputError({ pk, R, s, c }) {
  if (s < 0n || s >= jubjubOrder) return 's outside scalar range';
  if (c < 0n || c >= jubjubOrder) return 'c outside scalar range';
  for (const [role, point] of Object.entries({ pk, R })) {
    const error = jubjubPointError(point);
    if (error) return role + ': ' + error;
  }
  return null;
}

function verifyJubjub(inputs) {
  if (jubjubInputError(inputs)) return false;
  const { pk, R, s, c } = inputs;
  return pointBytes(ecMulGenerator(s)).equals(pointBytes(ecAdd(R, ecMul(pk, c))));
}

function verifyK256(pk, message, signature) {
  const jwk = {
    kty: 'EC', crv: 'secp256k1',
    x: le(pk.x, 32).reverse().toString('base64url'),
    y: le(pk.y, 32).reverse().toString('base64url'),
  };
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  return verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, signature);
}

function signVector(arm) {
  const jubjub = arm === 'v1';
  const marker = jubjub ? '' : 'k1:';
  const tag = 'midnight:account:grant:auth:' + marker + 'v1:authenticate';
  const dst = sha256(padAscii(tag, 64));
  const pk = jubjub ? ecMulGenerator(secret) : secp256k1.Point.BASE.toAffine();
  const key = pointBytes(pk);
  const idTag = padAscii('midnight:account:grant:id:' + marker + 'v1');
  const envelope = jubjub ? Buffer.alloc(0) : Buffer.of(0);
  const grantId = sha256(idTag, self, key, envelope, originHash, Buffer.of(slot));

  const nonceScalar = 2n;
  const announcement = jubjub ? ecMulGenerator(nonceScalar) : null;
  function preimage(immediateCaller, grindNonce) {
    const parts = [dst, self];
    if (jubjub) parts.push(pointBytes(announcement));
    parts.push(key, grantId, le(issuedAt, 8), deploymentTag, immediateCaller, checkedOperation(operation), argsHash, le(nonce, 8));
    if (jubjub) parts.push(le(grindNonce, 8));
    return Buffer.concat(parts);
  }

  let grindNonce = 0;
  let bytes = preimage(caller, grindNonce);
  let h = sha256(bytes);
  while (jubjub && intLE(h) >= jubjubOrder) {
    bytes = preimage(caller, ++grindNonce);
    h = sha256(bytes);
  }
  assert.equal(bytes.length, jubjub ? 376 : 304);

  const otherCaller = Buffer.alloc(32, 0x67);
  const wrongChallenge = sha256(preimage(otherCaller, grindNonce));
  const vector = {
    arm, tag, dst: hex(dst), pk_xy_le: hex(key), grant_id: hex(grantId),
    preimage: hex(bytes), challenge: hex(h),
    substituted_caller: hex(otherCaller), substituted_caller_challenge: hex(wrongChallenge),
  };
  if (jubjub) {
    const response = (nonceScalar + intLE(h) * secret) % jubjubOrder;
    assert(verifyJubjub({ pk, R: announcement, s: response, c: intLE(h) }));
    assert(!verifyJubjub({ pk, R: announcement, s: response, c: intLE(wrongChallenge) }));
    Object.assign(vector, {
      test_nonce_scalar: Number(nonceScalar), R_xy_le: hex(pointBytes(announcement)),
      grind_nonce: grindNonce, s_le: hex(le(response, 32)),
    });
  } else {
    const digest = sha256(h);
    const sk = le(secret, 32).reverse();
    const signature = Buffer.from(secp256k1.sign(digest, sk, { prehash: false }));
    // Verify with OpenSSL over the challenge as message, independently of the signer.
    assert(verifyK256(pk, h, signature));
    assert(!verifyK256(pk, wrongChallenge, signature));
    Object.assign(vector, {
      envelope: 0, signed_digest: hex(digest),
      r_le: hex(Buffer.from(signature.subarray(0, 32)).reverse()),
      s_le: hex(Buffer.from(signature.subarray(32)).reverse()),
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
  const policy = Buffer.concat([
    padAscii('midnight:account:grant:auth:policy:v1', 64), bytes(scope.scope_salt), scopeOperation,
    le(scope.caller_count, 1), caller, bytes(scope.caller1),
  ]);
  assert.equal(scope.policy_preimage, hex(policy));
  assert.equal(scope.auth_policy, hex(sha256(policy)));
  const issueScope = Buffer.concat([
    padAscii('midnight:account:grant:auth:issue:v1', 64), deploymentTag, sha256(policy), le(scope.expires_at, 8),
  ]);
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
  assert.equal(issuance.tag, 'midnight:account:auth:k1:v1:issue_auth_grant');
  const dst = sha256(padAscii(issuance.tag, 64));
  assert.equal(issuance.dst, hex(dst));
  const preimage = Buffer.concat([dst, self, key, bytes(grant.grant_id), sha256(issueScope), le(owner.auth_nonce, 8)]);
  const challenge = sha256(preimage);
  assert.equal(issuance.preimage, hex(preimage));
  assert.equal(issuance.challenge, hex(challenge));
  assert.equal(issuance.signed_digest, hex(sha256(challenge)));
  const signature = Buffer.concat([bytes(issuance.r_le).reverse(), bytes(issuance.s_le).reverse()]);
  assert(verifyK256(pk, challenge, signature));
  assert.equal(issuance.issued_at, owner.auth_nonce + 1);
  assert.equal(issuance.issued_at, fixture.issued_at);
  assert.equal(issuance.initial_grant_nonce, 0);
}

// A refusal vector replaces exactly one input of the v1 signing vector.
// Check the admissibility predicate itself before asking the signature verifier.
function jubjubRefusals(vector) {
  const point = xy => {
    const raw = Buffer.from(xy, 'hex');
    assert.equal(raw.length, 64);
    return { x: intLE(raw.subarray(0, 32)), y: intLE(raw.subarray(32)) };
  };
  const base = {
    pk: point(vector.pk_xy_le), R: point(vector.R_xy_le),
    s: intLE(Buffer.from(vector.s_le, 'hex')), c: intLE(Buffer.from(vector.challenge, 'hex')),
  };
  assert.equal(jubjubInputError(base), null);
  const cases = [];
  function check(name, field, replacement, expectedError) {
    const inputs = { ...base, [field]: replacement };
    assert.equal(jubjubInputError(inputs), expectedError, name);
    assert.equal(verifyJubjub(inputs), false, name);
    const encoded = typeof replacement === 'bigint' ? le(replacement, 32) : pointBytes(replacement);
    cases.push({ name, field, replacement_le: hex(encoded), expected_error: expectedError });
  }
  check('s equals the subgroup order', 's', jubjubOrder, 's outside scalar range');
  check('s aliases the valid response modulo the subgroup order', 's', base.s + jubjubOrder, 's outside scalar range');
  check('challenge equals the subgroup order', 'c', jubjubOrder, 'c outside scalar range');

  const orderTwo = Jubjub.fromAffine({ x: 0n, y: jubjubField - 1n });
  for (const role of ['pk', 'R']) {
    const valid = base[role];
    const mixed = Jubjub.fromAffine(valid).add(orderTwo);
    // The mixed point is on curve and survives cofactor clearing.
    mixed.assertValidity();
    assert(!mixed.isSmallOrder());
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

const vectors = ['v1', 'k1'].map(signVector);
verifyIssuance(vectors[0]);
const operation_refusals = [Buffer.alloc(32), Buffer.alloc(31, 1)].map(bytes => {
  assert.throws(() => checkedOperation(bytes), /operation must be 32 bytes and nonzero/);
  return { operation: hex(bytes), expected_error: 'operation must be 32 bytes and nonzero' };
});
console.log(JSON.stringify({ fixture, vectors, jubjub_refusals: jubjubRefusals(vectors[0]), operation_refusals }, null, 2));
