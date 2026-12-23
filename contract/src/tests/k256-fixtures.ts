// Independent byte recipes for test fixtures. Unlike the generated helpers,
// these deliberately accept arbitrary coordinates so tests can plant opaque
// entries for legacy weak keys, then exercise rejection at authorisation.
// Valid-key controls in unit-offline check these recipes against the compiler.
// Also the wallet's k256 device refusal message and a device double that
// reports another envelope. Nothing here imports the wallet.

import { createHash } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';

const hash = (...parts: Uint8Array[]): Uint8Array => {
  const h = createHash('sha256');
  for (const part of parts) h.update(part);
  return new Uint8Array(h.digest());
};

const tag = (text: string, width = 32): Uint8Array => {
  const bytes = Buffer.from(text, 'ascii');
  if (bytes.length > width) throw new Error('fixture tag exceeds width');
  const out = new Uint8Array(width);
  out.set(bytes);
  return out;
};

const le = (value: bigint, width: number): Uint8Array => {
  if (value < 0n || value >= (1n << BigInt(8 * width))) throw new Error('fixture integer out of range');
  const out = new Uint8Array(width);
  for (let i = 0; i < width; i++, value >>= 8n) out[i] = Number(value & 255n);
  return out;
};

type Coordinates = { x: bigint; y: bigint };

export function k256DeviceEntryFixture(
  address: Uint8Array, pk: Coordinates, envelope: bigint, epoch: bigint, counter: bigint,
): Uint8Array {
  return hash(tag('midnight:account:device:k1:v2'), address, le(pk.x, 32), le(pk.y, 32),
    le(envelope, 1), le(epoch, 4), le(counter, 8));
}

export function k256GrantIdFixture(
  address: Uint8Array, pk: Coordinates, envelope: bigint, origin: Uint8Array, slot: bigint,
): Uint8Array {
  return hash(tag('midnight:account:grant:id:k1:v1'), address, le(pk.x, 32), le(pk.y, 32),
    le(envelope, 1), origin, le(slot, 1));
}

export function k256AddDeviceChallengeFixture(
  address: Uint8Array, pk: Coordinates, entry: Uint8Array, nonce: bigint,
): Uint8Array {
  return hash(hash(tag('midnight:account:auth:k1:v1:add_device', 64)), address,
    le(pk.x, 32), le(pk.y, 32), entry, le(nonce, 8));
}

const ecdsa = (secret: bigint, digest: Uint8Array) => {
  const signature = secp256k1.sign(digest, le(secret, 32).reverse(), { prehash: false });
  const { r, s } = secp256k1.Signature.fromBytes(signature);
  return { r, s };
};

/** What a dApp connector's `signData` returns for a payload of any length:
 *  the prefix carries the byte length in decimal. */
export function k256SignDataFixture(secret: bigint, payload: Uint8Array): { r: bigint; s: bigint } {
  const prefix = `midnight_signed_message:${payload.length}:`;
  return ecdsa(secret, hash(tag(prefix, prefix.length), payload));
}

/** Ordinary ECDSA-SHA256 over the message, the only form a device may use. */
export function k256PlainSignatureFixture(secret: bigint, message: Uint8Array): { r: bigint; s: bigint } {
  return ecdsa(secret, hash(message));
}

/** The wallet's refusal for a k256 device that reports any envelope but 0. */
export const k256DeviceEnvelopeError = { message: 'unsupported_scheme: K256 device requires envelope 0' };

/** `device` reporting `envelope`. Shadowing the property is all an untyped
 *  caller needs to get past the constructor. */
export function k256DeviceReportingEnvelope<Device extends object>(device: Device, envelope: bigint): Device {
  return Object.create(device, { envelope: { value: envelope } });
}
