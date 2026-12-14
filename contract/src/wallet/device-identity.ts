// The ID is stable across signatures and device policies. Never put a
// signing key or an assertion provider in the enrolment argument.
import { jubjub } from '@noble/curves/misc.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { pureCircuits } from './contract.js';
import type { JubjubDevice, K256Device } from './signer.js';
import type { P256Device } from './signer-p256.js';
import { validateP256Key } from './webauthn.js';

export type PublicDevice =
  | Pick<JubjubDevice, 'arm' | 'pk'>
  | Pick<K256Device, 'arm' | 'pk' | 'envelope'>
  | Pick<P256Device, 'arm' | 'pk' | 'policy'>;

export function validateCredential(device: PublicDevice): void {
  if (device.arm === 'p256') {
    validateP256Key(device.pk);
    if (device.policy.rp_id_hash.length !== 32 || device.policy.origin.length !== 21 ||
        Array.from(device.policy.origin).some(byte => byte < 33 || byte > 126 || byte === 34 || byte === 92)) {
      throw new Error('invalid WebAuthn device policy');
    }
    return;
  }
  if (device.arm === 'k256' && (device.pk.identity !== false || ![0n, 1n].includes(device.envelope))) {
    throw new Error('invalid K256 device key or envelope');
  }
  const { x, y } = device.pk;
  const Point = device.arm === 'jubjub' ? jubjub.Point : secp256k1.Point;
  const p = Point.CURVE().p;
  if (typeof x !== 'bigint' || typeof y !== 'bigint' || x < 0n || x >= p || y < 0n || y >= p) {
    throw new Error('noncanonical credential coordinates');
  }
  const key = Point.fromAffine({ x, y });
  key.assertValidity();
  if (key.is0() || !key.isTorsionFree()) throw new Error('credential outside prime-order subgroup');
}

export function deviceId(address: Uint8Array, device: PublicDevice): Uint8Array {
  const account = { bytes: address };
  switch (device.arm) {
    case 'jubjub': return pureCircuits.device_id_with_jubjub(account, device.pk);
    case 'k256': return pureCircuits.device_id_with_k256(account, device.pk);
    case 'p256': return pureCircuits.device_id_with_p256(account, device.pk);
  }
}
