"""Versioned Compact persistentHash binding for preprocessed enrollment keys."""

import hashlib
import json
import subprocess
from functools import lru_cache
from pathlib import Path

from circuit import Wire, operand, value
from polynomials import expanded_key


def suite_tag(suite):
    return int.from_bytes(f"Passport/ML-DSA/{suite}/expanded/v1".encode(), "little")


def pack_chunk(chunk, bits):
    return sum(x << (bits * i) for i, x in enumerate(chunk))


@lru_cache(maxsize=8)
def runtime_commitment(packed):
    """Compact Bytes<32> splits at 31 bytes in the native field representation."""
    helper = Path(__file__).with_name("enrollment-hash.mjs")
    output = subprocess.check_output(
        ["node", helper], input=json.dumps(list(map(str, packed))), text=True
    )
    digest = bytes.fromhex(output.strip())
    if len(digest) != 32:
        raise ValueError("unexpected persistentHash digest length")
    return int.from_bytes(digest[:31], "little"), digest[31]


def prepare_key(p, public_key):
    """Prepare a raw Apple enrollment key and compute its full 32-byte credential ID."""
    tr = hashlib.shake_256(public_key).digest(64)
    expanded = expanded_key(p, public_key)
    packed = [suite_tag(p.suite)]
    packed.extend(pack_chunk(tr[i : i + 30], 8) for i in range(0, 64, 30))
    packed.extend(
        pack_chunk(expanded[i : i + 11], 23) for i in range(0, len(expanded), 11)
    )
    return packed, runtime_commitment(tuple(packed))


def unpack_chunk(c, word, count, bits):
    # Even a full coefficient group occupies only 253 bits, below the field modulus.
    elements = [
        c.hint((value(word) >> (bits * i)) & ((1 << bits) - 1), bits)
        for i in range(count)
    ]
    encoded = c.total(c.mul(x, 1 << (bits * i)) for i, x in enumerate(elements))
    c.require(encoded, word, "canonical packed enrollment field")
    return elements


def check_opening_shape(c, p, packed_wires):
    if len(packed_wires) != 4 + (p.expanded_coefficients + 10) // 11:
        raise ValueError("invalid enrollment commitment shape")
    c.require(packed_wires[0], suite_tag(p.suite), "ML-DSA enrollment domain")


def open_key(c, p, packed_wires, commitment):
    """Bind tr, the expanded matrix and public vector to the authorized credential."""
    check_opening_shape(c, p, packed_wires)
    if len(commitment) != 2:
        raise ValueError("invalid enrollment commitment shape")
    digest = runtime_commitment(tuple(map(value, packed_wires)))
    # The compiler emits these two instructions for persistentHash<Vector<n, Field>>.
    atom = {"tag": "atom", "value": {"tag": "field"}}
    hashed = c.output(
        "persistent_hash",
        digest[0] + (digest[1] << 248),
        alignment=[atom] * len(packed_wires),
        inputs=[operand(x) for x in packed_wires],
    )
    parts = [Wire(f"%w{c.next_id + i}", n) for i, n in enumerate(digest)]
    c.next_id += len(parts)
    c.emit("bytes_into_natives", outputs=[x.name for x in parts], bytes=hashed.name)
    for actual, authorized in zip(parts, commitment):
        c.require(actual, authorized, "authorized ML-DSA enrollment credential")
    return unpack_opening(c, p, packed_wires)


def unpack_opening(c, p, packed_wires):
    count = p.expanded_coefficients
    tr = []
    for word, size in zip(packed_wires[1:4], (30, 30, 4)):
        tr.extend(unpack_chunk(c, word, size, 8))
    coefficients = []
    for i, word in enumerate(packed_wires[4:]):
        coefficients.extend(unpack_chunk(c, word, min(11, count - 11 * i), 23))
    return tr, coefficients
