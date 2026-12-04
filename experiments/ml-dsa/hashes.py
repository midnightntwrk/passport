"""FIPS 204 challenge hashing and sampling, using the shared SHAKE256 circuit."""

from circuit import value
from ed448 import shake


def packed_bytes(c, bits):
    return [c.pack(bits[i:i + 8]) for i in range(0, len(bits), 8)]


def signed_shake(c, data, length):
    return shake(c, data, length, signed_bits=True)


def require_challenge(c, tr, message, w1_encoded, ctilde, shake256=signed_shake):
    """FIPS 204 algorithms 3 and 8, pure ML-DSA with an empty context."""
    if len(tr) != 64 or (len(w1_encoded), len(ctilde)) not in ((768, 48), (1024, 64)):
        raise ValueError("unexpected ML-DSA-65/87 input lengths")
    mu = packed_bytes(c, shake256(c, [*tr, 0, 0, *message], 64))
    expected = packed_bytes(c, shake256(c, [*mu, *w1_encoded], len(ctilde)))
    for computed, supplied in zip(expected, ctilde):
        c.require(computed, supplied, "ML-DSA commitment hash")


def sample_in_ball(c, ctilde, tau=49):
    """Algorithm 29 with the 221-byte XOF limit permitted in Appendix C."""
    if (len(ctilde), tau) not in ((48, 49), (64, 60)):
        raise ValueError("unexpected ML-DSA-65/87 challenge parameters")
    xof = shake(c, ctilde, 221, signed_bits=True)
    signs = xof[:tau]
    candidates = packed_bytes(c, xof[64:])

    # 'used' counts accepted candidates. Each slot keeps the last candidate
    # read while that slot was active, i.e. the first one <= its threshold.
    used = 0
    slots = [0] * tau
    for candidate in candidates:
        for slot in range(tau):
            slots[slot] = c.choose(c.eq(used, slot), candidate, slots[slot])
        finished = c.eq(used, tau)
        threshold = c.add(256 - tau, c.add(used, c.mul(-1, finished)))
        difference = c.add(256, c.add(threshold, c.mul(-1, candidate)))
        carry = c.hint(value(difference) >> 8, 1)
        low = c.hint(value(difference) & 255, 8)
        c.require(difference, c.add(low, c.mul(256, carry)), "sample threshold")
        used = c.add(used, c.mul(c.invert_bit(finished), carry))
    c.require(used, tau, "SampleInBall exhausted its 221-byte XOF budget")

    # Fisher-Yates insertion. Copy the old coefficient at j to i, and place
    # the new sign at j. If j == i the new sign belongs at i itself.
    coefficients = [0] * 256
    for i, (candidate, sign_bit) in enumerate(zip(slots, signs), 256 - tau):
        sign = c.choose(sign_bit, -1, 1)
        matches = [c.eq(candidate, j) for j in range(i)]
        displaced = c.total(c.mul(match, x) for match, x in zip(matches, coefficients))
        coefficients[:i] = [
            c.choose(match, sign, x) for match, x in zip(matches, coefficients)
        ]
        coefficients[i] = c.choose(c.eq(candidate, i), sign, displaced)
    return coefficients
