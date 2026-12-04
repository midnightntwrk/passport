"""Pure Ed448, 32-byte message, empty context (RFC 8032 section 5.2)."""

from functools import reduce
import hashlib

from circuit import Foreign, WIDTH, integer, value

P = 2**448 - 2**224 - 1
L = 2**446 - 13818066809895115352007386748515426880336692474882178609894547503885
GX = 0x4F1970C66BED0DED221D15A622BF36DA9E146570470F1767EA6DE324A3D3A46412AE1AF72AB66511433B80E18B00938E2626A82BC70CC05E
GY = 0x693F46716EB6BC248876203756C9C7624BEA73736CA3984087789C1E05A0C2D73AD3FF1CE67C39C4FDBD132C4ED7C8AD9808795BF230FA14
DOM = b"SigEd448\0\0"


def shake(c, data, out_bytes=114, *, signed_bits=False):
    """FIPS 202 SHAKE256, returning Boolean bits in little-endian lane order.

    A signed internal bit is (-1)**bit. This makes XOR a product. The Boolean
    representation is retained for reproducibility of the Ed448 measurement.
    """
    rate = 136
    if out_bytes < 1:
        raise ValueError("positive SHAKE output length required")
    pad_len = rate - len(data) % rate
    padding = [0x9F] if pad_len == 1 else [0x1F, *([0] * (pad_len - 2)), 0x80]
    padded = [*data, *padding]
    extra_squeezes = (out_bytes - 1) // rate
    out = []
    if signed_bits:
        zero = 1
        encode = lambda b: c.choose(b, -1, 1)
        decode = lambda b: c.eq(b, -1)
        xor = c.mul
        invert = lambda b: c.mul(b, -1)

        def chi(x, y, z):
            # When y represents zero, x XOR ((NOT y) AND z) is x XOR z.
            return xor(x, c.choose(c.eq(y, 1), z, 1))
    else:
        zero = 0
        encode = decode = lambda b: b
        xor = c.xor
        invert = c.invert_bit

        def chi(x, y, z):
            return xor(x, c.mul(invert(y), z))

    state = [[zero] * 64 for _ in range(25)]
    for offset in range(0, len(padded) + extra_squeezes * rate, rate):
        bits = [b for byte in padded[offset : offset + rate] for b in c.bits(byte, 8)]
        for i, b in enumerate(bits):
            state[i // 64][i % 64] = xor(state[i // 64][i % 64], encode(b))
        lfsr = 1
        for _ in range(24):
            parity = [
                [
                    reduce(xor, (state[x + 5 * y][z] for y in range(5)))
                    for z in range(64)
                ]
                for x in range(5)
            ]
            delta = [
                [
                    xor(parity[(x - 1) % 5][z], parity[(x + 1) % 5][(z - 1) % 64])
                    for z in range(64)
                ]
                for x in range(5)
            ]
            mixed = [
                [xor(b, delta[i % 5][z]) for z, b in enumerate(lane)]
                for i, lane in enumerate(state)
            ]
            rotated = [None] * 25
            rotated[0] = mixed[0]
            x, y = 1, 0
            for t in range(24):
                lane = mixed[x + 5 * y]
                x, y = y, (2 * x + 3 * y) % 5
                rot = (t + 1) * (t + 2) // 2 % 64
                rotated[x + 5 * y] = lane[-rot:] + lane[:-rot]
            for y in range(5):
                for x in range(5):
                    a, b, d = (rotated[(x + j) % 5 + 5 * y] for j in range(3))
                    state[x + 5 * y] = [
                        chi(v, w, u) for v, w, u in zip(a, b, d)
                    ]
            for j in range(7):
                if lfsr & 1:
                    z = (1 << j) - 1
                    state[0][z] = invert(state[0][z])
                lfsr = ((lfsr << 1) ^ (0x71 if lfsr & 0x80 else 0)) & 255
        if offset + rate >= len(padded):
            out.extend(bit for lane in state[:rate // 8] for bit in lane)
    out = [decode(b) for b in out[:out_bytes * 8]]
    expected = hashlib.shake_256(bytes(map(value, data))).digest(out_bytes)
    assert sum(value(b) << i for i, b in enumerate(out)) == int.from_bytes(
        expected, "little"
    )
    return out


def word_bits(c, bits):
    return tuple(c.pack(bits[i : i + WIDTH]) for i in range(0, len(bits), WIDTH))


def decode(f, raw):
    c = f.c
    bits = [b for byte in raw for b in c.bits(byte, 8)]
    y = word_bits(c, bits[:448])
    c.require(c.pack(bits[448:455]), 0, "reserved encoding bits")
    sign = bits[455]
    f.canonical(y)
    yy = integer(y) ** 2 % P
    root = pow((1 - yy) * pow(1 + 39081 * yy, -1, P) % P, (P + 1) // 4, P)
    if (root & 1) != value(sign):
        root = (-root) % P
    x = f.hint(root)
    f.canonical(x)
    high = c.hint(root % (1 << WIDTH) >> 1, WIDTH - 1)
    c.require(x[0], c.add(c.mul(2, high), sign), "compressed x sign")
    t = f.product(x, y)
    f.zero((1, x, x), (1, y, y), (-1, (1,)), (39081, t, t))
    return x, y, t


def add(f, a, b):
    x, y, t = a
    u, v, w = b
    den = f.hint(-39081 * integer(t) * integer(w) % P)
    f.zero((1, den), (39081, t, w))
    d = integer(den)
    rx = f.hint(
        (integer(x) * integer(v) + integer(y) * integer(u)) * pow(1 + d, -1, P) % P
    )
    ry = f.hint(
        (integer(y) * integer(v) - integer(x) * integer(u)) * pow(1 - d, -1, P) % P
    )
    f.zero((1, rx), (1, rx, den), (-1, x, v), (-1, y, u))
    f.zero((1, ry), (-1, ry, den), (-1, y, v), (1, x, u))
    return rx, ry, f.product(rx, ry)


def input_words(vector):
    raw = bytes.fromhex(vector["x"] + vector["message"] + vector["signature"])
    assert len(raw) == 57 + 32 + 114
    return list(raw), 89


def verify(c):
    f, n = Foreign(c, P), Foreign(c, L)
    pk, msg, r, s = (c.inputs[:57], c.inputs[57:89], c.inputs[89:146], c.inputs[146:])
    a, target = decode(f, pk), decode(f, r)
    sbits = [b for byte in s for b in c.bits(byte, 8)]
    c.require(c.pack(sbits[446:]), 0, "high signature bits")
    n.canonical(word_bits(c, sbits[:446]))
    wide = word_bits(c, shake(c, [*DOM, *r, *pk, *msg]))
    h = n.hint(integer(wide) % L)
    n.canonical(h)
    n.zero((1, wide), (-1, h))
    # After clearing the cofactor the challenge may be reduced modulo L.
    a4 = add(f, a, a)
    a4 = add(f, a4, a4)
    f.canonical(a4[0])
    c.require(f.equal(a4[0], f.fixed(0)), 0, "small-order public key")
    ax, ay, at = a
    nx, nt = f.hint(-integer(ax) % P), f.hint(-integer(at) % P)
    f.zero((1, nx), (1, ax))
    f.zero((1, nt), (1, at))
    neg = nx, ay, nt
    identity = f.fixed(0), f.fixed(1), f.fixed(0)
    base = f.fixed(GX), f.fixed(GY), f.fixed(GX * GY % P)
    both = add(f, base, neg)

    def select(bit, p, q):
        return tuple(f.select(bit, u, v) for u, v in zip(p, q))

    acc = identity
    for sb, hb in reversed(list(zip(sbits[:446], n.bits(h, 446)))):
        q = select(hb, select(sb, both, neg), select(sb, base, identity))
        acc = add(f, add(f, acc, acc), q)
    for _ in range(2):
        acc, target = add(f, acc, acc), add(f, target, target)
    for actual, expected in zip(acc[:2], target[:2]):
        f.zero((1, actual), (-1, expected))
