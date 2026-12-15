// Observer surfaces and the coin-artefact scanner (MIP-0012 testing 1 and
// 5). An observer can fetch raw transactions from the indexer and the
// contract's public state; the scanner looks for a coin's nonce bytes,
// color bytes, and value bytes (16-byte u128 windows, both endiannesses)
// in everything so fetched.

import { Buffer } from 'node:buffer';

import { indexerUrl } from '../wallet/capture.js';
import { bytesToHex } from '../wallet/hex.js';
import type { PlainCoin } from '../wallet/inbox.js';

/** Fetch every observer-readable representation of a transaction. */
export async function fetchTxArtefacts(
  txId: string,
): Promise<{ surfaces: Record<string, string>; probes: string[] }> {
  if (!/^(0x)?[0-9a-fA-F]+$/.test(txId)) throw new Error('invalid transaction identifier');
  const expected = txId.replace(/^0x/, '').toLowerCase();
  const probes: string[] = [];
  const surfaces: Record<string, string> = {};
  const fieldSets = [
    ['raw', '{ raw }'],
    ['contractActions', '{ contractActions { __typename ... on ContractCall { state } ... on ContractDeploy { state } } }'],
    ['identifiers', '{ identifiers }'],
  ] as const;
  for (const [name, selection] of fieldSets) {
    const query = `
      query($offset: TransactionOffset!) {
        transactions(offset: $offset) ${selection.replace('{', '{ id hash ')}
      }`.trim();
    try {
      const res = await fetch(indexerUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables: { offset: { identifier: txId.replace(/^0x/, '') } } }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const body: any = await res.json();
      if (body?.errors?.length) {
        throw new Error(`GraphQL error ${JSON.stringify(body.errors[0]?.message ?? '').slice(0, 120)}`);
      }
      const transactions = body?.data?.transactions;
      if (!Array.isArray(transactions) || transactions.length !== 1) {
        throw new Error(`${name}: expected one transaction`);
      }
      const t = transactions[0];
      const reported = [t?.id, t?.hash]
        .filter((value): value is string => typeof value === 'string')
        .map(value => value.replace(/^0x/, '').toLowerCase());
      if (!reported.includes(expected)) throw new Error(`${name}: transaction identifier mismatch`);
      if (name === 'raw' && !t.raw) throw new Error('raw transaction unavailable');
      if (name === 'contractActions' && !Array.isArray(t.contractActions)) {
        throw new Error('contract actions unavailable');
      }
      if (name === 'identifiers' && !Array.isArray(t.identifiers)) {
        throw new Error('transaction identifiers unavailable');
      }
      surfaces[name] = JSON.stringify(t);
      probes.push(`${name}: ok (${surfaces[name].length} chars)`);
    } catch (e: any) {
      throw new Error(`observer surface ${name} unavailable for ${txId}`, { cause: e });
    }
  }
  return { surfaces, probes };
}

/** The contract's public state as one observer-visible hex string. */
export async function fetchContractStateHex(providers: any, address: string): Promise<string> {
  const state = await providers.publicDataProvider.queryContractState(address);
  if (!state) throw new Error(`public contract state unavailable at ${address}`);
  const data: any = state.data;
  const bytes = data instanceof Uint8Array ? data : data?.serialize?.();
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error(`public contract state could not be serialised at ${address}`);
  }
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
  const decodedBlobs: Buffer[] = [];
  const first = haystackHexOrJson.trimStart()[0];
  if (first === '{' || first === '[' || first === '"') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(haystackHexOrJson);
    } catch {
      // Keep the existing text scan for non-JSON observer input.
    }
    if (parsed !== undefined) {
      const pending: unknown[] = [parsed];
      while (pending.length > 0) {
        const value = pending.pop();
        if (typeof value === 'string') {
          // Decode only complete, canonical base64 values. Searching arbitrary
          // substrings would mistake prose or adjacent JSON values for blobs.
          if (value.length >= 22
            && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/.test(value)) {
            const bytes = Buffer.from(value, 'base64');
            if (bytes.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '')) {
              decodedBlobs.push(bytes);
            }
          }
        } else if (value !== null && typeof value === 'object') {
          for (const child of Object.values(value)) pending.push(child);
        }
      }
    }
  }
  const present = (hex: string) => h.includes(hex.toLowerCase())
    || h.includes(Buffer.from(hex, 'hex').toString('base64').toLowerCase())
    || decodedBlobs.some(bytes => bytes.includes(Buffer.from(hex, 'hex')));
  return {
    nonce: present(needles.nonceHex),
    color: present(needles.colorHex),
    valueBE: present(needles.valueHexBE),
    valueLE: present(needles.valueHexLE),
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
