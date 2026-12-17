"""Optional fresh public fixtures. See the README for exact source revisions."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
from time import perf_counter

from Crypto.PublicKey import SLHDSA
from Crypto.Signature import slhdsa

from hash_based import TAG

ACCOUNT = bytes(range(32))
SUCCESSOR = bytes(range(32, 64))
MESSAGE = hashlib.sha256(TAG + ACCOUNT + (7).to_bytes(8, "little") + SUCCESSOR).digest()


def save(directory, name, public_key, signature):
    body = dict(algorithm=name, message=MESSAGE.hex(), public_key=public_key.hex(),
                signature=signature.hex())
    (directory / f"{name}.json").write_text(json.dumps(body, indent=2) + "\n")


def generate(directory, fndsa):
    directory.mkdir(parents=True)
    # Keep the signing keys in the originating process.
    js = """
    const fn = await import(process.argv[1]);
    const message = Buffer.from(process.argv[2], "hex");
    for (const logn of [9, 10]) {
        const {sign_key, verify_key} = fn.keygen(logn);
        const sig = fn.sign(sign_key, "", fn.ID_RAW, message);
        if (!fn.verify(sig, verify_key, "", fn.ID_RAW, message)) throw Error("FN-DSA");
        console.log(1 << logn, Buffer.from(verify_key).toString("hex"),
                    Buffer.from(sig).toString("hex"));
    }
    """
    for line in subprocess.check_output(
        ["node", "--input-type=module", "-e", js, fndsa.resolve().as_uri(), MESSAGE.hex()],
        text=True,
    ).splitlines():
        n, pk, sig = line.split()
        save(directory, f"FN-DSA-{n}", bytes.fromhex(pk), bytes.fromhex(sig))

    for suffix in ("SHA2-192s", "SHA2-256s", "SHAKE-192s", "SHA2-192-24", "SHAKE-192-24"):
        name = "SLH-DSA-" + suffix
        start = perf_counter()
        key = SLHDSA.generate(param_set=SLHDSA.ParamSet(name), threads=6)
        generated = perf_counter()
        signature = slhdsa.new(key, deterministic=True, threads=6).sign(MESSAGE)
        signed = perf_counter()
        slhdsa.new(key.public_key()).verify(MESSAGE, signature)
        save(directory, name, key.pk, signature)
        print(name, "keygen, sign seconds", generated - start, signed - generated, flush=True)


if __name__ == "__main__":
    generate(Path(sys.argv[1]), Path(sys.argv[2]))
