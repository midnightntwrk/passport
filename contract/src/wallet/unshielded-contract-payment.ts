import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { ContractState as RuntimeState } from '@midnight-ntwrk/compact-runtime';
import { CompiledContract, ContractExecutable, type Contract as CompactContract } from '@midnight-ntwrk/compact-js';
import { getPublicStates, submitTx } from '@midnight-ntwrk/midnight-js-contracts';
import { getNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import { asContractAddress, encodeContractKeyLocation, exitResultOrError, hashVerifierKey, makeContractExecutableRuntime, SucceedEntirely, type TxStatus } from '@midnight-ntwrk/midnight-js-types';
import {
  ContractState, ContractCallPrototype, Intent, Transaction, communicationCommitmentRandomness,
} from '@midnightntwrk/ledger-v9';
import { isDustRace, isNodeRefusal, submitWithDustRetry } from './dust-retry.js';
import { Contract, type Ledger } from './contract.js';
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

async function readPaymentStates(providers: Providers, payer: string, payee: string) {
  const block = await providers.publicDataProvider.queryBlock();
  if (!block) throw new Error('no indexed block available');
  const at = { type: 'blockHash' as const, blockHash: block.hash };
  const [sender, receiver] = await Promise.all([payer, payee].map(address =>
    providers.publicDataProvider.queryContractState(address, at)));
  return { blockHash: block.hash, sender, receiver };
}

export async function requirePaymentOperation(providers: Providers, address: string, circuit: string,
  role: 'payer' | 'recipient', state: RuntimeState | null) {
  const reason = role === 'recipient' ? 'unsupported_recipient' : 'account_not_capable';
  if (!state) throw new Error(`${reason}: no contract at ${address}`);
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
  const version = readAccountLedger(state.data).spec_version;
  if (version !== 5n && version !== 6n && version !== 7n) throw new Error(`${reason}: schema 5, 6 or 7 required at ${address}`);
  return operation;
}

async function referenceAccount(version: bigint, withdrawal: Withdrawal, sendKey: Uint8Array, receiveKey: Uint8Array) {
  if (version === 5n) {
    const historical = await import('passport-reference-account-schema5');
    const matches = (id: string, key: Uint8Array) => historical.expectedVk[id] === createHash('sha256').update(key).digest('hex');
    if (!matches(withdrawal, sendKey) || !matches('deposit_unshielded', receiveKey)) {
      throw new Error('account_not_capable: payment verifier differs from the schema-5 reference bundle');
    }
    return CompiledContract.make<CompactContract.Any, any>('account', historical.Contract).pipe(
      CompiledContract.withWitnesses(makeWitnesses()),
      CompiledContract.withCompiledFileAssets(fileURLToPath(new URL('../', import.meta.resolve('passport-reference-account-schema5')))),
    );
  }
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
  const { blockHash, sender, receiver } = await readPaymentStates(providers, payer, payee);
  const [sendOp, receiveOp] = await Promise.all([
    requirePaymentOperation(providers, payer, withdrawal, 'payer', sender),
    requirePaymentOperation(providers, payee, 'deposit_unshielded', 'recipient', receiver),
  ]);
  const payerLedger = readAccountLedger(sender!.data);
  const balances = payerLedger.unshielded_balances;
  if (!balances.member(paymentColor)) throw new Error('no balance for color');
  const payerBalance = balances.lookup(paymentColor);
  const payerRound = payerLedger.round, payeeRound = readAccountLedger(receiver!.data).round;
  if (payerBalance < amount) throw new Error('insufficient balance');
  const { ledgerParameters } = await getPublicStates(providers.publicDataProvider, payer, blockHash);
  const bundle = compiledContract ?? await referenceAccount(payerLedger.spec_version, withdrawal, sendOp.verifierKey!, receiveOp.verifierKey!);
  const executable = ContractExecutable.make<CompactContract.Any, any>(bundle);
  const circuits = new Set<string>(executable.getProvableCircuitIds());
  // Schemas 6 and 7 publish the same circuit names. Only a caller with
  // the matching historical executable and pinned verifier can pay from 6.
  if (payerLedger.spec_version === 6n && !compiledContract) {
    throw new Error('account_not_capable: schema 6 requires its original compiled payment bundle');
  }
  const version = circuits.has('authenticate_with_grant_jubjub') ? payerLedger.spec_version : 5n;
  if ((version >= 6n) !== circuits.has('authenticate_with_grant_jubjub') || payerLedger.spec_version !== version || !circuits.has(withdrawal) || !circuits.has('deposit_unshielded') ||
      !circuits.has('issue_grant_v3_with_jubjub')) {
    throw new Error('account_not_capable: use the payer account’s matching compiled payment bundle');
  }
  // The two supported recipient schemas have the same deposit verifier and the
  // same indices for balances and round. The exact trusted VK was checked above.
  async function root(address: string, circuitId: Withdrawal | 'deposit_unshielded', state: RuntimeState,
    operation: typeof sendOp, args: unknown[]) {
    const runtime = makeContractExecutableRuntime(providers.zkConfigProvider, { coinPublicKey: '00'.repeat(32) });
    const exit = await runtime.runPromiseExit(executable.circuit(executable.circuitId(circuitId), {
      address: asContractAddress(address), contractState: state, privateState: emptyCoinStore(), ledgerParameters, parentBlockHash: blockHash,
    }, ...args)).finally(() => runtime.dispose());
    const [frame] = exitResultOrError(exit).calls;
    const [guaranteed, fallible] = frame.public.partitionedTranscript;
    // Schema-5 payment circuits have no checkpoints. Keep each complete, costed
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
    const send = await root(payer, withdrawal, sender!, sendOp, [paymentColor, amount, { bytes: destination }, ...auth]);
    const receive = await root(payee, 'deposit_unshielded', receiver!, receiveOp, [paymentColor, amount]);
    const intent = Intent.new(new Date(Date.now() + 3_600_000)).addCall(send).addCall(receive);
    const tx = Transaction.fromPartsRandomized(getNetworkId(), undefined, undefined, intent);
    const receipt = await submitWithDustRetry(withdrawal, async () => {
      const current = await readPaymentStates(providers, payer, payee);
      if (!current.sender || !current.receiver) throw new ContractPaymentStaleState('account unavailable');
      const payerNow = readAccountLedger(current.sender.data);
      await beforeAttempt?.(payerNow);
      if (payerNow.round !== payerRound) throw new ContractPaymentStaleState('payer round changed');
      if (readAccountLedger(current.receiver.data).round !== payeeRound) throw new ContractPaymentStaleState('payee round changed');
      const balancesNow = payerNow.unshielded_balances;
      if (!balancesNow.member(paymentColor) || balancesNow.lookup(paymentColor) !== payerBalance) {
        throw new ContractPaymentStaleState('payer balance changed');
      }
      let acknowledgedIds: string[] = [];
      try {
        return await submitTx({ ...providers, midnightProvider: {
          supportedEras: providers.midnightProvider.supportedEras,
          async submitTx(balanced) {
            if (balanced.version !== 'v9') throw new Error('contract payment requires ledger v9');
            const ids = balanced.tx.identifiers();
            if (!ids.length) throw new Error('balanced payment has no transaction identifiers');
            let acknowledgement: string;
            try {
              acknowledgement = await providers.midnightProvider.submitTx(balanced);
            } catch (error) {
              if (isNodeRefusal(error)) throw error;
              throw new ContractPaymentOutcomeUnknown(ids, error);
            }
            acknowledgedIds = [...new Set([...ids, acknowledgement])];
            return acknowledgement;
          },
        } }, { unprovenTx: tx, circuitId: [withdrawal, 'deposit_unshielded'] });
      } catch (error) {
        if (acknowledgedIds.length) throw new ContractPaymentOutcomeUnknown(acknowledgedIds, error);
        throw error;
      }
    }, error => !(error instanceof ContractPaymentOutcomeUnknown) && isDustRace(error));
    if (receipt.status !== SucceedEntirely) throw new ContractPaymentFailed(receipt.txId, receipt.status);
    return { txId: receipt.txId };
  }
  return { payerLedger, color: paymentColor.slice(), recipient: destination.slice(), submit };
}
