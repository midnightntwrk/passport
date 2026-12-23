// Real generated state transitions; only indexer transport and persistence are
// mocked. History contains each action's state, as the SDK's `all` stream does.
import { ProviderFailedError } from '@midnightntwrk/midnight-js-contracts';
import { LEDGER_STATE_TAGS } from '@midnightntwrk/midnight-js-protocol/version';
import { SerializedContractState } from '@midnightntwrk/midnight-js-types';
import { Effect } from 'effect';
import { dataRead } from './sdk-fixtures.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { EMPTY, NEVER, Observable, map, of, throwError } from 'rxjs';
import { CustodyAccount, BootstrapRecoveryReplacedError, type SignedBootstrapClientOptions } from '../wallet/account.js';
import { isDustRace, isNodeRefusal, isSubmissionFailure, submitWithDustRetry } from '../wallet/dust-retry.js';
import { decodeContractState } from '../wallet/sdk-state.js';
import { pureCircuits, ledger } from '../wallet/contract.js';
import { JubjubDevice, authArgs, deviceAtId, jubjubChallenges } from '../wallet/signer.js';
import { p256Challenges } from '../wallet/signer-p256.js';
import { emptyCoinStore } from '../wallet/witnesses.js';
import {
  TemporaryBootstrapKey, createSignedBootstrapRecord, deriveBootstrapNetwork,
  retainBootstrapCredential, prepareSignedBootstrapActivation, signedBootstrapActivationArgs,
  serializeSignedBootstrapRecord, deserializeSignedBootstrapRecord, signedBootCommitment,
} from '../wallet/signed-bootstrap.js';
import { AccountSim, birthRecoveryOf, type SimOptions } from './sim.js';
import { softwarePasskey, TEST_RP, TEST_ORIGIN } from './p256-fixtures.js';

const bytes = (n = 32) => new Uint8Array(randomBytes(n));
async function fixture(deployed: Partial<Pick<SimOptions, 'initialRecoveryPk' | 'initialWrap' | 'vetoWindowSeconds'>> = {}) {
  const credential = softwarePasskey(), temporary = TemporaryBootstrapKey.generate(), recovery = JubjubDevice.generate();
  const passkey = { ...credential, device: deviceAtId(credential.device, 0n) };
  const config = { caip2Id: 'midnight:undeployed', genesisHash: bytes(), anchorHeight: 1n, anchorHash: bytes() };
  const network = deriveBootstrapNetwork(config);
  const chosen = { initialRecoveryPk: recovery.pk, initialWrap: bytes(64), vetoWindowSeconds: 1n }, birth = birthRecoveryOf(chosen);
  const boot = signedBootCommitment(network, temporary.Q, passkey.policy, birth);
  const sim = await AccountSim.createDormant({ bootstrapMode: 1n, bootstrapNetwork: network, ...chosen, ...deployed }, boot);
  const record = createSignedBootstrapRecord(network, sim.address, boot, temporary.Q, passkey.policy, birth);
  retainBootstrapCredential(record, { credentialId: bytes(), pk: passkey.pk });
  const approval = await prepareSignedBootstrapActivation(record, temporary, passkey.assertion);
  const savedBeforeSubmission = serializeSignedBootstrapRecord(record);
  const history = [{ data: sim.state }];
  const call = async (name: string, ...args: unknown[]) => { await sim.call(name, ...args); history.push({ data: sim.state }); };
  const activate = () => call('activate_initial_passkey', ...signedBootstrapActivationArgs(approval));
  const activateDifferentTarget = async () => {
    const other = softwarePasskey();
    const alternative = createSignedBootstrapRecord(network, sim.address, boot, temporary.Q, passkey.policy, birth);
    retainBootstrapCredential(alternative, { credentialId: bytes(), pk: other.pk });
    const competing = await prepareSignedBootstrapActivation(alternative, temporary, other.assertion);
    await call('activate_initial_passkey', ...signedBootstrapActivationArgs(competing)); return other;
  };
  let useCounter = 0n;
  const addDevice = async () => {
    const second = JubjubDevice.generate(), entry = deviceAtId(second, 0n).entryAt(sim.address, 0n, 0n);
    const auth = await passkey.device.sign(p256Challenges.addDevice(sim.callContext(), passkey.pk, entry), useCounter++);
    const id = sim.ledger().next_device_id;
    await call('add_device_with_p256', entry, ...authArgs(auth));
    return deviceAtId(second, id);
  };
  const withdraw = async () => {
    const color = bytes(), recipient = bytes();
    await call('deposit_unshielded', color, 10n);
    const auth = await passkey.device.sign(p256Challenges.withdrawUnshielded(sim.callContext(), passkey.pk, color, 1n, recipient), useCounter++);
    await call('withdraw_unshielded_with_p256', color, 1n, { bytes: recipient }, ...authArgs(auth));
  };
  const publishRecovery = async () => {
    const next = JubjubDevice.generate().pk, session = bytes(), phi: [bigint, bigint, bigint, bigint] = [1n, 0n, 0n, 0n], wrap = bytes(64);
    const auth = await passkey.device.sign(p256Challenges.publishRecoverySession(sim.callContext(), passkey.pk, next, session, phi, 1n, wrap), useCounter++);
    await call('publish_recovery_session_with_p256', next, session, ...phi, 1n, wrap, ...authArgs(auth));
  };
  const recover = async () => {
    await sim.recoverSubmit(recovery, JubjubDevice.generate(), JubjubDevice.generate().pk, BigInt(sim.now));
    history.push({ data: sim.state }); sim.advanceTime(1); await call('recover_finalise');
  };
  const resume = (stream?: () => Observable<unknown>, persist?: SignedBootstrapClientOptions['persist'],
    assertionProvider?: SignedBootstrapClientOptions['assertionProvider'],
    submitActivation?: (...args: unknown[]) => Promise<unknown>) => {
    const record = deserializeSignedBootstrapRecord(savedBeforeSubmission);
    const seen = { histories: 0, registered: 0, persisted: 0, submitted: 0, erased: 0 };
    const providers = { publicDataProvider: {
      contractStateObservable: (address: string, config: unknown) => {
        assert.equal(address, sim.addressHex); assert.deepEqual(config, { type: 'all' }); seen.histories++;
        return (stream ? stream() : of(...history)).pipe(
          map(item => ({ value: dataRead((item as typeof history[number]).data) })));
      },
    }, privateStateProvider: { forContract() { return this; }, get: async () => emptyCoinStore(), set: async () => {} } };
    const account = Reflect.construct(CustodyAccount, [sim.addressHex, sim.address, providers, 'resume-test', {
      callTx: {
        activate_initial_passkey: (...args: unknown[]) => {
          seen.submitted++;
          if (submitActivation) return submitActivation(...args);
          throw new Error('must not resubmit activation');
        },
        rotate_enc_key_with_p256: async (...args: unknown[]) => {
          seen.submitted++; await call('rotate_enc_key_with_p256', ...args); return { public: { txId: 'simulated-rotation' } };
        },
      },
    }]) as CustodyAccount;
    account.ledgerState = async () => sim.ledger();
    const register = account.registerDevice.bind(account);
    account.registerDevice = (...args) => { seen.registered++; register(...args); };
    const options: SignedBootstrapClientOptions = { network: config, rpId: TEST_RP, origin: TEST_ORIGIN, assertionProvider,
      observeNetwork: async () => config, verifyDeployment: async () => {},
      eraseTemporaryKey: async () => { seen.erased++; },
      persist: async r => { seen.persisted++; await persist?.(r); } };
    return { record, seen, account, options, session: account.signedBootstrapSession(record, options) };
  };
  return { sim, passkey, temporary, recovery, history, call, activate, activateDifferentTarget, addDevice, withdraw, publishRecovery, recover, resume };
}

for (const [name, reply, expectedId] of [
  ['no reply', undefined, undefined],
  ['null reply', null, undefined],
  ['null public reply', { public: null }, undefined],
  ['empty reply', {}, undefined],
  ['empty public reply', { public: {} }, undefined],
  ['empty ID', { public: { txId: '' } }, undefined],
  ['invalid ID type', { public: { txId: 42 } }, undefined],
  ['transaction ID', { public: { txId: 'included-activation' } }, 'included-activation'],
  ['transaction hash', { public: { transactionHash: 'included-hash' } }, 'included-hash'],
  ['empty ID with hash', { public: { txId: '', transactionHash: 'included-hash' } }, 'included-hash'],
] as const) {
  test(`an included activation completes with ${name}`, async () => {
    const f = await fixture();
    const r = f.resume(undefined, undefined, f.passkey.assertion, async () => { await f.activate(); return reply; });
    assert.equal(await r.session.activate(), r.account);
    assert.equal(r.seen.submitted, 1); assert.equal(r.record.retired, true);
    assert.equal(r.record.transactionId, expectedId); assert.ok(r.session.device);
    const viewingKey = bytes(); await r.account.rotateEncKey(r.session.device, viewingKey);
    assert.deepEqual(f.sim.ledger().enc_key, viewingKey);
  });
}

test('a reply without an ID cannot complete an account that remains dormant', async () => {
  const f = await fixture(), r = f.resume(undefined, undefined, undefined, async () => ({}));
  await assert.rejects(() => r.session.activate(), /activation not yet confirmed/);
  assert.equal(r.record.transactionId, undefined); assert.equal(r.record.retired, undefined);
  assert.equal(r.seen.registered, 0); assert.equal(r.session.device, undefined);
});

for (const stage of ['initial observation', 'completion recheck'] as const) {
  test(`the original submission error survives a failed ${stage}`, async () => {
    const f = await fixture(), refusal = new Error('proof request refused');
    const r = f.resume(undefined, undefined, undefined, async () => {
      if (stage === 'completion recheck') await f.activate();
      throw refusal;
    });
    let observations = 0;
    r.account.ledgerState = async () => {
      if (++observations === (stage === 'initial observation' ? 2 : 3)) throw new Error('indexer temporarily unavailable');
      return f.sim.ledger();
    };
    await assert.rejects(() => r.session.activate(), error => error === refusal);
    assert.equal(r.seen.submitted, 1); assert.equal(r.seen.registered, 0);
  });
}

test('a ledger 9 block can still contain a ledger 8 account state', () => {
  // Supply only the header. The era guard must run before deserialization.
  const contractState = SerializedContractState.fromBytes('v8', Buffer.from(`${LEDGER_STATE_TAGS.ContractState.v8}:`));
  assert.throws(() => decodeContractState({ protocolVersion: 2_000_000, contractState }), /requires a Ledger 9 contract state/);
});

function immediateDustRetries(t: TestContext) {
  const delays: number[] = [], schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 10_000) delays.push(delay);
    return schedule(callback, delay === 10_000 ? 0 : delay, ...args);
  }) as typeof setTimeout);
  return delays;
}

test('only definite node refusals rule out an unknown payment outcome', () => {
  for (const message of ['submitTx: invalid transaction response', 'invalid transaction response',
    'Error: invalid transaction response', 'Error: Invalid Transaction: unreadable response',
    'transport: Invalid Transaction: unreadable response']) {
    assert.equal(isNodeRefusal(new Error('submission failed', { cause: new Error(message) })), false, message);
  }
  for (const cause of [{ code: 1010 }, { _tag: 'TransactionInvalidError' }, new Error('Invalid Transaction: fee budget exhausted'),
    new ProviderFailedError('submitTx', undefined, new Error('Error: Invalid Transaction: fee budget exhausted')),
    new Error('RpcError: 1010: Invalid Transaction: Custom error: 231')]) {
    assert.equal(isNodeRefusal(new Error('submission failed', { cause })), true);
  }
});

test('DUST hints and definitive node refusals are separate decisions', () => {
  for (const [message, dust, refusal] of [
    ['DustDoubleSpend', true, true],
    ['NotNormalized', true, true],
    ['OutOfDustValidityWindow', true, true],
    ['OutsideTimeToDismiss', false, true],
    ['1010: Malformed(NotNormalized)', true, true],
    ['Malformed(NotNormalized)', true, true],
    ['Malformed(OutOfDustValidityWindow)', true, true],
    ['Malformed(Zswap(NotNormalized))', false, true],
    ['MalformedZswapErrorCode::NotNormalized', false, false],
    ['Invalid Transaction: Custom error: 196', true, true],
    ['Invalid Transaction: Custom error: 238', false, true],
    ['transport: Invalid Transaction: Custom error: 196', false, false],
    ['insufficient dust', true, false],
    ['could not balance dust', true, false],
    ['transport: DustDoubleSpend', true, false],
  ] as const) {
    const error = new Error(message);
    assert.equal(isDustRace(error), dust, message);
    assert.equal(isNodeRefusal(error), refusal, message);
  }
});

test('only typed Effect failures expose a nested DUST refusal', async () => {
  // Keep the token off the outer FiberFailure message so this exercises traversal.
  const wrapped = new Error('provider failed', { cause: new Error('DustDoubleSpend') });
  await assert.rejects(Effect.runPromise(Effect.fail(wrapped)), error => isDustRace(error) && isNodeRefusal(error));
  await assert.rejects(Effect.runPromise(Effect.die(wrapped)), error => !isDustRace(error) && !isNodeRefusal(error));
});

test('submission classification recognises a named error and excludes proving errors', () => {
  const error = Object.assign(new Error('reply lost'), { name: 'SubmissionError' });
  assert.equal(isSubmissionFailure(error), true);
  assert.equal(isSubmissionFailure(new ProviderFailedError('proveTx', undefined, new Error('reply lost'))), false);
});

test('three DUST retries rethrow the fourth refusal without another wait', async t => {
  const delays = immediateDustRetries(t);
  const final = new Error('DustDoubleSpend');
  let attempts = 0;
  await assert.rejects(submitWithDustRetry('maintenance', async () => {
    if (++attempts === 4) throw final;
    throw new Error('NotNormalized');
  }), error => error === final);
  assert.equal(attempts, 4);
  assert.deepEqual(delays, [10_000, 10_000, 10_000]);
});

test('bootstrap retries the numeric DUST refusals preserved by SDK 6', async t => {
  const delays = immediateDustRetries(t);
  // Sanitized cause chain from a maintenance wave on node 2.1.300.
  const refusal = (code: number) => {
    const rpc = new Error(`RpcError: 1010: Invalid Transaction: Custom error: ${code}`);
    const failed = new Error('SubmissionError: Transaction submission failed', { cause: rpc });
    const submission = new Error('SubmissionError: Transaction submission error', { cause: failed });
    return new ProviderFailedError('submitTx', undefined,
      new Error('(FiberFailure) SubmissionError: Transaction submission error', { cause: submission }));
  };
  for (const code of [116, 118, 170, 172, 195, 197, 231, 238, 1170, 1710, 1960]) {
    const error = refusal(code);
    await assert.rejects(submitWithDustRetry('maintenance', async () => { throw error; }), e => e === error);
  }
  assert.deepEqual(delays, []);
  for (const code of [117, 171, 196]) {
    let attempts = 0;
    await submitWithDustRetry('maintenance', async () => {
      if (++attempts === 1) throw refusal(code);
    });
    assert.equal(attempts, 2);
    assert.deepEqual(delays.splice(0), [10_000]);
  }
});

test('a transient reconciliation failure preserves dust retry and eventual completion', async t => {
  const f = await fixture(), delays = immediateDustRetries(t);
  let attempts = 0, observations = 0;
  const r = f.resume(undefined, undefined, f.passkey.assertion, async () => {
    if (++attempts === 1) throw new ProviderFailedError('submitTx', 'activate_initial_passkey',
      new Error('SubmissionError: rejected', { cause: new Error('DustDoubleSpend') }));
    await f.activate(); return {};
  });
  r.account.ledgerState = async () => {
    if (++observations === 2) throw new Error('indexer temporarily unavailable');
    return f.sim.ledger();
  };
  assert.equal(await r.session.activate(), r.account);
  assert.equal(r.seen.submitted, 2); assert.deepEqual(delays, [10_000]);
  assert.equal(r.record.retired, true); assert.equal(r.record.transactionId, undefined); assert.ok(r.session.device);
});

for (const outcome of ['included', 'dormant', 'refused', 'proof failure'] as const) {
  test(`SDK-wrapped activation failure with a failed first observation (${outcome})`, async t => {
    const f = await fixture(), delays = immediateDustRetries(t);
    const failure = {
      included: new ProviderFailedError('submitTx', 'activate_initial_passkey', new Error('connection closed')),
      dormant: new Error('SDK error', { cause: new Error('SubmissionError: reply lost') }),
      refused: new ProviderFailedError('submitTx', 'activate_initial_passkey',
        new Error('SubmissionError: rejected', { cause: new Error('Error: Invalid Transaction: fee budget exhausted') })),
      'proof failure': new ProviderFailedError('proveTx', 'activate_initial_passkey', new Error('connection closed')),
    }[outcome];
    const r = f.resume(undefined, undefined, f.passkey.assertion, async () => {
      if (outcome === 'included') await f.activate();
      throw failure;
    });
    let reads = 0;
    r.account.ledgerState = async () => {
      if (++reads === 2) throw new Error('indexer temporarily unavailable');
      return f.sim.ledger();
    };
    if (outcome === 'included') {
      assert.equal(await r.session.activate(), r.account);
      assert.equal(r.record.retired, true); assert.ok(r.session.device);
    } else {
      await assert.rejects(() => r.session.activate(), error => error === failure);
      assert.equal(r.record.retired, undefined); assert.equal(r.session.device, undefined);
    }
    assert.equal(r.seen.submitted, 1, 'a retry can observe inclusion but must never replay the submission');
    assert.equal(r.record.transactionId, undefined);
    assert.deepEqual(delays, outcome === 'included' || outcome === 'dormant' ? [10_000] : []);
  });
}

for (const unavailable of ['source error', 'source throw', 'empty stream', 'timeout'] as const) {
  test(`retry completes from history after a transient ${unavailable}`, async t => {
    const f = await fixture(), delays = immediateDustRetries(t);
    if (unavailable === 'timeout') {
      const schedule = globalThis.setInterval;
      t.mock.method(globalThis, 'setInterval', ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) =>
        schedule(callback, delay === 15_000 ? 0 : delay, ...args)) as typeof setInterval);
    }
    let histories = 0;
    const r = f.resume(() => {
      if (++histories > 1) return of(...f.history);
      if (unavailable === 'source throw') throw new Error('history transport unavailable');
      if (unavailable === 'source error') return throwError(() => new Error('history transport unavailable'));
      return unavailable === 'timeout' ? NEVER : EMPTY;
    }, undefined, f.passkey.assertion, async () => {
      await f.activate(); await f.withdraw(); throw new Error('SubmissionError: reply lost');
    });
    assert.equal(await r.session.activate(), r.account);
    assert.equal(histories, 2); assert.equal(r.seen.submitted, 1);
    assert.deepEqual(delays, [10_000]); assert.equal(r.record.retired, true); assert.ok(r.session.device);
  });
}

test('persistently unavailable history preserves the original submission error without resubmission', async t => {
  const f = await fixture(), delays = immediateDustRetries(t), refusal = new Error('SubmissionError: reply lost');
  const r = f.resume(() => throwError(() => new Error('history unavailable')), undefined, undefined, async () => {
    await f.activate(); await f.withdraw(); throw refusal;
  });
  await assert.rejects(() => r.session.activate(), error => error === refusal);
  assert.equal(r.seen.histories, 4); assert.equal(r.seen.submitted, 1);
  assert.deepEqual(delays, [10_000, 10_000, 10_000]); assert.equal(r.session.device, undefined);
});

test('mapped history mismatches keep their semantic rejection after submission failure', async t => {
  const f = await fixture(), delays = immediateDustRetries(t);
  const r = f.resume(() => {
    // A real historical state from another network must not be mistaken for
    // a transient stream error and retried under the submission failure.
    return of({ data: otherState });
  }, undefined, undefined, async () => {
    await f.activate(); await f.withdraw(); throw new Error('SubmissionError: reply lost');
  });
  const other = await fixture(), otherState = other.sim.state;
  await assert.rejects(() => r.session.activate(), /history does not match the onboarding record/);
  assert.equal(r.seen.submitted, 1); assert.deepEqual(delays, []); assert.equal(r.session.device, undefined);
});

test('retry never dispatches while deployment verification remains unavailable', async t => {
  const f = await fixture(), delays = immediateDustRetries(t), refusal = new Error('SubmissionError: DustDoubleSpend');
  const r = f.resume(undefined, undefined, undefined, async () => { throw refusal; });
  r.options.verifyDeployment = async () => {
    if (r.seen.submitted) throw new Error('deployment verification unavailable');
  };
  await assert.rejects(() => r.session.activate(), error => error === refusal);
  assert.equal(r.seen.submitted, 1); assert.deepEqual(delays, [10_000, 10_000, 10_000]);
  assert.equal(r.record.retired, undefined); assert.equal(r.session.device, undefined);
});

test('a definitive network mismatch after submission is not replaced by its original error', async () => {
  const f = await fixture(), r = f.resume(undefined, undefined, undefined, async () => {
    throw new Error('SubmissionError: reply lost');
  });
  r.options.observeNetwork = async () => r.seen.submitted
    ? { ...r.options.network, genesisHash: bytes() } : r.options.network;
  await assert.rejects(() => r.session.activate(), /chain\/configuration mismatch/);
  assert.equal(r.seen.submitted, 1); assert.equal(r.session.device, undefined);
});

for (const outcome of ['lost inclusion reply', 'relayer wins'] as const) {
  test(`activation completes after ${outcome} without a second submission`, async () => {
    const f = await fixture();
    const r = f.resume(undefined, undefined, f.passkey.assertion, async (...args) => {
      await f.activate();
      if (outcome === 'lost inclusion reply') throw new Error('SubmissionError: connection closed after inclusion');
      // The same approval was included between the initial check and our
      // build. The generated runtime rejects our duplicate as already booted.
      await f.call('activate_initial_passkey', ...args);
    });
    assert.equal(await r.session.activate(), r.account);
    assert.equal(r.seen.submitted, 1);
    assert.equal(r.record.retired, true);
    assert.equal(r.record.transactionId, undefined, 'a lost reply cannot supply a trustworthy transaction ID');
    assert.ok(r.session.device);
    const viewingKey = bytes();
    await r.account.rotateEncKey(r.session.device, viewingKey);
    assert.deepEqual(f.sim.ledger().enc_key, viewingKey);
  });
}

test('ambiguous activation completion still checks original installation after intervening use', async () => {
  const f = await fixture();
  const r = f.resume(undefined, undefined, f.passkey.assertion, async () => {
    await f.activate(); await f.withdraw(); throw new Error('SubmissionError: reply lost');
  });
  assert.equal(await r.session.activate(), r.account);
  assert.equal(r.seen.submitted, 1); assert.equal(r.seen.histories, 1);
  assert.equal(r.record.retired, true); assert.ok(r.session.device);
});

test('activation failure is preserved while the intended account remains dormant', async () => {
  const f = await fixture(), refusal = new Error('proof construction refused');
  const r = f.resume(undefined, undefined, undefined, async () => { throw refusal; });
  await assert.rejects(() => r.session.activate(), error => error === refusal);
  assert.equal(r.seen.submitted, 1); assert.equal(r.record.retired, undefined);
  assert.equal(r.session.device, undefined); assert.equal(f.sim.ledger().booted, false);
});

test('a failed activation cannot conceal a competing initial device', async () => {
  const f = await fixture();
  const r = f.resume(undefined, undefined, undefined, async () => {
    await f.activateDifferentTarget(); throw new Error('SubmissionError: reply lost');
  });
  await assert.rejects(() => r.session.activate(), /unexpected initial device/);
  assert.equal(r.seen.submitted, 1); assert.equal(r.seen.registered, 0);
  assert.equal(r.session.device, undefined);
});

test('a failed activation reports recovery replacement separately', async () => {
  const f = await fixture();
  const r = f.resume(undefined, undefined, undefined, async () => {
    await f.recover(); throw new Error('SubmissionError: reply lost');
  });
  await assert.rejects(() => r.session.activate(), BootstrapRecoveryReplacedError);
  assert.equal(r.seen.submitted, 1); assert.equal(r.seen.registered, 0);
  assert.equal(r.record.retired, true); assert.equal(r.session.device, undefined);
});

for (const failure of ['network', 'deployment', 'activation', 'recovery'] as const) {
  test(`external credential retention rejects after ${failure} preflight failure`, async () => {
    const f = await fixture(), r = f.resume();
    const credential = r.record.credential!;
    delete r.record.credential; delete r.record.approval;
    if (failure === 'network') r.options.observeNetwork = async () => ({ ...r.options.network, genesisHash: bytes() });
    if (failure === 'deployment') r.options.verifyDeployment = async () => { throw new Error('untrusted deployment'); };
    if (failure === 'activation') await f.activate();
    if (failure === 'recovery') await f.recover();
    await assert.rejects(() => r.session.retainCredential(credential), /mismatch|untrusted deployment|dormant bootstrap/);
    assert.equal(r.record.credential, undefined); assert.equal(r.seen.persisted, 0);
  });
}

for (const [name, deployed] of [
  ['recovery key', { initialRecoveryPk: JubjubDevice.generate().pk }],
  ['recovery wrap', { initialWrap: bytes(64) }],
  ['veto window', { vetoWindowSeconds: 0n }],
] as const) {
  test(`onboarding stops at an account deployed with another ${name}`, async () => {
    const f = await fixture(deployed), mismatch = /account recovery settings do not match the onboarding record/;
    let assertions = 0;
    const r = f.resume(undefined, undefined, async challenge => { assertions++; return f.passkey.assertion(challenge); });
    await assert.rejects(() => r.session.inspect(), mismatch);
    await assert.rejects(() => r.session.activate(), mismatch);
    await assert.rejects(() => r.session.approve(), mismatch);
    const credential = r.record.credential!;
    delete r.record.credential; delete r.record.approval;
    await assert.rejects(() => r.session.registerBrowserCredential('test'), mismatch);
    await assert.rejects(() => r.session.retainCredential(credential), mismatch);
    assert.equal(r.record.credential, undefined); assert.equal(assertions, 0);
    assert.deepEqual(r.seen, { histories: 0, registered: 0, persisted: 0, submitted: 0, erased: 0 });
  });
}

test('inspection resolves false for a matching dormant account and rejects a replaced boot commitment', async () => {
  const f = await fixture(), r = f.resume();
  assert.equal(await r.session.inspect(), false);
  await f.sim.recoverSubmit(f.recovery, JubjubDevice.generate(), JubjubDevice.generate().pk, BigInt(f.sim.now));
  assert.equal(await r.session.inspect(), false, 'a pending recovery leaves the birth settings in place');
  assert.equal(r.seen.persisted, 0); assert.equal(r.record.retired, undefined);
  r.account.ledgerState = async () => ({ ...f.sim.ledger(), boot: bytes() });
  await assert.rejects(() => r.session.inspect(), /no longer the expected dormant bootstrap/);
});

test('completion survives a recovery session published after activation', async () => {
  const f = await fixture(); await f.activate(); await f.publishRecovery();
  const r = f.resume();
  assert.notDeepEqual(f.sim.ledger().recovery_key_hash, r.record.birthRecovery.keyHash);
  assert.equal(await r.session.inspect(), true);
  assert.equal(await r.session.activate(), r.account);
  assert.equal(r.record.retired, true); assert.equal(r.seen.submitted, 0);
});

test('external credential retention verifies the dormant deployment before persisting', async () => {
  const f = await fixture(), r = f.resume(), credential = r.record.credential!;
  delete r.record.credential; delete r.record.approval;
  let observations = 0, verifications = 0;
  r.options.observeNetwork = async () => { observations++; return r.options.network; };
  r.options.verifyDeployment = async () => { verifications++; };
  await r.session.retainCredential(credential);
  assert.equal(observations, 1); assert.equal(verifications, 1); assert.equal(r.seen.persisted, 1);
  assert.deepEqual(r.record.credential, credential);
});

test('fresh approval retains its provider for the completed device and its next account operation', async () => {
  const f = await fixture(), r = f.resume();
  delete r.record.approval;
  let assertions = 0;
  const session = r.account.signedBootstrapSession(r.record, { ...r.options,
    assertionProvider: async () => { throw new Error('explicit approval provider must override this default'); },
  }, f.temporary);
  assert.equal(session.device, undefined);
  const approval = await session.approve(async challenge => { assertions++; return f.passkey.assertion(challenge); });
  assert.equal(assertions, 1); assert.equal(session.device, undefined);
  await f.call('activate_initial_passkey', ...signedBootstrapActivationArgs(approval));
  assert.equal(await session.activate(), r.account);
  assert.ok(session.device);
  const viewingKey = bytes();
  await r.account.rotateEncKey(session.device, viewingKey);
  assert.equal(assertions, 2);
  assert.deepEqual(f.sim.ledger().enc_key, viewingKey);
  assert.equal(f.sim.ledger().device_nonces.lookup(0n), 1n);
});

test('a reconnected retained approval uses its supplied provider without prompting for approval again', async () => {
  const f = await fixture(); let assertions = 0;
  const r = f.resume(undefined, undefined, async challenge => { assertions++; return f.passkey.assertion(challenge); });
  assert.equal(r.session.device, undefined);
  await r.session.approve(); assert.equal(assertions, 0);
  await f.activate(); await r.session.activate(); assert.ok(r.session.device);
  const viewingKey = bytes(); await r.account.rotateEncKey(r.session.device, viewingKey);
  assert.equal(assertions, 1); assert.deepEqual(f.sim.ledger().enc_key, viewingKey);
});

test('historical completion restores the supplied signer and recovery inspection clears it', async () => {
  const f = await fixture(); await f.activate(); await f.withdraw(); let assertions = 0;
  const r = f.resume(undefined, undefined, async challenge => { assertions++; return f.passkey.assertion(challenge); });
  assert.equal(await r.session.inspect(), true); assert.ok(r.session.device);
  const viewingKey = bytes(); await r.account.rotateEncKey(r.session.device, viewingKey);
  assert.equal(assertions, 1); assert.deepEqual(f.sim.ledger().enc_key, viewingKey);
  assert.equal(f.sim.ledger().device_nonces.lookup(0n), 2n);
  await f.recover();
  await assert.rejects(() => r.session.inspect(), BootstrapRecoveryReplacedError);
  assert.equal(r.session.device, undefined);
});

for (const activity of ['withdrawal', 'device enrolment'] as const) {
  test(`resume a pre-submission record after activation and another session's ${activity}`, async () => {
    const f = await fixture(); await f.activate();
    if (activity === 'withdrawal') await f.withdraw(); else await f.addDevice();
    assert.equal(ledger(f.history[1].data).device_nonces.lookup(0n), 0n, 'history retains the original installation');
    assert.equal(f.sim.ledger().device_nonces.lookup(0n), 1n);
    assert.deepEqual(f.sim.ledger().devices.lookup(0n), f.passkey.device.entryAt(f.sim.address, 0n, 1n));
    const r = f.resume();
    assert.equal(await r.session.inspect(), true);
    assert.equal(await r.session.activate(), r.account);
    assert.equal(r.record.retired, true); assert.equal(r.record.transactionId, undefined);
    assert.equal(r.seen.registered, 2); assert.equal(r.seen.submitted, 0);
    assert.equal(r.session.device?.deviceId, 0n);
    assert.equal(await r.account.resolveUseCounter(r.session.device!), 1n, 'normal discovery resolves the rolled entry');
  });
}

test('historical completion survives removal of the initial device and grants no live authority', async () => {
  const f = await fixture(); await f.activate(); const second = await f.addDevice();
  const intent = pureCircuits.device_removal_intent(0n);
  await f.sim.authorised('remove_device', (ctx, d) => jubjubChallenges.removeDevice(ctx, d.pk, intent), [0n], second);
  f.history.push({ data: f.sim.state });
  const r = f.resume(); assert.equal(await r.session.inspect(), true);
  assert.equal(r.seen.registered, 1);
  assert.equal(f.sim.ledger().devices.member(0n), false);
  await assert.rejects(r.account.discoverUseCounter(r.session.device!), /unknown device entry/);
});

for (const initiallyActivated of [false, true]) test(`recovery replacement has a distinct outcome (initial activation=${initiallyActivated})`, async () => {
  const f = await fixture(); if (initiallyActivated) await f.activate(); await f.recover();
  const r = f.resume();
  await assert.rejects(() => r.session.inspect(), BootstrapRecoveryReplacedError);
  await assert.rejects(() => r.session.activate(), BootstrapRecoveryReplacedError);
  assert.equal(r.record.retired, true); assert.equal(r.seen.registered, 0); assert.equal(r.seen.submitted, 0);
});

test('unavailable or incomplete history cannot turn a retained approval into an activation receipt', async () => {
  const f = await fixture(); await f.activate(); await f.withdraw();
  for (const stream of [() => EMPTY, () => throwError(() => new Error('history unavailable')), () => of({ data: f.sim.state })]) {
    const r = f.resume(stream); await assert.rejects(() => r.session.inspect());
    assert.equal(r.seen.registered, 0); assert.equal(r.seen.submitted, 0);
  }
});

test('the first activated state must contain the intended key, even if a later state does', async () => {
  const f = await fixture(), other = await f.activateDifferentTarget();
  const entry = f.passkey.device.entryAt(f.sim.address, 0n, 0n);
  const auth = await deviceAtId(other.device, 0n).sign(p256Challenges.addDevice(f.sim.callContext(), other.pk, entry), 0n);
  await f.call('add_device_with_p256', entry, ...authArgs(auth));
  assert.deepEqual(f.sim.ledger().devices.lookup(1n), deviceAtId(f.passkey.device, 1n).entryAt(f.sim.address, 0n, 0n));
  const r = f.resume();
  await assert.rejects(() => r.session.inspect(), /unexpected initial device/);
  assert.equal(r.seen.registered, 0); assert.equal(r.seen.submitted, 0);
});

test('recovery during persistence is rechecked on the immediate-success path', async () => {
  const f = await fixture(); await f.activate(); let pending = true;
  const r = f.resume(undefined, async () => { if (pending) { pending = false; await f.recover(); } });
  await assert.rejects(() => r.session.inspect(), BootstrapRecoveryReplacedError);
  assert.equal(r.seen.registered, 0);
});

test('changing the retained target during persistence cannot register another credential', async () => {
  const f = await fixture(); await f.activate();
  const r = f.resume(undefined, async record => { record.credential!.pk = softwarePasskey().pk; });
  await assert.rejects(() => r.session.inspect(), /target changed/);
  assert.equal(r.seen.registered, 0);
});
