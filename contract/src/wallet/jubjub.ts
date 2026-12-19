import { jubjub } from '@noble/curves/misc.js';
import type { JubjubPoint } from './contract.js';

/** Check the exact affine coordinates before committing to a Jubjub key. */
export function checkedJubjubPoint(pk: JubjubPoint, label: string) {
  const x = pk?.x, y = pk?.y, p = jubjub.Point.Fp.ORDER;
  if (typeof x !== 'bigint' || typeof y !== 'bigint' || x < 0n || y < 0n || x >= p || y >= p) {
    throw new Error(`invalid ${label}: expected canonical Jubjub coordinates`);
  }
  try {
    const point = jubjub.Point.fromAffine({ x, y });
    point.assertValidity();
    // [8]P must be nonzero. Also exclude mixed torsion, which the runtime
    // cannot use as a prime-subgroup public key.
    if (!point.isSmallOrder() && point.isTorsionFree()) return point;
  } catch {
    // Do not include the supplied coordinates in a deployment error.
  }
  throw new Error(`invalid ${label}: expected a nonidentity Jubjub point in the prime-order subgroup`);
}
