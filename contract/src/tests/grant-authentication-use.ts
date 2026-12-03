// Exercise the compiled ACC with valid signatures and the amendment's point and
// scalar refusal vectors. All calls below use the same unconsumed ledger state.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createCallContext, createCircuitContext } from '@midnight-ntwrk/compact-runtime';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberLE } from '@noble/curves/utils.js';
import { AccountSim } from './sim.js';
import { Contract, pureCircuits as c } from '../wallet/contract.js';
import { hexToBytes, bytesToHex } from '../wallet/hex.js';
import { JubjubDevice, JubjubGrantee, K256Grantee } from '../wallet/signer.js';
import { makeWitnesses, type GrantAuthenticationWitness } from '../wallet/witnesses.js';

const vectors = JSON.parse(readFileSync(new URL('../../../docs/mps-mip/mips/grant-authentication-signing-vectors.json',
  import.meta.url), 'utf8'));
const { fixture: f } = vectors;
const addr = (hex: string) => ({ bytes: hexToBytes(hex) });
const point = (hex: string) => ({ x: bytesToNumberLE(hexToBytes(hex.slice(0, 64))),
  y: bytesToNumberLE(hexToBytes(hex.slice(64))) });
const network = hexToBytes(f.deployment_tag), op = hexToBytes(f.operation), digest = hexToBytes(f.args_hash);
const opening = { origin_hash: hexToBytes(f.origin_hash), slot: BigInt(f.slot), salt: new Uint8Array(32).fill(37),
  c0: addr(f.immediate_caller), c1: { bytes: new Uint8Array(32) }, count: 1n };
for (const v of vectors.vectors) {
  const rest = [hexToBytes(v.grant_id), BigInt(f.issued_at), network, opening.c0, op, digest, BigInt(f.nonce)] as const;
  const h = v.arm === 'v1' ? c.challenge_auth_grant_use_with_jubjub(addr(f.self), point(v.R_xy_le),
    point(v.pk_xy_le), ...rest, BigInt(v.grind_nonce)) : c.challenge_auth_grant_use_with_k256(addr(f.self),
    { ...point(v.pk_xy_le), identity: false }, ...rest);
  assert.equal(bytesToHex(h), v.challenge, v.arm);
}

const sim = await AccountSim.create({ initialRecoveryPk: new JubjubDevice(8n).pk, initialWrap: new Uint8Array(64),
  vetoWindowSeconds: 60n, networkContext: network });
const self = { bytes: sim.address };
const policy = c.derive_auth_grant_policy(self, opening.salt, op, opening.count, opening.c0, opening.c1);
const scope = c.derive_auth_grant_scope_digest(self, network, policy, 0n);
for (const grantee of [new JubjubGrantee(1n), new K256Grantee(1n)]) {
  const id = grantee.grantId(sim.address, opening.origin_hash, opening.slot);
  await sim.authorised('issue_auth_grant', (ctx, owner) => (r, grind) =>
    c.challenge_issue_auth_grant_with_jubjub(self, r, owner.pk, id, scope, ctx.authNonce, grind),
    [id, op, opening.count, opening.c0, opening.c1, 0n, opening.salt]);
  const record = sim.ledger().auth_grants.lookup(id);
  const args = [id, record.issued_at, network, opening.c0, op, digest, record.nonce] as const;
  const circuit = `authenticate_with_grant_${grantee.arm}`;
  const run = (witnesses: ReturnType<typeof makeWitnesses>) => {
    const context = createCircuitContext({ circuitId: circuit, contractAddress: sim.addressHex,
      coinPublicKeyOrZswapState: sim.coinPk, contractState: sim.state, privateState: sim.privateState, time: sim.now });
    context.callContext = createCallContext(circuit, sim.addressHex, sim.coinPk, sim.state, sim.privateState, sim.now,
      undefined, { tag: 'contract', address: f.immediate_caller });
    context.queryContexts[sim.addressHex] = context.callContext.currentQueryContext;
    return new Contract(witnesses).provableCircuits[circuit](context, id, op, digest);
  };
  async function check(input: GrantAuthenticationWitness) { await run(makeWitnesses(input)); }
  if (grantee.arm === 'jubjub') {
    const proof = { ...grantee.sign((r, grind) => c.challenge_auth_grant_use_with_jubjub(self, r, grantee.pk,
      ...args, grind)), opening };
    await check(proof);
    for (const field of ['pk', 'sig_r'] as const) {
      const witnesses = makeWitnesses(proof);
      const good = witnesses.auth_grant_cofactor_chain;
      witnesses.auth_grant_cofactor_chain = (ctx, x, y) => {
        const [state, chain] = good(ctx, x, y);
        if (x === proof[field].x && y === proof[field].y) chain[2][0] += 1n;
        return [state, chain];
      };
      await assert.rejects(async () => run(witnesses), /cofactor chain/, `cofactor opening for ${field}`);
    }
    for (const v of vectors.jubjub_refusals) {
      // The published c refusal changes grind_nonce in its own signed fixture.
      // In the fresh account state, use the first suffix whose hash exceeds r.
      if (v.field === 'grind_nonce') {
        let grind = proof.grind_nonce + 1n;
        const order = 0x0e7db4ea6533afa906673b0101343b00a6682093ccc81082d0970e5ed6f72cb7n;
        while (bytesToNumberLE(c.challenge_auth_grant_use_with_jubjub(self, proof.sig_r, grantee.pk,
          ...args, grind)) < order) grind++;
        await assert.rejects(() => check({ ...proof, grind_nonce: grind }), /challenge scalar/, v.name);
      } else if (v.field === 's') {
        await assert.rejects(() => check({ ...proof, sig_s: bytesToNumberLE(hexToBytes(v.replacement_le)) }),
          /response scalar/, v.name);
      } else {
        const key = v.field === 'R' ? 'sig_r' : 'pk';
        assert.ok(['R', 'pk'].includes(v.field), v.field);
        const replacement = point(v.replacement_le);
        const witnesses = makeWitnesses({ ...proof, [key]: replacement });
        // Feed the original valid chain to Compact so these refusal cases
        // exercise the circuit even when the host cannot decode the new point.
        const chain = witnesses.auth_grant_cofactor_chain;
        witnesses.auth_grant_cofactor_chain = (ctx, x, y) =>
          x === replacement.x && y === replacement.y ? chain(ctx, proof[key].x, proof[key].y) : chain(ctx, x, y);
        await assert.rejects(async () => run(witnesses), /coordinate|identity|cofactor/, v.name);
      }
    }
  } else {
    const { pk, sig } = grantee.sign(c.challenge_auth_grant_use_with_k256(self, grantee.pk, ...args));
    const proof = { arm: 'k256' as const, opening, pk, sig };
    await check(proof);
    await check({ ...proof, sig: { r: sig.r, s: secp256k1.Point.Fn.ORDER - sig.s } });
    for (const v of vectors.k1_refusals) {
      if (v.field === 'pk') {
        const pk = { ...point(v.replacement_le), identity: v.identity };
        await assert.rejects(() => check({ ...proof, pk }), /coordinate|identity|curve|range|pk|Secp256k1/i, v.name);
      } else {
        assert.ok(['r', 's'].includes(v.field), v.field);
        await assert.rejects(() => check({ ...proof,
          sig: { ...sig, [v.field]: bytesToNumberLE(hexToBytes(v.replacement_le)) } }), /scalar|range|sig/i, v.name);
      }
    }
  }
}

// Inspect the production ZKIR. Each constructed point must use precisely the
// x and y constrained by the final affine doubling, before any curve decoding.
interface Instruction {
  op: string; output?: string; inputs?: string[]; a?: string; b?: string; bit?: string; cond?: string;
}
for (const arm of ['jubjub', 'k256']) {
  const ir = JSON.parse(readFileSync(new URL(
    `../../contracts/managed/account/zkir/authenticate_with_grant_${arm}.zkir`, import.meta.url), 'utf8'));
  assert.deepEqual(ir.inputs.map(({ name }) => name.split('.')[0]),
    ['%grant_id', '%grant_id', '%operation', '%operation', '%args_hash', '%args_hash']);
  if (arm === 'k256') continue;
  const instructions: Instruction[] = ir.instructions;
  const producers = new Map(instructions.filter(i => i.output).map(i => [i.output, i]));
  const constructors = instructions.filter(i => i.op === 'from_coordinates');
  assert.equal(constructors.length, 2, 'both Jubjub points must be constructed from checked coordinates');
  for (const constructor of constructors) {
    const [x, y] = constructor.inputs;
    const boundInEquation = (condition: string, coordinate: string) => {
      const equality = producers.get(condition);
      if (equality?.op !== 'test_eq') return false;
      return [equality.a, equality.b].some(id => {
        const product = producers.get(id);
        return product?.op === 'mul' && [product.a, product.b].includes(coordinate);
      });
    };
    const bound = instructions.slice(0, instructions.indexOf(constructor)).some(instruction => {
      if (instruction.op !== 'assert') return false;
      const both = producers.get(instruction.cond);
      return both?.op === 'cond_select' && both.b === '0x00' &&
        boundInEquation(both.bit, x) && boundInEquation(both.a, y);
    });
    assert.ok(bound, `missing cofactor equality on both original coordinates of ${constructor.output}`);
  }
}
console.log('Grant authentication use passed both production challenges, point and scalar refusals, both k256 S forms, and emitted coordinate constraints.');
