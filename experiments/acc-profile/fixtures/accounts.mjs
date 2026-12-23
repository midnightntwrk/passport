// Exercise each exported operation on a valid simulated account. Fixtures use
// disposable keys, a current device entry, funded coins and an opened grant.
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export async function accountFixtures(contract, captureCalls, runtime) {
  const { AccountSim, birthRecoveryOf } = await import(path.join(contract, 'src/tests/sim.ts'));
  const { softwarePasskey, TEST_ORIGIN } = await import(path.join(contract, 'src/tests/p256-fixtures.ts'));
  const {
    deviceAtId, deviceEnrolmentEntry, JubjubDevice, K256Device, JubjubGrantee, K256Grantee,
    jubjubChallenges, k256Challenges, p256Challenges, jubjubGrantChallenges,
    k256GrantChallenges, p256GrantChallenges, authArgs, grantAuthArgs,
    scopeArgs, scopeDigest, openingOf, spendScope, originHash,
  } = await import(path.join(contract, 'src/wallet/signer.ts'));
  const { makeWitnesses, withCoin, withSelectedCoin } = await import(path.join(contract, 'src/wallet/witnesses.ts'));
  const { Contract, pureCircuits } = await import(path.join(contract, 'src/wallet/contract.ts'));
  const { signAuthenticationIssue, signAuthenticationUse } = await import(path.join(contract, 'src/wallet/authentication-grant.ts'));
  const {
    TemporaryBootstrapKey, createSignedBootstrapRecord, retainBootstrapCredential,
    prepareSignedBootstrapActivation, signedBootCommitment, signedBootstrapActivationArgs,
  } = await import(path.join(contract, 'src/wallet/signed-bootstrap.ts'));
  const { generateEncKeyPair } = await import(path.join(contract, 'src/wallet/inbox.ts'));

  const bytes = (n = 32) => new Uint8Array(randomBytes(n));
  // Signed passkey activation needs its own dormant account and temporary key.
  const bootstrap = softwarePasskey(), key = TemporaryBootstrapKey.generate(), network = bytes();
  const recovery = { initialRecoveryPk: JubjubDevice.generate().pk, initialWrap: bytes(64), vetoWindowSeconds: 60n };
  const birthRecovery = birthRecoveryOf(recovery);
  const boot = signedBootCommitment(network, key.Q, bootstrap.policy, birthRecovery);
  const dormant = await AccountSim.createDormant({ ...recovery, bootstrapMode: 1n, bootstrapNetwork: network }, boot);
  captureCalls(dormant.impure);
  const record = createSignedBootstrapRecord(network, dormant.address, boot, key.Q, bootstrap.policy, birthRecovery);
  retainBootstrapCredential(record, { credentialId: bytes(), pk: bootstrap.pk });
  const approval = await prepareSignedBootstrapActivation(record, key, bootstrap.assertion);
  await dormant.call('activate_initial_passkey', ...signedBootstrapActivationArgs(approval));

  const delegate = softwarePasskey();
  for (const [arm, makeDevice, grantee, challenges, grantChallenges] of [
    ['jubjub', JubjubDevice.generate, JubjubGrantee.generate(), jubjubChallenges, jubjubGrantChallenges],
    ['k256', K256Device.generate, K256Grantee.generate(), k256Challenges, k256GrantChallenges],
    ['p256', () => softwarePasskey().device, delegate.grantee, p256Challenges, p256GrantChallenges],
  ]) {
    let device = deviceAtId(makeDevice(), 0n);
    const birth = JubjubDevice.generate(), salt = bytes();
    const sim = await AccountSim.createDormant({
      initialRecoveryPk: birth.pk, initialWrap: bytes(64), vetoWindowSeconds: 60n,
    }, device.bootCommitment(salt));
    const extra = arm === 'k256' ? [device.envelope] : arm === 'p256' ? [device.policy] : [];
    captureCalls(sim.impure);
    await sim.call('activate_initial_device_with_' + arm, device.pk, salt, ...extra);
    let counter = 0n;
    async function call(name, builder, args, challengeArgs = args) {
      const auth = await device.sign(builder(sim.callContext(device), device.pk, ...challengeArgs), counter);
      await sim.call(name + '_with_' + arm, ...args, ...authArgs(auth));
      counter++;
    }
    const enc = generateEncKeyPair().publicKey;
    await call('rotate_enc_key', challenges.rotateEncKey, [enc]);
    const { next_device_id: targetId, device_epoch: epoch } = sim.ledger();
    // The account binds the inner entry to the allocated ID during enrolment.
    const extraEntry = deviceEnrolmentEntry(JubjubDevice.generate(), sim.address, epoch);
    await call('add_device', challenges.addDevice, [extraEntry]);
    const replacement = deviceAtId(makeDevice(), device.deviceId);
    const inner = deviceEnrolmentEntry(replacement, sim.address, epoch);
    await call('propose_rotation', challenges.proposeRotation, [inner]);
    device = replacement;
    counter = 0n;
    await call('confirm_rotation', challenges.confirmRotation, [], [sim.ledger().pending_rotations.lookup(device.deviceId)]);
    await call('remove_device', challenges.removeDevice, [targetId], [pureCircuits.device_removal_intent(targetId)]);
    await call('append_inbox', challenges.appendInbox, [bytes(192)]);
    const color = bytes(), recipient = bytes(), amount = 5n;
    await sim.call('deposit_unshielded', color, 100n);
    await call('withdraw_unshielded', challenges.withdrawUnshielded, [color, amount, {bytes: recipient}], [color, amount, recipient]);
    const origin = originHash(TEST_ORIGIN), scopeSalt = bytes();
    const id = grantee.grantId(sim.address, origin, 0n);
    const scope = spendScope({
      expiresAt: 0n, color, cap: 100n, withdrawUnshielded: true, withdrawShielded: true,
      withdrawShieldedToContract: true, readPkHash: bytes(), rpIdHash: arm === 'p256' ? delegate.policy.rp_id_hash : undefined,
    });
    await call('issue_grant', challenges.issueGrant, [id, ...scopeArgs(scope), scopeSalt], [id, scopeDigest(scopeSalt, scope), scope.read]);
    const opening = openingOf(scope, scopeSalt, origin, 0n);
    async function grant(name, builder, args, challengeArgs) {
      const record = sim.ledger().grants.lookup(id);
      const context = {contractAddress: sim.address, grantId: id, issuedAt: record.issued_at, grantNonce: record.nonce};
      const signed = await grantee.sign(builder(context, grantee.pk, ...challengeArgs));
      await sim.call(name + '_with_grant_' + arm, ...args, ...grantAuthArgs(opening, signed));
      opening.spentPrev += amount;
    }
    await grant('withdraw_unshielded', grantChallenges.withdrawUnshielded, [color, amount, {bytes: recipient}], [color, amount, recipient]);
    let index = 0n;
    async function fund() {
      const coin = {nonce: bytes(), color, value: 2n * amount, mt_index: index++};
      await sim.call('deposit_shielded', {nonce: coin.nonce, color, value: coin.value}, bytes(192));
      sim.privateState = withSelectedCoin(withCoin(sim.privateState, {...coin, mtIndex: coin.mt_index}), coin);
      return coin;
    }
    for (const [name, builder, grantBuilder] of [
      ['withdraw_shielded', challenges.withdrawShielded, grantChallenges.withdrawShielded],
      ['withdraw_shielded_to_contract', challenges.withdrawShieldedToContract, grantChallenges.withdrawShieldedToContract],
    ]) {
      await call(name, builder, [{bytes: recipient}, color, amount], [recipient, color, amount, await fund()]);
      const changeEntry = bytes(192);
      await grant(name, grantBuilder, [{bytes: recipient}, color, amount, changeEntry, enc],
                  [recipient, color, amount, changeEntry, enc, await fund()]);
    }
    await call('revoke_grant', challenges.revokeGrant, [id]);

    const payee = { bytes: bytes() }, paySalt = bytes();
    await call('withdraw_unshielded_to_contract', challenges.withdrawUnshieldedToContract,
      [color, amount, payee], [color, amount, payee.bytes]);
    const payScope = spendScope({ expiresAt: 0n, color, cap: 100n, withdrawUnshieldedToContract: true,
      recipient: payee.bytes, rpIdHash: scope.rpIdHash });
    await call('issue_grant_v3', challenges.issueGrantV3, [id, ...scopeArgs(payScope), paySalt],
      [id, scopeDigest(paySalt, payScope), payScope.read]);
    const payment = sim.ledger().grants.lookup(id);
    const context = { contractAddress: sim.address, grantId: id, issuedAt: payment.issued_at, grantNonce: payment.nonce };
    const signed = await grantee.sign(grantChallenges.withdrawUnshieldedToContract(context, grantee.pk, color, amount, payee.bytes));
    await sim.call('withdraw_unshielded_to_contract_with_grant_' + arm, color, amount, payee,
      ...grantAuthArgs(openingOf(payScope, paySalt, origin, 0n), signed));

    // All three owner arms can issue an authentication grant. Only Jubjub and
    // k256 can use one, and use requires the immediate caller and private witness.
    const delegateKey = arm === 'p256' ? JubjubGrantee.generate() : grantee;
    const authId = delegateKey.grantId(sim.address, origin, 1n);
    const caller = runtime.sampleContractAddress();
    const c0 = { bytes: new Uint8Array(Buffer.from(caller, 'hex')) }, c1 = { bytes: new Uint8Array(32) };
    const operation = bytes(), authSalt = bytes(), self = { bytes: sim.address };
    const policy = pureCircuits.derive_auth_grant_policy(self, authSalt, operation, 1n, c0, c1);
    const net = sim.ledger().network_context;
    const digest = pureCircuits.derive_auth_grant_scope_digest(self, net, policy, 0n);
    const auth = await signAuthenticationIssue(device, sim.callContext(device), authId, digest, counter);
    await sim.call('issue_auth_grant_with_' + arm, authId, operation, 1n, c0, c1, 0n, authSalt, ...authArgs(auth));
    counter++;
    if (arm !== 'p256') {
      const checked = { id: authId, record: sim.ledger().auth_grants.lookup(authId), operation,
        opening: { origin_hash: origin, slot: 1n, salt: authSalt, count: 1n, c0, c1 } };
      const { circuit, args, witness } = signAuthenticationUse(sim.address, net, delegateKey, checked, c0.bytes, bytes());
      const circuits = new Contract(makeWitnesses(witness)).impureCircuits;
      captureCalls(circuits);
      const ctx = runtime.createCircuitContext({ circuitId: circuit, contractAddress: sim.addressHex,
        coinPublicKeyOrZswapState: sim.coinPk, contractState: sim.state, privateState: sim.privateState, time: sim.now });
      ctx.callContext = runtime.createCallContext(circuit, sim.addressHex, sim.coinPk, sim.state, sim.privateState, sim.now,
        undefined, { tag: 'contract', address: caller });
      ctx.queryContexts[sim.addressHex] = ctx.callContext.currentQueryContext;
      await circuits[circuit](ctx, ...args);
    }
    await call('revoke_all_grants', challenges.revokeAllGrants, []);
    const recovery = JubjubDevice.generate(), session = bytes(), phi = [1n, 0n, 0n, 0n], wrap = bytes(64);
    await call('publish_recovery_session', challenges.publishRecoverySession, [recovery.pk, session, ...phi, 1n, wrap],
               [recovery.pk, session, phi, 1n, wrap]);
    const successor = JubjubDevice.generate();
    const submit = () => sim.recoverSubmit(recovery, successor, birth.pk, BigInt(sim.now + 1));
    await submit();
    await call('recover_cancel', challenges.recoverCancel, []);
    await submit();
    sim.advanceTime(120);
    await sim.call('recover_finalise');
    console.log(arm + ' completed');
  }
}
