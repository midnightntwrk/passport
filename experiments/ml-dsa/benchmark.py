"""Measure a single Apple ML-DSA signature under a fixed or ledger-enrolled key."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "wide-signatures"))
from circuit import Circuit, value
from measure import measure_entry, select_toolchain
from hashes import require_challenge, sample_in_ball, signed_shake
from optimized_shake import shake256
from optimized_sampler import unpack_challenge
from optimized_ranges import ByteRangeCircuit
from polynomials import PARAMETERS, expanded_key, recover_commitment
from enrollment import open_key, prepare_key
from enrollment_opt import CACHE_TAG, certification_contract, open_cached_key, prepare_cached_key


def pack(data):
    return [
        int.from_bytes(data[i : i + 31], "little") for i in range(0, len(data), 31)
    ]


def unpack(c, words, length):
    """Bind each 248-bit field, including the short final word, to its bytes."""
    result = []
    for i, word in enumerate(words):
        size = min(31, length - i * 31)
        octets = [c.hint((value(word) >> (8 * j)) & 255, 8) for j in range(size)]
        c.require(c.total(c.mul(b, 1 << (8 * j)) for j, b in enumerate(octets)), word)
        result.extend(octets)
    assert len(result) == length
    return result


def fixture_public_key(p, vector):
    public_key = bytes.fromhex(vector["publicKey"])
    expected = (p.public_key_bytes, f"ML-DSA-{p.suite}", "")
    if (len(public_key), vector["algorithm"], vector["context"]) != expected:
        raise ValueError(f"Expected an ML-DSA-{p.suite} key and an empty context")
    return public_key


def apply_minocrab(file, binary):
    original = file.with_suffix(".before-minocrab.zkir")
    file.rename(original)
    counts = json.loads(subprocess.check_output([binary, original, file], text=True))
    lock = (HERE / "minocrab" / "Cargo.lock").read_text()
    revision = re.search(r"git\+https://github\.com/sig-net/minocrab[^#]*#([0-9a-f]{40})", lock)
    if revision is None:
        raise ValueError("Missing pinned MinoCrab revision")
    return counts["dedup_range_constraints"], {
        "minocrab_revision": revision.group(1),
        "instructions_after_each_pass": counts,
    }


def measure(work, toolchain, suite, vector, other=None, certified_cache=False, minocrab=None):
    p = PARAMETERS[suite]
    public_key = fixture_public_key(p, vector)
    # Fixed-key inputs are [message, signature]. A reusable verifier also takes
    # the registered ID publicly and its expanded-key opening privately.
    enrolled = other is not None
    prepare = prepare_cached_key if certified_cache else prepare_key
    open_enrollment = open_cached_key if certified_cache else open_key
    certification = None
    if enrolled:
        packed_key, credential = prepare(p, public_key)
    else:
        packed_key, credential = [], ()
        fixed_key = (
            hashlib.shake_256(public_key).digest(64),
            expanded_key(p, public_key),
        )
    public = len(credential) + 2
    signature_end = public + (p.signature_bytes + 30) // 31

    def inputs(msg, sig, packed=packed_key, registered=credential):
        if len(msg) != 32 or len(sig) != p.signature_bytes:
            raise ValueError("Unexpected message or signature length")
        return [*registered, *pack(msg), *pack(sig), *packed]

    def verify(c):
        message = unpack(c, c.inputs[public - 2 : public], 32)
        signature = unpack(c, c.inputs[public:signature_end], p.signature_bytes)
        if enrolled:
            key_hash, coefficients = open_enrollment(
                c, p, c.inputs[signature_end:], c.inputs[:len(credential)]
            )
        else:
            key_hash, coefficients = fixed_key
        seed = signature[: p.challenge_bytes]
        if minocrab:
            challenge = unpack_challenge(c, shake256(c, seed, 221), p.tau)
        else:
            challenge = sample_in_ball(c, seed, p.tau)
        w1 = recover_commitment(c, p, coefficients, signature, challenge,
                                defer_reductions=bool(minocrab))
        require_challenge(c, key_hash, message, w1, seed, shake256 if minocrab else signed_shake)

    message, signature, second_message, second_signature = (
        bytes.fromhex(vector[k])
        for k in ("message", "signature", "secondMessage", "secondSignature")
    )
    if message == second_message:
        raise ValueError("The second signature must cover a different message")
    changed_sig = bytearray(signature)
    changed_sig[p.challenge_bytes] ^= 1
    bad_hint = bytearray(signature)
    bad_hint[-1] = 255  # Final cumulative hint count exceeds omega in both suites.
    cases = [
        ("second valid signature", inputs(second_message, second_signature), True),
        ("wrong message", inputs(second_message, signature), False),
        ("changed signature response", inputs(message, changed_sig), False),
        ("malformed hint count", inputs(message, bad_hint), False),
    ]
    keys = [public_key]
    if enrolled:
        second_key = fixture_public_key(p, other)
        second_packed, second_id = prepare(p, second_key)
        if second_id == credential:
            raise ValueError("The second enrollment must use an independent public key")
        msg, sig = (bytes.fromhex(other[k]) for k in ("message", "signature"))
        cases.extend(
            [
                (
                    "second registered key",
                    inputs(msg, sig, second_packed, second_id),
                    True,
                ),
                ("wrong signing key", inputs(msg, sig), False),
                (
                    "substituted enrollment opening",
                    inputs(msg, sig, second_packed, credential),
                    False,
                ),
            ]
        )
        keys.append(second_key)
        if certified_cache:
            certification = {
                "source": certification_contract(len(packed_key)),
                "check": f'  assert(cacheEpoch == {CACHE_TAG} as Field, "uncertified key");',
                "openings": {
                    tuple(map(str, credential)): list(map(str, packed_key)),
                    tuple(map(str, second_id)): list(map(str, second_packed)),
                },
            }
    result = measure_entry(
        work,
        toolchain,
        inputs(message, signature),
        public,
        verify,
        cases,
        credential_width=len(credential),
        certification=certification,
        optimize_ir=(lambda file: apply_minocrab(file, minocrab)) if minocrab else None,
        witness_tail=len(packed_key) if minocrab else 0,
        circuit_factory=ByteRangeCircuit if minocrab else Circuit,
    )
    return {
        "algorithm": vector["algorithm"],
        "signer": vector["signer"],
        "profile": "certified enrollment cache" if certified_cache else
                   ("ledger-enrolled expanded key" if enrolled else "fixed public key"),
        "message_bytes": 32,
        "context": "",
        "public_key_sha256": [hashlib.sha256(key).hexdigest() for key in keys],
        **({"opening_source": "private witness"} if minocrab and enrolled else {}),
        **result,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", type=int, choices=PARAMETERS)
    parser.add_argument(
        "--fixture", type=Path, help="use a different public Apple fixture"
    )
    parser.add_argument(
        "--enrolled",
        action="store_true",
        help="bind the expanded key to a ledger credential",
    )
    parser.add_argument(
        "--other-fixture", type=Path, help="a second independent key for enrolled mode"
    )
    parser.add_argument(
        "--toolchain", type=Path, help="reproduce with an explicit installation"
    )
    parser.add_argument("--result", type=Path)
    parser.add_argument("--minocrab-bin", type=Path,
                        help="use the tuned verifier and the pinned MinoCrab pass driver")
    parser.add_argument("--certified-cache", action="store_true",
                        help="certify a versioned cache against the durable ledger credential")
    parser.add_argument(
        "--keep", type=Path, help="retain the contract and IR in a new directory"
    )
    args = parser.parse_args()
    if args.certified_cache:
        args.enrolled = True
    if args.other_fixture and not args.enrolled:
        parser.error("--other-fixture requires --enrolled")
    toolchain = select_toolchain(args.toolchain)
    fixture = args.fixture or HERE / f"apple-{args.suite}.json"
    vector = json.loads(fixture.read_text())
    other = None
    if args.enrolled:
        second = args.other_fixture or HERE / f"other-key-{args.suite}.json"
        other = json.loads(second.read_text())
    if args.keep:
        args.keep.mkdir(parents=True)
        result = measure(args.keep.resolve(), toolchain, args.suite, vector, other,
                         certified_cache=args.certified_cache, minocrab=args.minocrab_bin)
    else:
        with tempfile.TemporaryDirectory() as work:
            result = measure(Path(work), toolchain, args.suite, vector, other,
                             certified_cache=args.certified_cache, minocrab=args.minocrab_bin)
    output = json.dumps(result, indent=2)
    print(output)
    if args.result:
        args.result.write_text(output + "\n")
