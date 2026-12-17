"""Experimental raw FN-DSA verifier for the pinned js-fn-dsa format."""

from pathlib import Path

from circuit import FR, value
from common import pack, unpack
from measure import measure_entry
from optimized_ranges import ByteRangeCircuit
from optimized_shake import shake256
from polynomials import less, subtract

Q = 12289
# signature length, squared norm bound, 136-byte SHAKE output blocks
PARAMS = {512: (666, 34034726, 11), 1024: (1280, 70265242, 20)}


def compact(c, items, keep, count):
    """Stable compaction by the binary digits of each item's preceding gap."""
    gaps = []
    skipped = 0
    for bit in keep:
        gaps.append(c.mul(bit, skipped))
        skipped = c.add(skipped, c.invert_bit(bit))
    width = len(keep).bit_length()
    c.require(less(c, skipped, len(items) - count + 1, width + 1), 1, "too few items")
    # At stride s, live element j is at j + floor(gap_j/s)*s. Gaps are
    # nondecreasing, so moving the odd quotients left by s cannot collide.
    for stage in range(width):
        step = 1 << stage
        move, half = [], []
        for g in gaps:
            bit = c.hint(value(g) & 1, 1)
            high = c.hint(value(g) >> 1, max(1, width - stage - 1))
            c.require(g, c.add(c.mul(2, high), bit))
            move.append(bit)
            half.append(high)
        gaps = [c.choose(bit, 0, hi) for bit, hi in zip(move, half)]
        for i in range(len(items) - step):
            j = i + step
            items[i] = c.choose(move[j], items[j], items[i])
            gaps[i] = c.choose(move[j], half[j], gaps[i])
    return items[:count]


def power(c, bits):
    out = 1
    for i, bit in enumerate(bits):
        out = c.mul(out, c.choose(bit, 1 << (1 << i), 1))
    return out


def decode_s2(c, body, n):
    """Re-encode constrained coefficients, matching every bit including padding."""
    # The host parser supplies hints only. The circuit below independently
    # enforces the encoding, capacity, absence of negative zero, and padding.
    stream = iter("".join(f"{value(b):08b}" for b in body))
    coefficients, chunks, complete = [], [], []
    acc = used = length = 0
    for _ in range(n):
        sign = c.hint(int(next(stream, "0")), 1)
        low = c.hint(int("".join(next(stream, "0") for _ in range(7)), 2), 7)
        hi = 0
        while hi < 15 and next(stream, "1") == "0":
            hi += 1
        high_bits = [c.hint((hi >> j) & 1, 1) for j in range(4)]
        high = c.pack(high_bits)
        magnitude = c.add(low, c.mul(128, high))
        c.require(c.mul(sign, c.eq(magnitude, 0)), 0, "negative zero")
        coefficients.append(c.choose(sign, c.mul(-1, magnitude), magnitude))

        # sign || low[7] || 0^high || 1, at most 24 bits. With a 223-bit
        # partial chunk the entire concatenation still fits below the modulus.
        prefix = c.add(c.mul(256, acc), c.add(c.mul(128, sign), low))
        acc = c.add(1, c.mul(prefix, c.mul(2, power(c, high_bits))))
        size = c.add(9, high)
        length = c.add(length, size)
        used = c.add(used, size)
        full = less(c, 223, used, 8)
        tail = c.choose(full, c.add(used, -224), 0)
        factor = power(c, c.bits(tail, 5))
        chunk, rest = divmod(value(acc), value(factor))
        block = c.hint(chunk, 224)
        remainder = c.hint(rest, 23)
        c.require(less(c, remainder, factor, 24), 1)
        c.require(acc, c.add(c.mul(block, factor), remainder))
        chunks.append(block)
        complete.append(full)
        acc = c.choose(full, remainder, block)
        used = c.choose(full, tail, used)
    c.require(less(c, length, len(body)*8 + 1, 16), 1, "compressed length")
    parts = (len(body) + 27) // 28
    padding = c.bits(subtract(c, 224, used), 8)
    chunks += [c.mul(acc, power(c, padding))] + [0] * (parts - 1)
    complete += [1] * parts
    padded = body + [0] * (28 * parts - len(body))
    for j, block in enumerate(compact(c, chunks, complete, parts)):
        expected = c.total(c.mul(b, 1 << (8*i)) for i, b in
                           enumerate(reversed(padded[28*j:28*j+28])))
        c.require(block, expected, "noncanonical signature")
    return coefficients


def hash_to_point(c, key, nonce, message, n, blocks):
    pk = shake256(c, key, 64)
    digest = [c.pack(pk[i:i+8]) for i in range(0, 512, 8)]
    stream = shake256(c, [*nonce, *digest, 0, 0, *message], 136 * blocks)
    words = [c.pack(stream[i+8:i+16] + stream[i:i+8]) for i in range(0, len(stream), 16)]
    accept = [less(c, x, 5*Q, 16) for x in words]
    # Reduction modulo q can wait until the s1 relation.
    return compact(c, words, accept, n)


def transform(c, data, root):
    """Radix-2 Fourier transform over the native scalar field."""
    n = len(data)
    if n == 1:
        return data
    even = transform(c, data[::2], root * root % FR)
    odd = transform(c, data[1::2], root * root % FR)
    low, high = [], []
    factor = 1
    for a, b in zip(even, odd):
        t = c.mul(factor, b)
        low.append(c.add(a, t))
        high.append(subtract(c, a, t))
        factor = factor * root % FR
    return low + high


def negacyclic(c, a, b):
    """Multiply modulo X^n+1 with a 2n-th root of unity (twisted FFT)."""
    n = len(a)
    root = pow(7, (FR-1)//(2*n), FR)
    assert pow(root, n, FR) == FR-1
    twists = [pow(root, i, FR) for i in range(n)]

    def forward(xs):
        return transform(c, [c.mul(t, x) for t, x in zip(twists, xs)], root**2 % FR)

    product = [c.mul(x, y) for x, y in zip(forward(a), forward(b))]
    inverse = transform(c, product, pow(root, -2, FR))
    return [c.mul(pow(t*n, -1, FR), x) for t, x in zip(twists, inverse)]


def verify(c, n):
    sig_bytes, bound, blocks = PARAMS[n]
    logn = n.bit_length() - 1
    pk_bytes = 1 + 14*n//8
    split = (pk_bytes + 30)//31
    pk = unpack(c, c.inputs[:split], pk_bytes)
    message = unpack(c, c.inputs[split:split+2], 32)
    sig = unpack(c, c.inputs[split+2:], sig_bytes)
    c.require(pk[0], logn, "public key header")
    c.require(sig[0], 0x30 + logn, "signature header")
    bits = [bit for b in pk[1:] for bit in reversed(c.bits(b, 8))]
    h = [c.pack(list(reversed(bits[i:i+14]))) for i in range(0, len(bits), 14)]
    for x in h:
        c.require(less(c, x, Q, 14), 1, "noncanonical public key")
    s2 = decode_s2(c, sig[41:], n)
    target = hash_to_point(c, pk, sig[1:41], message, n, blocks)
    product = negacyclic(c, h, s2)
    norm = c.total(c.mul(x, x) for x in s2)
    for t, x in zip(target, product):
        # |h*s2| <= 1024 * 12288 * 2047. Both sides of the
        # congruence, including a dishonest bounded quotient, are < 2^37.
        diff = subtract(c, t, x)
        actual = (value(diff) + FR//2) % FR - FR//2
        q, r = divmod(actual + Q//2, Q)
        quot = c.add(c.hint(q + (1 << 22), 23), -(1 << 22))
        residue = c.hint(r, 14)
        c.require(less(c, residue, Q, 14), 1)
        s1 = c.add(residue, -(Q//2))
        c.require(diff, c.add(c.mul(Q, quot), s1), "s1 congruence")
        norm = c.add(norm, c.mul(s1, s1))
    c.require(less(c, norm, bound+1, 36), 1, "squared norm")


def measure(work, tools, vector):
    n = int(vector["algorithm"].split("-")[-1])
    key, msg, sig = (bytes.fromhex(vector[k]) for k in ("public_key", "message", "signature"))
    if (len(key), len(msg), len(sig)) != (1 + 14*n//8, 32, PARAMS[n][0]):
        raise ValueError("invalid FN-DSA fixture length")
    words = pack(key) + pack(msg) + pack(sig)
    public = len(pack(key)) + 2
    cases = []
    for label, index in (("different challenge", public-2), ("changed nonce", public),
                         ("changed signature body", public+2), ("malformed header", public)):
        changed = words.copy()
        changed[index] ^= 256 if label == "changed nonce" else 1
        cases.append((label, changed, False))
    checker = None
    if n == 1024:
        checker = Path(__file__).parent / "native-check/target/release/pq-native-check"
        if not checker.is_file():
            raise RuntimeError("Build native-check with cargo build --release --locked first")
    result = measure_entry(work, tools, words, public, lambda c: verify(c, n), cases,
                           credential_width=public-2, circuit_factory=ByteRangeCircuit,
                           native_checker=checker)
    if checker:
        checks = result["contract_checks"]
        checks["installed_wasm"] = checks.pop("evaluator")
        checks["evaluator"] = "native midnight-zkir 3.2.0"
    return dict(profile="enrolled raw key", signature_bytes=len(sig), public_key_bytes=len(key),
                hash_to_point_words=68*PARAMS[n][2], **result)
