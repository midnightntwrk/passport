// Execute the compiled entry point locally, then check its exact proof preimage.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [work, irPath, nativeChecker] = process.argv.slice(2);
const require = createRequire(path.join(work, "package.json"));
const rt = await import(require.resolve("@midnight-ntwrk/compact-runtime"));
const { check: wasmCheck } = await import(require.resolve("@midnightntwrk/zkir-v3"));
const { Contract, ledger } = await import(
  pathToFileURL(path.join(work, "managed/contract/index.js"))
);
const fixture = JSON.parse(readFileSync(path.join(work, "fixtures.json")));
const ir = readFileSync(irPath);
const provider = {
  lookupKey: async () => ({
    ir,
    proverKey: new Uint8Array(),
    verifierKey: new Uint8Array(),
  }),
};
// Large circuits can exceed the WASM evaluator's memory. Give the optional
// native checker exactly the same binary and serialised contract preimage.
async function check(preimage, keys) {
  if (!nativeChecker || keys !== provider) return wasmCheck(preimage, keys);
  const run = spawnSync(nativeChecker, [irPath], { input: preimage });
  if (run.error) throw run.error;
  if (run.status === 2) throw new Error(run.stderr.toString().trim());
  if (run.status !== 0) throw new Error("native checker failed: " + run.stderr);
}
const version = (name) =>
  JSON.parse(
    readFileSync(path.join(work, "node_modules", name, "package.json")),
  ).version;
const results = {
  runtime: version("@midnight-ntwrk/compact-runtime"),
  evaluator: version("@midnightntwrk/zkir-v3"),
};
let firstCertification;
for (const { name, statement, signature, hints, expectValid, initialCredential, certificationOpening } of fixture) {
  let position = 0;
  const take = (state, n) => {
    const start = position;
    position += n;
    return [state.privateState, hints.slice(start, position).map(BigInt)];
  };
  const contract = new Contract({
    chunk: (state) => take(state, 256),
    tail: (state) => take(state, hints.length % 256),
  });
  const coinPk = { bytes: new Uint8Array(32) };
  const constructorKey = certificationOpening ? initialCredential.slice(0, 2) : initialCredential;
  const initial = await contract.initialState(
    rt.createConstructorContext({}, coinPk),
    ...(constructorKey ? [constructorKey.map(BigInt)] : []),
  );
  const contractAddress = rt.sampleContractAddress();
  const contextFor = (circuitId, contractState) => rt.createCircuitContext({
    circuitId,
    contractAddress,
    coinPublicKeyOrZswapState: coinPk,
    contractState,
    privateState: {},
  });
  let state = initial.currentContractState;
  if (certificationOpening) {
    const opening = certificationOpening.map(BigInt);
    if (name === "valid") {
      await assert.rejects(
        contract.impureCircuits.verify(contextFor("verify", state), statement.map(BigInt), signature.map(BigInt)),
        /uncertified key/,
      );
      const badOpening = [...opening];
      badOpening[badOpening.length - 1] ^= 1n;
      await assert.rejects(
        contract.impureCircuits.certify(contextFor("certify", state), badOpening),
        /incorrect durable credential/,
      );
      results["uncertified cache / incorrect certification opening (contract)"] = "rejected";
    }
    const { context: certified } = await contract.impureCircuits.certify(contextFor("certify", state), opening);
    state = certified.callContext.currentQueryContext.state;
    if (name === "valid" || name === "second registered key") {
      const key = { ir: readFileSync(path.join(work, "managed/zkir/certify.bzkir")),
                    proverKey: new Uint8Array(), verifierKey: new Uint8Array() };
      const certProvider = { lookupKey: async () => key };
      const t = certified.callProofDataTrace.at(-1);
      const preimage = (input, rest) => rt.proofDataIntoSerializedPreimage(
        input, rest.output, rest.publicTranscript, rest.privateTranscriptOutputs, "certify"
      );
      await check(preimage(t.input, t), certProvider);
      results[`certification (${name})`] = "accepted";
      if (firstCertification) {
        await assert.rejects(check(preimage(t.input, firstCertification), certProvider),
                             /constraint|assert|equality/i);
        results["second key opening against first durable credential"] = "rejected by certification IR";
      } else {
        firstCertification = t;
      }
    }
  }
  const context = contextFor("verify", state);
  if (initialCredential) {
    assert.deepEqual(ledger(context.callContext.currentQueryContext.state).credential, initialCredential.map(BigInt));
  }
  if (initialCredential && name === "valid") {
    const wrongCredential = statement.map(BigInt);
    wrongCredential[0] ^= 1n;
    await assert.rejects(
      contract.impureCircuits.verify(context, wrongCredential, signature.map(BigInt)),
      /wrong registered key/,
    );
    assert.equal(position, 0);
    results["unregistered credential (contract)"] = "rejected by ledger credential check";
  }
  const { context: after } = await contract.impureCircuits.verify(
    context,
    statement.map(BigInt),
    signature.map(BigInt),
  );
  assert.equal(position, hints.length);
  assert.deepEqual(
    ledger(after.callContext.currentQueryContext.state).accepted,
    statement.map(BigInt),
  );
  const trace = after.callProofDataTrace.at(-1);
  const preimage = rt.proofDataIntoSerializedPreimage(
    trace.input,
    trace.output,
    trace.publicTranscript,
    trace.privateTranscriptOutputs,
    "verify",
  );
  if (expectValid ?? (name === "valid")) {
    await check(preimage, provider);
    results[name] = "accepted";
  } else {
    let rejection;
    try {
      await check(preimage, provider);
    } catch (err) {
      rejection = String(err);
    }
    assert.match(
      rejection ?? "",
      /constraint|assert|not equal|not satisfied|expected equality|bit bound failed/i,
    );
    results[name] = rejection;
  }
}
console.log(JSON.stringify(results));
