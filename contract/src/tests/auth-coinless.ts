// Seam conformance on the coinless authorisation surface, both arms — the
// arm-specific halves of MIP-0013 tests 1, 2 (fault (a)), 6, and 10 that
// carry no token offer, plus the cross-arm enrolment path that only exists
// because the arms are co-resident.
//
// Rationale: on the ledger-9 localnet, any transaction combining a contract
// call with an unshielded offer is rejected at the mempool by the fee
// model's time-to-dismiss limit (see README, "Known localnet limitation"),
// which blocks the funded suites. The authorisation seam itself is
// exercisable without coins: activation (bootstrap), gated add_device, the
// tampered-signature aborts, and each arm authorising gated calls of its
// own. Flow:
//
//   1. deploy + activate under the k256 arm (test 10 happy leg; entry at
//      epoch 0, counter 0)
//   2. CROSS-ARM: the k256 device enrols a JUBJUB device — the k256 seam
//      gates the call, the jubjub entry lands (the arm-migration path)
//   3. the jubjub device authorises a gated call of its own: it enrols a
//      second jubjub device — the Schnorr seam verifies on-node and the
//      rolling entry advances (test 6's 1-of-n half under the jubjub arm)
//   4. gated add_device with tampered jubjub sig_s -> in-circuit Schnorr
//      verify fails, call aborts, no state change (test 2 fault (a))
//   5. gated add_device with tampered k256 sig.s -> in-circuit ECDSA verify
//      fails, call aborts, no state change (test 2 fault (a))
//   6. CROSS-ARM, reverse: the jubjub device enrols a k256 device

import {
  ContractOperationVersion,
  ContractOperationVersionedVerifierKey,
  ContractState,
  Intent,
  MaintenanceUpdate,
  Transaction,
  VerifierKeyInsert,
  VerifierKeyRemove,
  signData,
} from '@midnightntwrk/ledger-v9';
import { submitTx } from '@midnight-ntwrk/midnight-js-contracts';
import { getNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import { CONFIG } from '../node/wallet.js';

import { runScenario, step, waitForLedger } from './runner.js';
import { writeEvidence } from './evidence.js';
import { standardSetup, expectAbort } from './flow.js';
import { k256DeviceEntryFixture } from './k256-fixtures.js';
import { compiledAccountContract } from '../node/setup.js';
import { CustodyAccount } from '../wallet/account.js';
import { generateEncKeyPair } from '../wallet/inbox.js';
import { pureCircuits, type JubjubPoint, type Secp256k1Point } from '../wallet/contract.js';
import {
  JubjubDevice,
  K256Device,
  jubjubChallenges,
  k256Challenges,
  type JubjubAuthorisation,
  type K256Authorisation,
  K256_ENVELOPE_NONE,
} from '../wallet/signer.js';

await runScenario('auth-coinless (both arms)', async () => {
  const s = await standardSetup(); // initial device: k256
  const details: Record<string, unknown> = { account: s.account.address };
  const l0 = await s.account.ledgerState();
  console.log(`  account ${s.account.address}; auth_nonce ${l0.auth_nonce}; initial arm k256`);

  step('cross-arm enrolment: the k256 device adds a jubjub device');
  const j1 = JubjubDevice.generate();
  const { txId } = await s.account.addDevice(s.device, j1);
  const l1 = await waitForLedger(
    () => s.account.ledgerState(),
    'auth_nonce advanced',
    (l) => l.auth_nonce === l0.auth_nonce + 1n,
  );
  if (l1.device_count !== 2n) throw new Error('jubjub device entry did not land');
  details.crossArmAddTx = txId;
  console.log(`  accepted tx ${txId}; auth_nonce ${l0.auth_nonce} -> ${l1.auth_nonce}; devices ${l1.device_count}`);

  step('the jubjub device authorises a gated call of its own (Schnorr seam on-node)');
  const j2 = JubjubDevice.generate();
  const r2 = await s.account.addDevice(j1, j2);
  const l2 = await waitForLedger(
    () => s.account.ledgerState(),
    'auth_nonce advanced again',
    (l) => l.auth_nonce === l0.auth_nonce + 2n,
  );
  if (l2.device_count !== 3n) throw new Error('second jubjub entry did not land');
  details.jubjubSeamTx = r2.txId;
  console.log(`  accepted tx ${r2.txId}; auth_nonce ${l1.auth_nonce} -> ${l2.auth_nonce}; devices ${l2.device_count}`);

  step('gated add_device with tampered jubjub sig_s aborts');
  {
    const probe = JubjubDevice.generate();
    const ctx = await s.account.callContext();
    const counter = await s.account.resolveUseCounter(j1);
    const newEntry = probe.entryAt(s.account.addressBytes, l2.device_epoch, 0n);
    const auth = j1.sign(jubjubChallenges.addDevice(ctx, j1.pk, newEntry), counter);
    const bad: JubjubAuthorisation = { ...auth, sig_s: auth.sig_s + 1n };
    details.tamperedJubjubAbort = await expectAbort('tampered jubjub sig_s', () =>
      s.account.addDeviceWithAuth(newEntry, probe, bad));
    const untouched = await s.account.ledgerState();
    if (untouched.auth_nonce !== l2.auth_nonce) {
      throw new Error('aborted jubjub call changed auth_nonce');
    }
  }

  step('gated add_device with tampered k256 sig.s aborts');
  {
    const probe = K256Device.generate();
    const ctx = await s.account.callContext();
    const counter = await s.account.resolveUseCounter(s.device);
    const newEntry = probe.entryAt(s.account.addressBytes, l2.device_epoch, 0n);
    const auth = s.device.sign(k256Challenges.addDevice(ctx, s.device.pk, newEntry), counter);
    const bad: K256Authorisation = { ...auth, sig: { r: auth.sig.r, s: auth.sig.s + 1n } };
    details.tamperedK256Abort = await expectAbort('tampered k256 sig.s', () =>
      s.account.addDeviceWithAuth(newEntry, probe, bad));
    const untouched = await s.account.ledgerState();
    if (untouched.auth_nonce !== l2.auth_nonce) {
      throw new Error('aborted k256 call changed auth_nonce');
    }
  }

  // Schema 7 validates typed keys before submission. Require the weak-key
  // error explicitly so a stale owner counter cannot satisfy this negative
  // control by causing an unrelated authorisation failure.
  step('S12: wallet preflight refuses weak device enrolment');
  {
    const before = await s.account.ledgerState();
    const identityK: Secp256k1Point = { x: 0n, y: 0n, identity: true };
    const kEntry = k256DeviceEntryFixture(
      s.account.addressBytes, identityK, K256_ENVELOPE_NONE, before.device_epoch, 0n,
    );
    const ctx = await s.account.callContext();
    const counter = await s.account.resolveUseCounter(j1);
    const signed = j1.sign(jubjubChallenges.addDevice(ctx, j1.pk, kEntry), counter);
    details.identityForgeryAbort = await expectAbort('K256 identity enrolment', () =>
      s.account.addDeviceWithAuth(kEntry, { arm: 'k256', pk: identityK, envelope: 0n }, signed));
    if (details.identityForgeryAbort !== 'invalid K256 device key or envelope') {
      throw new Error(`K256 identity was not refused by key validation: ${details.identityForgeryAbort}`);
    }
    const identityJ: JubjubPoint = { x: 0n, y: 1n };
    const jEntry = pureCircuits.derive_device_entry_with_jubjub(
      { bytes: s.account.addressBytes }, identityJ, before.device_epoch, 0n,
    );
    const signedJ = j1.sign(jubjubChallenges.addDevice(ctx, j1.pk, jEntry), counter);
    details.jubjubIdentityForgeryAbort = await expectAbort('Jubjub identity enrolment', () =>
      s.account.addDeviceWithAuth(jEntry, { arm: 'jubjub', pk: identityJ }, signedJ));
    if (details.jubjubIdentityForgeryAbort !== 'bad point: ZERO') {
      throw new Error(`Jubjub identity was not refused by key validation: ${details.jubjubIdentityForgeryAbort}`);
    }
    const after = await s.account.ledgerState();
    if (after.auth_nonce !== before.auth_nonce || after.device_count !== before.device_count) {
      throw new Error('refused weak-key enrolment changed account state');
    }
  }

  step('S13: a device cannot revoke its own stable identity');
  {
    const before = await s.account.ledgerState();
    details.selfRemovalAbort = await expectAbort('self-removal', () => s.account.removeDevice(j1, j1, 'retirement'));
    const after = await s.account.ledgerState();
    if (after.device_count !== before.device_count) throw new Error('refused self-removal changed device_count');
  }

  step('S14: the retired maintenance authority cannot amend the contract');
  {
    // While a maintenance authority is live it sits ABOVE the seam: a
    // VerifierKeyInsert replaces an operation's verifier key outright, so its
    // holder can substitute an arbitrary relation for a gated circuit and
    // release assets with no device signature. The final wave retires it.
    //
    // The rejection alone would not show WHY the update failed, so this runs
    // with a positive control, the way leak-audit does: the identical swap is
    // built against an account deployed with retireAuthority: false, where it
    // must SUCCEED. That the same bytes land there and are refused here
    // isolates the retirement as the cause, and demonstrates that the bypass
    // is real when the authority survives.
    // The authority's counter is read from chain rather than assumed: it is
    // what a signer must match, and it advances with each applied update.
    const authorityCounter = async (address: string): Promise<bigint> => {
      const r = await fetch(CONFIG.indexer, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: `{contractAction(address:"${address}"){state}}` }),
      });
      const hex = (await r.json() as any)?.data?.contractAction?.state;
      if (!hex) throw new Error(`no on-chain state for ${address}`);
      const st = ContractState.deserialize(
        Uint8Array.from(hex.match(/../g)!.map((b: string) => parseInt(b, 16))),
      );
      return st.maintenanceAuthority.counter;
    };

    const swapFor = async (account: typeof s.account) => {
      const signingKey =
        await account.providers.privateStateProvider.getSigningKey(account.address);
      if (!signingKey) throw new Error('no stored signing key: the attempt would be vacuous');
      // A DIFFERENT circuit's key under the gated operation's id.
      // deposit_unshielded is permissionless and verifies no signature, so
      // this genuinely substitutes the relation behind
      // withdraw_shielded_with_k256 rather than re-inserting the same key.
      //
      // Remove THEN insert, in one update: a bare VerifierKeyInsert over an
      // operation that already holds a key is refused (measured: FailFallible
      // at every counter), so insert means insert, not replace. Note this is
      // also why compact-js's addOrReplaceContractOperation, which emits a
      // bare insert, cannot replace an existing key.
      const vk = await account.providers.zkConfigProvider.getVerifierKey('deposit_unshielded');
      const bare = new MaintenanceUpdate(
        account.address,
        [
          new VerifierKeyRemove('withdraw_shielded_with_k256', new ContractOperationVersion('v4')),
          new VerifierKeyInsert('withdraw_shielded_with_k256',
            new ContractOperationVersionedVerifierKey('v4', vk)),
        ],
        await authorityCounter(account.address),
      );
      const signed = bare.addSignature(0n, signData(signingKey, bare.dataToSign));
      const ttl = new Date(Date.now() + Number(process.env.TX_TTL_MS ?? '60000'));
      return Transaction.fromParts(
        getNetworkId(), undefined, undefined, Intent.new(ttl).addMaintenanceUpdate(signed),
      );
    };

    console.log('  positive control: an account whose authority was NOT retired');
    const control = await CustodyAccount.deploy(
      s.ctx.providers, compiledAccountContract(),
      K256Device.generate(), generateEncKeyPair(),
      { retireAuthority: false },
    );
    const controlTx = await swapFor(control);
    const accepted: any = await (submitTx as any)(control.providers, { unprovenTx: controlTx });
    details.liveAuthoritySwapTx = accepted?.txId ?? 'unknown';
    const status = String(accepted?.status ?? 'unknown');
    details.liveAuthoritySwapStatus = status;
    if (status.toLowerCase().includes('fail')) {
      throw new Error(`positive control did not land: ${status}`);
    }
    console.log(`  ✓ the swap LANDS on a live authority — tx ${details.liveAuthoritySwapTx} (${status})`);
    console.log('    (the bypass: withdraw_shielded_with_k256 now verifies the permissionless');
    console.log('     deposit relation, so the seam no longer gates it — no device signature involved)');

    // Now the identical update against the default account. A refusal can
    // arrive two ways and both count: the node can reject the transaction at
    // the mempool (which throws), or include it and fail its fallible section
    // (which returns a status). Only an applied update is a failure here.
    const retiredTx = await swapFor(s.account);
    let applied = false;
    let refusal: string;
    try {
      const r: any = await (submitTx as any)(s.account.providers, { unprovenTx: retiredTx });
      const st = String(r?.status ?? 'unknown');
      applied = !st.toLowerCase().includes('fail');
      refusal = `included, ${st}`;
      details.retiredAuthoritySwapTx = r?.txId ?? 'unknown';
    } catch (e: any) {
      refusal = `rejected at submission: ${String(e?.message ?? e).slice(0, 120)}`;
    }
    details.retiredAuthoritySwapRefusal = refusal;
    if (applied) {
      throw new Error(`the retired authority still applied an update: ${refusal}`);
    }
    // And confirm positively, from chain, that the authority is unsatisfiable.
    const retiredState = await (async () => {
      const r = await fetch(CONFIG.indexer, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: `{contractAction(address:"${s.account.address}"){state}}` }),
      });
      const hex = (await r.json() as any)?.data?.contractAction?.state;
      return ContractState.deserialize(
        Uint8Array.from(hex.match(/../g)!.map((b: string) => parseInt(b, 16))),
      );
    })();
    const committee = retiredState.maintenanceAuthority.committee.length;
    details.retiredAuthorityCommitteeSize = committee;
    details.retiredAuthorityThreshold = retiredState.maintenanceAuthority.threshold;
    if (committee !== 0) throw new Error(`authority not retired: committee=${committee}`);
    console.log(`  ✓ identical update refused (${refusal}); on-chain committee=${committee}` +
      ` threshold=${retiredState.maintenanceAuthority.threshold}, so no signature set can satisfy it`);
  }

  step('cross-arm enrolment, reverse: the jubjub device adds a k256 device');
  const k2 = K256Device.generate();
  const r3 = await s.account.addDevice(j1, k2);
  const l3 = await waitForLedger(
    () => s.account.ledgerState(),
    'auth_nonce advanced a third time',
    // Three accepted enrolments: k256 -> j1, j1 -> j2, and j1 -> k2.
    // The tampered signatures, weak keys, and self-removal are all refused.
    (l) => l.auth_nonce === l0.auth_nonce + 3n,
  );
  // The k256 bootstrap device, j1, j2, and k2 are the only enrolled keys.
  if (l3.device_count !== 4n) throw new Error('reverse cross-arm entry did not land');
  details.reverseCrossArmAddTx = r3.txId;
  console.log(`  accepted tx ${r3.txId}; auth_nonce ${l2.auth_nonce} -> ${l3.auth_nonce}; devices ${l3.device_count}`);

  writeEvidence({
    testId: 'AUTH-COINLESS-ARMS',
    name: 'auth-coinless',
    description:
      'Co-resident arms: k256 and jubjub seams both gate on-node; cross-arm enrolment in both directions; tampered signatures abort per arm; wallet key validation refuses S12 identity keys and S13 self-removal is refused',
    verdict: 'PASS',
    note: 'Proved calls using both k256 and JubJub authorisation were accepted, including cross-arm enrolment in both directions. Tampered signatures and self-removal were refused during local transaction building; no rejection proof was submitted. Both S12 identity keys were refused by wallet preflight before submission, with the key-validation errors checked explicitly; neither was enrolled. S14 uses an on-node positive control: a signed maintenance update removes withdraw_shielded_with_k256 and inserts the permissionless deposit_unshielded verifier key under that operation id. The live-authority account accepts the swap (SucceedEntirely); the retired-authority account refuses it and has an empty maintenance committee at threshold 1. This verifies deployment, valid proofs, authorisation state changes and maintenance retirement on the recorded stack, not a complete accepted-proof public-key admissibility map.',
    details,
  });
});
