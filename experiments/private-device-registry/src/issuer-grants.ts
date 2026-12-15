import assert from 'node:assert/strict';
import test from 'node:test';
import { Device, freshBytes } from './signing.js';
import { Simulator, pure } from './simulator.js';

test('removing a credential by stable ID retires only its own grants in both maps', async () => {
  const sim = await Simulator.create();
  const retained = sim.owner, removed = new Device();
  await sim.add(retained, removed);
  const identity = sim.identity(removed);
  const id = sim.deviceId(removed), retainedId = sim.deviceId(retained);
  assert.ok(id && retainedId);
  const keepOrdinary = freshBytes(), keepAuth = freshBytes();
  const retireOrdinary = freshBytes(), retireAuth = freshBytes();
  await sim.issue(removed, retireOrdinary, false);
  await sim.issue(retained, keepAuth, true);
  await sim.authorise(removed);
  await sim.issue(removed, retireAuth, true);
  await sim.issue(retained, keepOrdinary, false);
  await sim.authorise(removed);
  assert.deepEqual(sim.identity(removed), identity);
  assert.deepEqual(sim.deviceId(removed), id);
  const before = sim.ledger();
  const oldSerial = before.grants.lookup(retireOrdinary);
  const retainedSerial = before.grants.lookup(keepOrdinary);
  const retainedAuthSerial = before.auth_grants.lookup(keepAuth);
  assert.ok(before.auth_grants.member(retireAuth));
  assert.deepEqual(sim.links.slice(0, 4).map(link => link.issuer),
    [id, retainedId, id, retainedId]);
  assert.deepEqual(before.link_root, sim.linkRoot());

  await sim.remove(retained, id);
  const after = sim.ledger();
  assert.equal(after.count, 1n);
  assert.equal(after.auth_nonce, before.auth_nonce + 1n);
  assert.deepEqual(after.link_root, sim.linkRoot());
  assert.equal(after.grants.member(retireOrdinary), false);
  assert.equal(after.auth_grants.member(retireAuth), false);
  assert.equal(after.grants.lookup(keepOrdinary), retainedSerial);
  assert.equal(after.auth_grants.lookup(keepAuth), retainedAuthSerial);

  await sim.add(retained, removed);
  assert.deepEqual(sim.identity(removed), identity);
  assert.notDeepEqual(sim.deviceId(removed), id);
  assert.deepEqual(sim.deviceId(retained), retainedId);
  assert.equal(sim.ledger().grants.member(retireOrdinary), false);
  assert.equal(sim.ledger().auth_grants.member(retireAuth), false);
  await sim.issue(removed, retireOrdinary, false);
  assert.notEqual(sim.ledger().grants.lookup(retireOrdinary), oldSerial);
  assert.equal(sim.ledger().auth_grants.member(retireAuth), false);
  assert.deepEqual(sim.ledger().link_root, sim.linkRoot());
});

test('removal by the original device ID revokes grants issued before and after key rotation', async () => {
  const sim = await Simulator.create();
  const old = new Device(), next = new Device();
  await sim.add(sim.owner, old);
  const id = sim.deviceId(old);
  assert.ok(id);
  const ordinary = freshBytes(), authentication = freshBytes(), unrelated = freshBytes();
  await sim.issue(sim.owner, unrelated, true);
  const serial = sim.ledger().auth_grants.lookup(unrelated);
  await sim.issue(old, ordinary, false);
  const before = sim.ledger();
  await sim.rotateKey(old, next);
  const after = sim.ledger();
  assert.equal(after.count, before.count);
  assert.equal(after.auth_nonce, before.auth_nonce + 1n);
  assert.deepEqual(after.link_root, before.link_root);
  assert.equal(after.grants.lookup(ordinary), before.grants.lookup(ordinary));
  assert.equal(sim.deviceId(old), undefined);
  assert.deepEqual(sim.deviceId(next), id);
  assert.deepEqual(next.policy, old.policy);
  await assert.rejects(sim.authorise(old), /unknown device/);
  await sim.authorise(next);
  await sim.issue(next, authentication, true);
  assert.ok(sim.ledger().auth_grants.member(authentication));
  await sim.remove(sim.owner, id);
  assert.equal(sim.deviceId(next), undefined);
  assert.equal(sim.ledger().grants.member(ordinary), false);
  assert.equal(sim.ledger().auth_grants.member(authentication), false);
  assert.equal(sim.ledger().auth_grants.lookup(unrelated), serial);
  assert.deepEqual(sim.ledger().link_root, sim.linkRoot());
});

test('a rotation requires both approvals for the same update and a distinct new credential', async () => {
  const sim = await Simulator.create();
  const old = new Device(), next = new Device();
  await sim.add(sim.owner, old);
  const before = sim.state.state.encode();
  await assert.rejects(sim.rotateKey(old, sim.owner), /device already enrolled/);
  for (const position of [3, 4]) {
    const { args } = sim.rotateKeyArgs(old, next);
    args[position] = sim.rotateKeyArgs(old, next).args[position];
    await assert.rejects(sim.call('rotate_key', ...args), /invalid signature|range error/);
    assert.deepEqual(sim.state.state.encode(), before);
  }
});

test('a stale issuer opening cannot omit a grant during removal', async () => {
  const sim = await Simulator.create();
  const target = new Device();
  await sim.add(sim.owner, target);
  const { links, linksBlind } = sim;
  const id = freshBytes();
  await sim.issue(target, id, true);
  const before = sim.state.state.encode();
  const { args } = sim.removeArgs(sim.owner, target);
  args[4] = links;
  args[5] = linksBlind;
  await assert.rejects(sim.call('remove_device', ...args), /issuer opening mismatch/);
  assert.deepEqual(sim.state.state.encode(), before);
  assert.equal(sim.ledger().auth_grants.member(id), true);
});

test('issuance must commit to the signing credential as issuer', async () => {
  const sim = await Simulator.create();
  const other = new Device();
  await sim.add(sim.owner, other);
  const id = freshBytes();
  const change = sim.issueArgs(other, id, true);
  const l = sim.ledger();
  const next = sim.linkRoot(change.links, change.linksBlind);
  const owner = sim.owner;
  const auth = owner.sign((r, grind) => pure.challenge_issue_grant(
    sim.address, owner.pk, r, owner.policy, l.root, l.link_root, next, id, true,
    l.epoch, l.auth_nonce, grind,
  ));
  const before = sim.state.state.encode();
  await assert.rejects(sim.call('issue_grant', sim.rows, sim.blind, sim.links, sim.linksBlind,
    change.linksBlind, id, true, auth), /invalid signature|range error/);
  assert.deepEqual(sim.state.state.encode(), before);
});

test('ordinary and authentication grants share one ID namespace', async () => {
  const sim = await Simulator.create();
  for (const authentication of [false, true]) {
    const id = freshBytes();
    await sim.issue(sim.owner, id, authentication);
    const before = sim.state.state.encode();
    await assert.rejects(sim.issue(sim.owner, id, !authentication), /grant id occupied/);
    assert.deepEqual(sim.state.state.encode(), before);
    assert.deepEqual(sim.ledger().link_root, sim.linkRoot());
  }
});

test('a full issuer index reuses exactly the slot freed by selective removal', async () => {
  const sim = await Simulator.create();
  const target = new Device();
  await sim.add(sim.owner, target);
  const ids = Array.from({ length: 8 }, () => freshBytes());
  const slot = 3;
  for (const [i, id] of ids.entries()) {
    await sim.issue(i === slot ? target : sim.owner, id, i % 2 === 1);
  }
  const before = sim.state.state.encode();
  const replacement = freshBytes();
  await assert.rejects(sim.issue(sim.owner, replacement, false), /issuer index full/);
  // The full table has no signable successor. Exercise the circuit's
  // capacity check independently of the simulator's preparation step.
  await assert.rejects(sim.call('issue_grant', sim.rows, sim.blind, sim.links, sim.linksBlind,
    freshBytes(), replacement, false, sim.auth(sim.owner)), /issuer index full/);
  assert.deepEqual(sim.state.state.encode(), before);
  await sim.remove(sim.owner, target);
  assert.equal(sim.ledger().auth_grants.member(ids[slot]), false);
  await sim.issue(sim.owner, replacement, false);
  assert.deepEqual(sim.ledger().link_root, sim.linkRoot());
  assert.ok(sim.ledger().grants.member(replacement));
  ids[slot] = replacement;
  assert.deepEqual(sim.links.map(link => link.id), ids);
});

test('recovery starts with empty grant maps and supports fresh issuance by the successor', async () => {
  const sim = await Simulator.create();
  const successor = new Device();
  const ordinary = freshBytes(), authentication = freshBytes();
  await sim.issue(sim.owner, ordinary, false);
  await sim.issue(sim.owner, authentication, true);
  const change = sim.recoveryArgs(successor);
  await sim.call('recover', ...change.args);
  sim.rows = change.rows;
  sim.blind = change.blind;
  assert.equal(sim.ledger().grants.member(ordinary), false);
  assert.equal(sim.ledger().auth_grants.member(authentication), false);
  assert.deepEqual(sim.ledger().link_root, sim.linkRoot());
  await sim.issue(successor, authentication, true);
  assert.ok(sim.ledger().auth_grants.member(authentication));
  assert.deepEqual(sim.ledger().link_root, sim.linkRoot());
});
