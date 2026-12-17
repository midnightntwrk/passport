"""Use ZKIR's byte slice for Compact's scalar expansion of slice<n>(hash, 0)."""

import json


def prefix(ops, start, n):
    """Recognise only contiguous, little-endian prefix extractions and repacks."""
    unpack = ops[start]
    if unpack["op"] != "bytes_into_natives":
        return None
    limbs = unpack["outputs"]
    pos = start + 1
    octets = []
    for i in range(n):
        if pos + 2 > len(ops):
            return None
        high, low = ops[pos:pos + 2]
        if (high["op"] != "div_mod_power_of_two" or high["bits"] != 8 * (i % 31)
                or high["val"] != limbs[i // 31] or low["op"] != "div_mod_power_of_two"
                or low["val"] != high["outputs"][0] or low["bits"] != 8):
            return None
        octets.append(low["outputs"][1])
        pos += 2
    outputs = []
    for i in reversed(range(0, n, 31)):
        group = octets[i:i + 31]
        previous = group.pop()
        if not group:
            if ops[pos]["op"] != "copy" or ops[pos]["val"] != previous:
                return None
            previous = ops[pos]["output"]
            pos += 1
        for b in reversed(group):
            op = ops[pos]
            if (op["op"] != "reconstitute_field" or op["bits"] != 8
                    or op["divisor"] != previous or op["modulus"] != b):
                return None
            previous = op["output"]
            pos += 1
        outputs.insert(0, previous)
    return pos, outputs


def optimise(path, n):
    ir = json.loads(path.read_text())
    ops = ir["instructions"]
    result = []
    changed = 0
    i = 0
    while i < len(ops):
        op = ops[i]
        result.append(op)
        i += 1
        if op["op"] not in ("persistent_hash", "sha512") or i == len(ops):
            continue
        if ops[i].get("bytes") != op["output"]:
            continue
        match = prefix(ops, i, n)
        if match is None:
            continue
        i, outputs = match
        name = f"%prefix{changed}"
        result.append(dict(op="slice", bytes=op["output"], start=0, len=n, output=name))
        result.append(dict(op="bytes_into_natives", bytes=name, outputs=outputs))
        changed += 1
    ir["instructions"] = result
    path.write_text(json.dumps(ir, separators=(",", ":")) + "\n")
    return changed
