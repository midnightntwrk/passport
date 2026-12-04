"""Apply upstream MinoCrab passes, size the result, and replay a retained contract."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

HERE = Path(__file__).resolve().parent
SHARED = HERE.parent.parent / "wide-signatures"
sys.path.insert(0, str(SHARED))
from measure import measure_ir, select_toolchain


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as source:
        for part in iter(lambda: source.read(1 << 20), b""):
            h.update(part)
    return h.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("contract", type=Path, help="directory retained by benchmark.py --keep")
    parser.add_argument("output", type=Path, help="new directory for the optimized IR and result")
    parser.add_argument("--passes-bin", type=Path, default=HERE / "target/release/ml-dsa-minocrab-pass")
    parser.add_argument("--toolchain", type=Path, help="reproduce with a specific installation")
    parser.add_argument("--result", type=Path, help="also copy the JSON result to this file")
    args = parser.parse_args()
    tools = select_toolchain(args.toolchain)
    compiler, zkir = tools / "compactc", tools / "zkir-v3"
    args.output.mkdir(parents=True)
    contract = args.contract.resolve()
    source = contract / "managed/zkir/verify.zkir"
    output = args.output / "verify.zkir"
    counts = json.loads(subprocess.check_output([args.passes_bin, source, output], text=True))
    k, rows = measure_ir(zkir, output)
    checks = subprocess.check_output(
        ["node", SHARED / "runtime.mjs", contract, output.with_suffix(".bzkir")], text=True
    )
    lock = (HERE / "Cargo.lock").read_text()
    revision = re.search(r'git\+https://github\.com/sig-net/minocrab[^#]*#([0-9a-f]{40})', lock)
    if revision is None:
        raise ValueError("missing MinoCrab git revision in Cargo.lock")
    result = {
        "minocrab_revision": revision.group(1),
        "input_ir_sha256": digest(source),
        "ir_sha256": digest(output),
        "instructions_after_each_pass": counts,
        "k": k,
        "rows": rows,
        "contract_checks": json.loads(checks),
        "compactc": subprocess.check_output([compiler, "--version"], text=True).strip(),
        "zkir": subprocess.check_output([zkir, "--version"], text=True).strip(),
    }
    encoded = json.dumps(result, indent=2) + "\n"
    (args.output / "result.json").write_text(encoded)
    if args.result:
        args.result.write_text(encoded)
    print(encoded, end="")


if __name__ == "__main__":
    main()
