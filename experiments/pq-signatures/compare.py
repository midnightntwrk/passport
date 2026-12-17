"""Recompute the Markdown comparison from the local measurements."""

import json

from benchmark import HERE, PROFILES
from shake_cost import project

RESULTS = HERE / "results"
ML = HERE.parent / "ml-dsa"


def read(path):
    return json.loads(path.read_text())


def comparison():
    calibration = read(RESULTS / "SHAKE256.json")
    versions = calibration["toolchain"]
    for path in sorted(RESULTS.glob("*.json")):
        row = read(path)
        if row["toolchain"] != versions:
            raise ValueError(f"{path}: inconsistent toolchain")
        name = row["algorithm"]
        if name == "SHAKE256":
            continue
        if "skeleton" in row:
            skeleton = row["skeleton"]
            costs = project(PROFILES[name], skeleton, calibration["hashes"])
            yield (name, "projected", skeleton["signature_bytes"],
                   costs["estimated_rows"], costs["estimated_k"])
        else:
            label = "stock" if path.stem.endswith("-stock") else "measured"
            yield name, label, row["signature_bytes"], row["rows"], row["k"]
    for suite, size in ((65, 3309), (87, 4627)):
        for path, label in ((ML / f"enrolled-{suite}.json", "enrolled"),
                            (ML / "minocrab" / f"direct-{suite}.json", "tuned"),
                            (ML / "minocrab" / f"cached-{suite}.json", "certified")):
            row = read(path)
            for field in ("compactc", "zkir", "runtime", "evaluator"):
                observed = row.get(field, row["contract_checks"].get(field))
                if observed != versions[field]:
                    raise ValueError(f"{path}: different {field}")
            yield row["algorithm"], label, size, row["rows"], row["k"]


if __name__ == "__main__":
    print("| Verifier | Profile | Signature (B) | Rows | k |")
    print("|---|---|---:|---:|---:|")
    for name, profile, size, rows, k in comparison():
        print(f"| {name} | {profile} | {size:,} | {rows:,} | {k} |")
