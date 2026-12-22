import {
  transientHash,
  degradeToTransient,
  upgradeFromTransient,
  convertBytesToUint,
  CompactTypeVector,
  CompactTypeField,
} from '@midnight-ntwrk/compact-runtime';
import type { PlainCoin } from '../wallet/inbox.js';

// The grantee signs the encrypted change entry before calling sendShielded.
// Predict both output nonces with the kernel's two nonce-evolution tags,
// then compare the decrypted entry with the actual change returned.

const FIELD_MAX =
  52435875175126190479447740508185965837690552500527637822603658699938581184512n;
const NONCE_EVOLVE_SENT = 'midnight:kernel:nonce_evolve';
const NONCE_EVOLVE_CHANGE = 'midnight:kernel:nonce_evolve/2';
const VECTOR2_FIELD = new CompactTypeVector(2, CompactTypeField);

function evolveNonce(tag: string, nonce: Uint8Array): Uint8Array {
  const tagBytes = new TextEncoder().encode(tag);
  return upgradeFromTransient(
    transientHash(VECTOR2_FIELD, [
      convertBytesToUint(FIELD_MAX, tagBytes.length, tagBytes, 'Field', '<standard library>'),
      degradeToTransient(nonce),
    ]),
  );
}

export const predictChangeCoin = (coin: PlainCoin, amount: bigint): PlainCoin => ({
  nonce: evolveNonce(NONCE_EVOLVE_CHANGE, coin.nonce),
  color: coin.color,
  value: coin.value - amount,
});

export const predictSentCoin = (coin: PlainCoin, amount: bigint): PlainCoin => ({
  nonce: evolveNonce(NONCE_EVOLVE_SENT, coin.nonce),
  color: coin.color,
  value: amount,
});
