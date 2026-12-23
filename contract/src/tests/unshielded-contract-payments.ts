import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { requirePaymentOperation } from '../wallet/unshielded-contract-payment.js';
import { pureCircuits } from '../wallet/contract.js';
import { bytesToHex, hexToBytes } from '../wallet/hex.js';
import {
  deviceAtId, JubjubDevice, JubjubGrantee, K256Device, K256Grantee, authArgs, grantAuthArgs,
  jubjubChallenges, k256Challenges, p256Challenges, jubjubGrantChallenges, k256GrantChallenges, p256GrantChallenges,
  assertIssueRules, scopeArgs, scopeDigest, spendScope, openingOf, originHash,
} from '../wallet/signer.js';
import { k256PlainSignatureFixture, k256SignDataFixture } from './k256-fixtures.js';
import { softwarePasskey, TEST_ORIGIN } from './p256-fixtures.js';
import { AccountSim } from './sim.js';
import { contractPaymentProvenance, writeContractPaymentEvidence } from './evidence.js';

test('payments reject retired payer and recipient accounts before loading keys', async () => {
  const archived = ContractState.deserialize(readFileSync(new URL('./vectors/account-schema5.bin', import.meta.url)));
  const providers = { zkConfigProvider: { getVerifierKey: () => assert.fail('unexpected key lookup') } } as any;
  await assert.rejects(requirePaymentOperation(providers, 'old', 'withdraw_unshielded_to_contract_with_jubjub', 'payer', archived),
    /account_not_capable: schema 10 required/);
  await assert.rejects(requirePaymentOperation(providers, 'old', 'deposit_unshielded', 'recipient', archived),
    /unsupported_recipient: schema 10 required/);
});

const fixtures = JSON.parse(readFileSync(new URL('../../../docs/mps-mip/mips/unshielded-contract-signing-vectors.json',
  import.meta.url), 'utf8'));
const common = fixtures.common;
const bytes = hexToBytes;
function point(le: string) {
  const coordinate = (s: string) => BigInt('0x' + Buffer.from(s, 'hex').reverse().toString('hex'));
  return { x: coordinate(le.slice(0, 64)), y: coordinate(le.slice(64)), identity: false };
}

test('generated signing challenges and scope digest match the amendment on every arm', () => {
  const scope = fixtures.scope;
  const s = spendScope({ withdrawUnshieldedToContract: true, recipient: bytes(common.recipient), color: bytes(common.color),
    maxCoinValue: BigInt(scope.max_coin_value), perCallCap: BigInt(scope.per_call_cap), cap: BigInt(scope.cap),
    expiresAt: BigInt(scope.expires_at), rpIdHash: bytes(scope.rp_id_hash) });
  const digest = scopeDigest(bytes(scope.scope_salt), s);
  assert.equal(bytesToHex(digest), scope.digest);
  for (const row of fixtures.vectors) {
    const issue = row.route === 'issue_grant_v3', grant = row.route === 'grant', jj = row.arm === 'jubjub';
    const circuit = `challenge_${issue ? 'issue_grant_v3' : 'withdraw_unshielded_to_contract'}_with_${grant ? 'grant_' : ''}${row.arm}`;
    const args: unknown[] = [{ bytes: bytes(common.payer) }];
    if (jj) args.push(point(row.R_xy_le));
    args.push(point(row.pk_xy_le));
    if (grant || issue) args.push(bytes(row.grant_id));
    if (grant) args.push(BigInt(common.issued_at));
    if (issue) args.push(digest);
    else args.push(bytes(common.color), BigInt(common.amount), { bytes: bytes(common.recipient) });
    args.push(BigInt(issue ? common.issue_auth_nonce : grant ? common.grant_nonce : common.auth_nonce));
    if (jj) args.push(BigInt(row.grind_nonce));
    const challenge = (pureCircuits as unknown as Record<string, (...args: unknown[]) => Uint8Array>)[circuit](...args);
    assert.equal(bytesToHex(challenge), row.challenge, circuit);
  }
});

const zero = new Uint8Array(32);
const birth = () => ({ initialRecoveryPk: JubjubDevice.generate().pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 1n });

// A signature that carries `expected_circuit_result` is valid under its envelope
// and the circuit must refuse it. `device_entry_envelope` is the envelope the
// signer's entry is stored under. A refusal that omits it holds for both.
test('fresh signatures over the simulator challenge get the result each K256 device vector row states, by envelope and stored entry', async () => {
  const secret = BigInt(`0x${common.test_secret_scalars_hex_be.device.k256}`);
  const color = bytes(common.color), recipient = bytes(common.recipient), amount = BigInt(common.amount);
  const terms = fixtures.scope, salt = bytes(terms.scope_salt);
  const scope = spendScope({ withdrawUnshieldedToContract: true, recipient, color,
    maxCoinValue: BigInt(terms.max_coin_value), perCallCap: BigInt(terms.per_call_cap), cap: BigInt(terms.cap),
    expiresAt: BigInt(terms.expires_at), rpIdHash: bytes(terms.rp_id_hash) });
  const rows = fixtures.vectors.filter((row: { arm: string; route: string }) => row.arm === 'k256' && row.route !== 'grant');
  assert.deepEqual(rows.map((row: { route: string }) => row.route), ['device', 'issue_grant_v3']);
  for (const row of rows) {
    const pk = point(row.pk_xy_le), grant = row.grant_id && bytes(row.grant_id);
    assert.deepEqual(row.signatures.map((signature: object) => [(signature as { envelope: number }).envelope,
      'expected_circuit_result' in signature]), [[0, false], [1, true]], row.route);
    for (const signature of row.signatures) {
      const refusal: string | undefined = signature.expected_circuit_result;
      const storedUnder: number[] = 'device_entry_envelope' in signature ? [signature.device_entry_envelope]
        : refusal ? [0, 1] : [signature.envelope];
      for (const stored of storedUnder) {
        const sim = await AccountSim.create(birth()), id = sim.ledger().next_device_id;
        await sim.call('deposit_unshielded', color, amount + 1n);
        const entry = pureCircuits.derive_device_entry_with_k256({ bytes: sim.address }, pk, BigInt(stored), 0n, 0n);
        await sim.authorised('add_device', (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, entry), [entry]);
        const ctx = sim.callContext(id);
        const [circuit, args, challenge] = row.route === 'device'
          ? ['withdraw_unshielded_to_contract_with_k256', [color, amount, { bytes: recipient }],
            k256Challenges.withdrawUnshieldedToContract(ctx, pk, color, amount, recipient)] as const
          : ['issue_grant_v3_with_k256', [grant, ...scopeArgs(scope), salt],
            k256Challenges.issueGrantV3(ctx, pk, grant, scopeDigest(salt, scope), scope.read)] as const;
        const sign = signature.envelope === 0 ? k256PlainSignatureFixture : k256SignDataFixture;
        const call = () => sim.call(circuit, ...args, pk, ctx.authNonce,
          sign(secret, pureCircuits.bind_device_challenge(id, challenge)), BigInt(signature.envelope), id);
        const label = `${row.route}, envelope ${signature.envelope}, entry stored under envelope ${stored}`;
        if (refusal === undefined) {
          await call();
          assert.deepEqual([sim.ledger().unshielded_balances.lookup(color), sim.ledger().grants.size()],
            row.route === 'device' ? [1n, 0n] : [amount + 1n, 1n], label);
        } else {
          assert.match(refusal, /^reject: ./, label);
          const before = sim.state.state.encode();
          await assert.rejects(call, { message: refusal.replace('reject: ', 'failed assert: ') }, label);
          assert.deepEqual(sim.state.state.encode(), before, label);
        }
      }
    }
  }
});
for (const arm of ['jubjub', 'k256', 'p256'] as const) {
  test(`${arm} device, issue, and grant pay the chosen contract through generated circuits`, async () => {
    const passkey = softwarePasskey();
    const owner = deviceAtId(arm === 'jubjub' ? JubjubDevice.generate() : arm === 'k256' ? K256Device.generate() : passkey.device, 0n);
    const delegate = softwarePasskey();
    const grantee = arm === 'jubjub' ? JubjubGrantee.generate() : arm === 'k256' ? K256Grantee.generate() : delegate.grantee;
    const salt = bytes(fixtures.scope.scope_salt);
    const a = await AccountSim.createDormant(birth(), owner.bootCommitment(salt));
    const b = await AccountSim.createDormant(birth());
    await a.call(`activate_initial_device_with_${arm}`, owner.pk, salt,
      ...(owner.arm === 'jubjub' ? [] : [owner.arm === 'k256' ? owner.envelope : owner.policy]));
    for (const color of [zero, bytes(common.color)]) {
      await assert.rejects(() => b.call('deposit_unshielded', color, 0n), /positive/);
      assert.equal(b.ledger().unshielded_balances.member(color), false);
      await a.call('deposit_unshielded', color, 50n);
      const ctx = a.callContext(), count = ctx.authNonce;
      const auth = owner.arm === 'jubjub'
        ? owner.sign(jubjubChallenges.withdrawUnshieldedToContract(ctx, owner.pk, color, 5n, b.address), count)
        : await owner.sign((owner.arm === 'k256' ? k256Challenges : p256Challenges)
          .withdrawUnshieldedToContract(ctx, owner.pk, color, 5n, b.address), count);
      const withdraw = (amount: bigint, recipient: Uint8Array) => a.call(`withdraw_unshielded_to_contract_with_${arm}`,
        color, amount, { bytes: recipient }, ...authArgs(auth));
      if (auth.arm === 'k256') {
        const before = a.state.state.encode();
        const [pk, counter, sig, , id] = authArgs(auth);
        await assert.rejects(() => a.call('withdraw_unshielded_to_contract_with_k256',
          color, 5n, { bytes: b.address }, pk, counter, sig, 1n, id),
          { message: 'failed assert: K256 contract payment requires envelope 0' });
        assert.deepEqual(a.state.state.encode(), before);
      }
      await assert.rejects(() => withdraw(4n, b.address), /signature|range error/);
      await assert.rejects(() => withdraw(5n, a.address), /signature|range error/);
      await withdraw(5n, b.address);
      await assert.rejects(() => withdraw(5n, b.address));
      await b.call('deposit_unshielded', color, 5n);

      const origin = originHash(TEST_ORIGIN), slot = color[0] === 0 ? 0n : 1n;
      const id = grantee.grantId(a.address, origin, slot);
      const scope = spendScope({ withdrawUnshieldedToContract: true, color, recipient: b.address, cap: 20n, perCallCap: 12n,
        expiresAt: 0n, rpIdHash: delegate.policy.rp_id_hash });
      const issueCtx = a.callContext();
      const issue = async (terms: typeof scope) => {
        const digest = scopeDigest(salt, terms);
        const issueAuth = owner.arm === 'jubjub'
          ? owner.sign(jubjubChallenges.issueGrantV3(issueCtx, owner.pk, id, digest, terms.read), count + 1n)
          : await owner.sign((owner.arm === 'k256' ? k256Challenges : p256Challenges)
            .issueGrantV3(issueCtx, owner.pk, id, digest, terms.read), count + 1n);
        return a.call(`issue_grant_v3_with_${arm}`, id, ...scopeArgs(terms), salt, ...authArgs(issueAuth));
      };
      await assert.rejects(() => issue({ ...scope, recipientKind: 1n, opWithdrawUnshielded: true }),
        /recipient kind incompatible with scope/);
      await assert.rejects(() => issue({ ...scope, recipientKind: 2n, opWithdrawShielded: true, read: true, readPkHash: salt }),
        /recipient kind incompatible with scope/);
      assert.equal(a.ledger().device_nonces.lookup(0n), issueCtx.authNonce);
      assert.equal(a.ledger().grants.member(id), false);
      await issue(scope);
      const record = a.ledger().grants.lookup(id);
      assert.equal(a.ledger().grant_issuers.lookup(id), 0n);
      assert.equal(record.issued_at, a.ledger().grant_issuance);
      assert.equal(record.scope.op_withdraw_unshielded_to_contract, true);
      const g = { contractAddress: a.address, grantId: id, issuedAt: record.issued_at, grantNonce: record.nonce };
      const signed = grantee.arm === 'jubjub'
        ? grantee.sign(jubjubGrantChallenges.withdrawUnshieldedToContract(g, grantee.pk, color, 10n, b.address))
        : await grantee.sign((grantee.arm === 'k256' ? k256GrantChallenges : p256GrantChallenges)
          .withdrawUnshieldedToContract(g, grantee.pk, color, 10n, b.address));
      const opening = openingOf(scope, salt, origin, slot);
      const spend = (amount: bigint, recipient: Uint8Array) => a.call(`withdraw_unshielded_to_contract_with_grant_${arm}`,
        color, amount, { bytes: recipient }, ...grantAuthArgs(opening, signed));
      await assert.rejects(() => spend(13n, b.address), /per-call cap/);
      await assert.rejects(() => spend(10n, a.address), /pin/);
      await spend(10n, b.address);
      await assert.rejects(() => spend(10n, b.address));
      await b.call('deposit_unshielded', color, 10n);
      assert.equal(a.ledger().grants.lookup(id).nonce, 1n);
      assert.equal(a.ledger().device_nonces.lookup(0n), issueCtx.authNonce + 1n);
      assert.equal(a.ledger().unshielded_balances.lookup(color), 35n);
      assert.equal(b.ledger().unshielded_balances.lookup(color), 15n);
      assert.ok(b.ledger().device_nonces.isEmpty());
    }
  });
}

test('wallet and issuance circuits report the same first scope violation', async () => {
  const payer = await AccountSim.create(birth());
  const pin = bytes(common.recipient), salt = bytes(fixtures.scope.scope_salt);
  const id = JubjubGrantee.generate().grantId(payer.address, originHash(TEST_ORIGIN), 0n);
  const legacy = spendScope({ withdrawUnshielded: true, color: zero, cap: 5n, expiresAt: 0n });
  const payment = spendScope({ withdrawUnshieldedToContract: true, recipient: pin, color: zero, cap: 5n, expiresAt: 0n });
  const cases = [
    [{ ...legacy, recipient: pin, opWithdrawUnshielded: false }, /noncanonical wildcard recipient/],
    [{ ...legacy, recipientKind: 3n, opWithdrawUnshielded: false }, /recipient kind incompatible with scope/],
    [{ ...payment, recipientKind: 0n, caller: pin }, /noncanonical wildcard recipient/],
    [{ ...payment, recipientKind: 1n, caller: pin }, /recipient kind incompatible with scope/],
    [{ ...payment, caller: pin, cap: 0n }, /contract payment cannot restrict caller/],
  ] as const;
  for (const [scope, firstViolation] of cases) {
    assert.throws(() => assertIssueRules(scope), firstViolation);
    const v3 = scope.opWithdrawUnshieldedToContract;
    const challenge = v3 ? jubjubChallenges.issueGrantV3 : jubjubChallenges.issueGrant;
    await assert.rejects(() => payer.authorised(v3 ? 'issue_grant_v3' : 'issue_grant',
      (ctx, d) => challenge(ctx, d.pk, id, scopeDigest(salt, scope), scope.read), [id, ...scopeArgs(scope), salt]), firstViolation);
  }
});

test('custody guards and legacy issuance preserve state on refusal', async () => {
  const a = await AccountSim.create(birth()), payee = (await AccountSim.createDormant(birth())).address;
  const d = a.device, color = bytes(common.color), salt = bytes(fixtures.scope.scope_salt);
  const grantee = JubjubGrantee.generate(), origin = originHash(TEST_ORIGIN), slot = 0n;
  const id = grantee.grantId(a.address, origin, slot);
  const legacy = spendScope({ withdrawUnshielded: true, color, cap: 20n, expiresAt: 0n });
  const issue = (scope: typeof legacy) => a.authorised('issue_grant',
    ctx => jubjubChallenges.issueGrant(ctx, d.pk, id, scopeDigest(salt, scope), scope.read), [id, ...scopeArgs(scope), salt]);
  await assert.rejects(() => issue({ ...legacy, recipient: payee }), /wildcard recipient/);
  assert.equal(a.ledger().device_nonces.lookup(0n), 0n);
  await issue(legacy);
  assert.equal(a.ledger().grants.lookup(id).scope.op_withdraw_unshielded_to_contract, false);
  const amount = 5n, g = a.ledger().grants.lookup(id), opening = openingOf(legacy, salt, origin, slot);
  const signature = grantee.sign(jubjubGrantChallenges.withdrawUnshieldedToContract({
    contractAddress: a.address, grantId: id, issuedAt: g.issued_at, grantNonce: g.nonce,
  }, grantee.pk, color, amount, payee));
  await assert.rejects(() => a.call('withdraw_unshielded_to_contract_with_grant_jubjub', color, amount,
    { bytes: payee }, ...grantAuthArgs(opening, signature)), /operation not in scope/);
  assert.equal(a.ledger().grants.lookup(id).nonce, 0n);

  await a.call('deposit_unshielded', color, amount);
  const initial = a.state.state.encode();
  const release = (value: bigint, destination: Uint8Array) => a.authorised('withdraw_unshielded_to_contract',
    ctx => jubjubChallenges.withdrawUnshieldedToContract(ctx, d.pk, color, value, destination),
    [color, value, { bytes: destination }]);
  await assert.rejects(() => release(0n, payee), /positive/);
  await assert.rejects(() => release(amount, a.address), /self payment/);
  await assert.rejects(() => release(amount + 1n, payee), /insufficient balance/);
  await assert.rejects(() => a.call('deposit_unshielded', color, 0n), /positive/);
  await assert.rejects(() => a.call('deposit_unshielded', color, (1n << 128n) - 1n), /greater than/);
  assert.deepEqual(a.state.state.encode(), initial);
});

test('contract payment grant stops at expiry and revocation', async () => {
  const payer = await AccountSim.create(birth()), payee = (await AccountSim.createDormant(birth())).address;
  const grantee = JubjubGrantee.generate(), salt = bytes(fixtures.scope.scope_salt), origin = originHash(TEST_ORIGIN);
  const id = grantee.grantId(payer.address, origin, 0n);
  const scope = spendScope({ withdrawUnshieldedToContract: true, recipient: payee, color: zero, cap: 5n,
    expiresAt: BigInt(payer.now + 20) });
  await payer.call('deposit_unshielded', zero, 5n);
  await payer.authorised('issue_grant_v3', (ctx, d) => jubjubChallenges.issueGrantV3(ctx, d.pk, id, scopeDigest(salt, scope), scope.read),
    [id, ...scopeArgs(scope), salt]);
  const record = payer.ledger().grants.lookup(id);
  const signature = grantee.sign(jubjubGrantChallenges.withdrawUnshieldedToContract({
    contractAddress: payer.address, grantId: id, issuedAt: record.issued_at, grantNonce: 0n,
  }, grantee.pk, zero, 5n, payee));
  const spend = () => payer.call('withdraw_unshielded_to_contract_with_grant_jubjub', zero, 5n, { bytes: payee },
    ...grantAuthArgs(openingOf(scope, salt, origin, 0n), signature));
  payer.advanceTime(20);
  const beforeExpiryCheck = payer.state.state.encode();
  await assert.rejects(spend, /expired/);
  assert.deepEqual(payer.state.state.encode(), beforeExpiryCheck);
  await payer.authorised('revoke_grant', (ctx, d) => jubjubChallenges.revokeGrant(ctx, d.pk, id), [id]);
  const beforeRevocationCheck = payer.state.state.encode();
  await assert.rejects(spend, /revoked|inactive/);
  assert.deepEqual(payer.state.state.encode(), beforeRevocationCheck);
});

test('partial localnet runs preserve both published receipts and the original funding record', t => {
  const directory = mkdtempSync(join(tmpdir(), 'passport-payment-receipts-'));
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.EVIDENCE_DIR;
    else process.env.EVIDENCE_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  const initial = join(directory, 'localnet-initial.json');
  writeFileSync(initial, 'historical funding capture');
  const modes = [[false, 'localnet'], [true, 'localnet-stale']] as const;
  const deployment = { payer: 'fixture payer', payee: 'fixture payee', blockHash: 'fixture block',
    verifierKeySha256: { deposit_unshielded: 'fixture key hash' } };
  const source = contractPaymentProvenance();
  for (const [staleOnly, name] of modes) {
    assert.throws(() => writeContractPaymentEvidence(staleOnly, 'PASS', 'incomplete', [], source), /deployed verifier/);
    writeContractPaymentEvidence(staleOnly, 'PASS', 'fixture completed', [{ stage: name }], source, deployment);
  }
  for (const [staleOnly, name] of modes) {
    writeContractPaymentEvidence(staleOnly, 'PARTIAL', 'fixture interrupted', [], source, undefined, { message: 'funding unavailable' });
    const partial = JSON.parse(readFileSync(join(directory, `${name}-${process.pid}-partial.json`), 'utf8'));
    assert.equal(partial.verdict, 'PARTIAL');
    assert.equal(partial.details.detail.message, 'funding unavailable');
  }
  for (const [, name] of modes) {
    const published = JSON.parse(readFileSync(join(directory, `${name}.json`), 'utf8'));
    assert.equal(published.verdict, 'PASS');
    assert.deepEqual(published.details.observations, [{ stage: name }]);
    for (const file of ['contracts/account.compact', 'contracts/account-auth-grants.compact',
      'contracts/account-auth-grant-use.compact', 'src/wallet/account-ledger.ts']) {
      const bytes = readFileSync(new URL(`../../${file}`, import.meta.url));
      assert.equal(published.details.provenance.sources[file], createHash('sha256').update(bytes).digest('hex'), file);
    }
    assert.ok('gitCommit' in published.details.provenance);
    assert.deepEqual(published.details.provenance.deployment, deployment);
  }
  assert.equal(readFileSync(initial, 'utf8'), 'historical funding capture');
});
