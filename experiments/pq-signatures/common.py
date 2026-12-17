"""Injective little-endian packing for native Compact fields."""

from circuit import value


def pack(data):
    return [int.from_bytes(data[i:i+31], "little") for i in range(0, len(data), 31)]


def unpack(c, words, length):
    result = []
    for word in words:
        size = min(31, length - len(result))
        octets = [c.hint((value(word) >> (8*j)) & 255, 8) for j in range(size)]
        c.require(c.total(c.mul(x, 1 << (8*j)) for j, x in enumerate(octets)), word)
        result.extend(octets)
    assert len(result) == length
    return result
