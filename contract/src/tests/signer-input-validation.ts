import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ecAdd, ecMul, ecMulGenerator } from '@midnight-ntwrk/compact-runtime';
import {
  authArgs, deviceAtId, deviceEnrolmentEntry, JubjubDevice, JubjubGrantee, K256Device, K256Grantee, P256Device,
  JUBJUB_R, SECP256K1_N, K256_ENVELOPE_NONE,
} from '../wallet/signer.js';
import {
  k256DeviceEnvelopeError as deviceEnvelopeError, k256DeviceReportingEnvelope, k256PlainSignatureFixture, k256SignDataFixture,
} from './k256-fixtures.js';
import { softwarePasskey, TEST_ORIGIN, TEST_RP } from './p256-fixtures.js';

const signingSecretError = /signing secret must be greater than zero and less than the curve order/;
const missingId = /explicit device ID/;

test('device signing requires an ID before grinding, hashing or asking the authenticator', async () => {
  const challenge = new Uint8Array(32).fill(1);
  const jubjub = JubjubDevice.generate(), k256 = K256Device.generate();
  const passkey = softwarePasskey();
  let prompts = 0;
  const p256 = new P256Device(passkey.pk, TEST_RP, TEST_ORIGIN, async input => {
    prompts++;
    return passkey.assertion(input);
  });
  // JavaScript callers can omit the binding even though TypeScript rejects it.
  // @ts-expect-error unbound Jubjub credential
  assert.throws(() => jubjub.sign(() => assert.fail('unexpected grinding'), 0n), missingId);
  // @ts-expect-error unbound k256 credential
  assert.throws(() => k256.signedDigest(challenge), missingId);
  // @ts-expect-error unbound k256 credential
  assert.throws(() => k256.sign(challenge, 0n), missingId);
  // @ts-expect-error unbound passkey
  await assert.rejects(p256.sign(challenge, 0n), missingId);
  assert.equal(prompts, 0);
  assert.equal((await deviceAtId(p256, 0n).sign(challenge, 0n)).device_id, 0n);
  assert.equal(prompts, 1);
});

test('an unbound key cannot compute a device entry even if ID 0 uses the same key', () => {
  const address = new Uint8Array(32).fill(1);
  for (const key of [JubjubDevice.generate(), K256Device.generate(), softwarePasskey().device]) {
    const initial = deviceAtId(key, 0n), phone = deviceAtId(key, 3n);
    // @ts-expect-error raw credential shared by the two enrolments
    assert.throws(() => key.entryAt(address, 0n, 0n), missingId);
    assert.notDeepEqual(initial.entryAt(address, 0n, 0n), phone.entryAt(address, 0n, 0n));
    assert.equal(key.deviceId, undefined);
  }
});

for (const [Signer, order] of [
  [JubjubDevice, JUBJUB_R], [JubjubGrantee, JUBJUB_R],
  [K256Device, SECP256K1_N], [K256Grantee, SECP256K1_N],
] as const) {
  test(`${Signer.name} rejects noncanonical signing secrets`, () => {
    for (const sk of [-order, -1n, 0n, order, order + 1n, 2n * order, 1n << 256n]) {
      assert.throws(() => new Signer(sk), { name: 'RangeError', message: signingSecretError });
    }
  });

  test(`${Signer.name} rejects non-bigint signing secrets`, () => {
    for (const sk of [1, '1', null, undefined]) {
      assert.throws(() => new Signer(sk as unknown as bigint), {
        name: 'TypeError', message: /signing secret must be a bigint/,
      });
    }
  });
}

for (const Signer of [JubjubDevice, JubjubGrantee]) {
  for (const sk of [1n, JUBJUB_R - 1n]) {
    test(`${Signer.name} signs with valid boundary scalar ${sk === 1n ? '1' : 'order - 1'}`, () => {
      const signer = new Signer(sk);
      assert.equal(signer.sk, sk);
      assert.notDeepEqual(signer.pk, { x: 0n, y: 1n });
      const challenge = new Uint8Array(32);
      challenge[0] = 5;
      const build = () => challenge;
      const auth = signer instanceof JubjubDevice ? deviceAtId(signer, 0n).sign(build, 7n) : signer.sign(build);
      assert.deepEqual(ecMulGenerator(auth.sig_s), ecAdd(auth.sig_r, ecMul(signer.pk, 5n)));
      assert.notDeepEqual(ecMulGenerator(auth.sig_s), ecAdd(auth.sig_r, ecMul(signer.pk, 6n)));
    });
  }
}

for (const Signer of [K256Device, K256Grantee]) {
  for (const sk of [1n, SECP256K1_N - 1n]) {
    test(`${Signer.name} signs with valid boundary scalar ${sk === 1n ? '1' : 'order - 1'}`, () => {
      const raw = new Signer(sk);
      const signer = raw instanceof K256Device ? deviceAtId(raw, 0n) : raw;
      assert.equal(signer.sk, sk);
      assert.equal(signer.envelope, K256_ENVELOPE_NONE);
      const expectedPk = secp256k1.Point.BASE.multiply(sk);
      assert.deepEqual(signer.pk, { ...expectedPk.toAffine(), identity: false });
      const challenge = new Uint8Array(32).fill(5);
      const auth = signer instanceof K256Device ? signer.sign(challenge, 7n) : signer.sign(challenge);
      const signature = new secp256k1.Signature(auth.sig.r, auth.sig.s).toBytes('compact');
      const digest = signer.signedDigest.bind(signer);
      assert(secp256k1.verify(signature, digest(challenge), expectedPk.toBytes(), { prehash: false }));
      assert(!secp256k1.verify(signature, digest(new Uint8Array(32).fill(6)), expectedPk.toBytes(), { prehash: false }));
    });
  }
}

test('K256Device construction refuses every envelope but 0', () => {
  // @ts-expect-error a connector key is not a device
  assert.throws(() => new K256Device(17n, 1n), deviceEnvelopeError);
  // @ts-expect-error unknown envelope
  assert.throws(() => new K256Device(17n, 2n), deviceEnvelopeError);
  assert.equal(new K256Device(17n, 0n).envelope, 0n);
});

test('a k256 device that reports another envelope derives nothing and never reads its signing secret', () => {
  const reporting = (envelope: bigint, onSecret: () => void) => deviceAtId(Object.defineProperty(
    k256DeviceReportingEnvelope(new K256Device(17n), envelope), 'sk', { get: () => { onSecret(); return 17n; } }), 0n);
  const bytes = new Uint8Array(32).fill(5);
  const uses: ((device: ReturnType<typeof reporting>) => unknown)[] = [
    device => device.entryAt(bytes, 0n, 0n), device => device.bootCommitment(bytes),
    device => deviceEnrolmentEntry(device, bytes, 0n), device => device.signedDigest(bytes), device => device.sign(bytes, 0n),
  ];
  for (const envelope of [1n, 2n]) {
    const device = reporting(envelope, () => assert.fail('signing secret read'));
    for (const use of uses) assert.throws(() => use(device), deviceEnvelopeError);
  }
  let reads = 0;
  const device = reporting(0n, () => { reads++; });
  for (const use of uses) use(device);
  assert.equal(reads, 1);
});

test('authArgs refuses a k256 device authorisation that reports envelope 1', () => {
  const auth = deviceAtId(new K256Device(17n), 3n).sign(new Uint8Array(32).fill(5), 7n);
  assert.deepEqual(authArgs(auth), [auth.pk, 7n, auth.sig, 0n, 3n]);
  // @ts-expect-error a connector signature is not a device authorisation
  assert.throws(() => authArgs({ ...auth, envelope: 1n }), deviceEnvelopeError);
});

test('a k256 grantee signs under both envelopes', () => {
  const challenge = new Uint8Array(32).fill(5);
  for (const [envelope, sig] of [[0n, k256PlainSignatureFixture(17n, challenge)], [1n, k256SignDataFixture(17n, challenge)]] as const) {
    const grantee = new K256Grantee(17n, envelope);
    assert.deepEqual(grantee.sign(challenge), { arm: 'k256', pk: grantee.pk, envelope, sig });
  }
});
