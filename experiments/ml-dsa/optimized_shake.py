"""SHAKE256 with ZKIR v3.1 Boolean gates and complemented Keccak lanes."""

import hashlib

from circuit import Wire, value


# A stored bit in each of these lanes is the complement of its Keccak bit.
# With this fixed mask chi needs seven distinct inverted lanes per round.
MASK = tuple(int(i in (2, 3, 7, 10, 18)) for i in range(25))
RATE = 136


def invert(c, b):
    if isinstance(b, int):
        return 1 - b
    return c.output("neg", 1 - b.value, a=b.name)


def parity(c, bits):
    variables = []
    constant = 0
    answer = 0
    for b in bits:
        answer ^= value(b)
        if isinstance(b, int):
            constant ^= b
        else:
            variables.append(b)
    if not variables:
        return constant
    if len(variables) == 1:
        out = variables[0]
    else:
        out = c.output("xor", answer ^ constant, inputs=[b.name for b in variables])
    return invert(c, out) if constant else out


def conjunction(c, a, b, use_or):
    if isinstance(a, int):
        return a if a == int(use_or) else b
    if isinstance(b, int):
        return b if b == int(use_or) else a
    if use_or:
        return c.output("or", a.value | b.value, inputs=[a.name, b.name])
    return c.output("and", a.value & b.value, inputs=[a.name, b.name])


def as_native(c, b):
    if isinstance(b, int):
        return b
    output = Wire(f"%w{c.next_id}", b.value)
    c.next_id += 1
    c.emit("encode", input=b.name, outputs=[output.name])
    return output


def byte_bits(c, byte):
    if isinstance(byte, int):
        if not 0 <= byte < 256:
            raise ValueError("SHAKE input must be bytes")
        return [(byte >> i) & 1 for i in range(8)]
    bits = []
    for i in range(8):
        bit = (byte.value >> i) & 1
        # Bool assignment constrains each private opening to 0 or 1. A Bool
        # occupies one field in the Compact private witness transcript.
        c.witness.append(bit)
        bits.append(c.output("private_input", bit, type="Bool", guard=None))
    c.require(c.pack([as_native(c, b) for b in bits]), byte, "SHAKE input byte")
    return bits


def permutation(c, state):
    column_mask = [sum(MASK[x::5]) % 2 for x in range(5)]
    rotated_mask = [0] * 25
    for i in range(25):
        x, y = i % 5, i // 5
        rotated_mask[y + 5 * ((2 * x + 3 * y) % 5)] = (
            MASK[i] ^ column_mask[(x - 1) % 5] ^ column_mask[(x + 1) % 5]
        )
    lfsr = 1
    for _ in range(24):
        columns = [
            [parity(c, [state[x + 5 * y][z] for y in range(5)]) for z in range(64)]
            for x in range(5)
        ]
        delta = [
            [parity(c, [columns[(x - 1) % 5][z], columns[(x + 1) % 5][z - 1]])
             for z in range(64)]
            for x in range(5)
        ]
        mixed = [
            [parity(c, [b, delta[i % 5][z]]) for z, b in enumerate(lane)]
            for i, lane in enumerate(state)
        ]
        rotated = [None] * 25
        rotated[0] = mixed[0]
        x, y = 1, 0
        for t in range(24):
            lane = mixed[x + 5 * y]
            x, y = y, (2 * x + 3 * y) % 5
            s = (t + 1) * (t + 2) // 2 % 64
            rotated[x + 5 * y] = lane[-s:] + lane[:-s]
        inverted = {}

        def chi_lane(i, flip):
            if not flip:
                return rotated[i]
            if i not in inverted:
                inverted[i] = [invert(c, b) for b in rotated[i]]
            return inverted[i]

        for i in range(25):
            x, y = i % 5, i // 5
            j, k = 5 * y + (x + 1) % 5, 5 * y + (x + 2) % 5
            # De Morgan's law computes either (~y & z) or its complement
            # (y | ~z). Choose the form restoring the designated output mask.
            use_or = rotated_mask[i] ^ MASK[i]
            right = chi_lane(j, rotated_mask[j] == use_or)
            far = chi_lane(k, rotated_mask[k] != use_or)
            state[i] = [
                parity(c, [a, conjunction(c, b, d, use_or)])
                for a, b, d in zip(rotated[i], right, far)
            ]
        for j in range(7):
            if lfsr & 1:
                z = (1 << j) - 1
                state[0][z] = invert(c, state[0][z])
            lfsr = ((lfsr << 1) ^ (0x71 if lfsr & 0x80 else 0)) & 255


def shake256(c, data, out_bytes):
    """Return SHAKE256 output as little-endian Native 0/1 bits."""
    if out_bytes < 1:
        raise ValueError("positive SHAKE output length required")
    pad_len = RATE - len(data) % RATE
    padding = [0x9F] if pad_len == 1 else [0x1F] + [0] * (pad_len - 2) + [0x80]
    data_padded = [*data, *padding]
    state = [[b] * 64 for b in MASK]
    for offset in range(0, len(data_padded), RATE):
        for i, byte in enumerate(data_padded[offset:offset + RATE]):
            for j, bit in enumerate(byte_bits(c, byte)):
                lane, index = divmod(8 * i + j, 64)
                state[lane][index] = parity(c, [state[lane][index], bit])
        permutation(c, state)
    out = []
    while len(out) < out_bytes * 8:
        for i in range(RATE // 8):
            remaining = out_bytes * 8 - len(out)
            if not remaining:
                break
            out.extend(as_native(c, invert(c, b) if MASK[i] else b)
                       for b in state[i][:remaining])
        if len(out) < out_bytes * 8:
            permutation(c, state)
    expected = hashlib.shake_256(bytes(map(value, data))).digest(out_bytes)
    assert sum(value(b) << i for i, b in enumerate(out)) == int.from_bytes(expected, "little")
    return out
