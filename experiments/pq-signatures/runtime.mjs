// Exercise generated JavaScript and, separately, the compiler's own binary IR.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [work, binaryPath] = process.argv.slice(2);
const require = createRequire(join(work, "package.json"));
const rt = await import(require.resolve("@midnight-ntwrk/compact-runtime"));
const { check } = await import(require.resolve("@midnightntwrk/zkir-v3"));
const { Contract, ledger } = await import(pathToFileURL(join(work, "managed/contract/index.js")));
const { profile: p, vector } = JSON.parse(readFileSync(join(work, "fixture.json")));
const { n, lg_w: bits } = p;
const recovery = p.layers === 1;
const bytes = (hex) => Uint8Array.from(Buffer.from(hex, "hex"));
const key = bytes(vector.public_key);
const seed = key.slice(0, n);
const root = key.slice(n);
const message = bytes(vector.message);
const signature = bytes(vector.signature);
const sig = Array.from({ length: signature.length / n }, (_, i) => signature.slice(i*n, (i+1)*n));
const account = Uint8Array.from({ length: 32 }, (_, i) => i);
const successor = account.map(x => x + 32);
const request = recovery ? successor : message;
const change = x => x.map((b, i) => i === 0 ? b ^ 1 : b);
const digits = (x, count, width) => Array.from({length: count}, (_, i) =>
  (x >> BigInt(width * (count - 1 - i))) & ((1n << BigInt(width)) - 1n));

// Only used by the SHAKE cost decomposition. These host hashes are NOT
// constrained by the skeleton. The SHA2 contracts use Compact built-ins.
const hashCalls = {};
const shake = (size, ...chunks) => {
  const input = Buffer.concat(chunks.flat(Infinity));
  const hash = createHash("shake256", { outputLength: size }).update(input).digest();
  const shape = input.length + "->" + size;
  hashCalls[shape] = (hashCalls[shape] ?? 0) + 1;
  return Uint8Array.from(hash);
};
const tweak = ({privateState}, ...args) => [privateState, shake(n, ...args)];
const witnesses = {
  octet: ({privateState}, x) => [privateState, digits(x, 8, 1)],
  checksum: ({privateState}, x) => [privateState, digits(x, p.check_digits, bits)],
  chainHash: tweak, wotsHash: tweak, pairHash: tweak, forsHash: tweak,
  messageHash: ({privateState}, r, seed, root, msg) =>
    [privateState, shake(p.m, r, seed, root, new Uint8Array(2), msg)],
};
const contract = new Contract(witnesses);
const coin = {bytes: new Uint8Array(32)};
const contractAddress = rt.sampleContractAddress();
async function initialise(pk = root, id = account, epoch = 7n) {
  const init = await contract.initialState(rt.createConstructorContext({}, coin),
    seed, pk, ...(recovery ? [id, epoch] : []));
  return init.currentContractState;
}
function verify(state, msg = request, proof = sig) {
  return contract.impureCircuits.verify(rt.createCircuitContext({
    circuitId: "verify", contractAddress, coinPublicKeyOrZswapState: coin,
    contractState: state, privateState: {},
  }), msg, proof);
}
const initial = await initialise();
const {context} = await verify(initial);
const calls = {...hashCalls};
const after = context.callContext.currentQueryContext.state;
assert.deepEqual(ledger(after).accepted, request);
if (recovery) assert.equal(ledger(after).epoch, 8n);
const tests = {valid: "accepted"};
async function reject(name, promise, reason = /signature mismatch/) {
  await assert.rejects(promise, reason);
  tests[name] = "rejected";
}
await reject(recovery ? "different successor" : "different challenge", verify(initial, change(request)));
await reject("different registered root", verify(await initialise(change(root))));
if (recovery) {
  await reject("different account", verify(await initialise(root, change(account))));
  await reject("replay after epoch change", verify(after));
}
if (!p.layers) {
  assert.equal(ledger(after).spent, true);
  await reject("second use", verify(after), /key already spent/);
}
const positions = p.layers ? {randomiser: 0, FORS: 1, WOTS: 1 + p.trees*(1+p.a),
  "authentication path": sig.length - 1} : {WOTS: 0, checksum: sig.length - 1};
for (const [label, index] of Object.entries(positions)) {
  const changed = sig.slice();
  changed[index] = change(sig[index]);
  await reject("changed " + label, verify(initial, request, changed));
}
const trace = context.callProofDataTrace.at(-1);
const ir = readFileSync(binaryPath);
const provider = {lookupKey: async () => ({ir, proverKey: new Uint8Array(), verifierKey: new Uint8Array()})};
function evaluate(input) {
  return check(rt.proofDataIntoSerializedPreimage(input, trace.output, trace.publicTranscript,
    trace.privateTranscriptOutputs, "verify"), provider);
}
await evaluate(trace.input);
const binary = {valid: "accepted"};
const input = structuredClone(trace.input);
// Input atoms are [request, signature[0], ..., signature[last]].
assert.equal(input.value.length, sig.length + 1);
input.value[1 + positions.WOTS] = change(sig[positions.WOTS]);
if (p.shake) {
  // Negative control. Holding the unchecked SHAKE transcript fixed must
  // demonstrate why the size of this skeleton alone is misleading.
  await evaluate(input);
  binary["changed WOTS"] = "accepted with unchecked SHAKE transcript";
} else {
  await assert.rejects(evaluate(input), /constraint|assert|equal|not satisfied/i);
  binary["changed WOTS"] = "rejected";
}
console.log(JSON.stringify({contract: tests, binary_ir: binary, shake_calls: calls}));
