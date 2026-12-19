import { jubjub } from '@noble/curves/misc.js';
import type { JubjubPoint } from './contract.js';

/** Check the exact affine coordinates before committing to a Jubjub key. */
export function checkedJubjubPoint(pk: JubjubPoint, label: string) {
  try {
    const point = jubjub.Point.fromAffine(pk);
    point.assertValidity();
    // [8]P must be nonzero. Also exclude mixed torsion, which the runtime
    // cannot use as a prime-subgroup public key.
    if (!point.isSmallOrder() && point.isTorsionFree()) return point;
  } catch {
    // Do not include the supplied coordinates in a deployment error.
  }
  throw new Error(`invalid ${label}: expected a nonidentity Jubjub point in the prime-order subgroup`);
}
