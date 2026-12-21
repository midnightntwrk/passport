import { deriveShare, newPaperKey, newRecoverySecret, newSessionNonce } from '../wallet/recovery.js';

/** A fresh three-guardian session for the localnet recovery scenarios. */
export function recoverySession(address: Uint8Array) {
  const secret = newRecoverySecret(), sessionNonce = newSessionNonce();
  const shares = Array.from({ length: 3 }, (_, index) => ({ index: index + 1,
    sigma: deriveShare(sessionNonce, address, newPaperKey()) }));
  return { recoverySecret: secret.bytes, sessionNonce, n: 3, t: 1, shares };
}
