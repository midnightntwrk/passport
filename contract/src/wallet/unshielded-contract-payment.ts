import { decodeContractState, requireNetworkId } from './sdk-state.js';
import { fileURLToPath } from 'node:url';
import type { ContractState as RuntimeState } from '@midnight-ntwrk/compact-runtime';
import { CompiledContract, type Contract as CompactContract } from '@midnightntwrk/compact-js';
import { submitTx } from '@midnightntwrk/midnight-js-contracts';
import { asContractAddress, encodeContractKeyLocation, exitResultOrError, hashVerifierKey, makeLedger9ContractExecutableRuntime, LedgerTransaction, SucceedEntirely, type TxStatus } from '@midnightntwrk/midnight-js-types';
import {
  ContractState, LedgerParameters, ContractCallPrototype, Intent, Transaction, communicationCommitmentRandomness,
} from '@midnightntwrk/ledger-v9';
import { isDustRace, isNodeRefusal, submitWithDustRetry } from './dust-retry.js';
import { Contract, type Ledger } from './contract.js';
import { accountExecutable } from './wave-deploy.js';
import { readAccountLedger } from './account-ledger.js';
import { bytesToHex, hexToBytes } from './hex.js';
import { emptyCoinStore, makeWitnesses } from './witnesses.js';
import { equalBytes } from './webauthn.js';
import type { Arm } from './signer.js';

type Withdrawal = `withdraw_unshielded_to_contract_with_${Arm | `grant_${Arm}`}`;
type Providers = Parameters<typeof submitTx>[0] & { zkConfigProvider: { getVerifierKey(id: string): Promise<Uint8Array> } };

/** The signed payment reached the submit seam. Resolve these final transaction
 * identifiers with the indexer before requesting another payment signature. */
export class ContractPaymentOutcomeUnknown extends Error {
  constructor(readonly transactionIds: readonly string[], cause: unknown) {
    super(`Contract payment outcome unknown. Check ${transactionIds.join(', ')} before retrying.`, { cause });
    this.name = 'ContractPaymentOutcomeUnknown';
  }
}

/** An indexed receipt reports that the payment failed. */
export class ContractPaymentFailed extends Error {
  constructor(readonly txId: string, readonly status: Exclude<TxStatus, typeof SucceedEntirely>) {
    super(`payment ${txId} ended with ${status}`);
    this.name = 'ContractPaymentFailed';
  }
}

/** The indexed account state no longer matches the prepared payment. */
export class ContractPaymentStaleState extends Error {
  constructor(reason: string) {
    super(`Contract payment state changed: ${reason}. Prepare a new payment.`);
    this.name = 'ContractPaymentStaleState';
  }
}

async function readPaymentStates(providers: Providers, payer: string, payee: string, withdrawal: Withdrawal,
  phase: 'prepare' | 'submit') {
  const block = await providers.publicDataProvider.queryBlock();
  if (!block) throw new Error('no indexed block available');
  const at = { type: 'blockHash' as const, blockHash: block.hash };
  const [from, to] = await Promise.all([payer, payee].map(address =>
    providers.publicDataProvider.queryContractState(address, at)));
  if (phase === 'submit' && (!from || !to)) throw new ContractPaymentStaleState('account unavailable');
  const sender = from && decodeContractState(from);
  const receiver = to && decodeContractState(to);
  const [{ operation: sendOp, snapshot: payerLedger }, { operation: receiveOp }] = await Promise.all([
    requirePaymentOperation(providers, payer, withdrawal, 'payer', sender),
    requirePaymentOperation(providers, payee, 'deposit_unshielded', 'recipient', receiver),
  ]);
  // Each contract read includes the parameters for the requested block.
  if (from.ledgerParameters.era !== 'v9' || to.ledgerParameters.era !== 'v9') {
    throw new Error('contract payment requires Ledger 9 parameters');
  }
  const ledgerParameters = LedgerParameters.deserialize(from.ledgerParameters.serialize());
  return { blockHash: block.hash, sender, receiver, sendOp, receiveOp, payerLedger, ledgerParameters };
}

export async function requirePaymentOperation(providers: Providers, address: string, circuit: string,
  role: 'payer' | 'recipient', state: RuntimeState | null) {
  const reason = role === 'recipient' ? 'unsupported_recipient' : 'account_not_capable';
  if (!state) throw new Error(`${reason}: no contract at ${address}`);
  let snapshot: Ledger;
  try {
    snapshot = readAccountLedger(state.data);
  } catch (cause) {
    throw new Error(`${reason}: schema 10 required at ${address}`, { cause });
  }
  const operation = ContractState.deserialize(state.serialize()).operation(circuit);
  if (!operation?.verifierKey) {
    throw new Error(`${reason}: missing or unrecognised ${circuit} at ${address}`);
  }
  let expectedKey: Uint8Array;
  try {
    expectedKey = await providers.zkConfigProvider.getVerifierKey(circuit);
  } catch (cause) {
    throw new Error(`${reason}: local verifier key unavailable for ${circuit}`, { cause });
  }
  if (!equalBytes(operation.verifierKey, expectedKey)) {
    throw new Error(`${reason}: missing or unrecognised ${circuit} at ${address}`);
  }
  return { operation, snapshot };
}

function referenceAccount() {
  return CompiledContract.make<CompactContract.Any, any>('account', Contract).pipe(
    CompiledContract.withWitnesses(makeWitnesses()),
    CompiledContract.withCompiledFileAssets(fileURLToPath(new URL('../../contracts/managed/account/', import.meta.url))),
  );
}

/** Resolve both accounts at one block before signing. Both accounts must have the expected payment verifiers. */
export async function prepareContractPayment(providers: Providers, payer: string, recipient: Uint8Array,
  color: Uint8Array, amount: bigint, withdrawal: Withdrawal, compiledContract?: CompiledContract.CompiledContract<any, any>) {
  if (recipient.length !== 32 || color.length !== 32 || amount <= 0n || amount >= 1n << 128n) {
    throw new Error('contract payment requires 32-byte recipient and color and a positive Uint<128> amount');
  }
  // Retain the exact public arguments checked before an asynchronous signature.
  const destination = new Uint8Array(recipient);
  const paymentColor = new Uint8Array(color);
  const payee = bytesToHex(destination);
  if (equalBytes(hexToBytes(payer), destination)) throw new Error('self payment');
  const networkId = requireNetworkId(providers);
  const prepared = await readPaymentStates(providers, payer, payee, withdrawal, 'prepare');
  const { payerLedger } = prepared;
  const balances = payerLedger.unshielded_balances;
  if (!balances.member(paymentColor)) throw new Error('no balance for color');
  const payerBalance = balances.lookup(paymentColor);
  if (payerBalance < amount) throw new Error('insufficient balance');
  const executable = accountExecutable(compiledContract ?? referenceAccount());
  async function root({ blockHash, ledgerParameters }: typeof prepared,
    address: string, circuitId: Withdrawal | 'deposit_unshielded', state: RuntimeState,
    operation: typeof prepared.sendOp, args: unknown[]) {
    const runtime = makeLedger9ContractExecutableRuntime(providers.zkConfigProvider, { coinPublicKey: '00'.repeat(32) });
    const exit = await runtime.runPromiseExit(executable.circuit(executable.circuitId(circuitId), {
      address: asContractAddress(address), contractState: state, privateState: emptyCoinStore(), ledgerParameters, parentBlockHash: blockHash,
    }, ...args)).finally(() => runtime.dispose());
    const [frame] = exitResultOrError(exit).calls;
    const [guaranteed, fallible] = frame.public.partitionedTranscript;
    // Payment circuits have no checkpoints. Keep each complete, costed
    // transcript in the same fallible segment so the send funds the deposit.
    const transcript = fallible ?? guaranteed;
    if (!transcript || (guaranteed && fallible)) throw new Error(`expected one complete payment transcript for ${circuitId}`);
    return new ContractCallPrototype(address, circuitId, operation, undefined, transcript,
      frame.private.privateTranscriptOutputs, frame.private.input, frame.private.output, communicationCommitmentRandomness(),
      encodeContractKeyLocation({ contractAddress: address, circuitId, verifierKeyHash: hashVerifierKey(operation.verifierKey!) }));
  }

  let consumed = false;
  async function submit(auth: unknown[], beforeAttempt?: (payerLedger: Ledger) => Promise<void>) {
    if (consumed) throw new Error('payment preparation already used');
    consumed = true;
    const approved = structuredClone(auth);
    const receipt = await submitWithDustRetry(withdrawal, async () => {
      // Revalidate at one fresh block after signing and after every definite
      // DUST refusal. Either account's observer round can move independently.
      const current = await readPaymentStates(providers, payer, payee, withdrawal, 'submit');
      if (!equalBytes(current.sendOp.verifierKey!, prepared.sendOp.verifierKey!) ||
          !equalBytes(current.receiveOp.verifierKey!, prepared.receiveOp.verifierKey!)) {
        throw new ContractPaymentStaleState('payment verifier changed');
      }
      await beforeAttempt?.(current.payerLedger);
      const balancesNow = current.payerLedger.unshielded_balances;
      if (!balancesNow.member(paymentColor) || balancesNow.lookup(paymentColor) !== payerBalance) {
        throw new ContractPaymentStaleState('payer balance changed');
      }
      // Re-run the signature gate and cost both roots against this snapshot.
      // In particular the payee may now have a balance for this colour.
      const send = await root(current, payer, withdrawal, current.sender, current.sendOp,
        [paymentColor, amount, { bytes: destination }, ...approved]);
      const receive = await root(current, payee, 'deposit_unshielded', current.receiver, current.receiveOp, [paymentColor, amount]);
      const intent = Intent.new(new Date(Date.now() + 3_600_000)).addCall(send).addCall(receive);
      const tx = Transaction.fromPartsRandomized(networkId, undefined, undefined, intent);
      let submittedIds: string[] = [];
      try {
        return await submitTx({ ...providers, midnightProvider: {
          supportedEras: providers.midnightProvider.supportedEras,
          async submitTx(balanced) {
            if (balanced.era !== 'v9') throw new Error('contract payment requires ledger v9');
            const ids = balanced.deserialize({ v9: Transaction }).identifiers();
            if (!ids.length) throw new Error('balanced payment has no transaction identifiers');
            let acknowledgement: string;
            try {
              acknowledgement = await providers.midnightProvider.submitTx(balanced);
            } catch (error) {
              if (isNodeRefusal(error)) throw error;
              // The SDK wraps provider errors. Retain IDs here so an
              // ambiguous submission never becomes retryable after wrapping.
              submittedIds = ids;
              throw error;
            }
            submittedIds = [...new Set([...ids, acknowledgement])];
            return acknowledgement;
          },
        } }, { unprovenTx: LedgerTransaction.seal('v9', 'Unproven', tx), circuitId: [withdrawal, 'deposit_unshielded'] });
      } catch (error) {
        if (submittedIds.length) throw new ContractPaymentOutcomeUnknown(submittedIds, error);
        throw error;
      }
    }, error => !(error instanceof ContractPaymentOutcomeUnknown) && isDustRace(error));
    if (receipt.status !== SucceedEntirely) throw new ContractPaymentFailed(receipt.txId, receipt.status);
    return { txId: receipt.txId };
  }
  return { payerLedger, color: paymentColor.slice(), recipient: destination.slice(), submit };
}
