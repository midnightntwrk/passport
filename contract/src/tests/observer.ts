// Observer surfaces and the coin-artefact scanner (MIP-0012 testing 1 and
// 5). An observer can fetch raw transactions from the indexer and the
// contract's public state; the scanner looks for a coin's nonce bytes,
// color bytes, and value bytes (16-byte u128 windows, both endiannesses)
// in everything so fetched.

import { Buffer } from 'node:buffer';

import { indexerUrl } from '../wallet/capture.js';
import { bytesToHex } from '../wallet/hex.js';
import type { PlainCoin } from '../wallet/inbox.js';

const isHex = (value: unknown): value is string =>
  typeof value === 'string' && value.length % 2 === 0 && /^(0x)?[0-9a-f]+$/i.test(value);
const normalise = (value: string) => value.replace(/^0x/i, '').toLowerCase();

/** Query the three surfaces together so all observations refer to the same transaction. */
export async function fetchTxArtefacts(
  txId: string,
): Promise<{ surfaces: Record<string, string>; probes: string[] }> {
  // midnight-js returns a 33-byte identifier or, for some calls, a 32-byte
  // transaction hash. The indexer's numeric id identifies neither.
  const expected = normalise(txId);
  if (!isHex(txId) || ![64, 66].includes(expected.length)) throw new Error('invalid transaction identifier or hash');
  const byHash = expected.length === 64;
  const offset = byHash ? { hash: expected } : { identifier: expected };
  const query = `query ObserverTransaction($offset: TransactionOffset!) {
    transactions(offset: $offset) {
      hash raw
      contractActions { state }
      ... on RegularTransaction { identifiers }
    }
  }`;
  const res = await fetch(indexerUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { offset } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`observer indexer returned HTTP ${res.status}`);
  const body: any = await res.json();
  const rows = body?.data?.transactions;
  if (body?.errors?.length || !Array.isArray(rows)) throw new Error('invalid observer indexer response');
  // Offset queries may include later transactions. Never scan a neighbouring row.
  const matches = rows.filter(row => byHash
    ? isHex(row?.hash) && normalise(row.hash) === expected
    : Array.isArray(row?.identifiers) && row.identifiers.some((id: string) => isHex(id) && normalise(id) === expected));
  if (matches.length !== 1) throw new Error(`expected one matching transaction for ${txId}`);
  const { raw, contractActions, identifiers } = matches[0];
  if (!isHex(raw)) throw new Error('raw transaction unavailable');
  if (!Array.isArray(contractActions) || !contractActions.length || !contractActions.every(action => isHex(action?.state))) {
    throw new Error('contract action state unavailable');
  }
  if (!Array.isArray(identifiers) || !identifiers.length || !identifiers.every(isHex)) {
    throw new Error('transaction identifiers unavailable');
  }
  const surfaces = { raw, contractActions: JSON.stringify(contractActions), identifiers: JSON.stringify(identifiers) };
  const probes = Object.entries(surfaces).map(([name, value]) => `${name}: ok (${value.length} chars)`);
  return { surfaces, probes };
}

/** The contract's public state as one observer-visible hex string. */
export async function fetchContractStateHex(providers: any, address: string): Promise<string> {
  const state = await providers.publicDataProvider.queryContractState(address);
  if (!state) throw new Error(`public contract state unavailable at ${address}`);
  // In the pinned SDK, ContractState serializes the ledger. Its data field
  // is a ChargedState wrapper whose JSON does not contain the ledger bytes.
  const bytes = state.serialize?.() ?? (state.data instanceof Uint8Array ? state.data : state.data?.serialize?.());
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('public contract state could not be serialised');
  return Buffer.from(bytes).toString('hex');
}

export interface Needles {
  label: string;
  nonceHex: string;
  colorHex: string;
  valueHexBE: string;
  valueHexLE: string;
}

export function needlesFor(label: string, coin: PlainCoin): Needles {
  if (coin.nonce.length !== 32 || coin.color.length !== 32 || coin.value < 0n || coin.value >= 1n << 128n) {
    throw new Error('invalid coin description for observer scan');
  }
  const be = Buffer.alloc(16);
  let v = coin.value;
  for (let i = 15; i >= 0; i--) { be[i] = Number(v & 0xffn); v >>= 8n; }
  const le = Buffer.from(be).reverse();
  return {
    label,
    nonceHex: bytesToHex(coin.nonce),
    colorHex: bytesToHex(coin.color),
    valueHexBE: be.toString('hex'),
    valueHexLE: le.toString('hex'),
  };
}

export function scan(haystackHexOrJson: string, needles: Needles): Record<string, boolean> {
  const h = haystackHexOrJson.toLowerCase();
  return {
    nonce: h.includes(needles.nonceHex.toLowerCase()),
    color: h.includes(needles.colorHex.toLowerCase()),
    valueBE: h.includes(needles.valueHexBE.toLowerCase()),
    valueLE: h.includes(needles.valueHexLE.toLowerCase()),
  };
}

export function anyHit(hits: Record<string, boolean>): boolean {
  return Object.values(hits).some(Boolean);
}

/** Does any observer surface of `txIds` + the contract state leak `coin`? */
export async function auditSurfaces(
  providers: any,
  contractAddress: string,
  txIds: string[],
  needles: Needles,
): Promise<{ leaks: Record<string, Record<string, boolean>>; leaked: boolean; probes: string[] }> {
  const leaks: Record<string, Record<string, boolean>> = {};
  const probes: string[] = [];
  for (const txId of txIds) {
    const { surfaces, probes: p } = await fetchTxArtefacts(txId);
    probes.push(...p.map((x) => `${txId}: ${x}`));
    for (const [surface, content] of Object.entries(surfaces)) {
      leaks[`tx:${txId}:${surface}`] = scan(content, needles);
    }
  }
  const stateHex = await fetchContractStateHex(providers, contractAddress);
  leaks['contractState'] = scan(stateHex, needles);
  const leaked = Object.values(leaks).some(anyHit);
  return { leaks, leaked, probes };
}
