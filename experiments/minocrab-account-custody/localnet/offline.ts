import { strict as assert } from 'node:assert';
import { NativeContract, rt, executions } from './adapter.js';
import { checkRetiredOwner } from './recovery.js';
import { CustodyAccount } from '../artifacts/contract/src/wallet/account.js';
import { K256Device, JubjubDevice } from '../artifacts/contract/src/wallet/signer.js';
import { softwarePasskey } from '../artifacts/contract/src/tests/p256-fixtures.js';
import { ledger } from '../artifacts/contract/src/wallet/contract.js';
const b = (n: number) => new Uint8Array(32).fill(n);
for (const owner of [K256Device.generate(), JubjubDevice.generate(), softwarePasskey().device]) {
    const salt = b(1), address = b(2), addressHex = Buffer.from(address).toString('hex'), coinPk = { bytes: b(3) };
    const c = new NativeContract({ held_coin: () => { throw new Error('unexpected witness'); } });
    const recovery = JubjubDevice.generate();
    const init = await c.initialState(rt.createConstructorContext({}, coinPk), owner.bootCommitment(salt), b(4), recovery.pk, new Uint8Array(64), 60n);
    let current = init.currentContractState;
    let now = 1800000000;
    const call = async (name: string, args: any[]) => {
        const ctx = rt.createCircuitContext({ circuitId: name, contractAddress: addressHex, coinPublicKeyOrZswapState: coinPk, contractState: current, privateState: {}, time: now });
        const result = await (c.provableCircuits as any)[name](ctx, ...args);
        current = result.context.callContext.currentQueryContext.state;
    };
    await call(`activate_initial_device_with_${owner.arm}`, owner.arm === 'jubjub' ? [owner.pk, salt] : owner.arm === 'k256' ? [owner.pk, salt, owner.envelope] : [owner.pk, salt, owner.policy]);
    // Exercise the same wallet entry points as the localnet runner. Only
    // replace transport so all calls still go through the native bridge.
    const callTx = new Proxy({}, { get: (_, name: string) => async (...args: unknown[]) => {
        await call(name, args);
        return { public: { txId: 'offline' } };
    } });
    const account: CustodyAccount = Reflect.construct(CustodyAccount, [addressHex, address, {}, 'offline', { callTx }]);
    account.ledgerState = async () => ledger(current);
    const extra = JubjubDevice.generate();
    await account.addDevice(owner, extra);
    assert.equal(ledger(current).device_count, 2n);
    await account.removeDevice(owner, extra);
    assert.equal(ledger(current).device_count, 1n);
    await account.appendInbox(owner, new Uint8Array(192).fill(9));
    const counter = await account.resolveUseCounter(owner);
    assert.equal(counter, 3n);
    if (owner.arm === 'k256') {
        const successor = JubjubDevice.generate();
        await account.recoverSubmit(recovery.sk, successor, JubjubDevice.generate().pk, BigInt(now));
        now += 120;
        await account.recoverFinalise();
        assert.equal(ledger(current).device_epoch, 1n);
        assert.equal(ledger(current).device_count, 1n);
        await checkRetiredOwner(account, owner, counter, async (label, submit, expected) => {
            await assert.rejects(submit, expected, label);
        });
        await account.appendInbox(successor, new Uint8Array(192).fill(10));
        console.log('PASS retired owner rejected by the recovered account and successor accepted');
    }
    console.log('PASS native SDK bridge', owner.arm);
}
console.log(executions);
