// Replay a valid native ECDSA call and an altered signature against each supplied binary.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as rt from "@midnight-ntwrk/compact-runtime";
import { check } from "@midnightntwrk/zkir-v3";

const [work, irDir] = process.argv.slice(2);
const { Contract } = await import(pathToFileURL(path.resolve(work, "managed/contract/index.js")));
const message = Buffer.from("Passport native ECDSA sizing control");
const digest = createHash("sha256").update(message).digest();
const integer = bytes => BigInt("0x" + bytes.toString("hex"));
const result = {};

const controls = [
  ["verify_k1", "secp256k1", rt.CompactTypeSecp256k1Scalar],
  ["verify_p256", "prime256v1", rt.CompactTypeSecp256r1Scalar],
];
for (const [entry, curve, scalar] of controls) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: curve });
  const jwk = publicKey.export({ format: "jwk" });
  const pk = {
    x: integer(Buffer.from(jwk.x, "base64url")),
    y: integer(Buffer.from(jwk.y, "base64url")),
    identity: false,
  };
  const raw = sign("sha256", message, { key: privateKey, dsaEncoding: "ieee-p1363" });
  const sig = { r: integer(raw.subarray(0, 32)), s: integer(raw.subarray(32)) };
  const probe = new Contract({});
  const coinPk = { bytes: new Uint8Array(32) };
  const initial = await probe.initialState(rt.createConstructorContext({}, coinPk));
  const context = rt.createCircuitContext({
    circuitId: entry,
    contractAddress: rt.sampleContractAddress(),
    coinPublicKeyOrZswapState: coinPk,
    contractState: initial.currentContractState,
    privateState: {},
  });
  const call = await probe.impureCircuits[entry](context, digest, sig, pk);
  const trace = call.context.callProofDataTrace.at(-1);
  const ir = readFileSync(path.resolve(irDir, entry + ".bzkir"));
  const provider = {
    lookupKey: async () => ({ ir, proverKey: new Uint8Array(), verifierKey: new Uint8Array() }),
  };
  const preimage = input => rt.proofDataIntoSerializedPreimage(
    input, trace.output, trace.publicTranscript, trace.privateTranscriptOutputs, entry,
  );
  await check(preimage(trace.input), provider);

  // Signature fields are private arguments. Keep the ledger digest, public transcript,
  // and all other arguments intact, and flip the low bit of the encoded s scalar.
  const offset = new rt.CompactTypeBytes(32).toValue(digest).length + scalar.toValue(sig.r).length;
  const original = scalar.toValue(sig.s);
  assert.deepEqual(trace.input.value.slice(offset, offset + original.length), original);
  const bad = { ...trace.input, value: Array.from(trace.input.value) };
  bad.value.splice(offset, original.length, ...scalar.toValue(sig.s ^ 1n));
  await assert.rejects(check(preimage(bad), provider), /assert|constraint|equality/i);
  result[entry] = { valid: "accepted", altered_signature: "rejected" };
}
console.log(JSON.stringify(result, null, 2));
