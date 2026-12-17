"""Measure standalone SHAKE constraints for each SLH-DSA input/output length."""

import hashlib

from common import pack, unpack
from measure import compile_entry, measure_entry, measure_ir
from optimized_shake import shake256
from hash_based import PROFILES


def calls(p):
    # F, H, T_len, T_k and H_msg. Fixed widths include address and pure context.
    return {
        "80->24": p.trees + p.layers * p.chains * ((1 << p.lg_w) - 1),
        "104->24": p.trees * p.a + p.layers * p.height,
        f"{56+p.n*p.chains}->24": p.layers,
        f"{56+p.n*p.trees}->24": 1,
        f"106->{sum(p.message_lengths)}": 1,
    }


def measure(work, tools):
    shapes = sorted({key for p in PROFILES.values() if p.shake for key in calls(p)})
    measured = {}
    for shape in shapes:
        count, size = map(int, shape.split("->"))
        print("SHAKE256", shape, flush=True)
        data = bytes(i % 256 for i in range(count))
        digest = hashlib.shake_256(data).digest(size)
        words = pack(digest) + pack(data)
        public = len(pack(digest))
        case = work / shape.replace("->", "-")
        case.mkdir()

        def verify(c):
            src = unpack(c, c.inputs[public:], count)
            bits = shake256(c, src, size)
            for i, out in enumerate(c.inputs[:public]):
                c.require(c.pack(bits[248*i:248*(i+1)]), out)

        compile_entry(case, tools / "compactc", public, len(words) - public)
        _, overhead = measure_ir(tools / "zkir-v3", case / "managed/zkir/verify.zkir")
        changed = words.copy()
        changed[0] ^= 1
        result = measure_entry(case, tools, words, public, verify, [("wrong digest", changed, False)])
        measured[shape] = {"shell_rows": overhead, "increment": result["rows"] - overhead, **result}
    return {"hashes": measured}


def project(p, skeleton, measurements):
    observed = skeleton["shake_calls"]
    if calls(p) != observed:
        raise ValueError(f"Unexpected SHAKE call counts {observed}")
    extra = sum(count * measurements[key]["increment"] for key, count in observed.items())
    rows = skeleton["rows"] + extra
    return {"estimated_rows": rows, "estimated_k": (rows - 1).bit_length(),
            "hash_calls": sum(observed.values()), "hash_rows": extra}
