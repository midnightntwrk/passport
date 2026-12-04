// Generate public, independently checked test vectors using Node/OpenSSL.
import { generateKeyPairSync, sign, verify, createHash } from "node:crypto";
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const msg = createHash("sha256")
  .update("Midnight wide signature sizing")
  .digest();
const vectors = {};
for (const [name, curve, hash] of [
  ["P384", "secp384r1", "sha384"],
  ["P521", "secp521r1", "sha512"],
  ["Ed448", "ed448", null],
]) {
  const ed = name === "Ed448";
  const { publicKey, privateKey } = ed
    ? generateKeyPairSync("ed448")
    : generateKeyPairSync("ec", { namedCurve: curve });
  const options = (key) => (ed ? key : { key, dsaEncoding: "ieee-p1363" });
  const sig = sign(hash, msg, options(privateKey));
  if (!verify(hash, msg, options(publicKey), sig))
    throw Error("reference signature rejected");
  const jwk = publicKey.export({ format: "jwk" });
  vectors[name] = {
    message: hex(msg),
    signature: hex(sig),
    x: hex(Buffer.from(jwk.x, "base64url")),
  };
  if (!ed)
    Object.assign(vectors[name], {
      y: hex(Buffer.from(jwk.y, "base64url")),
      digest: createHash(hash).update(msg).digest("hex"),
    });
}
console.log(JSON.stringify(vectors, null, 2));
