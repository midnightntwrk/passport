import type { CustodyAccount } from '../artifacts/contract/src/wallet/account.js';
import { type K256Device, k256Challenges } from '../artifacts/contract/src/wallet/signer.js';

/** Sign against the recovered ledger before entering the negative check.
 *  Missing arguments and counter lookup errors must fail the suite. */
export async function checkRetiredOwner(
    account: CustodyAccount, owner: K256Device, counter: bigint,
    negative: (label: string, call: () => Promise<unknown>, expected: RegExp) => Promise<void>,
) {
    const entry = new Uint8Array(192).fill(9);
    const ctx = await account.callContext();
    const auth = owner.sign(k256Challenges.appendInbox(ctx, owner.pk, entry), counter);
    await negative('old owner after recovery', () => account.appendInboxWithAuth(entry, auth), /unknown device entry/);
}
