// Fixtures for the scanner used by the localnet privacy audit.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Buffer } from 'node:buffer';
import { auditSurfaces, fetchContractStateHex, fetchTxArtefacts, needlesFor, scan } from './observer.js';

const idA = 'a'.repeat(64);
const idB = 'a'.repeat(10) + 'b'.repeat(54);
const coin = {
  nonce: Uint8Array.from({ length: 32 }, (_, i) => i + 1),
  color: Uint8Array.from({ length: 32 }, (_, i) => 255 - i),
  value: 0x123456789abcdef0123456789abcdef0n,
};
const needles = needlesFor('fixture', coin);
const fields = { nonce: needles.nonceHex, color: needles.colorHex,
  valueBE: needles.valueHexBE, valueLE: needles.valueHexLE };

function indexerResponse(query: string, id: string, field = '00') {
  const transaction: Record<string, unknown> = { id, hash: id };
  if (query.includes(' contractActions ')) transaction.contractActions = [{ state: field }];
  else if (query.includes(' identifiers ')) transaction.identifiers = [field];
  else transaction.raw = field;
  return { data: { transactions: [transaction] } };
}

function mockIndexer(t: TestContext, response: (query: string, id: string) => unknown) {
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    return new Response(JSON.stringify(response(query, variables.offset.identifier)));
  });
}

for (const [field, hex] of Object.entries(fields)) {
  test(`${field} is detected in hex and base64 on every queried transaction surface`, async t => {
    for (const encoded of [hex, Buffer.from(hex, 'hex').toString('base64')]) {
      mockIndexer(t, (query, id) => indexerResponse(query, id, encoded));
      const { surfaces } = await fetchTxArtefacts(idA);
      for (const [surface, content] of Object.entries(surfaces)) {
        assert.equal(scan(content, needles)[field as keyof typeof fields], true, `${field} absent from ${surface}`);
      }
      t.mock.restoreAll();
    }
  });

  test(`${field} is detected inside base64 blobs at byte offsets 1 and 2`, async t => {
    for (const offset of [1, 2]) {
      const encoded = Buffer.concat([
        Buffer.alloc(offset, 0xa5), Buffer.from(hex, 'hex'), Buffer.from([0x5a, 0x6b]),
      ]).toString('base64');
      assert.equal(encoded.includes(Buffer.from(hex, 'hex').toString('base64')), false,
        'fixture must require decoded-byte scanning');
      mockIndexer(t, (query, id) => indexerResponse(query, id, encoded));
      const { surfaces } = await fetchTxArtefacts(idA);
      for (const [surface, content] of Object.entries(surfaces)) {
        assert.equal(scan(content, needles)[field as keyof typeof fields], true,
          `${field} absent from ${surface} at offset ${offset}`);
      }
      t.mock.restoreAll();
    }
  });
}

test('base64 scanning ignores near matches and encoded blobs embedded in prose', () => {
  for (const [field, hex] of Object.entries(fields)) {
    const changed = Buffer.from(hex, 'hex');
    changed[0] ^= 0xff;
    for (const offset of [1, 2]) {
      const nearMatch = Buffer.concat([Buffer.alloc(offset, 0xa5), changed, Buffer.from([0x5a, 0x6b])])
        .toString('base64');
      assert.equal(scan(JSON.stringify({ raw: nearMatch }), needles)[field as keyof typeof fields], false,
        `${field} falsely matched changed bytes at offset ${offset}`);

      const encoded = Buffer.concat([Buffer.alloc(offset, 0xa5), Buffer.from(hex, 'hex'), Buffer.from([0x5a, 0x6b])])
        .toString('base64');
      assert.equal(scan(JSON.stringify({ note: `embedded:${encoded}:text` }), needles)[field as keyof typeof fields], false,
        `${field} falsely decoded a prose fragment at offset ${offset}`);
    }
  }
});

test('indexer errors, missing data, and mismatched transactions fail closed', async t => {
  mockIndexer(t, () => ({ errors: [{ message: 'offline' }] }));
  await assert.rejects(fetchTxArtefacts(idA), /observer surface raw unavailable/);
  t.mock.restoreAll();
  mockIndexer(t, (query, _id) => indexerResponse(query, idB));
  await assert.rejects(fetchTxArtefacts(idA), /observer surface raw unavailable/);
  t.mock.restoreAll();
  mockIndexer(t, (query, id) => {
    const response = indexerResponse(query, id);
    if (query.includes(' contractActions ')) delete response.data.transactions[0].contractActions;
    return response;
  });
  await assert.rejects(fetchTxArtefacts(idA), /observer surface contractActions unavailable/);
});

test('public state must exist and have a binary serialization', async () => {
  const provider = (data: unknown) => ({ publicDataProvider: {
    queryContractState: async () => data === null ? null : { data },
  } });
  await assert.rejects(fetchContractStateHex(provider(null), 'account'), /state unavailable/);
  await assert.rejects(fetchContractStateHex(provider({ value: 7 }), 'account'), /could not be serialised/);
  assert.equal(await fetchContractStateHex(provider({ serialize: () => coin.nonce }), 'account'), needles.nonceHex);
});

test('audit keys retain full transaction identifiers', async t => {
  mockIndexer(t, (query, id) => indexerResponse(query, id));
  const providers = { publicDataProvider: { queryContractState: async () => ({ data: new Uint8Array([0xaa]) }) } };
  const audit = await auditSurfaces(providers, 'account', [idA, idB], needles);
  assert.equal(Object.keys(audit.leaks).length, 7);
  assert.ok(`tx:${idA}:raw` in audit.leaks);
  assert.ok(`tx:${idB}:raw` in audit.leaks);
});

test('coin field width and value range are validated', () => {
  assert.throws(() => needlesFor('bad', { ...coin, value: -1n }), /invalid coin description/);
  assert.throws(() => needlesFor('bad', { ...coin, value: 1n << 128n }), /invalid coin description/);
  assert.throws(() => needlesFor('bad', { ...coin, nonce: new Uint8Array(31) }), /invalid coin description/);
});
