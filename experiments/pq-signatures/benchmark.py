"""Measure one ledger verification with Compact and its bundled native ZKIR."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from hash_based import PROFILES, Verifier, wots_vector
from slicing import optimise

HERE = Path(__file__).resolve().parent
WIDE = HERE.parent / "wide-signatures"
sys.path[:0] = [str(WIDE), str(HERE.parent / "ml-dsa")]
from measure import measure_ir


def toolchain(directory):
    if directory is None:
        subprocess.run(["compact", "update"], check=True)
        home = Path(os.environ.get("COMPACT_DIRECTORY", Path.home() / ".compact"))
        directory = (home / "bin/compactc").resolve(strict=True).parent
    directory = directory.resolve(strict=True)

    def version(executable, flag="--version"):
        return subprocess.check_output([directory / executable, flag], text=True).strip()

    versions = {
        "compactc": version("compactc"),
        "language": version("compactc", "--language-version"),
        "runtime": version("compactc", "--runtime-version"),
        "zkir": version("zkir-v3"),
        "evaluator": version("compactc", "--ledger-version").removeprefix("zkir-"),
    }
    for package, field in (("@midnight-ntwrk/compact-runtime", "runtime"),
                           ("@midnightntwrk/zkir-v3", "evaluator")):
        installed = WIDE / "node_modules" / package / "package.json"
        if not installed.exists() or json.loads(installed.read_text())["version"] != versions[field]:
            raise RuntimeError(f"Expected {package}@{versions[field]} under {WIDE}")
    return directory, versions


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fixture(name):
    if name.startswith("WOTS+"):
        message = bytes.fromhex(fixture("SLH-DSA-SHA2-192s")["message"])
        return wots_vector(PROFILES[name], message)
    vector = json.loads((HERE / "vectors" / (name + ".json")).read_text())
    if vector["algorithm"] != name or len(bytes.fromhex(vector["message"])) != 32:
        raise ValueError(f"Invalid {name} fixture")
    return vector


def prepare(work, p, vector):
    if len(bytes.fromhex(vector["signature"])) != p.words * p.n:
        raise ValueError("Invalid signature size")
    if len(bytes.fromhex(vector["public_key"])) != 2 * p.n:
        raise ValueError("Invalid public key size")
    profile = dict(**vars(p), m=sum(p.message_lengths), check_digits=p.check_digits, shake=p.shake)
    (work / "fixture.json").write_text(json.dumps(dict(profile=profile, vector=vector)))
    (work / "package.json").write_text('{"type":"module"}\n')
    (work / "node_modules").symlink_to(WIDE / "node_modules", target_is_directory=True)


def check_contract(work, ir):
    return json.loads(subprocess.check_output(
        ["node", HERE / "runtime.mjs", work, ir.with_suffix(".bzkir")], text=True
    ))


def hash_result(p, source, ir, k, rows, checks, changes):
    body = dict(
        profile="recovery" if p.recovery else "single-use" if not p.layers else "enrolled key",
        public_key_bytes=2*p.n, signature_bytes=p.n*p.words,
        chains_per_wots=p.chains, steps_per_chain=(1 << p.lg_w) - 1,
        source_sha256=sha(source), ir_sha256=sha(ir), byte_slices=changes,
        **checks,
    )
    if p.shake:
        return {"skeleton": dict(k=k, rows=rows, **body)}
    return dict(k=k, rows=rows, **body)


def measure_hash(work, tools, p, stock):
    prepare(work, p, fixture(p.name))
    source = work / "verify.compact"
    source.write_text(Verifier(p).build())
    subprocess.run([tools / "compactc", "--skip-zk", source, work / "managed"], check=True)
    ir = work / "managed/zkir/verify.zkir"
    changes = 0
    if not (stock or p.shake):
        ir.with_suffix(".original.zkir").write_bytes(ir.read_bytes())
        changes = optimise(ir, p.n)
    k, rows = measure_ir(tools / "zkir-v3", ir)
    checks = check_contract(work, ir)
    return hash_result(p, source, ir, k, rows, checks, changes)


def run(args, work, tools, versions):
    if args.algorithm in PROFILES:
        profile = PROFILES[args.algorithm]
        result = measure_hash(work, tools, profile, args.stock)
        if profile.shake and args.calibration:
            from shake_cost import project

            calibration = json.loads(args.calibration.read_text())
            if calibration["toolchain"] != versions:
                raise ValueError("SHAKE calibration used a different toolchain")
            result["projection"] = project(profile, result["skeleton"], calibration["hashes"])
    elif args.algorithm == "SHAKE256":
        from shake_cost import measure
        result = measure(work, tools)
    else:
        from fndsa import measure
        result = measure(work, tools, fixture(args.algorithm))
    data = {"algorithm": args.algorithm, "toolchain": versions, **result}
    body = json.dumps(data, indent=2) + "\n"
    if args.result:
        args.result.write_text(body)
    print(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("algorithm", choices=[*PROFILES, "SHAKE256", "FN-DSA-512", "FN-DSA-1024"])
    parser.add_argument("--toolchain", type=Path, help="reproduce with a specific Compact installation")
    parser.add_argument("--keep", type=Path, help="new directory for generated files")
    parser.add_argument("--result", type=Path)
    parser.add_argument("--calibration", type=Path, help="SHAKE256 results for SLH-DSA projections")
    parser.add_argument("--stock", action="store_true", help="keep compiler-expanded SHA2 truncations")
    args = parser.parse_args()
    tools, versions = toolchain(args.toolchain)
    if args.keep:
        args.keep.mkdir(parents=True)
        run(args, args.keep.resolve(), tools, versions)
    else:
        with tempfile.TemporaryDirectory() as tmp:
            run(args, Path(tmp), tools, versions)
