"""FIPS 204 signature decoding, key expansion, and commitment recovery."""

import hashlib
from dataclasses import dataclass

from circuit import Circuit, operand, value


Q = 8380417
N = 256
GAMMA1 = 1 << 19
GAMMA2 = (Q - 1) // 32
ALPHA = 2 * GAMMA2


@dataclass(frozen=True)
class Parameters:
    suite: int
    k: int
    l: int
    beta: int
    omega: int
    challenge_bytes: int
    tau: int

    @property
    def public_key_bytes(self):
        return 32 + 320 * self.k

    @property
    def signature_bytes(self):
        return self.challenge_bytes + 640 * self.l + self.omega + self.k

    @property
    def expanded_coefficients(self):
        return self.k * (self.l + 1) * N


PARAMETERS = {
    p.suite: p
    for p in (
        Parameters(suite=65, k=6, l=5, beta=196, omega=55, challenge_bytes=48, tau=49),
        Parameters(suite=87, k=8, l=7, beta=120, omega=75, challenge_bytes=64, tau=60),
    )
}


def centered(x):
    return (x + Q // 2) % Q - Q // 2


ZETAS = [centered(pow(1753, int(f"{i:08b}"[::-1], 2), Q)) for i in range(N)]


def subtract(c, a, b):
    return c.add(a, c.mul(-1, b))


def less(c, a, b, bits):
    if isinstance(a, int) and isinstance(b, int):
        return int(a < b)
    return c.output(
        "less_than", int(value(a) < value(b)), a=operand(a), b=operand(b), bits=bits
    )


def reduce_mod_q(c, x, input_bits):
    """Bind a canonical residue and a bounded signed quotient to x."""
    if isinstance(x, int):
        return x % Q
    # abs(x) < 2**input_bits, Q > 2**22. Thus |floor(x/Q)| <= bias.
    bias = 1 << (input_bits - 22)
    quotient, remainder = divmod(value(x), Q)
    q = c.add(c.hint(quotient + bias, input_bits - 20), -bias)
    r = c.hint(remainder, 23)
    c.bounded(c.add(r, (1 << 23) - Q), 23)
    c.require(c.add(c.mul(q, Q), r), x, "reduction modulo 8380417")
    return r


def transform(c, coefficients, inverse=False, defer_reductions=False):
    """FIPS 204 Algorithms 41–42, with optional delayed modular reduction."""
    a = list(coefficients)
    zeta_index = 256 if inverse else 0
    # Forward inputs are signed z/c or the public 2**13 * t1 (< 2**23).
    # Inverse inputs are canonical residues. Every butterfly grows the
    # absolute bound by at most 23 bits, since 2 * abs(zeta) < 2**23.
    bits = 23
    for layer in range(8):
        length = 1 << (layer if inverse else 7 - layer)
        for start in range(0, N, 2 * length):
            zeta_index += -1 if inverse else 1
            zeta = -ZETAS[zeta_index] if inverse else ZETAS[zeta_index]
            for j in range(start, start + length):
                x, y = a[j], a[j + length]
                if inverse:
                    a[j] = c.add(x, y)
                    a[j + length] = c.mul(zeta, subtract(c, x, y))
                else:
                    term = c.mul(zeta, y)
                    a[j] = c.add(x, term)
                    a[j + length] = subtract(c, x, term)
        bits += 23
        if layer in (3, 7) and (not defer_reductions or (inverse and layer == 7)):
            if inverse and layer == 7:
                scale = centered(pow(N, -1, Q))
                a = [c.mul(scale, x) for x in a]
                bits += abs(scale).bit_length()
            a = [reduce_mod_q(c, x, bits) for x in a]
            bits = 23
    return a


def expand_matrix_polynomial(rho, row, column):
    """FIPS 204 RejNTTPoly for an enrollment key."""
    xof = hashlib.shake_128(rho + bytes((column, row)))
    out = []
    pos = 0
    while len(out) < N:
        data = xof.digest(pos + 3 * N)
        while pos < len(data) and len(out) < N:
            n = int.from_bytes(data[pos : pos + 3], "little") & 0x7FFFFF
            pos += 3
            if n < Q:
                out.append(n)
    return out


def decode_z(c, encoded, beta):
    """Unpack each pair of 20-bit values from five little-endian bytes."""
    values = []
    for offset in range(0, len(encoded), 5):
        a, b, middle, d, e = encoded[offset : offset + 5]
        low = c.hint(value(middle) & 15, 4)
        high = c.hint(value(middle) >> 4, 4)
        c.require(middle, c.add(low, c.mul(high, 16)), "packed z nibbles")
        first = c.total([a, c.mul(b, 256), c.mul(low, 1 << 16)])
        second = c.total([high, c.mul(d, 16), c.mul(e, 1 << 12)])
        for packed in (first, second):
            # beta < gamma1 - z < 2*gamma1 - beta.
            c.bounded(c.add(packed, -(beta + 1)), 20)
            c.bounded(c.add(packed, beta), 20)
            values.append(subtract(c, GAMMA1, packed))
    return [values[i : i + N] for i in range(0, len(values), N)]


def decode_hints(c, encoded, p):
    """Bind dense hint bits to the canonical FIPS 204 sparse encoding.

    For a row, summing 2**index over its strictly increasing indices gives
    exactly its dense bit mask. Split the mask in two so each sum represents
    an integer in the circuit field.
    """
    positions = encoded[: p.omega]
    ends = encoded[p.omega :]
    previous = 0
    for end in ends:
        c.bounded(subtract(c, end, previous), 7)
        previous = end
    c.bounded(subtract(c, p.omega, ends[-1]), 7)
    masks = [[[], []] for _ in ends]
    sorted_pairs = [1] + [
        less(c, a, b, 8) for a, b in zip(positions, positions[1:])
    ]
    for j, index in enumerate(positions):
        bits = c.bits(index, 8)
        power = 1
        for i, bit in enumerate(bits[:7]):
            power = c.mul(power, c.choose(bit, 1 << (1 << i), 1))
        halves = [c.choose(bits[7], 0, power), c.choose(bits[7], power, 0)]
        before_start = 0
        start = 0
        for row, end in enumerate(ends):
            before_end = less(c, j, end, 8)
            active = subtract(c, before_end, before_start)
            interior = c.mul(active, c.invert_bit(c.eq(j, start)))
            c.require(
                c.mul(interior, c.invert_bit(sorted_pairs[j])),
                0,
                "strictly increasing ML-DSA hint indices",
            )
            for half in range(2):
                masks[row][half].append(c.mul(active, halves[half]))
            before_start, start = before_end, end
        c.require(c.mul(c.invert_bit(before_end), index), 0, "ML-DSA hint padding")

    return [
        c.bits(c.total(low), 128) + c.bits(c.total(high), 128)
        for low, high in masks
    ]


def use_hint(c, h, r):
    """Recover one FIPS 204 high-bit nibble, including wraparound at q-1."""
    rounded, remainder = divmod(value(r) + GAMMA2 - 1, ALPHA)
    high = c.hint(rounded, 5)
    rest = c.hint(remainder, 19)
    c.require(
        c.add(c.mul(high, ALPHA), rest), c.add(r, GAMMA2 - 1), "ML-DSA decomposition"
    )
    c.bounded(c.add(rest, (1 << 19) - ALPHA), 19)
    wrapped = c.eq(high, 16)
    high = c.choose(wrapped, 0, high)
    # The exceptional high=16 case subtracts one from the signed low part.
    positive = less(c, c.add(GAMMA2 - 1, wrapped), rest, 19)
    adjusted = c.add(high, c.choose(positive, 1, -1))
    adjusted = c.choose(c.eq(adjusted, -1), 15, adjusted)
    adjusted = c.choose(c.eq(adjusted, 16), 0, adjusted)
    return c.choose(h, adjusted, high)


def expanded_key(p, public_key):
    """Return each row of ExpandA followed by that row's NTT(2**d * t1)."""
    if len(public_key) != p.public_key_bytes:
        raise ValueError(f"Unexpected raw ML-DSA-{p.suite} public key length")
    arithmetic = Circuit(None, {"inputs": [], "instructions": []}, [])
    coefficients = []
    for row in range(p.k):
        for column in range(p.l):
            coefficients.extend(expand_matrix_polynomial(public_key[:32], row, column))
        public_t1 = public_key[32 + 320 * row : 32 + 320 * (row + 1)]
        packed = int.from_bytes(public_t1, "little")
        t1 = [((packed >> (10 * j)) & 1023) << 13 for j in range(N)]
        coefficients.extend(transform(arithmetic, t1))
    return coefficients


def recover_commitment(c, p, expanded, signature, challenge, defer_reductions=False):
    """Return w1Encode(UseHint(h, Az - c*2**d*t1)) for ML-DSA-65/87.

    expanded contains the ordered coefficients for this suite, supplied as
    circuit constants or bound to an authenticated enrollment together with tr.
    signature holds raw signature bytes. SampleInBall constrains challenge's 256
    signed coefficients. The caller binds c-tilde to the hash of mu and w1.
    """
    end_z = p.challenge_bytes + 640 * p.l
    if len(signature) != p.signature_bytes or len(challenge) != N:
        raise ValueError("ML-DSA input length")
    if len(expanded) != p.expanded_coefficients:
        raise ValueError("ML-DSA expanded public key length")
    for coefficient in expanded:
        c.bounded(coefficient, 23)
        c.bounded(c.add(coefficient, (1 << 23) - Q), 23)
    for byte in signature[p.challenge_bytes :]:
        c.bounded(byte, 8)
    z = decode_z(c, signature[p.challenge_bytes : end_z], p.beta)
    h = decode_hints(c, signature[end_z :], p)
    zhat = [transform(c, poly, defer_reductions=defer_reductions) for poly in z]
    chat = transform(c, challenge, defer_reductions=defer_reductions)
    encoded = []
    for row in range(p.k):
        first = row * (p.l + 1) * N
        polys = [expanded[i : i + N] for i in range(first, first + (p.l + 1) * N, N)]
        matrix_row, that = polys[:-1], polys[-1]
        what = []
        for j in range(N):
            az = c.total(c.mul(a[j], z[j]) for a, z in zip(matrix_row, zhat))
            difference = subtract(c, az, c.mul(chat[j], that[j]))
            # Eight layers grow each forward transform from <2^23 to <2^207.
            # At most eight products by 23-bit coefficients sum to <2^233.
            # The bounded quotient times Q still fits well inside the native
            # 255-bit field. After reduction the inverse starts at 23 bits.
            what.append(reduce_mod_q(c, difference, 233 if defer_reductions else 49))
        w = transform(c, what, inverse=True, defer_reductions=defer_reductions)
        nibbles = [use_hint(c, hint, r) for hint, r in zip(h[row], w)]
        encoded.extend(
            c.add(nibbles[j], c.mul(16, nibbles[j + 1])) for j in range(0, N, 2)
        )
    return encoded
