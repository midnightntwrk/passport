// The manual lane generates the account proof only. Synthetic tree indices
// cannot support a native spend proof or an admission claim.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { AccountSim } from './sim.js';

export async function proveWithdrawal(sim: AccountSim, circuit: string, change: boolean): Promise<void> {
  const preimage = sim.lastProofPreimage;
  assert.ok(preimage?.length, `missing proof input for ${circuit}`);
  const arm = process.env.PASSPORT_PROVE_WITHDRAWALS;
  if (!arm || (arm !== '1' && !circuit.endsWith(`_${arm}`))) return;

  // Preimages contain private witness data. Use only the CI loopback service.
  const url = 'http://127.0.0.1:6300';
  assert.equal(process.env.PROOF_SERVER_URL, url);
  const { httpClientProvingProvider } = await import('@midnightntwrk/midnight-js-http-client-proof-provider');
  const { NodeZkConfigProvider } = await import('@midnightntwrk/midnight-js-node-zk-config-provider');
  // AccountSim uses bare circuit names, so resolve against the account alone.
  const path = fileURLToPath(new URL('../../contracts/managed/account', import.meta.url));
  const provider = httpClientProvingProvider(url, new NodeZkConfigProvider(path));
  const label = `${circuit} ${change ? 'change' : 'exact'}`;
  console.log(`withdrawal-start ${label}`);
  try {
    const proof = await provider.prove(preimage, circuit);
    assert.ok(proof.length, `empty proof for ${circuit}`);
  } catch (error) {
    // Never log the preimage, response body or exception in the public receipt.
    const reason = Number.isInteger(error?.status) ? `http-${error.status}`
      : error?.cause?.name === 'AbortError' ? 'aborted' : error?.cause ? 'transport' : 'provider';
    console.log(`withdrawal-failure ${reason}`);
    throw error;
  }
  console.log(`withdrawal-proof ${label}`);
}
