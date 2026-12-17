// Node regression for the duplicate-entry probe that established erratum 8.
// The owner enrols A, A tries to plant a second rolling entry, and the owner
// revokes A by the stable account-scoped ID. A cannot authorise afterwards.
import { runScenario, step } from './runner.js';
import { standardSetup, expectAbort } from './flow.js';
import { JubjubDevice, jubjubChallenges } from '../wallet/signer.js';
import { deviceId } from '../wallet/device-identity.js';

await runScenario('probe: revocation completeness', async () => {
  for (const counter of [4097n, 0n]) {
    step(`duplicate entry at counter ${counter}`);
    const setup = await standardSetup();
    const account = setup.account;
    const attacker = JubjubDevice.generate();
    await account.addDevice(setup.device, attacker);
    if (counter === 0n) {
      await account.rotateEncKey(attacker, new Uint8Array(32).fill(5));
    }
    const before = await account.ledgerState();
    const entry = attacker.entryAt(account.addressBytes, before.device_epoch, counter);
    const context = await account.callContext();
    const useCounter = await account.resolveUseCounter(attacker);
    const signature = attacker.sign(jubjubChallenges.addDevice(context, attacker.pk, entry), useCounter);
    await expectAbort('duplicate key enrolment', () =>
      account.addDeviceWithAuth(entry, attacker, signature));
    const unchanged = await account.ledgerState();
    if (unchanged.device_count !== before.device_count || unchanged.auth_nonce !== before.auth_nonce) {
      throw new Error('rejected duplicate enrolment changed account state');
    }
    const id = deviceId(account.addressBytes, attacker);
    await account.removeDeviceById(setup.device, id, 'compromise');
    const revoked = await account.ledgerState();
    if (revoked.device_count !== 1n || revoked.device_index.lookup(id).active) {
      throw new Error('revocation retained the attacker identity');
    }
    await expectAbort('revoked key authorisation', () =>
      account.rotateEncKey(attacker, new Uint8Array(32).fill(6)));
  }
});
