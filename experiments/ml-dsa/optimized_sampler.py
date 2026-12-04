"""FIPS 204 SampleInBall using packed base-four coefficients."""

from circuit import value
from polynomials import less, subtract


def accepted_indices(c, candidates, tau):
    # Keep the first tau accepted bytes, in order. Thirty bytes fit uniquely
    # in the native field. Binding these two words also binds all index hints.
    used, first, second = 0, 0, 0
    indices = []
    for byte in candidates:
        done = c.eq(used, tau)
        limit = c.add(256 - tau, subtract(c, used, done))
        keep = c.mul(c.invert_bit(done), c.invert_bit(less(c, limit, byte, 8)))
        in_second = less(c, 29, used, 8)
        first = c.choose(
            c.mul(keep, c.invert_bit(in_second)), c.add(c.mul(256, first), byte), first
        )
        second = c.choose(
            c.mul(keep, in_second), c.add(c.mul(256, second), byte), second
        )
        used = c.add(used, keep)
        if value(keep):
            indices.append(value(byte))
    c.require(used, tau, "SampleInBall exhausted its 221-byte XOF budget")
    slots = [c.hint(index, 8) for index in indices]
    for group, encoded in ((slots[:30], first), (slots[30:], second)):
        word = 0
        for index in group:
            word = c.add(c.mul(word, 256), index)
        c.require(word, encoded, "accepted challenge indices")
    return slots


def unpack_challenge(c, xof, tau):
    """Expand the exact challenge polynomial from 221 bytes of SHAKE output bits."""
    if tau not in (49, 60) or len(xof) != 221 * 8:
        raise ValueError("unexpected ML-DSA sampler parameters")
    candidates = [c.pack(xof[i : i + 8]) for i in range(64, len(xof), 8)]
    slots = accepted_indices(c, candidates, tau)
    # A base-four digit encodes zero, +1 or -1 as 0, 1 or 2. Eight words
    # of 32 digits cover the polynomial; each word is at most 64 bits.
    words = [0] * 8
    for i, (slot, sign) in enumerate(zip(slots, xof), 256 - tau):
        bits = c.bits(slot, 8)
        power = 1
        for j, bit in enumerate(bits[:5]):
            power = c.mul(power, c.choose(bit, 4 ** (1 << j), 1))
        group = c.pack(bits[5:])
        matches = [c.eq(group, j) for j in range(8)]
        word = c.total(c.mul(match, w) for match, w in zip(matches, words))

        high, low = divmod(value(word), value(power))
        old = c.hint(high & 3, 2)
        upper = c.hint(high >> 2, 64)
        lower = c.hint(low, 64)
        c.require(less(c, lower, power, 64), 1, "challenge digit remainder")
        # The right side is below 2**130 even for dishonest bounded advice.
        high = c.add(old, c.mul(4, upper))
        c.require(word, c.add(lower, c.mul(power, high)), "challenge digit")

        change = c.mul(power, subtract(c, c.add(1, sign), old))
        words = [c.add(w, c.mul(match, change)) for match, w in zip(matches, words)]
        # Future positions start at zero because every previous index was <=
        # its round number. For slot == i the displaced digit is already zero.
        words[i // 32] = c.add(words[i // 32], c.mul(old, 4 ** (i % 32)))
    coefficients = []
    for word in words:
        bits = c.bits(word, 64)
        coefficients.extend(
            subtract(c, lo, hi) for lo, hi in zip(bits[::2], bits[1::2])
        )
    return coefficients
