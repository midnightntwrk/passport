// Exercise removal and grant invalidation in the generated Compact runtime.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountSim } from './sim.js';
import { softwarePasskey } from './p256-fixtures.js';
import { authenticationPolicy } from '../wallet/authentication-grant.js';
import { pureCircuits } from '../wallet/contract.js';
import {
  authArgs, JubjubDevice, JubjubGrantee, K256Device, K256Grantee,
  jubjubChallenges, k256Challenges, p256Challenges, originHash,
  scopeArgs, scopeDigest, spendScope, type AnyDevice,
} from '../wallet/signer.js';

const bytes = (value: number) => new Uint8Array(32).fill(value);

async function issueBothGrants(sim: AccountSim) {
  const grantId = new JubjubGrantee(71n).grantId(sim.address, originHash('https://spend.example'), 0n);
  const salt = bytes(12);
  const scope = spendScope({ withdrawUnshielded: true, color: bytes(2), cap: 5n, expiresAt: 0n });
  await sim.authorised('issue_grant',
    (ctx, device) => jubjubChallenges.issueGrant(ctx, device.pk, grantId, scopeDigest(salt, scope)),
    [grantId, ...scopeArgs(scope), salt]);

  const authId = new K256Grantee(72n).grantId(sim.address, originHash('https://auth.example'), 1n);
  const authSalt = bytes(13);
  const policy = authenticationPolicy(sim.address, {
    operation: Buffer.from(bytes(14)).toString('hex'),
    callers: [Buffer.from(bytes(15)).toString('hex')], expires_at: 0,
  }, authSalt);
  const digest = pureCircuits.derive_auth_grant_scope_digest(
    { bytes: sim.address }, sim.ledger().network_context, policy.policy, 0n);
  await sim.authorised('issue_auth_grant',
    (ctx, device) => (r, g) => pureCircuits.challenge_issue_auth_grant_with_jubjub(
      { bytes: ctx.contractAddress }, r, device.pk, authId, digest, ctx.authNonce, g),
    [authId, policy.operation, policy.count, policy.c0, policy.c1, 0n, authSalt]);
  return { grantId, authId };
}

const profiles: { name: string; device: () => AnyDevice }[] = [
  { name: 'JubJub', device: () => JubjubDevice.generate() },
  { name: 'K256', device: () => K256Device.generate() },
  { name: 'K256 connector', device: () => K256Device.generateConnector() },
  { name: 'P256', device: () => softwarePasskey().device },
];

for (const { name, device } of profiles) {
  test(`${name} removal clears both grant maps only with explicit compromise approval`, async () => {
    const sim = await AccountSim.create({
      initialRecoveryPk: JubjubDevice.generate().pk, initialWrap: new Uint8Array(64), vetoWindowSeconds: 10n,
    });
    const owner = device();
    const ownerEntry = (counter: bigint) => owner.entryAt(sim.address, 0n, counter);
    await sim.authorised('add_device',
      (ctx, d) => jubjubChallenges.addDevice(ctx, d.pk, ownerEntry(0n)), [ownerEntry(0n)]);
    const { grantId, authId } = await issueBothGrants(sim);

    for (const compromise of [false, true]) {
      const entry = sim.entryFor(await sim.enrolDevice());
      const ctx = sim.callContext();
      const counter = compromise ? 1n : 0n;
      const intent = compromise ? 'removeCompromisedDevice' : 'removeDevice';
      const auth = owner.arm === 'jubjub'
        ? owner.sign(jubjubChallenges[intent](ctx, owner.pk, entry), counter)
        : owner.arm === 'k256'
          ? owner.sign(k256Challenges[intent](ctx, owner.pk, entry), counter)
          : await owner.sign(p256Challenges[intent](ctx, owner.pk, entry), counter);
      const remove = (operation: string) => sim.call(`${operation}_with_${owner.arm}`, entry, ...authArgs(auth));
      const before = sim.state.toString(false);
      // Only the signed JubJub challenge was ground to fit the field.
      await assert.rejects(() => remove(compromise ? 'remove_device' : 'remove_compromised_device'),
        owner.arm === 'jubjub' ? /invalid signature|range error/ : /invalid (WebAuthn )?signature/);
      assert.equal(sim.state.toString(false), before);

      await remove(compromise ? 'remove_compromised_device' : 'remove_device');
      const ledger = sim.ledger();
      assert.equal(ledger.devices.member(entry), false);
      assert.equal(ledger.device_count, 2n);
      assert.equal(ledger.devices.member(ownerEntry(counter)), false);
      assert.equal(ledger.devices.member(ownerEntry(counter + 1n)), true);
      assert.equal(ledger.auth_nonce, ctx.authNonce + 1n);
      assert.equal(ledger.grant_generation, compromise ? 1n : 0n);
      if (compromise) {
        assert.equal(ledger.grants.member(grantId), false);
        assert.equal(ledger.auth_grants.member(authId), false);
      } else {
        assert.equal(ledger.grants.lookup(grantId).active, true);
        assert.equal(ledger.auth_grants.lookup(authId).active, true);
      }
    }
  });
}
