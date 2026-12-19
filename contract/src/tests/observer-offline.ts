import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { ChargedState, CompactTypeBytes, ContractState, StateValue } from '@midnight-ntwrk/compact-runtime';
import { auditSurfaces, fetchContractStateHex, fetchTxArtefacts, needlesFor, scan } from './observer.js';

// This recorded deposit's SDK identifier is the fourth of four. The hash is
// different. Only the raw and action-state payloads below are synthetic.
const { details } = JSON.parse(readFileSync(new URL('../../evidence/cust-4-custody-discovery.json', import.meta.url), 'utf8'));
const deposit = details.enumeratedActions.find(action => action.entryPoint === 'deposit_shielded');
const row = { hash: deposit.txHash, identifiers: deposit.identifiers, raw: 'cafe', contractActions: [{ state: '01' }] };
const coin = {
  nonce: new Uint8Array(32).fill(0xab),
  color: new Uint8Array(32).fill(0xcd),
  value: 0x123456789abcdef0123456789abcdef0n,
};
const needles = needlesFor('fixture', coin);

function mockIndexer(t: TestContext, response: (offset: unknown) => unknown) {
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    assert.match(query, /\.\.\. on RegularTransaction\s*\{\s*identifiers\s*\}/);
    return Response.json(response(variables.offset));
  });
}

test('selects the recorded deposit by SDK identifier or hash and excludes neighbouring rows', async t => {
  const other = { ...row, hash: 'ff'.repeat(32), identifiers: ['00' + 'ff'.repeat(32)], raw: needles.nonceHex };
  const offsets = [];
  mockIndexer(t, offset => {
    offsets.push(offset);
    return { data: { transactions: [other, row] } };
  });
  for (const id of [details.depositTx, '0x' + deposit.txHash.toUpperCase()]) {
    const { surfaces } = await fetchTxArtefacts(id);
    assert.equal(surfaces.raw, row.raw);
    assert.deepEqual(JSON.parse(surfaces.identifiers), deposit.identifiers);
  }
  assert.deepEqual(offsets, [{ identifier: details.depositTx }, { hash: deposit.txHash }]);
});

for (const [field, hex] of Object.entries({
  nonce: 'ab'.repeat(32), color: 'cd'.repeat(32),
  valueBE: '123456789abcdef0123456789abcdef0', valueLE: 'f0debc9a78563412f0debc9a78563412',
})) {
  test(`detects ${field} independently on each transaction surface and in serialized public state`, async t => {
    const padded = '00' + hex.toUpperCase().padEnd(64, '0');
    const transaction = { ...row };
    mockIndexer(t, () => ({ data: { transactions: [transaction] } }));
    for (const surface of ['raw', 'contractActions', 'identifiers']) {
      Object.assign(transaction, row, {
        [surface]: surface === 'raw' ? padded : surface === 'contractActions'
          ? [...row.contractActions, { state: padded }] : [...row.identifiers, padded],
      });
      const { surfaces } = await fetchTxArtefacts(details.depositTx);
      for (const [name, content] of Object.entries(surfaces)) {
        assert.equal(scan(content, needles)[field], name === surface, `${field} on ${name}`);
      }
    }
    const state = new ContractState();
    const type = new CompactTypeBytes(hex.length / 2);
    state.data = new ChargedState(StateValue.newCell({
      alignment: type.alignment(), value: type.toValue(Buffer.from(hex, 'hex')),
    }));
    const providers = { publicDataProvider: { queryContractState: async () => state } };
    assert.ok(scan(await fetchContractStateHex(providers, 'account'), needles)[field]);
  });
}

test('incomplete, ambiguous and failed queries cannot produce a clean scan', async t => {
  let body: unknown;
  mockIndexer(t, () => body);
  for (const transactions of [
    [], [row, row], [{ ...row, identifiers: deposit.identifiers.slice(0, 3) }],
    [{ ...row, raw: '' }], [{ ...row, raw: 'invalid' }], [{ ...row, identifiers: null }],
    [{ ...row, contractActions: [] }], [{ ...row, contractActions: [{ state: '01' }, {}] }],
  ]) {
    body = { data: { transactions } };
    await assert.rejects(fetchTxArtefacts(details.depositTx), /matching transaction|unavailable/);
  }
  body = { data: { transactions: [row] }, errors: [{ message: 'partial response' }] };
  await assert.rejects(fetchTxArtefacts(details.depositTx), /invalid observer indexer response/);
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await assert.rejects(fetchTxArtefacts(details.depositTx), /HTTP 503/);
});

test('public state must be present and serializable', async () => {
  for (const state of [null, { data: {} }, { serialize: () => new Uint8Array() }]) {
    const providers = { publicDataProvider: { queryContractState: async () => state } };
    await assert.rejects(fetchContractStateHex(providers, 'account'), /public contract state/);
  }
});

test('a later transaction with the same prefix cannot overwrite an earlier hit', async t => {
  const first = '00' + 'aa'.repeat(32);
  const second = '00' + 'aa'.repeat(4) + 'bb'.repeat(28);
  mockIndexer(t, ({ identifier }: { identifier: string }) => ({ data: { transactions: [{
    ...row, identifiers: [identifier], raw: identifier === first ? needles.nonceHex : '00',
  }] } }));
  const providers = { publicDataProvider: { queryContractState: async () => new ContractState() } };
  const result = await auditSurfaces(providers, 'account', [first, second], needles);
  assert.equal(result.leaked, true);
  assert.equal(result.leaks[`tx:${first}:raw`].nonce, true);
  assert.equal(result.leaks[`tx:${second}:raw`].nonce, false);
});
