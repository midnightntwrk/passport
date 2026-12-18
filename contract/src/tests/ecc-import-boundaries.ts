// Characterize current client import behavior. No contract changes, network,
// proofs or signature-forgery claims; malformed input rejection is explicit.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateEncKeyPair, sealInboxEntry, openInboxEntry } from '../wallet/inbox.js';
import { hexToBytes } from '../wallet/hex.js';
import { deviceAtId, K256Device, K256Grantee } from '../wallet/signer.js';
import { pureCircuits } from '../wallet/contract.js';

type Row = { boundary: string; input: string; accepted: boolean; expectedAccepted: boolean; detail: string };
const rows: Row[] = [];
function accepts<T>(boundary: string, input: string, action: () => T, verify: (value: T) => void, detail: string) {
  // Positive assertions intentionally propagate; they cannot count as rejection.
  const value = action();
  verify(value);
  rows.push({ boundary, input, accepted: true, expectedAccepted: true, detail });
  console.log(`PASS ${boundary}: ${input}: accepted`);
  return value;
}
function rejects(boundary: string, input: string, action: () => unknown, pattern: RegExp) {
  // Catch only the API call; expectation assertions remain outside the catch.
  let thrown: unknown;
  let didThrow = false;
  try { action(); } catch (error) { didThrow = true; thrown = error; }
  assert(didThrow, `${boundary}: ${input}: unexpectedly accepted`);
  const detail = String(thrown);
  assert.match(detail, pattern);
  rows.push({ boundary, input, accepted: false, expectedAccepted: false, detail });
  console.log(`PASS ${boundary}: ${input}: rejected`);
}

const pair = generateEncKeyPair();
const coin = { nonce: new Uint8Array(32), color: new Uint8Array(32), value: 42n };
const normal = accepts('X25519 sealing', '32-byte generated recipient',
  () => sealInboxEntry(pair.publicKey, coin),
  entry => assert.deepEqual(openInboxEntry(pair.secretKey, entry), coin),
  'Generated recipient and original secret round-trip the complete coin.');
rejects('X25519 sealing', '31-byte truncated recipient',
  () => sealInboxEntry(pair.publicKey.slice(0, 31), coin), /X25519 keys must be exactly 32 bytes/);
rejects('X25519 sealing', '33-byte recipient with trailing 0x63',
  () => sealInboxEntry(new Uint8Array([...pair.publicKey, 99]), coin), /X25519 keys must be exactly 32 bytes/);
// Opening is a total reader: malformed material returns null instead of throwing.
accepts('X25519 opening', '33-byte secret with trailing 0x63 returns null',
  () => openInboxEntry(new Uint8Array([...pair.secretKey, 99]), normal),
  decoded => assert.equal(decoded, null), 'Overlong secret is skipped.');
accepts('X25519 opening', '31-byte truncated secret returns null',
  () => openInboxEntry(pair.secretKey.slice(0, 31), normal),
  decoded => assert.equal(decoded, null), 'Invalid secret is skipped.');
accepts('X25519 opening', 'unrelated generated secret returns null',
  () => openInboxEntry(generateEncKeyPair().secretKey, normal),
  decoded => assert.equal(decoded, null), 'Independent-key authentication control.');

for (const [input, expected] of [
  ['00a1ff', [0, 161, 255]], ['0x00a1ff', [0, 161, 255]],
] as const) {
  accepts('hex import', input, () => hexToBytes(input),
    decoded => assert.deepEqual([...decoded], [...expected]),
    `Valid hex decodes to the expected bytes: ${JSON.stringify(expected)}.`);
}
for (const input of ['zz', '1z', 'z1']) {
  rejects('hex import', input, () => hexToBytes(input), /invalid hex encoding/);
}
rejects('hex import', 'odd-length abc', () => hexToBytes('abc'), /odd-length hex/);

const address = new Uint8Array(32).fill(31);
for (const Signer of [K256Device, K256Grantee]) {
  rejects('secp256k1 secret import', `${Signer.name}: zero`,
    () => new Signer(0n), /signing secret must be greater than zero and less than the curve order/);
  const entry = (signer: K256Device | K256Grantee) => signer instanceof K256Device
    ? deviceAtId(signer, 0n).entryAt(address, 0n, 0n) : signer.grantId(address, new Uint8Array(32), 0n);
  // Raw malformed points keep the pure-circuit check independent of the
  // client constructor's validation of secret imports.
  const identity = { x: 0n, y: 0n, identity: true };
  rejects('secp256k1 commitment derivation', `${Signer.name}: identity`,
    () => Signer === K256Device
      ? pureCircuits.derive_device_entry_with_k256({ bytes: address }, identity, 0n, 0n, 0n)
      : pureCircuits.derive_grant_id_with_k256({ bytes: address }, identity, 0n, new Uint8Array(32), 0n),
    /cannot extract|identity/i);
  accepts('secp256k1 commitment derivation', `${Signer.name}: valid scalar 5`,
    () => entry(new Signer(5n)), bytes => assert.equal(bytes.length, 32),
    'Valid nonzero-secret commitment control succeeds.');
}

const root = new URL('../../', import.meta.url);
const sha = (path: string) => createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex');
const evidence = process.env.EVIDENCE_DIR
  ? resolve(process.env.EVIDENCE_DIR)
  : mkdtempSync(join(tmpdir(), 'passport-ecc-import-boundaries-'));
mkdirSync(evidence, { recursive: true });
const output = join(evidence, 'import-boundaries.json');
writeFileSync(output, JSON.stringify({
  completed: true, runAt: new Date().toISOString(), node: process.version,
  scope: 'Current reference client import characterization with valid controls. No contract changes, proofs, live node, browser-wallet or authorization-bypass claims. Reader null results are marked as accepted API calls, not accepted malformed credentials.',
  sourceSha256: Object.fromEntries([
    'src/tests/ecc-import-boundaries.ts', 'src/wallet/inbox.ts', 'src/wallet/hex.ts',
    'src/wallet/signer.ts', 'src/wallet/contract.ts', 'contracts/account.compact',
    'contracts/account-p256.compact', 'contracts/webauthn.compact',
  ].map(path => [path, sha(path)])),
  generatedSha256: sha('contracts/managed/account/contract/index.js'),
  lockfileSha256: sha('package-lock.json'), rows,
}, null, 2) + '\n');
console.log(`Import boundary checks complete: ${rows.length}/${rows.length} expectations matched.`);
console.log(`Receipt: ${output}`);
