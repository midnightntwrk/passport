"""Run with python3 -m unittest test_optimizations from this directory.

Set ML_DSA_MINOCRAB_PASS to the built pass binary for the post-pass ZKIR test.
ML_DSA_COMPACT_TOOLCHAIN optionally selects an explicit compiler installation.
"""

import hashlib
import json
import os
from pathlib import Path
import random
import subprocess
import tempfile
import unittest

from benchmark import apply_minocrab, measure_entry, select_toolchain
from circuit import FR, Unsatisfied, Wire, value
from optimized_ranges import ByteRangeCircuit
from optimized_sampler import unpack_challenge
from optimized_shake import shake256
from polynomials import Q, transform


def circuit():
    return ByteRangeCircuit(None, {"inputs": [], "instructions": []}, [])


def reference_sample(raw, tau):
    """FIPS 204 Algorithm 29 with the 221-byte budget used by the verifier."""
    signs = int.from_bytes(raw[:8], "little")
    stream = iter(raw[8:])
    out = [0] * 256
    for i in range(256 - tau, 256):
        j = next(b for b in stream if b <= i)
        out[i], out[j] = out[j], 1 - 2 * (signs & 1)
        signs >>= 1
    return out


class VerifierOptimizations(unittest.TestCase):
    def test_sampler(self):
        rng = random.Random(204)
        for tau in (49, 60):
            cases = [rng.randbytes(221) for _ in range(4)]
            cases.extend([
                bytes(221),                       # repeatedly displace the first slot
                b"\xff" * 221,                   # exhaust before any acceptance
                b"\xff" * (221 - tau) + bytes(range(256 - tau, 256)),  # last byte succeeds
                b"\xff" * (222 - tau) + bytes(range(256 - tau, 255)),  # one byte short
            ])
            for i, raw in enumerate(cases):
                with self.subTest(tau=tau, case=i):
                    bits = [Wire(f"%b{j}", (raw[j // 8] >> (j % 8)) & 1)
                            for j in range(len(raw) * 8)]
                    try:
                        expected = reference_sample(raw, tau)
                    except StopIteration:
                        with self.assertRaises(Unsatisfied):
                            unpack_challenge(circuit(), bits, tau)
                    else:
                        result = unpack_challenge(circuit(), bits, tau)
                        self.assertEqual(list(map(value, result)), expected)

    def test_delayed_reductions(self):
        for inverse in (False, True):
            coeffs = [Wire(f"%p{i}", Q - 1 if i % 2 else 0) for i in range(256)]
            a = transform(circuit(), coeffs, inverse, defer_reductions=False)
            b = transform(circuit(), coeffs, inverse, defer_reductions=True)
            self.assertEqual([value(x) % Q for x in a], [value(x) % Q for x in b])

    def test_shake_padding_and_squeeze(self):
        for size in (135, 136, 137):
            data = bytes(range(size))
            inputs = [Wire(f"%m{i}", b) for i, b in enumerate(data)]
            bits = shake256(circuit(), inputs, 221)
            expected = hashlib.shake_256(data).digest(221)
            self.assertEqual(sum(value(b) << j for j, b in enumerate(bits)),
                             int.from_bytes(expected, "little"))

    @unittest.skipUnless(os.environ.get("ML_DSA_MINOCRAB_PASS"), "set ML_DSA_MINOCRAB_PASS")
    def test_post_pass_range_constraints(self):
        widths = [8, 23, 64, 213, 248]
        binary = Path(os.environ["ML_DSA_MINOCRAB_PASS"]).resolve()
        explicit = os.environ.get("ML_DSA_COMPACT_TOOLCHAIN")
        toolchain = select_toolchain(Path(explicit) if explicit else None)

        def verify(c):
            for word, width in zip(c.inputs[1:], widths):
                c.bounded(word, width)  # Deliberately no consumer beyond the constraint.

        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            words = [0] + [(1 << width) - 1 for width in widths]
            result = measure_entry(
                work, toolchain, words, 1, verify, [],
                circuit_factory=ByteRangeCircuit,
                optimize_ir=lambda path: apply_minocrab(path, binary),
            )
            self.assertEqual(result["contract_checks"]["valid"], "accepted")
            fixtures = work / "fixtures.json"
            accepted = fixtures.read_text()
            runtime = Path(__file__).resolve().parent.parent / "wide-signatures/runtime.mjs"
            for i, width in enumerate(widths):
                for invalid in (1 << width, FR - 1):
                    with self.subTest(bits=width, invalid=invalid):
                        rows = json.loads(accepted)
                        # Match the forged witness to the forged external input.
                        # Only the byte assignment or partial high-byte bound can reject it.
                        rows[0]["signature"][i] = rows[0]["hints"][i] = str(invalid)
                        fixtures.write_text(json.dumps(rows))
                        check = subprocess.run(
                            ["node", runtime, work, work / "managed/zkir/verify.bzkir"],
                            capture_output=True, text=True,
                        )
                        self.assertNotEqual(check.returncode, 0)
                        self.assertRegex(check.stderr, r"Bit bound failed|Failed to decode .* as Bytes")
