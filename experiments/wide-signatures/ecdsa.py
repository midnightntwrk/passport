"""Affine Shamir double-and-add with explicit infinity and equal-x cases."""

from circuit import Foreign, WIDTH, integer, value


class Weierstrass:
    def __init__(self, f, gx, gy):
        self.f, self.c = f, f.c
        self.base = (f.fixed(gx), f.fixed(gy), 0)
        self.infinity = (*self.base[:2], 1)

    def select(self, bit, a, b):
        return (
            self.f.select(bit, a[0], b[0]),
            self.f.select(bit, a[1], b[1]),
            self.c.choose(bit, a[2], b[2]),
        )

    def step(self, a, b=None):
        f, c, p = self.f, self.c, self.f.p
        doubling = b is None
        ax, ay, ai = a
        bx, by, bi = a if doubling else b
        same_x = 1 if doubling else f.equal(ax, bx)
        x, y, xx, yy = map(integer, (ax, ay, bx, by))
        # All finite points have nonzero y (odd prime group order). Infinity
        # stores generator coordinates so the dummy slope is also well defined.
        num, den = (3 * x * x - 3, 2 * y) if value(same_x) else (yy - y, xx - x)
        slope = num * pow(den, -1, p) % p
        rx = (slope * slope - x - xx) % p
        ry = (slope * (x - rx) - y) % p
        m, u, v = map(f.hint, (slope, rx, ry))
        f.canonical(u)
        f.canonical(v)
        if doubling:
            f.zero((2, m, ay), (-3, ax, ax), (3, (1,)))
        else:
            # The chord equation becomes 0=0 at equal x. Enforce the
            # tangent equation there, substituting x=1,y=0 elsewhere.
            by_chord = f.select(same_x, ay, by)
            f.zero((1, m, bx), (-1, m, ax), (-1, by_chord), (1, ay))
            tx = f.select(same_x, ax, f.fixed(1))
            ty = f.select(same_x, ay, f.fixed(0))
            f.zero((2, m, ty), (-3, tx, tx), (3, (1,)))
        f.zero((1, m, m), (-1, ax), (-1, bx), (-1, u))
        f.zero((1, m, ax), (-1, m, u), (-1, ay), (-1, v))
        out = (u, v, 0)
        if doubling:
            return self.select(ai, self.infinity, out)
        opposite = c.mul(same_x, c.invert_bit(f.equal(ay, by)))
        out = self.select(opposite, self.infinity, out)
        return self.select(ai, b, self.select(bi, a, out))


def input_words(name, vector, params):
    f = Foreign(None, params["p"])
    sig = bytes.fromhex(vector["signature"])
    size = (params["order"].bit_length() + 7) // 8
    assert len(sig) == 2 * size
    values = [int(vector[key], 16) for key in ("x", "y", "digest")]
    values.extend(int.from_bytes(s, "big") for s in (sig[:size], sig[size:]))
    return [v for n in values for v in f.fixed(n)], 3 * f.size


def verify(c, curve, params):
    f, n = Foreign(c, params["p"]), Foreign(c, params["order"])
    x, y, z, r, s = [
        tuple(c.inputs[i : i + f.size]) for i in range(0, len(c.inputs), f.size)
    ]
    for word in (x, y, z, r, s):
        width = (384 if curve == "P384" else 512) if word is z else f.p.bit_length()
        for i, limb in enumerate(word):
            c.bounded(limb, min(WIDTH, width - i * WIDTH))
    for word in (r, s):
        n.canonical(word)
        c.require(n.equal(word, n.fixed(0)), 0, "zero signature scalar")
    f.canonical(x)
    f.canonical(y)
    x2 = f.product(x, x)
    f.zero((1, y, y), (-1, x2, x), (3, x), (-1, f.fixed(params["b"])))
    inv = pow(integer(s), -1, n.p)
    u = n.hint(integer(z) * inv % n.p)
    v = n.hint(integer(r) * inv % n.p)
    n.zero((1, u, s), (-1, z))
    n.zero((1, v, s), (-1, r))
    group = Weierstrass(f, params["gx"], params["gy"])
    pub = (x, y, 0)
    both = group.step(group.base, pub)
    acc = group.infinity
    for ub, vb in reversed(
        list(zip(n.bits(u, n.p.bit_length()), n.bits(v, n.p.bit_length())))
    ):
        left = group.select(ub, group.base, group.infinity)
        right = group.select(ub, both, pub)
        acc = group.step(group.step(acc), group.select(vb, right, left))
    c.require(acc[2], 0, "ECDSA result is infinity")
    n.zero((1, acc[0]), (-1, r))
