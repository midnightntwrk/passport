// Exercise the compiled ACC with valid signatures and the amendment's point and
// scalar refusal vectors. Successful simulations leave the grant available
// for comparison against the same signature or the next real issuance.
import { approvalDomain } from '../wallet/approval.js';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  ChargedState, CompactTypeBytes, CompactTypeUnsignedInteger, createCallContext, createCircuitContext,
  StateValue, type PublicAddress,
} from '@midnight-ntwrk/compact-runtime';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberLE } from '@noble/curves/utils.js';
import { AccountSim } from './sim.js';
import { Contract, ledger, pureCircuits as c } from '../wallet/contract.js';
import { hexToBytes, bytesToHex } from '../wallet/hex.js';
import {
  deviceAtId,
  JubjubDevice, JubjubGrantee, K256Grantee, jubjubChallenges, jubjubGrantChallenges, k256GrantChallenges,
  grantAuthArgs, openingOf, readOnlyScope, scopeArgs, scopeDigest, spendScope,
} from '../wallet/signer.js';
import { makeWitnesses, type GrantAuthenticationWitness } from '../wallet/witnesses.js';
import { k256SignDataFixture } from './k256-fixtures.js';

const vectors = JSON.parse(readFileSync(new URL('../../../docs/mps-mip/mips/grant-authentication-signing-vectors.json',
  import.meta.url), 'utf8'));
const { fixture: f } = vectors;
const addr = (hex: string) => ({ bytes: hexToBytes(hex) });
const point = (hex: string) => ({ x: bytesToNumberLE(hexToBytes(hex.slice(0, 64))),
  y: bytesToNumberLE(hexToBytes(hex.slice(64))) });
const network = hexToBytes(f.deployment_tag), op = hexToBytes(f.operation), digest = hexToBytes(f.args_hash);
const initialOpening = { origin_hash: hexToBytes(f.origin_hash), slot: BigInt(f.slot), salt: new Uint8Array(32).fill(37),
  c0: addr(f.immediate_caller), c1: { bytes: new Uint8Array(32) }, count: 1n };
for (const v of vectors.vectors) {
  const rest = [hexToBytes(v.grant_id), BigInt(f.issued_at), network, initialOpening.c0, op, digest, BigInt(f.nonce)] as const;
  const h = v.arm === 'v1' ? c.challenge_auth_grant_use_with_jubjub(addr(f.self), point(v.R_xy_le),
    point(v.pk_xy_le), ...rest, BigInt(v.grind_nonce)) : c.challenge_auth_grant_use_with_k256(addr(f.self),
    { ...point(v.pk_xy_le), identity: false }, ...rest);
  assert.equal(bytesToHex(h), v.challenge, v.arm);
}

// Synthesize only the counter-exhaustion boundary. Preserve every other field
// and use the generated ledger getter to check the exact resulting record.
function withNonce(state: ChargedState, id: Uint8Array, value: bigint): ChargedState {
  const keyType = new CompactTypeBytes(32), count = new CompactTypeUnsignedInteger((1n << 64n) - 1n, 8);
  const key = { alignment: keyType.alignment(), value: keyType.toValue(id) };
  const array = (values: StateValue[]) => values.reduce((a, v) => a.arrayPush(v), StateValue.newArray());
  let matched = 0;
  const rows = state.state.asArray().map(row => array(row.asArray().map(field => {
    const map = field.asMap();
    const record = map?.get(key);
    if (!record) return field;
    const encoded = record.asCell();
    // The issuer index has the same grant ID but stores only the device ID.
    if (encoded.value.length === 1) return field;
    assert.equal(encoded.value.length, 7);
    const updated = [...encoded.value];
    updated[3] = count.toValue(value)[0];
    matched++;
    return StateValue.newMap(map.insert(key, StateValue.newCell({ ...encoded, value: updated })));
  })));
  assert.equal(matched, 1);
  return new ChargedState(array(rows));
}

interface Overrides { caller?: PublicAddress | null; operation?: Uint8Array; argsHash?: Uint8Array; time?: number;
  grantId?: Uint8Array; arm?: 'jubjub' | 'k256' }

for (const grantee of [new JubjubGrantee(1n), new K256Grantee(1n)]) {
  const recovery = new JubjubDevice(8n);
  const sim = await AccountSim.create({ initialRecoveryPk: recovery.pk, initialWrap: new Uint8Array(64),
    vetoWindowSeconds: 60n, networkContext: network });
  const fundedColor = new Uint8Array(32).fill(91);
  const fundedAmount = (1n << 65n) + 17n;
  await sim.call('deposit_unshielded', fundedColor, fundedAmount);
  const self = { bytes: sim.address };
  let owner = sim.device;
  const expiry = BigInt(sim.now + 500);
  let opening = initialOpening;
  const issueDigest = (salt: Uint8Array) => c.derive_auth_grant_scope_digest(self, network,
    c.derive_auth_grant_policy(self, salt, op, opening.count, opening.c0, opening.c1), expiry);
  const id = grantee.grantId(sim.address, opening.origin_hash, opening.slot);
  const issue = () => {
    opening = { ...opening, salt: new Uint8Array(randomBytes(32)) };
    const scope = issueDigest(opening.salt);
    return sim.authorised('issue_auth_grant', (ctx, device) => (r, grind) =>
      c.challenge_issue_auth_grant_with_jubjub(approvalDomain(ctx, 'grant', id), r, device.pk, id, scope, ctx.authNonce, grind),
      [id, op, opening.count, opening.c0, opening.c1, expiry, opening.salt], owner);
  };
  const revoke = () => sim.authorised('revoke_grant', (ctx, device) => jubjubChallenges.revokeGrant(ctx, device.pk, id),
    [id], owner);
  await issue();
  const record = sim.ledger().auth_grants.lookup(id);
  function sign(signedNetwork = network): GrantAuthenticationWitness {
    const live = sim.ledger().auth_grants.lookup(id);
    const fields = [id, live.issued_at, signedNetwork, opening.c0, op, digest, live.nonce] as const;
    return grantee.arm === 'jubjub'
      ? { ...grantee.sign((r, grind) => c.challenge_auth_grant_use_with_jubjub(self, r, grantee.pk, ...fields, grind)), opening }
      : { ...grantee.sign(c.challenge_auth_grant_use_with_k256(self, grantee.pk, ...fields)), opening };
  }
  const args = [id, record.issued_at, network, opening.c0, op, digest, record.nonce] as const;
  const run = (witnesses: ReturnType<typeof makeWitnesses>, overrides: Overrides = {}) => {
    const circuit = `authenticate_with_grant_${overrides.arm ?? grantee.arm}` as const;
    const clock = overrides.time ?? sim.now;
    const caller = overrides.caller === undefined ? { tag: 'contract' as const, address: f.immediate_caller } : overrides.caller;
    const context = createCircuitContext({ circuitId: circuit, contractAddress: sim.addressHex,
      coinPublicKeyOrZswapState: sim.coinPk, contractState: sim.state, privateState: sim.privateState, time: clock });
    context.callContext = createCallContext(circuit, sim.addressHex, sim.coinPk, sim.state, sim.privateState, clock,
      undefined, caller ?? undefined);
    context.queryContexts[sim.addressHex] = context.callContext.currentQueryContext;
    return new Contract(witnesses).provableCircuits[circuit](context, overrides.grantId ?? id, overrides.operation ?? op, overrides.argsHash ?? digest);
  };
  function check(input: GrantAuthenticationWitness, overrides?: Overrides) { return run(makeWitnesses(input), overrides); }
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
    // `check` commits nothing, so the two calls above are the control for the same challenge.
    const signData = k256SignDataFixture(grantee.sk, c.challenge_auth_grant_use_with_k256(self, grantee.pk, ...args));
    for (const s of [signData.s, secp256k1.Point.Fn.ORDER - signData.s]) {
      await assert.rejects(async () => check({ ...proof, sig: { r: signData.r, s } }),
        { message: 'failed assert: invalid authentication signature' }, 'connector signature');
    }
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
  const original = sign();
  await assert.rejects(() => check({ ...original, opening: { ...opening, origin_hash: new Uint8Array(32).fill(9) } }), /id mismatch/);
  if (original.arm === 'jubjub') {
    await assert.rejects(() => check({ ...original, pk: new JubjubGrantee(2n).pk }), /id mismatch/);
    const k1 = new K256Grantee(7n);
    const otherArm = { ...k1.sign(c.challenge_auth_grant_use_with_k256(self, k1.pk, ...args)), opening };
    await assert.rejects(() => check(otherArm, { arm: k1.arm }), /id mismatch/);
  } else {
    await assert.rejects(() => check({ ...original, pk: new K256Grantee(2n).pk }), /id mismatch/);
    const envelope1 = new K256Grantee(grantee.sk, 1n);
    const opaqueId = envelope1.grantId(sim.address, opening.origin_hash, opening.slot);
    const opaqueSalt = new Uint8Array(randomBytes(32));
    const opaqueScope = issueDigest(opaqueSalt);
    await sim.authorised('issue_auth_grant', (ctx, device) => (r, grind) =>
      c.challenge_issue_auth_grant_with_jubjub(approvalDomain(ctx, 'grant', opaqueId), r, device.pk, opaqueId, opaqueScope, ctx.authNonce, grind),
      [opaqueId, op, opening.count, opening.c0, opening.c1, expiry, opaqueSalt], owner);
    const opaque = sim.ledger().auth_grants.lookup(opaqueId);
    const h = c.challenge_auth_grant_use_with_k256(self, envelope1.pk, opaqueId, opaque.issued_at, network,
      opening.c0, op, digest, opaque.nonce);
    const opaqueProof = { ...envelope1.sign(h), opening: { ...opening, salt: opaqueSalt } };
    await assert.rejects(() => check(opaqueProof, { grantId: opaqueId }), /id mismatch/);
  }
  // Even an independently valid withdrawal signature needs an ordinary grant.
  const color = new Uint8Array(32), recipient = new Uint8Array(32).fill(8);
  const spend = spendScope({ withdrawUnshielded: true, expiresAt: 0n, color, cap: 2n });
  const spendOpening = openingOf(spend, opening.salt, opening.origin_hash, opening.slot);
  const spendContext = { contractAddress: sim.address, grantId: id, issuedAt: record.issued_at, grantNonce: 0n };
  const spending = grantee.arm === 'jubjub'
    ? grantee.sign(jubjubGrantChallenges.withdrawUnshielded(spendContext, grantee.pk, color, 1n, recipient))
    : grantee.sign(k256GrantChallenges.withdrawUnshielded(spendContext, grantee.pk, color, 1n, recipient));
  await assert.rejects(() => sim.call(`withdraw_unshielded_with_grant_${grantee.arm}`,
    color, 1n, { bytes: recipient }, ...grantAuthArgs(spendOpening, spending)), /unknown grant/);
  assert.equal(sim.ledger().auth_grants.lookup(id).nonce, 0n);
  const admitted = await check(original, { time: Number(expiry - 1n) });
  assert.equal(ledger(admitted.context.callContext.currentQueryContext.state).unshielded_balances.lookup(fundedColor), fundedAmount);
  await assert.rejects(() => check(original, { time: Number(expiry) }), /expired/);
  for (const caller of [null, { tag: 'user' as const, address: f.immediate_caller },
    { tag: 'contract' as const, address: '33'.repeat(32) }]) {
    await assert.rejects(() => check(original, { caller }), /contract caller|outside authentication audience/);
  }
  await assert.rejects(() => check(sign(new Uint8Array(32).fill(3))), /signature|challenge scalar/);
  await assert.rejects(() => check(original, { operation: new Uint8Array(32) }), /empty authentication operation/);
  await assert.rejects(() => check(original, { operation: new Uint8Array(32).fill(3) }), /policy mismatch/);
  await assert.rejects(() => check(original, { argsHash: new Uint8Array(32).fill(3) }), /signature|challenge scalar/);
  await assert.rejects(() => check({ ...original, opening: { ...opening, salt: new Uint8Array(32) } }), /policy mismatch/);
  await assert.rejects(() => check({ ...original, opening: { ...opening, slot: 2n } }), /id mismatch/);
  const damaged = original.arm === 'k256' ? { ...original, sig: { ...original.sig, s: 1n } }
    : { ...original, sig_s: (original.sig_s + 1n) % 0x0e7db4ea6533afa906673b0101343b00a6682093ccc81082d0970e5ed6f72cb7n };
  await assert.rejects(() => check(damaged), /signature/);
  const before = sim.state, max = (1n << 64n) - 1n;
  sim.state = withNonce(before, id, max - 1n);
  const lastUse = await check(sign());
  sim.state = lastUse.context.callContext.currentQueryContext.state;
  assert.deepEqual(sim.ledger().auth_grants.lookup(id), { ...record, nonce: max });
  await assert.rejects(() => check(sign()), /authentication grant nonce exhausted/);
  sim.state = before;
  await revoke();
  const ordinarySalt = new Uint8Array(randomBytes(32));
  await sim.authorised('issue_grant', (ctx, device) => jubjubChallenges.issueGrant(ctx, device.pk, id, scopeDigest(ordinarySalt, spend), spend.read),
    [id, ...scopeArgs(spend), ordinarySalt], owner);
  assert.ok(sim.ledger().grants.lookup(id).active);
  assert.equal(sim.ledger().auth_grants.member(id), false);
  await assert.rejects(() => check(original), /unknown authentication grant/);
  await revoke();
  await issue();
  assert.ok(sim.ledger().auth_grants.lookup(id).issued_at > record.issued_at);
  assert.equal(sim.ledger().auth_grants.lookup(id).nonce, 0n);
  // Supply the valid new policy opening to isolate the old issuance signature.
  await assert.rejects(() => check({ ...original, opening }), /signature|challenge scalar/);
  const beforeRevokeAll = sign();
  await sim.authorised('revoke_all_grants', (ctx, device) => jubjubChallenges.revokeAllGrants(ctx, device.pk), [], owner);
  await assert.rejects(() => check(original), /unknown authentication grant/);
  // Ordinary read and spend grants can occupy the same id. Neither is eligible for use here.
  for (const ordinary of [readOnlyScope({ expiresAt: 0n, readPkHash: new Uint8Array(32).fill(5) }),
    spendScope({ expiresAt: 0n, withdrawUnshielded: true, color: new Uint8Array(32), cap: 2n, perCallCap: 1n })]) {
    await sim.authorised('issue_grant', (ctx, device) =>
      jubjubChallenges.issueGrant(ctx, device.pk, id, scopeDigest(opening.salt, ordinary), ordinary.read),
      [id, ...scopeArgs(ordinary), opening.salt], owner);
    assert.ok(sim.ledger().grants.lookup(id).active);
    await assert.rejects(() => check(original), /unknown authentication grant/);
    await revoke();
  }
  await issue();
  await assert.rejects(() => check({ ...beforeRevokeAll, opening }), /signature|challenge scalar/);
  const beforeRecovery = sign();
  await check(beforeRecovery);
  const successor = JubjubDevice.generate();
  await sim.recoverSubmit(recovery, successor, new JubjubDevice(9n).pk, BigInt(sim.now + 1));
  sim.advanceTime(65);
  await sim.call('recover_finalise');
  await assert.rejects(() => check(beforeRecovery), /stale authentication grant|unknown authentication grant/);
  owner = deviceAtId(successor, 0n);
  sim.adoptRecoveredDevice(owner);
  await issue();
  assert.equal(sim.ledger().auth_grants.lookup(id).nonce, 0n);
  await assert.rejects(() => check({ ...beforeRecovery, opening }), /signature|challenge scalar/);
  await check(sign());
}

// Inspect the production ZKIR. Each constructed point must use precisely the
// x and y constrained by the final affine doubling, before any curve decoding.
interface Instruction {
  op: string; output?: string; outputs?: string[]; inputs?: string[]; type?: string; a?: string; b?: string; bit?: string; cond?: string;
}
for (const arm of ['jubjub', 'k256']) {
  const ir = JSON.parse(readFileSync(new URL(
    `../../contracts/managed/account/zkir/authenticate_with_grant_${arm}.zkir`, import.meta.url), 'utf8'));
  assert.deepEqual(ir.inputs.map(({ name }) => name.split('.')[0]),
    ['%grant_id', '%grant_id', '%operation', '%operation', '%args_hash', '%args_hash']);
  assert.equal(ir.do_communications_commitment, true, 'the ledger call must bind the three public arguments');
  assert.deepEqual(ir.outputs, []);
  const instructions: Instruction[] = ir.instructions;
  // Follow private witness outputs through the IR. All public reads, guards,
  // and ledger writes must depend solely on the public arguments and ledger.
  const privateOperands = new Set<string>();
  for (const instruction of instructions) {
    const dependencies = Object.entries(instruction)
      .filter(([key]) => key !== 'output' && key !== 'outputs')
      .flatMap(([, value]) => value);
    const privateDependency = dependencies.some(id => privateOperands.has(id));
    if (instruction.op === 'impact' || instruction.op === 'public_input') {
      assert.equal(privateDependency, false, `private input in public transcript for ${arm}`);
    }
    if (privateDependency || instruction.op === 'private_input') {
      for (const id of instruction.outputs ?? [instruction.output]) if (id) privateOperands.add(id);
    }
  }
  if (arm === 'k256') continue;
  // The pinned ZKIR backend enables its native Jubjub chip from input types.
  assert.equal(instructions.filter(i => i.op === 'private_input' && i.type === 'Point<Jubjub>').length, 2);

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
console.log('Grant authentication use passed both production challenges, signature and subgroup constraints, caller, policy, expiry, exhaustion, and reissuance.');
