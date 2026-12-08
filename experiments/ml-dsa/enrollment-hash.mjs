// Compute exactly the Compact persistentHash<Vector<n, Field>> used by enrollment.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../wide-signatures/package.json", import.meta.url));
const rt = await import(require.resolve("@midnight-ntwrk/compact-runtime"));
const fields = JSON.parse(readFileSync(0, "utf8")).map(BigInt);
const type = new rt.CompactTypeVector(fields.length, rt.CompactTypeField);
if (process.argv[2] === "transient") {
  process.stdout.write(rt.transientHash(type, fields).toString());
} else {
  process.stdout.write(Buffer.from(rt.persistentHash(type, fields)).toString("hex"));
}
