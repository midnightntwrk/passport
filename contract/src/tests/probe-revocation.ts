// A device enrols a second ID before the owner removes it. Fails if any ID
// outside the owner's known set is still live after the removal pass.
import { strict as assert } from 'node:assert';
import { runScenario, step, waitForLedger } from './runner.js';
import { standardSetup } from './flow.js';
import { JubjubDevice } from '../wallet/signer.js';

await runScenario('removal of a device and the ID it planted', async () => {
  const { account, device: owner } = await standardSetup();

  step('enrol a laptop, which enrols a second ID under another key');
  const laptop = await account.addDevice(owner, JubjubDevice.generate());
  await waitForLedger(() => account.ledgerState(), 'laptop added', l => l.devices.member(laptop.deviceId));
  const plant = await account.addDevice(laptop.device, JubjubDevice.generate());
  await waitForLedger(() => account.ledgerState(), 'planted ID added', l => l.devices.member(plant.deviceId));
  const plan = await account.planUnknownDeviceRemoval(owner, [owner.deviceId]);
  assert.deepEqual(plan.targets, [laptop.deviceId, plant.deviceId]);

  step('remove every ID the owner does not know');
  const { removed, remaining } = await account.removeUnknownDevices(owner, plan);
  const after = await waitForLedger(() => account.ledgerState(), 'unknown IDs removed', l => l.device_count === 1n);
  assert.deepEqual(removed.map(r => r.deviceId), [laptop.deviceId, plant.deviceId]);
  assert.deepEqual(remaining, []);
  assert.deepEqual([...after.devices].map(([id]) => id), [owner.deviceId]);
});
