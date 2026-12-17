"""Measure a complete, single-signature Compact/ZKIR contract entry point."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from circuit import Circuit, NATIVE, Unsatisfied
import ecdsa

HERE = Path(__file__).resolve().parent


def select_toolchain(directory):
    if directory is None:
        subprocess.run(["compact", "update"], check=True)
        home = Path(os.environ.get("COMPACT_DIRECTORY", Path.home() / ".compact"))
        directory = (home / "bin/compactc").resolve(strict=True).parent
    compiler = directory / "compactc"
    runtime = subprocess.check_output(
        [compiler, "--runtime-version"], text=True
    ).strip()
    ledger = subprocess.check_output([compiler, "--ledger-version"], text=True).strip()
    if not ledger.startswith("zkir-"):
        raise ValueError(f"Unexpected compiler ledger version {ledger!r}")
    required = {
        "@midnight-ntwrk/compact-runtime": runtime,
        "@midnightntwrk/zkir-v3": ledger.removeprefix("zkir-"),
    }
    pinned = json.loads((HERE / "package.json").read_text())["dependencies"]
    changed = [
        f"{name}@{ver}" for name, ver in required.items() if pinned.get(name) != ver
    ]
    if changed:
        subprocess.run(
            ["npm", "install", "--save-exact", *changed], cwd=HERE, check=True
        )
    return directory


def compile_entry(work, compiler, public, private, hints=0, credential_width=0, certification=None):
    declarations = []
    calls = []
    if hints:
        chunks, tail = divmod(hints, 256)
        if chunks:
            declarations.append("witness chunk(): Vector<256, Field>;")
            calls.append(f"  for (const i of 0..{chunks}) {{ chunk(); }}")
        if tail:
            declarations.append(f"witness tail(): Vector<{tail}, Field>;")
            calls.append("  tail();")
    registration = []
    authorize = []
    if credential_width:
        credential_type = f"Vector<{credential_width}, Field>"
        registration = [
            f"export ledger credential: {credential_type};",
            f"constructor(key: {credential_type}) {{ credential = disclose(key); }}",
        ]
        fields = ", ".join(f"statement[{i}]" for i in range(credential_width))
        authorize = [f'  assert(credential == disclose([{fields}]), "wrong registered key");']
        if certification:
            registration = [certification["source"]]
            authorize.insert(0, certification["check"])
    source = work / "entry.compact"
    source.write_text(
        "\n".join(
            [
                "pragma language_version >= 0.27.0;",
                "import CompactStandardLibrary;",
                f"export ledger accepted: Vector<{public}, Field>;",
                *registration,
                *declarations,
                f"export circuit verify(statement: Vector<{public}, Field>, sig: Vector<{private}, Field>): [] {{",
                *authorize,
                *calls,
                "  accepted = disclose(statement);",
                "}",
            ]
        )
        + "\n"
    )
    subprocess.run(
        [compiler, "--skip-zk", source, work / "managed"],
        check=True,
    )
    return json.loads((work / "managed/zkir/verify.zkir").read_text())


def fixture(name, words, public, hints, length):
    # Padding after the first unsatisfied instruction supplies a complete
    # transcript to the runtime even for a deliberately invalid signature.
    assert len(hints) <= length
    return dict(
        name=name,
        statement=list(map(str, words[:public])),
        signature=list(map(str, words[public:])),
        hints=list(map(str, hints + [0] * (length - len(hints)))),
    )


def profile(curve):
    vector = json.loads((HERE / "vectors.json").read_text())[curve]
    if curve == "Ed448":
        import ed448

        words, public = ed448.input_words(vector)
        return words, public, public + 57, ed448.verify
    params = json.loads((HERE / "nist.json").read_text())[curve]
    domain = {key: int(v, 16) for key, v in params.items()}
    words, public = ecdsa.input_words(curve, vector, domain)
    return words, public, public + public // 3, lambda c: ecdsa.verify(c, curve, domain)


def measure_ir(zkir, file):
    proc = subprocess.run(
        [zkir, "mock-compile", file],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    print(proc.stdout, flush=True)
    proc.check_returncode()
    k, rows = map(int, re.search(r"k=(\d+), rows=(\d+)", proc.stdout).groups())
    return k, rows


def save_result(args, result):
    body = json.dumps(result, indent=2)
    print(body)
    if args.result:
        args.result.write_text(body + "\n")


def run(args, work):
    curve = args.curve
    compactc, zkir = (args.toolchain / name for name in ("compactc", "zkir-v3"))
    if curve == "controls":
        subprocess.run(
            [compactc, "--skip-zk", HERE / "controls.compact", work / "managed"],
            check=True,
        )
        result = {
            "compactc": subprocess.check_output(
                [compactc, "--version"], text=True
            ).strip(),
            "zkir": subprocess.check_output([zkir, "--version"], text=True).strip(),
        }
        for name in ("verify_k1", "verify_p256"):
            ir = work / "managed/zkir" / (name + ".zkir")
            k, rows = measure_ir(zkir, ir)
            result[name] = {
                "k": k,
                "rows": rows,
                "ir_sha256": hashlib.sha256(ir.read_bytes()).hexdigest(),
            }
        save_result(args, result)
        return

    words, public, signature_index, verify = profile(curve)
    cases = []
    for name, index in [
        ("altered digest or message", public - 1),
        ("altered signature scalar", signature_index),
    ]:
        changed = words.copy()
        changed[index] ^= 1
        cases.append((name, changed, False))
    result = measure_entry(work, args.toolchain, words, public, verify, cases)
    save_result(args, {"curve": curve, **result})


def measure_entry(
    work, toolchain, words, public, verify, cases, credential_width=0,
    certification=None, optimize_ir=None, witness_tail=0, circuit_factory=Circuit,
    native_checker=None,
):
    """Size a verifier and check independent input transcripts against its binary IR."""
    compactc, zkir = (toolchain / name for name in ("compactc", "zkir-v3"))
    arity = len(words) - witness_tail
    size = arity - public
    shell = compile_entry(work, compactc, public, size, credential_width=credential_width,
                          certification=certification)

    def make_circuit(stream, entry, inputs):
        circuit = circuit_factory(stream, entry, inputs[:arity])
        # The tuned verifier takes the expanded key as advice, binds its
        # digest to the ledger and constrains the unpacked coefficients.
        for n in inputs[arity:]:
            circuit.witness.append(n)
            field = circuit.output("private_input", n, type=NATIVE, guard=None)
            circuit.inputs.append(field)
        return circuit

    valid = make_circuit(None, shell, words)
    verify(valid)
    count = len(valid.witness)
    fixtures = [fixture("valid", words[:arity], public, valid.witness, count)]
    for name, changed, expect_valid in cases:
        probe = make_circuit(None, shell, changed)
        try:
            verify(probe)
        except Unsatisfied:
            if expect_valid:
                raise
        else:
            if not expect_valid:
                raise AssertionError(f"Verifier accepted negative fixture {name!r}")
            assert len(probe.witness) == count
        fixtures.append({
            **fixture(name, changed[:arity], public, probe.witness, count),
            "expectValid": expect_valid,
        })

    # Compile the JS/ledger entry that supplies the private transcript. Replace
    # its free private_input reads with reads interleaved with their constraints.
    entry = compile_entry(work, compactc, public, size, count, credential_width, certification)
    advice = [i for i in entry["instructions"] if i["op"] == "private_input"]
    assert len(advice) == count
    assert all(i["type"] == "Scalar<BLS12-381>" and i["guard"] is None for i in advice)
    entry["instructions"] = [
        i for i in entry["instructions"] if i["op"] != "private_input"
    ]
    assert entry == shell
    file = work / "managed/zkir/verify.zkir"
    with file.open("w") as stream:
        c = make_circuit(stream, entry, words)
        verify(c)
        c.finish()
    assert c.witness == valid.witness
    optimization = {}
    instruction_count = c.count
    if optimize_ir:
        instruction_count, optimization = optimize_ir(file)
    digest = hashlib.sha256()
    with file.open("rb") as ir:
        for block in iter(lambda: ir.read(1 << 20), b""):
            digest.update(block)
    print(f"{instruction_count:,} instructions. Measuring with zkir-v3.", flush=True)
    k, rows = measure_ir(zkir, file)
    certification_size = {}
    if certification:
        certify_file = file.with_name("certify.zkir")
        cert_k, cert_rows = measure_ir(zkir, certify_file)
        certification_size["certification"] = {
            "k": cert_k, "rows": cert_rows,
            "ir_sha256": hashlib.sha256(certify_file.read_bytes()).hexdigest(),
        }

    (work / "package.json").write_text('{"type":"module"}\n')
    (work / "node_modules").symlink_to(HERE / "node_modules", target_is_directory=True)
    for item in fixtures:
        if credential_width:
            item["initialCredential"] = item["statement"][:credential_width]
        if certification:
            item["certificationOpening"] = certification["openings"][tuple(item["initialCredential"])]
    (work / "fixtures.json").write_text(json.dumps(fixtures))
    command = ["node", HERE / "runtime.mjs", work, file.with_suffix(".bzkir")]
    if native_checker:
        command.append(native_checker)
    checked = subprocess.check_output(command, text=True)
    return dict(
        k=k,
        rows=rows,
        instructions=instruction_count,
        private_hint_fields=count,
        ir_sha256=digest.hexdigest(),
        contract_checks=json.loads(checked),
        compactc=subprocess.check_output([compactc, "--version"], text=True).strip(),
        zkir=subprocess.check_output([zkir, "--version"], text=True).strip(),
        **certification_size,
        **optimization,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("curve", choices=["P384", "P521", "Ed448", "controls"])
    parser.add_argument(
        "--toolchain",
        type=Path,
        help="use an explicit installation instead of refreshing the latest stable compiler",
    )
    parser.add_argument(
        "--keep",
        type=Path,
        help="create this new directory and retain the compiled contract and test witnesses",
    )
    parser.add_argument("--result", type=Path)
    args = parser.parse_args()
    args.toolchain = select_toolchain(args.toolchain)
    if args.keep:
        args.keep.mkdir(parents=True)
        run(args, args.keep.resolve())
    else:
        with tempfile.TemporaryDirectory() as tmp:
            run(args, Path(tmp))
