"""Package the original schema-5 account runtime and its seven payment verifiers."""

import argparse
import gzip
import hashlib
import io
import json
import tarfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("managed", type=Path, help="schema-5 contracts/managed/account")
parser.add_argument("--check", action="store_true", help="compare with the committed archive")
args = parser.parse_args()
inventory = json.loads((root / "evidence/unshielded-contract-payments/keys.json").read_bytes())
manifest_bytes = (args.managed / "compiler/contract-manifest.json").read_bytes()
if hashlib.sha256(manifest_bytes).hexdigest() != inventory["manifest"]["sha256"]:
    parser.error("expected the keyed Compact 0.35.0 manifest in the schema-5 payment inventory")
manifest = json.loads(manifest_bytes)

metadata = {
    "name": "passport-reference-account-schema5",
    "version": "5.0.0",
    "private": True,
    "type": "module",
    "main": "./contract/index.js",
    "types": "./contract/index.d.ts",
    "license": "Apache-2.0",
    "peerDependencies": {"@midnight-ntwrk/compact-runtime": "0.20.0"},
}
files = {
    "package.json": (json.dumps(metadata, indent=2) + "\n").encode(),
    "LICENCE": (root.parent / "LICENCE").read_bytes(),
}
names = ["contract/index.js", "contract/index.d.ts", "contract/index.js.map"]
names.extend("keys/" + circuit["name"] + ".verifier" for circuit in inventory["circuits"]
             if circuit["name"] == "deposit_unshielded" or circuit["name"].startswith("withdraw_"))
for name in names:
    directory, filename = name.split("/")
    data = (args.managed / name).read_bytes()
    if hashlib.sha256(data).hexdigest() != manifest[directory][filename]["hash"]:
        parser.error(f"{name} differs from the original compiler manifest")
    files[name] = data

output = io.BytesIO()
with gzip.GzipFile(fileobj=output, mode="wb", mtime=0) as zipped:
    with tarfile.open(fileobj=zipped, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, data in sorted(files.items()):
            entry = tarfile.TarInfo("package/" + name)
            entry.size = len(data)
            archive.addfile(entry, io.BytesIO(data))
target = root / "vendor/passport-reference-account-schema5.tgz"
if args.check:
    if target.read_bytes() != output.getvalue():
        parser.error("packaged runtime differs from the verified compiler output")
else:
    target.parent.mkdir(exist_ok=True)
    target.write_bytes(output.getvalue())
