"""Certify a cheap per-call cache against the durable enrollment credential."""

from functools import lru_cache
import json
from pathlib import Path
import subprocess

from circuit import operand, value
from enrollment import check_opening_shape, prepare_key, unpack_opening


# Bump the epoch and recertify from the durable ID if Compact's transient hash
# changes. Hashing this tag separates the cache digest from the credential ID.
CACHE_TAG = int.from_bytes(b"Passport/MLDSA/cache/v1", "little")


@lru_cache(maxsize=8)
def cache_digest(packed):
    helper = Path(__file__).with_name("enrollment-hash.mjs")
    fields = [str(CACHE_TAG), *map(str, packed)]
    return int(subprocess.check_output(
        ["node", helper, "transient"], input=json.dumps(fields), text=True
    ))


def prepare_cached_key(p, public_key):
    packed, durable = prepare_key(p, public_key)
    return packed, (*durable, cache_digest(tuple(packed)))


def open_cached_key(c, p, packed_wires, registered):
    check_opening_shape(c, p, packed_wires)
    cached = c.output(
        "transient_hash", cache_digest(tuple(map(value, packed_wires))),
        inputs=[operand(CACHE_TAG), *map(operand, packed_wires)],
    )
    c.require(cached, registered[2], "certified expanded-key cache")
    return unpack_opening(c, p, packed_wires)


def certification_contract(opening_length):
    """Compact validates the SHA-256 and writes the cache in one provable entry."""
    key_type = f"Vector<{opening_length}, Field>"
    return f"""export ledger credential: Vector<3, Field>;
export ledger cacheEpoch: Field;
constructor(id: Vector<2, Field>) {{
  credential = disclose([id[0], id[1], 0 as Field]);
}}
export circuit certify(opening: {key_type}): [] {{
  const hash = persistentHash<{key_type}>(opening) as Vector<32, Uint<8>>;
  const lo = slice<31>(hash, 0) as Bytes<31> as Field;
  const hi = hash[31] as Field;
  assert(credential[0] == disclose(lo) && credential[1] == disclose(hi), "incorrect durable credential");
  const digest = transientHash<[Field, {key_type}]>([{CACHE_TAG} as Field, opening]);
  credential = disclose([lo, hi, digest]);
  cacheEpoch = {CACHE_TAG} as Field;
}}"""
