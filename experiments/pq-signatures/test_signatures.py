"""Fast regression checks. Full binary IR tests run inside benchmark.py."""

import hashlib
import itertools
import random
import unittest
from unittest.mock import patch

from benchmark import PROFILES, Verifier, fixture
from circuit import FR, Unsatisfied, value
from common import pack
from compare import RESULTS, read
import fndsa
from hash_based import TAG
from optimized_ranges import ByteRangeCircuit
from shake_cost import project
from slicing import prefix


def circuit(words=()):
    inputs = [{"name": f"%input{i}"} for i in range(len(words))]
    return ByteRangeCircuit(None, {"inputs": inputs, "instructions": []}, words)


def host_shake(c, data, size):
    # Fast tests isolate hash-to-point selection and the lattice relation.
    # The full measurements use the Boolean permutation, including key hashing.
    digest = hashlib.shake_256(bytes(map(value, data))).digest(size)
    return [(b >> i) & 1 for b in digest for i in range(8)]


class FalconTests(unittest.TestCase):
    def test_evaluator_results(self):
        for n, (length, _, blocks) in fndsa.PARAMS.items():
            result = read(RESULTS / f"FN-DSA-{n}.json")
            self.assertEqual(result["signature_bytes"], length)
            self.assertEqual(result["hash_to_point_words"], 68 * blocks)
            checks = result["contract_checks"]
            self.assertEqual(checks["valid"], "accepted")
            for label in ("changed nonce", "changed signature body", "different challenge",
                          "malformed header"):
                self.assertIn("constraint failed", checks[label])

    def test_compaction(self):
        for pattern in itertools.product((0, 1), repeat=6):
            c = circuit(pattern)
            kept = [i for i, take in enumerate(pattern) if take]
            result = fndsa.compact(c, list(range(len(pattern))), c.inputs, len(kept))
            self.assertEqual(list(map(value, result)), kept)
        c = circuit([0, 1, 0])
        with self.assertRaisesRegex(Unsatisfied, "too few"):
            fndsa.compact(c, [1, 2, 3], c.inputs, 2)

    def test_negacyclic(self):
        rng = random.Random(7)
        for n in (2, 8, 32, 512, 1024):
            a = [rng.randrange(fndsa.Q) for _ in range(n)]
            b = [rng.randint(-2047, 2047) for _ in range(n)]
            c = circuit(a + b)
            actual = fndsa.negacyclic(c, c.inputs[:n], c.inputs[n:])
            schoolbook = [0] * n
            for i, x in enumerate(a):
                for j, y in enumerate(b):
                    schoolbook[(i+j) % n] += x*y if i+j < n else -x*y
            self.assertEqual([value(x) % FR for x in actual], [x % FR for x in schoolbook])

    def test_encoding(self):
        c = circuit([0x80, 0x80])
        with self.assertRaisesRegex(Unsatisfied, "negative zero"):
            fndsa.decode_s2(c, c.inputs, 1)
        for body in ([0, 0x81], [0, 0], [0x7f]):
            c = circuit(body)
            with self.assertRaises(Unsatisfied):
                fndsa.decode_s2(c, c.inputs, 1)
        c = circuit([0xff, 0, 1])
        self.assertEqual(value(fndsa.decode_s2(c, c.inputs, 1)[0]), -2047)

    @patch.object(fndsa, "shake256", host_shake)
    def test_public_fixtures(self):
        for n in fndsa.PARAMS:
            vector = fixture(f"FN-DSA-{n}")
            key, message, sig = (bytes.fromhex(vector[key])
                                 for key in ("public_key", "message", "signature"))
            def run(pk, msg, signature):
                c = circuit(pack(pk) + pack(msg) + pack(signature))
                fndsa.verify(c, n)
            run(key, message, sig)
            with self.assertRaisesRegex(Unsatisfied, "noncanonical public key"):
                run(key[:1] + b"\xff\xff" + key[3:], message, sig)
            with self.assertRaises(Unsatisfied):
                run(key, bytes(32), sig)
            with self.assertRaises(Unsatisfied):
                run(key, message, sig[:-1] + bytes([sig[-1] ^ 1]))


class HashTests(unittest.TestCase):
    def test_slice_recogniser(self):
        ops = [dict(op="bytes_into_natives", outputs=["%x", "%unused"])]
        for i in range(2):
            ops.append(dict(op="div_mod_power_of_two", bits=i*8, val="%x",
                            outputs=[f"%q{i}", f"%unused{i}"]))
            ops.append(dict(op="div_mod_power_of_two", bits=8, val=f"%q{i}",
                            outputs=[f"%ignore{i}", f"%b{i}"]))
        ops.append(dict(op="reconstitute_field", bits=8, divisor="%b1",
                        modulus="%b0", output="%y"))
        self.assertEqual(prefix(ops, 0, 2), (6, ["%y"]))
        ops[-1]["modulus"] = "%b1"
        self.assertIsNone(prefix(ops, 0, 2))
        ops[-1]["modulus"] = "%b0"
        ops[3]["bits"] = 16
        self.assertIsNone(prefix(ops, 0, 2))

    def test_signature_shapes(self):
        expected = {
            "WOTS+-SHA2-192-w8": 1608,
            "WOTS+-SHA2-192-w16": 1224,
            "WOTS+-SHA2-256-w16": 2144,
            "SLH-DSA-SHA2-192s": 16224,
            "SLH-DSA-SHAKE-192s": 16224,
            "SLH-DSA-SHA2-256s": 29792,
            "SLH-DSA-SHA2-192-24": 7752,
            "SLH-DSA-SHAKE-192-24": 7752,
        }
        self.assertEqual({name: p.words*p.n for name, p in PROFILES.items()}, expected)
        for name, p in PROFILES.items():
            vector = fixture(name)
            self.assertEqual(len(bytes.fromhex(vector["signature"])), expected[name])
            self.assertEqual(len(bytes.fromhex(vector["public_key"])), 2*p.n)
            if p.recovery:
                preimage = TAG + bytes(range(32)) + (7).to_bytes(8, "little") + bytes(range(32, 64))
                self.assertEqual(hashlib.sha256(preimage).hexdigest(), vector["message"])

    def test_sources_and_checks(self):
        for p in PROFILES.values():
            source = Verifier(p).build()
            record = read(RESULTS / f"{p.name}.json")
            evidence = record["skeleton"] if p.shake else record
            self.assertEqual(hashlib.sha256(source.encode()).hexdigest(), evidence["source_sha256"])
            self.assertEqual(evidence["contract"]["valid"], "accepted")
            self.assertEqual(evidence["binary_ir"]["valid"], "accepted")
            if not p.layers:
                self.assertEqual(evidence["contract"]["second use"], "rejected")
            if p.recovery:
                for test in ("different account", "different successor", "replay after epoch change"):
                    self.assertEqual(evidence["contract"][test], "rejected")
            if not p.shake:
                self.assertNotIn("witness chainHash", source)
                self.assertEqual(evidence["binary_ir"]["changed WOTS"], "rejected")

    def test_shake_costs(self):
        data = read(RESULTS / "SHAKE256.json")["hashes"]
        for p in PROFILES.values():
            if p.shake:
                result = read(RESULTS / f"{p.name}.json")
                skeleton = result["skeleton"]
                self.assertEqual(skeleton["binary_ir"]["changed WOTS"],
                                 "accepted with unchecked SHAKE transcript")
                estimate = project(p, skeleton, data)
                self.assertEqual(estimate, result["projection"])
                self.assertEqual(estimate["hash_calls"], 727 if p.recovery else 5682)
                self.assertEqual(estimate["estimated_k"], 27 if p.recovery else 30)


if __name__ == "__main__":
    unittest.main()
