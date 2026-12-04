"""Small ZKIR v3 emitter. Constant folding depends only on the circuit, never on a witness."""

import json
from functools import reduce
from typing import NamedTuple

NATIVE = "Scalar<BLS12-381>"
FR = 52435875175126190479447740508185965837690552500527637822603658699938581184513
WIDTH = 112
BASE = 1 << WIDTH


class Wire(NamedTuple):
    name: str
    value: int


def value(x):
    return x.value if isinstance(x, Wire) else x


def operand(x):
    if isinstance(x, Wire):
        return x.name
    n = abs(x)
    return (
        ("-" if x < 0 else "")
        + "0x"
        + n.to_bytes(max(1, (n.bit_length() + 7) // 8), "little").hex()
    )


class Unsatisfied(ValueError):
    pass


class Circuit:
    def __init__(self, stream, shell, inputs):
        self.stream = stream
        self.count = 0
        self.witness = []
        self.next_id = 0
        shell = shell.copy()
        self.transcript = shell.pop("instructions")
        self.inputs = [Wire(i["name"], v) for i, v in zip(shell["inputs"], inputs)]
        assert len(inputs) == len(shell["inputs"])
        if stream:
            stream.write(json.dumps(shell)[:-1] + ',"instructions":[\n')

    def emit(self, op, **args):
        if self.stream:
            if self.count:
                self.stream.write(",\n")
            self.stream.write(json.dumps(dict(op=op, **args), separators=(",", ":")))
        self.count += 1

    def finish(self):
        for instruction in self.transcript:
            self.emit(**instruction)
        if self.stream:
            self.stream.write("]}\n")

    def output(self, op, v, **args):
        name = "%w" + str(self.next_id)
        self.next_id += 1
        self.emit(op, output=name, **args)
        return Wire(name, v)

    def bounded(self, x, bits):
        if not 0 <= value(x) < 1 << bits:
            raise Unsatisfied(f"outside {bits}-bit range")
        if isinstance(x, Wire):
            if bits == 1:
                self.emit("constrain_to_boolean", val=x.name)
            else:
                self.emit("constrain_bits", val=x.name, bits=bits)
        return x

    def hint(self, n, bits):
        self.witness.append(n)
        return self.bounded(
            self.output("private_input", n, type=NATIVE, guard=None), bits
        )

    def add(self, a, b):
        if a == 0 or b == 0:
            return b if a == 0 else a
        n = value(a) + value(b)
        return (
            n
            if isinstance(a, int) and isinstance(b, int)
            else self.output("add", n, a=operand(a), b=operand(b))
        )

    def mul(self, a, b):
        if a == 0 or b == 0:
            return 0
        if a == 1 or b == 1:
            return b if a == 1 else a
        n = value(a) * value(b)
        return (
            n
            if isinstance(a, int) and isinstance(b, int)
            else self.output("mul", n, a=operand(a), b=operand(b))
        )

    def total(self, xs):
        return reduce(self.add, xs, 0)

    def eq(self, a, b):
        if a == b:
            return 1
        v = int((value(a) - value(b)) % FR == 0)
        return (
            v
            if isinstance(a, int) and isinstance(b, int)
            else self.output("test_eq", v, a=operand(a), b=operand(b))
        )

    def require(self, a, b, label="constraint"):
        if (value(a) - value(b)) % FR:
            raise Unsatisfied(label)
        if a != b:
            self.emit("constrain_eq", a=operand(a), b=operand(b))

    def choose(self, bit, a, b):
        if isinstance(bit, int) or a == b:
            return a if value(bit) else b
        return self.output(
            "cond_select",
            value(a if value(bit) else b),
            bit=operand(bit),
            a=operand(a),
            b=operand(b),
        )

    def invert_bit(self, a):
        return (
            1 - a
            if isinstance(a, int)
            else self.output("not", 1 - value(a), a=operand(a))
        )

    def xor(self, a, b):
        if isinstance(a, int):
            return self.invert_bit(b) if a else b
        if isinstance(b, int):
            return self.xor(b, a)
        return self.invert_bit(self.eq(a, b))

    def bits(self, x, size):
        if isinstance(x, int):
            return [(x >> i) & 1 for i in range(size)]
        bits = [self.hint((value(x) >> i) & 1, 1) for i in range(size)]
        self.require(self.pack(bits), x, "bit decomposition")
        return bits

    def pack(self, bits):
        return self.total(self.mul(b, 1 << i) for i, b in enumerate(bits))


def limbs(n, size):
    return tuple((n >> (i * WIDTH)) % BASE for i in range(size))


def integer(xs):
    return sum(value(x) << (i * WIDTH) for i, x in enumerate(xs))


def count(bits):
    return (bits + WIDTH - 1) // WIDTH


class Foreign:
    def __init__(self, c, modulus):
        self.c, self.p = c, modulus
        self.size = count(modulus.bit_length())

    def fixed(self, n):
        return limbs(n, self.size)

    def hint(self, n):
        return self.bounded_int(n, self.p.bit_length())

    def bounded_int(self, n, bits):
        if not 0 <= n < 1 << bits:
            raise Unsatisfied("integer witness overflow")
        return tuple(
            self.c.hint(x, min(WIDTH, bits - i * WIDTH))
            for i, x in enumerate(limbs(n, count(bits)))
        )

    def canonical(self, xs):
        c = self.c
        # The first differing limb, scanning from most significant, decides.
        less = 0
        for a, b in zip(xs, self.fixed(self.p)):
            lt = c.output(
                "less_than", int(value(a) < b), a=operand(a), b=operand(b), bits=WIDTH
            )
            less = c.choose(c.eq(a, b), less, lt)
        c.require(less, 1, "noncanonical field element")

    def equal(self, a, b):
        return reduce(self.c.mul, (self.c.eq(x, y) for x, y in zip(a, b)), 1)

    def select(self, bit, a, b):
        return tuple(self.c.choose(bit, x, y) for x, y in zip(a, b))

    def bits(self, a, width):
        return sum(
            (self.c.bits(x, min(WIDTH, width - i * WIDTH)) for i, x in enumerate(a)), []
        )

    def zero(self, *terms):
        """Check sum(coef * a * b) == 0 mod p by a radix carry chain.
        Single-factor terms are linear. All factor limbs must be WIDTH-bit unsigned.
        The quotient bias and carry bounds depend only on operand widths.
        """
        c = self.c
        bound = 0
        total = 0
        for coefficient, a, *other in terms:
            b = other[0] if other else (1,)
            bound += (
                abs(coefficient)
                * (BASE ** len(a) - 1)
                * (BASE ** len(b) - 1 if other else 1)
            )
            total += coefficient * integer(a) * integer(b)
        q = total // self.p
        qbits = max(1, (bound // self.p).bit_length())
        bias = 1 << qbits
        quot = self.bounded_int(q + bias, qbits + 1)
        offset = self.p * bias
        columns = [[x] for x in limbs(offset, count(offset.bit_length()))]
        terms = (*terms, (-1, quot, self.fixed(self.p)))
        # Each signed column coefficient is bounded by products of two limbs.
        weight = (
            sum(
                abs(t[0]) * (min(len(t[1]), len(t[2])) if len(t) == 3 else 1)
                for t in terms
            )
            + 2
        )
        carry_bits = WIDTH + weight.bit_length() + 1
        shift = 1 << carry_bits
        assert (weight * BASE**2 + 2 * shift * BASE) < FR
        for k, a, *other in terms:
            b = other[0] if other else (1,)
            while len(columns) < len(a) + len(b) - 1:
                columns.append([])
            for i, x in enumerate(a):
                for j, y in enumerate(b):
                    columns[i + j].append(c.mul(k, c.mul(x, y)))
        carry = 0
        for i, column in enumerate(columns):
            acc = c.add(carry, c.total(column))
            if i + 1 == len(columns):
                c.require(acc, 0, "final carry")
            else:
                next_carry = c.hint(value(acc) // BASE + shift, carry_bits + 1)
                carry = c.add(next_carry, -shift)
                c.require(acc, c.mul(BASE, carry), "radix carry")

    def product(self, a, b):
        result = self.hint(integer(a) * integer(b) % self.p)
        self.zero((1, a, b), (-1, result))
        return result
