// Exercise two independent enrolments of one credential on a localnet.
import { strict as assert } from 'node:assert';
import { runScenario, step, waitForLedger } from './runner.js';
import { standardSetup } from './flow.js';
import { deviceAtId, JubjubDevice } from '../wallet/signer.js';

await runScenario('independent device enrolments', async () => {
  const { account, device } = await standardSetup();
  const credential = JubjubDevice.generate();

  step('enrol one credential under two IDs');
  const first = await account.addDevice(device, credential);
  await waitForLedger(() => account.ledgerState(), 'first ID added', l => l.devices.member(first.deviceId));
  const second = await account.addDevice(device, credential);
  const before = await waitForLedger(() => account.ledgerState(), 'second ID added', l => l.devices.member(second.deviceId));
  assert.notEqual(first.deviceId, second.deviceId);
  assert.notDeepEqual(before.devices.lookup(first.deviceId), before.devices.lookup(second.deviceId));

  step('remove the first ID and check the other enrolment');
  await account.removeDeviceById(device, first.deviceId);
  const after = await waitForLedger(() => account.ledgerState(), 'first ID removed', l => !l.devices.member(first.deviceId));
  assert.equal(after.device_count, before.device_count - 1n);
  assert.deepEqual(after.devices.lookup(second.deviceId), before.devices.lookup(second.deviceId));
  assert.equal(await account.resolveUseCounter(deviceAtId(credential, second.deviceId)), 0n);
});
