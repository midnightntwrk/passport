// From contract/ with Node 22 and Compact compiler 0.35.0 installed:
//   npm ci
//   node ../docs/mps-mip/mips/grant-authentication-hashcheck/verify.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const requireFromContract = createRequire(new URL('../../../../contract/package.json', import.meta.url));
const { ecMulGenerator } = requireFromContract('@midnight-ntwrk/compact-runtime');
const { jubjub } = requireFromContract('@noble/curves/misc.js');
const { p256 } = requireFromContract('@noble/curves/nist.js');

const readFixture = (relative) => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
const issuance = readFixture('../grant-authentication-issuance-vector.json');
const signing = readFixture('../grant-authentication-signing-vectors.json');
const owners = readFixture('./owner-hash-vectors.json');

function bytes(hex, length) {
  assert.match(hex, /^[a-f0-9]+$/);
  assert.equal(hex.length, length * 2);
  return Buffer.from(hex, 'hex');
}

const address = (hex) => ({ bytes: bytes(hex, 32) });
const integerLE = (buffer) => BigInt('0x' + Buffer.from(buffer).reverse().toString('hex'));

function coordinates(hex) {
  const xy = bytes(hex, 64);
  return { x: integerLE(xy.subarray(0, 32)), y: integerLE(xy.subarray(32)) };
}

function ecdsaPoint(hex) {
  return { ...coordinates(hex), identity: false };
}

function u64(value) {
  const encoded = Buffer.alloc(8);
  encoded.writeBigUInt64LE(BigInt(value));
  return encoded;
}

function verify(circuits) {
  const rows = [];
  function compare(label, output, expected) {
    const hex = Buffer.from(output).toString('hex');
    assert.equal(hex, expected, label);
    rows.push(label + '  ' + hex);
  }

  const scope = issuance.scope;
  const account = address(issuance.self);
  const policy = circuits.policy(
    account, bytes(scope.scope_salt, 32), bytes(scope.operation, 32),
    BigInt(scope.caller_count), address(scope.caller0), address(scope.caller1),
  );
  compare('policy', policy, scope.auth_policy);
  const scopeDigest = circuits.scope(
    account, bytes(issuance.network.deployment_tag, 32), policy, BigInt(scope.expires_at),
  );
  compare('scope', scopeDigest, scope.scope_digest);
  const ownerChallenge = circuits.issue_k256(
    account, ecdsaPoint(issuance.owner.pk_xy_le), bytes(issuance.grantee.grant_id, 32),
    scopeDigest, BigInt(issuance.owner.auth_nonce),
  );
  compare('issue_k256', ownerChallenge, issuance.issuance.challenge);

  const fixture = signing.fixture;
  for (const vector of signing.vectors) {
    const pubkey = vector.pk_xy_le;
    const id = bytes(vector.grant_id, 32);
    const issued = BigInt(fixture.issued_at);
    const network = bytes(fixture.deployment_tag, 32);
    const operation = bytes(fixture.operation, 32);
    const argsHash = bytes(fixture.args_hash, 32);
    const nonce = BigInt(fixture.nonce);
    const source = address(fixture.self);
    for (const [callerHex, suffix, expected] of [
      [fixture.immediate_caller, '', vector.challenge],
      [vector.substituted_caller, ' (substituted caller)', vector.substituted_caller_challenge],
    ]) {
      const caller = address(callerHex);
      if (vector.arm === 'v1') {
        compare('use_jubjub' + suffix, circuits.use_jubjub(
          source, coordinates(vector.R_xy_le), coordinates(pubkey), id, issued, network,
          caller, operation, argsHash, nonce, BigInt(vector.grind_nonce),
        ), expected);
      } else {
        assert.equal(vector.arm, 'k1');
        compare('use_k256' + suffix, circuits.use_k256(
          source, ecdsaPoint(pubkey), id, issued, network, caller, operation, argsHash, nonce,
        ), expected);
      }
    }
  }

  for (const vector of owners.vectors) {
    assert.equal(vector.account, issuance.self);
    assert.equal(vector.grant_id, issuance.grantee.grant_id);
    assert.equal(vector.scope_digest, scope.scope_digest);
    assert.equal(vector.owner_nonce, issuance.owner.auth_nonce);
    const isJubjub = vector.arm === 'jubjub';
    if (isJubjub) {
      // Use Midnight's Jubjub generator with Noble's independent point multiplication.
      const generator = jubjub.Point.fromAffine(ecMulGenerator(1n));
      assert.deepEqual(coordinates(vector.owner_pk_xy_le), generator.multiply(3n).toAffine(), 'Jubjub owner [3]G');
      assert.deepEqual(coordinates(vector.R_xy_le), generator.multiply(5n).toAffine(), 'Jubjub announcement [5]G');
    } else {
      assert.equal(vector.arm, 'p256');
      assert.deepEqual(coordinates(vector.owner_pk_xy_le), p256.Point.BASE.toAffine(), 'P-256 owner G');
    }
    const tag = Buffer.from(vector.tag_ascii, 'ascii');
    assert.equal(tag.toString('hex'), vector.tag_hex);
    const ownerNonce = u64(vector.owner_nonce);
    assert.equal(ownerNonce.toString('hex'), vector.owner_nonce_le);
    const ordered = [tag, bytes(vector.account, 32)];
    if (isJubjub) ordered.push(bytes(vector.R_xy_le, 64));
    ordered.push(
      bytes(vector.owner_pk_xy_le, 64), bytes(vector.grant_id, 32),
      bytes(vector.scope_digest, 32), ownerNonce,
    );
    if (isJubjub) {
      const grindNonce = u64(vector.grind_nonce);
      assert.equal(grindNonce.toString('hex'), vector.grind_nonce_le);
      ordered.push(grindNonce);
    }
    const preimage = Buffer.concat(ordered);
    assert.equal(preimage.length, vector.preimage_bytes);
    assert.equal(preimage.toString('hex'), vector.preimage);
    assert.equal(createHash('sha256').update(preimage).digest('hex'), vector.challenge);

    const source = address(vector.account);
    const id = bytes(vector.grant_id, 32);
    const digest = bytes(vector.scope_digest, 32);
    const nonce = BigInt(vector.owner_nonce);
    if (isJubjub) {
      compare('issue_jubjub (hash only)', circuits.issue_jubjub(
        source, coordinates(vector.R_xy_le), coordinates(vector.owner_pk_xy_le),
        id, digest, nonce, BigInt(vector.grind_nonce),
      ), vector.challenge);
    } else {
      compare('issue_p256 (hash only)', circuits.issue_p256(
        source, ecdsaPoint(vector.owner_pk_xy_le), id, digest, nonce,
      ), vector.challenge);
    }
  }

  const report = rows.join('\n') + '\n';
  assert.equal(report, readFileSync(new URL('./expected.txt', import.meta.url), 'utf8'));
  process.stdout.write(report);
}

const dependencies = realpathSync(fileURLToPath(new URL('../../../../contract/node_modules/', import.meta.url)));
const source = fileURLToPath(new URL('./harness.compact', import.meta.url));
const build = mkdtempSync(join(tmpdir(), 'grant-hashcheck-'));
try {
  symlinkSync(dependencies, join(build, 'node_modules'), 'dir');
  writeFileSync(join(build, 'package.json'), '{"type":"module"}\n');
  const target = join(build, 'managed');
  execFileSync('compact', ['compile', '+0.35.0', '--feature-zkir-v3', '--skip-zk', source, target], {
    stdio: 'inherit',
  });
  const { pureCircuits } = await import(pathToFileURL(join(target, 'contract', 'index.js')));
  verify(pureCircuits);
} finally {
  rmSync(build, { recursive: true, force: true });
}
