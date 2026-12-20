// Issue #224. Both legs are submitted through the public wallet payment API.
// Capture the finalised calls and read both ledger balances and Passport mirrors.
import { queryContractState } from '../wallet/sdk-state.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { filter, firstValueFrom, timeout } from 'rxjs';
import { SucceedEntirely } from '@midnightntwrk/midnight-js-types';
import { ContractState, Transaction } from '@midnightntwrk/ledger-v9';
import { deployAccount, deployFaucet, setupWallet, type TestContext } from '../node/setup.js';
import { userAddressBytes } from '../node/wallet.js';
import type { CustodyAccount } from '../wallet/account.js';
import { ledger } from '../wallet/contract.js';
import { bytesToHex } from '../wallet/hex.js';
import { generateEncKeyPair } from '../wallet/inbox.js';
import {
  type EnrolledDevice,
  JubjubDevice, JubjubGrantee, K256Device, K256Grantee, authArgs, deviceAtId, k256Challenges, openingOf, originHash, spendScope,
} from '../wallet/signer.js';
import { prepareContractPayment } from '../wallet/unshielded-contract-payment.js';
import { allCircuits } from '../wallet/wave-deploy.js';
import { softwarePasskey, TEST_ORIGIN } from './p256-fixtures.js';
import { contractPaymentProvenance, writeContractPaymentEvidence, serialiseError, type PaymentDeployment, type Verdict } from './evidence.js';
import { runScenario, sleep } from './runner.js';

const fund = 360n, amount = 10n;
type Observation = { stage: string; [key: string]: unknown };
const observations: Observation[] = [];
const source = contractPaymentProvenance();
let deployment: PaymentDeployment | undefined;
function errorDetail(error: unknown) {
  const { name, message, causeChain } = serialiseError(error);
  return { name, message, causeChain };
}

const staleOnly = process.env.PASSPORT_PAYMENT_STALE_ONLY === '1';
function capture(verdict: Verdict, stage: string, detail?: unknown) {
  writeContractPaymentEvidence(staleOnly, verdict, stage, observations, source, deployment, detail);
}

async function checkDeployedVerifiers(ctx: TestContext, payer: string, payee: string): Promise<PaymentDeployment> {
  const block = await ctx.providers.publicDataProvider.queryBlock();
  const states = await Promise.all([payer, payee].map(async address => {
    const state = await queryContractState(ctx.providers.publicDataProvider, address, { type: 'blockHash', blockHash: block.hash });
    assert.ok(state, `missing deployed account ${address} at ${block.hash}`);
    return ContractState.deserialize(state.serialize());
  }));
  const verifierKeySha256: Record<string, string> = {};
  for (const circuit of allCircuits().sort()) {
    const expected = await ctx.providers.zkConfigProvider.getVerifierKey(circuit);
    for (const state of states) {
      const installed = state.operation(circuit)?.verifierKey;
      assert.ok(installed, `missing installed verifier for ${circuit}`);
      assert.deepEqual(Buffer.from(installed), Buffer.from(expected), `deployed verifier differs for ${circuit}`);
    }
    verifierKeySha256[circuit] = createHash('sha256').update(expected).digest('hex');
  }
  return { payer, payee, blockHash: block.hash, verifierKeySha256 };
}

async function snapshot(account: CustodyAccount, color: Uint8Array, blockHash?: string) {
  const state = await queryContractState(account.providers.publicDataProvider, account.address,
    blockHash ? { type: 'blockHash', blockHash } : undefined);
  assert.ok(state, 'missing account state');
  const l = ledger(state.data);
  const hex = bytesToHex(color);
  let balance = 0n;
  for (const [type, value] of state.balance) if (type.tag === 'unshielded' && type.raw === hex) balance += value;
  return { balance, mirror: l.unshielded_balances.member(color) ? l.unshielded_balances.lookup(color) : 0n,
    round: l.round, authNonce: l.device_nonces.lookup(0n) };
}

async function checkPayeeCreditDuringApproval(ctx: TestContext, payer: CustodyAccount, payee: CustodyAccount, device: EnrolledDevice<K256Device>) {
  const recipient = userAddressBytes(ctx.walletCtx);
  const faucet = await deployFaucet(ctx.walletCtx);
  const domain = randomBytes(32);
  const color = await faucet.unshieldedColor(domain);
  await faucet.mintUnshielded(domain, 20n, recipient);
  await sleep(15_000);
  const funding = await payer.depositUnshielded(color, 20n);
  const funded = await ctx.providers.publicDataProvider.watchForTxData(funding.txId);
  assert.equal(funded.status, SucceedEntirely);
  const before = await Promise.all([payer, payee].map(account => snapshot(account, color, funded.blockHash)));

  const prepared = await prepareContractPayment(ctx.providers, payer.address, payee.addressBytes,
    color, 10n, 'withdraw_unshielded_to_contract_with_k256');
  const counter = await payer.resolveUseCounter(device);
  const signature = device.sign(k256Challenges.withdrawUnshieldedToContract(
    { contractAddress: payer.addressBytes, authNonce: prepared.payerLedger.device_nonces.lookup(device.deviceId), snapshot: prepared.payerLedger },
    device.pk, color, 10n, payee.addressBytes,
  ), counter);

  await faucet.mintUnshielded(domain, 1n, recipient);
  await sleep(15_000);
  const deposit = await payee.depositUnshielded(color, 1n);
  const received = await ctx.providers.publicDataProvider.watchForTxData(deposit.txId);
  assert.equal(received.status, SucceedEntirely);
  const deposited = await Promise.all([payer, payee].map(account => snapshot(account, color, received.blockHash)));
  assert.deepEqual(deposited, [before[0], { ...before[1], balance: before[1].balance + 1n,
    mirror: before[1].mirror + 1n, round: before[1].round + 1n }]);

  observations.push({ stage: 'payee deposit after payment approval', color: bytesToHex(color),
    funding: { ...funding, txHash: funded.txHash, blockHash: funded.blockHash, status: funded.status, fees: funded.fees },
    before, deposit: { ...deposit, txHash: received.txHash, blockHash: received.blockHash, status: received.status, fees: received.fees },
    afterDeposit: deposited });
  capture('PARTIAL', 'payee deposit settled');

  const payment = await prepared.submit(authArgs(signature));
  const receipt = await ctx.providers.publicDataProvider.watchForTxData(payment.txId);
  assert.equal(receipt.status, SucceedEntirely);
  const segments = Array.from(receipt.tx.deserialize({ v9: Transaction }).intents as Map<number,
    { actions: { address?: string; entryPoint?: string | Uint8Array }[] }>, ([segment, intent]) => ({ segment,
    calls: intent.actions.filter(action => action.entryPoint !== undefined).map(action => ({
      address: action.address, circuit: typeof action.entryPoint === 'string'
        ? action.entryPoint : new TextDecoder().decode(action.entryPoint),
    })) })).filter(item => item.calls.length > 0);
  assert.equal(segments.length, 1);
  assert.deepEqual(segments[0].calls, [
    { address: payer.address, circuit: 'withdraw_unshielded_to_contract_with_k256' },
    { address: payee.address, circuit: 'deposit_unshielded' },
  ]);
  const settled = await Promise.all([payer, payee].map(account => snapshot(account, color, receipt.blockHash)));
  assert.deepEqual(settled, deposited.map((s, index) => ({
    balance: s.balance + (index ? 10n : -10n),
    mirror: s.mirror + (index ? 10n : -10n),
    round: s.round + 1n,
    authNonce: s.authNonce + (index ? 0n : 1n),
  })));
  assert.equal(await payer.resolveUseCounter(device), counter + 1n);
  observations.push({ stage: 'rebuilt payment with the original approval after payee deposit', ...payment,
    txHash: receipt.txHash, blockHash: receipt.blockHash, blockHeight: receipt.blockHeight,
    status: receipt.status, fees: receipt.fees, segments, before: deposited, after: settled });
}

await runScenario('unshielded-contract-localnet', async () => {
  let stage = 'sync development funding wallet';
  try {
    const ctx = await setupWallet();
    stage = 'deploy two reference accounts';
    const k256 = deviceAtId(K256Device.generate(), 0n), payeeDevice = deviceAtId(JubjubDevice.generate(), 0n);
    const a = await deployAccount(ctx, k256, generateEncKeyPair());
    const b = await deployAccount(ctx, payeeDevice, generateEncKeyPair());
    deployment = await checkDeployedVerifiers(ctx, a.address, b.address);
    observations.push({ stage, payer: a.address, payee: b.address, payerSchema: (await a.ledgerState()).spec_version,
      payeeSchema: (await b.ledgerState()).spec_version });
    capture('PARTIAL', stage);
    if (staleOnly) {
      stage = 'payee deposit and payment with one approval';
      await checkPayeeCreditDuringApproval(ctx, a, b, k256);
      capture('PASS', stage);
      return;
    }
    const jubjub = JubjubDevice.generate(), passkey = softwarePasskey(), passkeyDelegate = softwarePasskey();
    stage = 'enrol payment devices';
    const jubjubEntry = await a.addDevice(k256, jubjub);
    const passkeyEntry = await a.addDevice(k256, passkey.device);
    const routes = [
      { device: k256, grantee: K256Grantee.generate() },
      { device: jubjubEntry.device, grantee: JubjubGrantee.generate() },
      { device: passkeyEntry.device, grantee: passkeyDelegate.grantee },
    ];
    const recipient = userAddressBytes(ctx.walletCtx);
    stage = 'mint non-native funding';
    const faucet = await deployFaucet(ctx.walletCtx);
    const domain = randomBytes(32), token = await faucet.unshieldedColor(domain);
    const mint = await faucet.mintUnshielded(domain, fund, recipient);
    observations.push({ stage, faucet: faucet.address, mint, token: bytesToHex(token) });
    await sleep(15_000);
    let fundingFailure = false;
    for (const [asset, color] of [['non-native', token], ['NIGHT', new Uint8Array(32)]] as const) {
      stage = `fund ${asset} payer mirror`;
      try {
        if (asset === 'NIGHT') {
          // A NIGHT change output can exceed this node's dismissal-time budget on a small deposit.
          // The default selector spends the smallest NIGHT UTXO first.
          const wallet = ctx.walletCtx.wallet;
          const state = await firstValueFrom(wallet.state().pipe(filter(s => s.isSynced)));
          const raw = bytesToHex(color);
          if (!state.unshielded.availableCoins.some(c => c.utxo.type === raw && c.utxo.value === fund)) {
            const recipe = await wallet.transferTransaction([{ type: 'unshielded',
              outputs: [{ type: raw, receiverAddress: state.unshielded.address, amount: fund }] }],
              { ttl: new Date(Date.now() + 60_000) });
            const signed = await wallet.signRecipe(recipe, data => ctx.walletCtx.unshieldedKeystore.signDataAsync(data));
            const splitId = await wallet.submitTransaction(await wallet.finalizeRecipe(signed));
            const split = await ctx.providers.publicDataProvider.watchForTxData(splitId);
            assert.equal(split.status, SucceedEntirely);
            observations.push({ stage: 'prepare exact NIGHT funding input', txId: splitId, txHash: split.txHash });
            await firstValueFrom(wallet.state().pipe(filter(s => s.isSynced &&
              s.unshielded.availableCoins.some(c => c.utxo.type === raw && c.utxo.value === fund)), timeout(120_000)));
          }
        }
        const receipt = await a.depositUnshielded(color, fund);
        const funded = await snapshot(a, color);
        assert.equal(funded.balance, fund);
        assert.equal(funded.mirror, fund);
        observations.push({ stage, ...receipt, funded });
      } catch (error) {
        observations.push({ stage, error: errorDetail(error) });
        capture('PARTIAL', stage);
        fundingFailure = true;
        continue;
      }
      for (const { device, grantee } of routes) {
        const origin = originHash(TEST_ORIGIN), salt = randomBytes(32);
        const slot = asset === 'NIGHT' ? 1n : 0n;
        const scope = spendScope({ withdrawUnshieldedToContract: true, recipient: b.addressBytes, color, cap: amount,
          expiresAt: 0n, rpIdHash: grantee.arm === 'p256' ? passkeyDelegate.policy.rp_id_hash : undefined });
        const id = grantee.grantId(a.addressBytes, origin, slot);
        const opening = openingOf(scope, salt, origin, slot);
        for (const route of ['device', 'grant'] as const) {
          if (route === 'grant') {
            stage = `issue ${device.arm} pinned ${asset} grant`;
            const issued = await a.issueGrant(device, { grantee, originHash: origin, slot,
              confirm: consent => consent.scope.recipientKind === 3n && bytesToHex(consent.scope.recipient) === b.address },
              scope, salt);
            observations.push({ stage, ...issued, id: bytesToHex(id) });
          }
          stage = `${device.arm} ${route} ${asset} transfer`;
          const head = await ctx.providers.publicDataProvider.queryBlock();
          const before = await Promise.all([a, b].map(account => snapshot(account, color, head.hash)));
          const { txId } = route === 'device'
            ? await a.withdrawUnshieldedToContract(device, color, amount, b.addressBytes)
            : await a.withdrawUnshieldedToContractWithGrant(grantee, opening, color, amount, b.addressBytes);
          const tx = await ctx.providers.publicDataProvider.watchForTxData(txId);
          const payment: Observation = { stage, asset, route, arm: device.arm, color: bytesToHex(color), amount,
            txId, txHash: tx.txHash, blockHash: tx.blockHash, status: tx.status, fees: tx.fees, before };
          observations.push(payment);
          assert.equal(tx.status, SucceedEntirely);
          const names = [`withdraw_unshielded_to_contract_with_${route === 'grant' ? 'grant_' : ''}${device.arm}`, 'deposit_unshielded'];
          const segments = Array.from(tx.tx.deserialize({ v9: Transaction }).intents as Map<number, { actions: { address?: string; entryPoint?: string | Uint8Array }[] }>,
            ([segment, intent]) => ({ segment, calls: intent.actions.filter(action => action.entryPoint !== undefined)
              .map(action => ({ address: action.address, circuit: typeof action.entryPoint === 'string'
                ? action.entryPoint : new TextDecoder().decode(action.entryPoint) })) })).filter(s => s.calls.length > 0);
          payment.segments = segments;
          assert.equal(segments.length, 1);
          assert.deepEqual(segments[0].calls, [{ address: a.address, circuit: names[0] }, { address: b.address, circuit: names[1] }]);
          const after = await Promise.all([a, b].map(account => snapshot(account, color, tx.blockHash)));
          payment.after = after;
          assert.deepEqual(after, before.map((s, i) => ({ balance: s.balance + (i ? amount : -amount),
            mirror: s.mirror + (i ? amount : -amount), round: s.round + 1n,
            authNonce: s.authNonce + (!i && route === 'device' ? 1n : 0n) })));
          if (route === 'grant') {
            const record = await a.grantRecord(id);
            assert.equal(record?.nonce, 1n);
            const refreshed = { ...opening, spentPrev: amount };
            await assert.rejects(() => a.withdrawUnshieldedToContractWithGrant(grantee, refreshed, color, amount + 1n, b.addressBytes),
              /grant spending bounds/);
            await assert.rejects(() => a.withdrawUnshieldedToContractWithGrant(grantee, refreshed, color, 1n, b.addressBytes),
              /grant spending bounds/);
            const rejected = await a.grantRecord(id);
            assert.equal(rejected?.nonce, record.nonce);
            assert.deepEqual(rejected?.spent_commit, record.spent_commit);
            assert.deepEqual(await Promise.all([a, b].map(account => snapshot(account, color))), after);
            payment.capRefusals = ['per-call', 'cumulative'];
          }
          capture('PARTIAL', stage);
        }
      }
      stage = `refuse insufficient ${asset} payer funds`;
      const unchanged = await Promise.all([a, b].map(account => snapshot(account, color)));
      await assert.rejects(() => a.withdrawUnshieldedToContract(k256, color, unchanged[0].mirror + 1n, b.addressBytes),
        /insufficient balance/);
      assert.deepEqual(await Promise.all([a, b].map(account => snapshot(account, color))), unchanged);
      observations.push({ stage, unchanged });
      stage = `payee spends received ${asset} onward`;
      const previous = await snapshot(b, color);
      const onward = await b.withdrawUnshielded(payeeDevice, color, amount, recipient);
      const receipt = await ctx.providers.publicDataProvider.watchForTxData(onward.txId);
      assert.equal(receipt.status, SucceedEntirely);
      const current = await snapshot(b, color, receipt.blockHash);
      assert.equal(current.balance, previous.balance - amount);
      assert.equal(current.mirror, previous.mirror - amount);
      observations.push({ stage, ...onward, txHash: receipt.txHash, before: previous, after: current });
      capture('PARTIAL', stage);
    }
    if (fundingFailure) throw new Error('A funding leg failed. See per-asset observations.');
    capture('PASS', 'Both assets completed device, grant, and onward transfers.');
  } catch (error) {
    capture('PARTIAL', stage, errorDetail(error));
    throw error;
  }
});
