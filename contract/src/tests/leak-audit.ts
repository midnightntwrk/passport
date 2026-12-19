// MIP-0012 conformance — test 5: the observer leak audit.
//
// Identical lifecycles (deposit 600, partial spend 200, change 400) run
// through this standard's stateless path and through the public-map
// control contract; a byte-scan of raw transactions and contract state
// checks for nonce and color in the control and no matching fields in
// the conforming path. Record value coverage separately because the ledger
// may encode a small amount differently from a fixed-width Uint<128>.

import { runScenario, step, waitForLedger, sleep } from './runner.js';
import { writeEvidence } from './evidence.js';
import {
  standardSetup,
  mintToUser,
  depositAndCapture,
  captureChange,
  withdrawShieldedWithRetry,
  userCoinPublicKey,
} from './flow.js';
import { deployControl } from '../node/setup.js';
import { needlesFor, auditSurfaces, anyHit } from './observer.js';

const SEED_CONTROL = '0'.repeat(62) + '6c';
const SEED_STATELESS = '0'.repeat(62) + '65';
const MINT = 600n;
const SPEND = 200n;

await runScenario('leak-audit', async () => {
  const s = await standardSetup();
  const userCpk = await userCoinPublicKey(s.ctx);
  const details: Record<string, unknown> = { account: s.account.address };

  // ── Control lifecycle (public map — the pattern INV-2 rules out) ──────────

  step('control: deploy the public-map contract; deposit 600, spend 200');
  const control = await deployControl(s.ctx.walletCtx);
  details.control = control.address;
  const controlCoin = await mintToUser(s.ctx, s.faucet, SEED_CONTROL, MINT);
  const cDepTx = await control.depositPublic({
    nonce: controlCoin.nonce,
    color: controlCoin.color,
    value: controlCoin.value,
  });
  await waitForLedger(
    () => control.ledgerState(),
    'control registered the coin publicly',
    (l: any) => l.public_coins.member(controlCoin.color),
  );
  const cSpendTx = await control.spendPublic(userCpk, controlCoin.color, SPEND);
  await sleep(10_000);
  details.controlTxs = { deposit: cDepTx, spend: cSpendTx };

  step('control audit: the scanner MUST find coin material (positive control)');
  const controlNeedles = needlesFor('control', controlCoin);
  const controlAudit = await auditSurfaces(
    control.providers,
    control.address,
    [cDepTx, cSpendTx],
    controlNeedles,
  );
  details.controlLeaks = controlAudit.leaks;
  const hits = Object.values(controlAudit.leaks);
  const coverage = {
    nonce: hits.some(hit => hit.nonce),
    color: hits.some(hit => hit.color),
    value: hits.some(hit => hit.valueBE || hit.valueLE),
  };
  details.controlCoverage = coverage;
  if (!coverage.nonce || !coverage.color) throw new Error('public-map control must expose both nonce and color');
  const controlHits = Object.entries(controlAudit.leaks)
    .filter(([, hits]) => anyHit(hits))
    .map(([surface]) => surface);
  console.log(`  ✓ positive control leaked on: ${controlHits.join(', ')}`);

  // ── Conforming lifecycle (this standard) ──────────────────────────────────

  step('conforming path: deposit 600, spend 200, capture change 400');
  const coin = await mintToUser(s.ctx, s.faucet, SEED_STATELESS, MINT);
  const dep = await depositAndCapture(s.account, s.encKeys, coin);
  const spend = await withdrawShieldedWithRetry(
    s.account, s.device, userCpk, coin, SPEND, dep.candidates,
  );
  if (!spend.change) throw new Error('expected change from the partial spend');
  await s.account.dropCoin(coin);
  const backfill = await captureChange(s.account, s.device, s.encKeys, spend.txId, spend.change);
  details.conformingTxs = { deposit: dep.depositTx, spend: spend.txId, backfill: backfill.depositTx };

  step('conforming audit: scan the observed bytes for matching coin fields (INV-2)');
  const txIds = [dep.depositTx, spend.txId, backfill.depositTx];
  const depositNeedles = needlesFor('deposited-coin', coin);
  const changeNeedles = needlesFor('change-coin', {
    nonce: spend.change.nonce,
    color: coin.color,
    value: spend.change.value,
  });
  const auditDeposit = await auditSurfaces(s.ctx.providers, s.account.address, txIds, depositNeedles);
  const auditChange = await auditSurfaces(s.ctx.providers, s.account.address, txIds, changeNeedles);
  details.conformingLeaks = { deposited: auditDeposit.leaks, change: auditChange.leaks };
  if (auditDeposit.leaked || auditChange.leaked) {
    throw new Error('conforming path leaked coin material — INV-2 violated');
  }
  console.log('  ✓ no matching coin fields on the queried surfaces');

  writeEvidence({
    testId: 'CUST-5',
    name: 'leak-audit',
    description: 'MIP-0012 observer leak audit: conforming path vs public-map control',
    verdict: 'PASS',
    note: 'The public-map control exposed nonce and color. See controlCoverage for fixed-width value detection. The conforming path showed no matching fields in the scanned representations. Other encodings remain untested.',
    details,
  });
});
