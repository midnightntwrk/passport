// Pure client lifecycle checks. Browser creation below is a transport mock,
// not a claim that a physical/synced authenticator enforced exclusions.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Contract, pureCircuits as c } from '../wallet/contract.js';
import { makeWitnesses } from '../wallet/witnesses.js';
import { allCircuits, planWaves, VERIFIER_BYTE_BUDGET } from '../wallet/wave-deploy.js';
import { CustodyAccount } from '../wallet/account.js';
import { generateEncKeyPair } from '../wallet/inbox.js';
import { FQ } from '../wallet/recovery.js';
import { JUBJUB_R, JubjubDevice, deviceAtId } from '../wallet/signer.js';
import { P256Device, UnusableP256DeviceError } from '../wallet/signer-p256.js';
import {
  TemporaryBootstrapKey, deriveBootstrapNetwork, assertBootstrapNetwork, fixedAccountNetwork,
  createSignedBootstrapRecord, retainBootstrapCredential, assertBootstrapRegistrationAllowed,
  discardUnapprovedBootstrapCredential, prepareSignedBootstrapActivation, signedBootstrapActivationArgs,
  serializeSignedBootstrapRecord, deserializeSignedBootstrapRecord, validateRetainedApproval,
} from '../wallet/signed-bootstrap.js';
import {
  CHROME_GREASE_VALUE, createBrowserCredential, parseES256Signature, webauthnPolicy, type AssertionProvider,
} from '../wallet/webauthn.js';
import { softwarePasskey, sha256, TEST_ORIGIN, TEST_RP } from './p256-fixtures.js';

const bytes = (n = 32) => new Uint8Array(randomBytes(n));
const config = { caip2Id: 'midnight:undeployed', genesisHash: bytes(), anchorHeight: 17n, anchorHash: bytes() };
function fixture() {
  const key = TemporaryBootstrapKey.generate(), passkey = softwarePasskey(), N = deriveBootstrapNetwork(config);
  const boot = c.derive_signed_boot_commitment(N, key.Q, passkey.policy);
  const record = createSignedBootstrapRecord(N, bytes(), boot, key.Q, passkey.policy);
  return { key, passkey, record };
}
const retain = (f: ReturnType<typeof fixture>) => retainBootstrapCredential(f.record, { credentialId: bytes(41), pk: f.passkey.pk });

for (const mode of ['fixed key', 'passkey'] as const) {
  test(`${mode} deployment validates the birth recovery key before contacting providers`, async () => {
    const device = new JubjubDevice(7n), key = TemporaryBootstrapKey.generate(), encKeys = generateEncKeyPair();
    const networkRead = new Error('reached network verification');
    const observeNetwork = async (): Promise<never> => { throw networkRead; };
    const providers = { config: { networkId: 'undeployed' }, privateStateProvider: {}, publicDataProvider: { queryBlock: observeNetwork } };
    const deploy = (recoveryPk: { x: bigint; y: bigint }) => {
      const recovery = { recoveryPk, wrap: bytes(64), vetoWindowSeconds: 60n };
      return mode === 'fixed key'
        ? CustodyAccount.deploy(providers, {}, device, encKeys, { recovery })
        : CustodyAccount.deployPasskeyDormant(providers, {}, key, encKeys, {
          recovery, network: config, rpId: TEST_RP, origin: TEST_ORIGIN, observeNetwork,
          verifyDeployment: async () => {}, persist: async () => {},
        });
    };
    const valid = new JubjubDevice(11n).pk;
    for (const [name, pk] of Object.entries({
      identity: { x: 0n, y: 1n },
      orderTwo: { x: 0n, y: FQ - 1n },
      mixedTorsion: { x: FQ - valid.x, y: FQ - valid.y },
      offCurve: { x: 1n, y: 1n },
      alteredCoordinate: { x: valid.x + 2n, y: valid.y },
      noncanonical: { x: FQ + valid.x, y: valid.y },
    })) {
      await assert.rejects(deploy(pk), {
        message: name === 'noncanonical'
          ? 'invalid birth recovery key: expected canonical Jubjub coordinates'
          : 'invalid birth recovery key: expected a nonidentity Jubjub point in the prime-order subgroup',
      }, name);
    }
    await assert.rejects(deploy(valid), error => error === networkRead);
  });
}

test('legacy P-256 deployment verifies a trial signature under the reported key and policy before contacting providers', async () => {
  const origin = 'https://demo.test.com', credentialRp = 'demo.test.com', f = softwarePasskey();
  const networkRead = new Error('reached network verification');
  let networkReads = 0;
  const providers = { config: { networkId: 'undeployed' }, privateStateProvider: {},
    publicDataProvider: { queryBlock: async (): Promise<never> => { networkReads++; throw networkRead; } } };
  const challenges: Uint8Array[] = [];
  // The credential signs for the RP ID it was created under, as an authenticator does.
  const assertFor = (rpId: string, signer = f, grease = false) => (challenge: Uint8Array) => {
    challenges.push(challenge);
    return signer.assertion(challenge, {
      authenticatorData: new Uint8Array([...sha256(Buffer.from(rpId)), 5, 0, 0, 0, 0]),
      clientDataJSON: new Uint8Array(Buffer.from(JSON.stringify({
        type: 'webauthn.get', challenge: Buffer.from(challenge).toString('base64url'), origin, crossOrigin: false,
        ...(grease && { other_keys_can_be_added_here: CHROME_GREASE_VALUE }),
      }))),
    });
  };
  // Stands in for a browser, which refuses an RP ID that is not valid for the origin.
  const refuse = async (): Promise<never> => { throw new DOMException('RP ID is not valid for this origin', 'SecurityError'); };
  const device = (rpId: string, assertion: AssertionProvider = refuse) => new P256Device(f.pk, rpId, origin, assertion);
  // A device from another build: sign returns the authenticator's fields unchecked.
  const unchecked = (reported: P256Device, assertion: AssertionProvider, { bind = c.bind_device_challenge, grease = false } = {}): P256Device =>
    Object.create(reported, { sign: { async value(challenge: Uint8Array, use_counter: bigint) {
      const a = await assertion(bind(0n, challenge));
      return { arm: 'p256', pk: reported.pk, policy: reported.policy, authenticator_data: a.authenticatorData,
        sig: parseES256Signature(a.signature), chrome_grease: grease, use_counter, device_id: 0n };
    } } });
  const good = device(credentialRp, assertFor(credentialRp));
  for (const [name, initial, cause] of [
    ['assertion provider refuses the RP ID', device('com'), /^SecurityError$/],
    ['adapter receives another RP ID', device('com', assertFor(credentialRp)), /RP mismatch/],
    ['unchecked assertion carries another RP ID', unchecked(device('com'), assertFor(credentialRp)), /RP mismatch/],
    ['unchecked assertion is signed by another key', unchecked(device(credentialRp), assertFor(credentialRp, softwarePasskey())), /invalid WebAuthn ES256 signature/],
    ['unchecked assertion is over another challenge', unchecked(device(credentialRp), assertFor(credentialRp), { bind: () => bytes() }), /invalid WebAuthn ES256 signature/],
    ['unchecked assertion reports the other clientDataJSON shape', unchecked(device(credentialRp), assertFor(credentialRp, f, true)), /invalid WebAuthn ES256 signature/],
    ['device reports a policy its credential does not sign under', Object.create(good, { policy: { value: webauthnPolicy('com', origin) } }), /RP mismatch/],
  ] as const) {
    for (const deploy of [CustodyAccount.deploy, CustodyAccount.deployDormant]) {
      await assert.rejects(deploy(providers, {}, deviceAtId(initial, 0n), generateEncKeyPair()), (error: unknown) => {
        assert.ok(error instanceof UnusableP256DeviceError, name);
        const { name: causeName, message } = error.cause as Error;
        assert.match(`${causeName}\n${message}`, new RegExp(cause.source, 'm'), name);
        return true;
      });
    }
  }
  assert.equal(networkReads, 0);
  const usable = [
    good,
    device(credentialRp, assertFor(credentialRp, f, true)),
    unchecked(device(credentialRp), assertFor(credentialRp)),
    unchecked(device(credentialRp), assertFor(credentialRp, f, true), { grease: true }),
  ];
  for (const initial of usable) {
    challenges.length = 0;
    for (const deploy of [CustodyAccount.deploy, CustodyAccount.deployDormant]) {
      await assert.rejects(deploy(providers, {}, deviceAtId(initial, 0n), generateEncKeyPair()), error => error === networkRead);
    }
    assert.deepEqual(challenges.map(challenge => challenge.length), [32, 32]);
    assert.notDeepEqual(challenges[0], challenges[1]);
  }
  assert.equal(networkReads, 2 * usable.length);
});

test('bootstrap records reject invalid temporary keys before checking their commitment', () => {
  const { record } = fixture();
  for (const Q of [
    { x: 0n, y: 1n }, { x: 0n, y: FQ - 1n },
    { x: FQ - record.Q.x, y: FQ - record.Q.y }, { x: 1n, y: 1n },
  ]) {
    assert.throws(() => createSignedBootstrapRecord(record.network, record.address, record.boot, Q, record.policy),
      /invalid temporary Jubjub point/);
  }
});

test('bootstrap records reject unreduced and non-bigint coordinates before persistence', () => {
  const { record } = fixture();
  for (const coordinate of ['x', 'y'] as const) {
    for (const value of [record.Q[coordinate] + FQ, FQ, -1n, 1, record.Q[coordinate].toString()]) {
      const Q = { ...record.Q, [coordinate]: value };
      assert.throws(() => serializeSignedBootstrapRecord({ ...record, Q }), /canonical Jubjub coordinates/);
    }
  }
  assert.deepEqual(deserializeSignedBootstrapRecord(serializeSignedBootstrapRecord(record)).Q, record.Q);
});

test('fixed-key deployment rejects a missing or invalid provider network ID before reading genesis', async () => {
  for (const networkId of [undefined, null, 123, '', 'bad id', 'midnight:test']) {
    const providers = { config: { networkId }, publicDataProvider: { queryBlock: async () => assert.fail('unexpected network read') } };
    await assert.rejects(fixedAccountNetwork(providers as Parameters<typeof fixedAccountNetwork>[0]), /provider network ID/);
  }
});

test('fixed-key deployment verifies indexed genesis and the configured checkpoint', async () => {
  const heights: number[] = [];
  const observed = { config: { networkId: 'undeployed' }, publicDataProvider: {
    async queryBlock(query: { type: 'blockHeight'; blockHeight: number }) {
      assert.equal(query.type, 'blockHeight');
      const height = query.blockHeight;
      heights.push(height);
      const hash = height === 0 ? config.genesisHash : config.anchorHash;
      return { height, hash: '0x' + Buffer.from(hash).toString('hex'), protocolVersion: 2_000_000 };
    },
  } };
  const genesis = { ...config, anchorHeight: 0n, anchorHash: config.genesisHash };
  assert.deepEqual(await fixedAccountNetwork(observed), deriveBootstrapNetwork(genesis));
  assert.deepEqual(heights.splice(0), [0]);
  assert.deepEqual(await fixedAccountNetwork(observed, genesis), deriveBootstrapNetwork(genesis));
  assert.deepEqual(heights.splice(0), [0]);
  assert.deepEqual(await fixedAccountNetwork(observed, config), deriveBootstrapNetwork(config));
  assert.deepEqual(heights.splice(0), [0, 17]);
  for (const change of [{ caip2Id: 'midnight:preview' }, { genesisHash: bytes() }, { anchorHash: bytes() }]) {
    await assert.rejects(() => fixedAccountNetwork(observed, { ...config, ...change }), /mismatch/);
  }
  for (const block of [null, { height: 10, hash: '11'.repeat(32) }, { height: 0, hash: '11' }]) {
    await assert.rejects(() => fixedAccountNetwork({ ...observed, publicDataProvider: { queryBlock: async () => block && { ...block, protocolVersion: 2_000_000 } } }, genesis), /cannot resolve block 0/);
  }
});

test('B05: client validates canonical network and independently observed genesis/checkpoint before approval', () => {
  assert.deepEqual(assertBootstrapNetwork(config, structuredClone(config)), deriveBootstrapNetwork(config));
  for (const changed of [{ ...config, caip2Id: 'midnight:other' }, { ...config, genesisHash: bytes() },
    { ...config, anchorHeight: 18n }, { ...config, anchorHash: bytes() }]) {
    assert.throws(() => assertBootstrapNetwork(config, changed), /mismatch/);
  }
  for (const caip2Id of ['midnight:', 'Midnight:test', 'midnight:UPPER', 'midnight:é', `midnight:${'a'.repeat(33)}`]) {
    assert.throws(() => deriveBootstrapNetwork({ ...config, caip2Id }), /canonical/);
  }
  for (const anchorHeight of [-1n, 1n << 64n]) assert.throws(() => deriveBootstrapNetwork({ ...config, anchorHeight }), /Uint64/);
  assert.throws(() => deriveBootstrapNetwork({ ...config, genesisHash: bytes(31) }), /32/);
  assert.throws(() => deriveBootstrapNetwork({ ...config, anchorHeight: 0n }), /genesis/);
  const genesisOnly = { ...config, anchorHeight: 0n, anchorHash: config.genesisHash };
  assert.equal(deriveBootstrapNetwork(genesisOnly).length, 32);
  // Equal complete configurations on an identical-state clone cannot be
  // distinguished by this hash; physical chain identity is a client assumption.
});

test('B11: the wave plan covers exactly the 73 schema 10 circuits', () => {
  const roster = allCircuits();
  assert.equal(roster.length, 73);
  assert.deepEqual(roster.sort(), Object.keys(new Contract(makeWitnesses()).impureCircuits).sort());
  const sizes = new Map(roster.map(id => [id, Math.floor(VERIFIER_BYTE_BUDGET / 9)]));
  const waves = planWaves(sizes, 'p256', true, 1n);
  assert.deepEqual(waves.flatMap(wave => wave.circuits).sort(), roster);
});

test('B11: resume each persisted stage and reuse the exact approval after temporary-key loss', async () => {
  const f = fixture();
  let record = deserializeSignedBootstrapRecord(serializeSignedBootstrapRecord(f.record));
  assertBootstrapRegistrationAllowed(record);
  retainBootstrapCredential(record, { credentialId: bytes(48), pk: f.passkey.pk });
  record = deserializeSignedBootstrapRecord(serializeSignedBootstrapRecord(record));
  assert.throws(() => assertBootstrapRegistrationAllowed(record), /already retained/);
  const approval = await prepareSignedBootstrapActivation(record, f.key, f.passkey.assertion);
  record.transactionId = 'pending-transaction';
  const serialized = serializeSignedBootstrapRecord(record);
  assert.equal(serialized.includes(f.key.exportSecret().toString()), false, 'temporary private scalar never enters the record');
  assert.equal(serialized.includes(Buffer.from(f.passkey.privateKeyBytes).toString('hex')), false);
  record = deserializeSignedBootstrapRecord(serialized);
  f.key.erase();
  let assertionRequests = 0;
  const resumed = await prepareSignedBootstrapActivation(record, f.key, async () => { assertionRequests++; throw new Error('must reuse saved assertion'); });
  assert.equal(assertionRequests, 0);
  assert.deepEqual(signedBootstrapActivationArgs(resumed), signedBootstrapActivationArgs(approval));
  assert.equal(record.transactionId, 'pending-transaction');
  assert.throws(() => assertBootstrapRegistrationAllowed(record), /already retained/);
  assert.throws(() => discardUnapprovedBootstrapCredential(record), /approved/);
  record.retired = true;
  await assert.rejects(() => prepareSignedBootstrapActivation(record, f.key, f.passkey.assertion), /retired/);
});

test('B11: invalid assertion fails before temporary signing and permits explicit unapproved replacement', async () => {
  const f = fixture(); retain(f);
  let signed = 0;
  const original = f.key.approve.bind(f.key);
  f.key.approve = (...args) => {
    const result = original(...args); signed++; return result;
  };
  await assert.rejects(() => prepareSignedBootstrapActivation(f.record, f.key, async challenge => {
    const valid = await f.passkey.assertion(challenge);
    const data = new Uint8Array(valid.authenticatorData); data[32] = 1;
    return f.passkey.assertion(challenge, { authenticatorData: data });
  }), /UP\+UV/);
  assert.equal(signed, 0); assert.equal(f.record.approval, undefined);
  assert.throws(() => retainBootstrapCredential(f.record, { credentialId: bytes(), pk: softwarePasskey().pk }), /retained/);
  discardUnapprovedBootstrapCredential(f.record);
  assertBootstrapRegistrationAllowed(f.record);
  const replacement = softwarePasskey();
  retainBootstrapCredential(f.record, { credentialId: bytes(), pk: replacement.pk });
  await prepareSignedBootstrapActivation(f.record, f.key, replacement.assertion);
  assert.equal(signed, 1);
  assert.throws(() => discardUnapprovedBootstrapCredential(f.record), /approved/);
});

test('B11: losing both approval and temporary key prevents completion; unrelated key cannot replace it', async () => {
  const f = fixture(); retain(f);
  await assert.rejects(() => prepareSignedBootstrapActivation(f.record, TemporaryBootstrapKey.generate(), f.passkey.assertion), /does not match/);
  f.key.erase();
  await assert.rejects(() => prepareSignedBootstrapActivation(f.record, f.key, f.passkey.assertion), /erased/);
  assert.equal(f.record.approval, undefined);
  // A boot commitment or birth recovery *public* key does not reconstruct the
  // lost authority. Usable separately retained recovery is an external option.
});

test('B11: concurrent approval and target changes during the assertion cannot produce a second approval', async () => {
  const f = fixture(); retain(f);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const requested = new Promise<void>(resolve => { entered = resolve; });
  const first = prepareSignedBootstrapActivation(f.record, f.key, async challenge => {
    entered(); await pending; return f.passkey.assertion(challenge);
  });
  await requested;
  await assert.rejects(() => prepareSignedBootstrapActivation(f.record, f.key, f.passkey.assertion), /progress|concurrent/);
  release(); await first;
  const changed = fixture(); retain(changed);
  let approvals = 0;
  const original = changed.key.approve.bind(changed.key);
  changed.key.approve = (...args) => { approvals++; return original(...args); };
  await assert.rejects(() => prepareSignedBootstrapActivation(changed.record, changed.key, async challenge => {
    changed.record.credential!.pk = softwarePasskey().pk;
    return changed.passkey.assertion(challenge);
  }), /changed|context|target/);
  assert.equal(approvals, 0, 'changed target rejected before temporary signer invocation');
  assert.equal(changed.record.approval, undefined);
});

test('B10: serializer whitelists public metadata and drops injected secret properties', async () => {
  const f = fixture(); retain(f);
  await prepareSignedBootstrapActivation(f.record, f.key, f.passkey.assertion);
  const marker = 'secret-value-must-not-be-persisted';
  Object.assign(f.record, { secret: marker });
  Object.assign(f.record.credential!, { privateKey: marker });
  Object.assign(f.record.approval!, { privateKey: marker });
  Object.assign(f.record.approval!.assertion, { privateKey: marker });
  const serialized = serializeSignedBootstrapRecord(f.record);
  assert.equal(serialized.includes(marker), false);
  validateRetainedApproval(deserializeSignedBootstrapRecord(serialized));
});

test('B03/B06/B10: imported records reject altered context, target and noncanonical approvals', async () => {
  const f = fixture(); retain(f);
  await prepareSignedBootstrapActivation(f.record, f.key, f.passkey.assertion);
  const valid = serializeSignedBootstrapRecord(f.record);
  for (const mutate of [
    (r: typeof f.record) => { r.address[0] ^= 1; },
    (r: typeof f.record) => { r.network[0] ^= 1; },
    (r: typeof f.record) => { r.credential!.pk = softwarePasskey().pk; },
    (r: typeof f.record) => { r.approval!.pk = softwarePasskey().pk; },
    (r: typeof f.record) => { r.approval!.s += JUBJUB_R; },
    (r: typeof f.record) => { r.approval!.grind_nonce += 1n; },
    (r: typeof f.record) => { r.approval!.assertion.signature[10] ^= 1; },
  ]) {
    const changed = deserializeSignedBootstrapRecord(valid); mutate(changed);
    assert.throws(() => validateRetainedApproval(changed));
    assert.throws(() => serializeSignedBootstrapRecord(changed));
  }
  assert.throws(() => deserializeSignedBootstrapRecord(valid.replace('"version":1', '"version":2')), /version/);
});

test('B01/B11: browser transport uses raw address user.id and passes known IDs as exclusions', async () => {
  const address = bytes(), known = bytes(43), sentinel = new Error('transport inspected');
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let calls = 0;
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: TEST_ORIGIN } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { credentials: {
    create: async (options: CredentialCreationOptions) => {
      calls++;
      const pk = options.publicKey!;
      assert.deepEqual(new Uint8Array(pk.user.id as ArrayBuffer), address);
      assert.equal(pk.user.id.byteLength, 32);
      assert.deepEqual(new Uint8Array(pk.excludeCredentials![0].id as ArrayBuffer), known);
      assert.equal(pk.authenticatorSelection!.userVerification, 'required');
      throw sentinel;
    },
  } } });
  try {
    await assert.rejects(() => createBrowserCredential('localhost', TEST_ORIGIN, 'test', { userId: address, excludeCredentials: [known] }), sentinel);
    assert.equal(calls, 1);
    await assert.rejects(() => createBrowserCredential('localhost', TEST_ORIGIN, 'test', { userId: bytes(65) }), /1–64/);
    assert.equal(calls, 1, 'invalid handle never reaches an authenticator');
  } finally {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation); else delete (globalThis as any).location;
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator); else delete (globalThis as any).navigator;
  }
});
