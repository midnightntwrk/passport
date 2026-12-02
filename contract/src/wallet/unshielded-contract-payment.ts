import { createCircuitContext, type ContractState as RuntimeState } from '@midnight-ntwrk/compact-runtime';
import { getPublicStates, submitTx } from '@midnight-ntwrk/midnight-js-contracts';
import { getNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import { encodeContractKeyLocation, hashVerifierKey, SucceedEntirely } from '@midnight-ntwrk/midnight-js-types';
import {
  ContractState, ContractCallPrototype, Intent, PreTranscript, QueryContext, Transaction, communicationCommitmentRandomness,
  partitionTranscripts,
} from '@midnightntwrk/ledger-v9';
import { Cause, Runtime } from 'effect';
import { submitWithDustRetry } from './dust-retry.js';
import { Contract, ledger } from './contract.js';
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

// The pinned node client wraps an RPC refusal in two submission errors and
// Effect.runPromise exposes the original chain on its FiberFailure cause.
function* errorCauses(error: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  while (error != null && !seen.has(error)) {
    seen.add(error);
    yield error;
    if (Runtime.isFiberFailure(error)) {
      const cause = error[Runtime.FiberFailureCauseId];
      if (!Cause.isFailType(cause)) return;
      error = cause.error;
    } else if (typeof error === 'object' && 'cause' in error) {
      error = error.cause;
    } else {
      return;
    }
  }
}

function messageOf(error: unknown): string {
  return typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : String(error);
}

function isNodeRefusal(error: unknown): boolean {
  for (const cause of errorCauses(error)) {
    if (typeof cause === 'object' && cause !== null &&
        (('code' in cause && cause.code === 1010) || ('_tag' in cause && cause._tag === 'TransactionInvalidError'))) return true;
    if (/^Invalid Transaction\b|\b1010:\s*(?:Invalid Transaction|Malformed)\b|\bMalformed\(|\b(?:OutsideTimeToDismiss|DustDoubleSpend|NotNormalized)\b/i.test(messageOf(cause))) return true;
  }
  return false;
}

function isDustRace(error: unknown): boolean {
  if (error instanceof ContractPaymentOutcomeUnknown) return false;
  for (const cause of errorCauses(error)) {
    if (/\b(?:DustDoubleSpend|NotNormalized|could not balance dust|insufficient dust)\b/i.test(messageOf(cause))) return true;
  }
  return false;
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
  if (ledger(state.data).spec_version !== 5n) throw new Error(`${reason}: schema 5 required at ${address}`);
  return operation;
}

/** Resolve both accounts at one block before signing. Only fresh schema-5 deployments are supported. */
export async function prepareContractPayment(providers: Providers, payer: string, recipient: Uint8Array,
  color: Uint8Array, amount: bigint, withdrawal: Withdrawal) {
  if (recipient.length !== 32 || color.length !== 32 || amount <= 0n || amount >= 1n << 128n) {
    throw new Error('contract payment requires 32-byte recipient and color and a positive Uint<128> amount');
  }
  // Retain the exact public arguments checked before an asynchronous signature.
  const destination = new Uint8Array(recipient);
  const paymentColor = new Uint8Array(color);
  const payee = bytesToHex(destination);
  if (equalBytes(hexToBytes(payer), destination)) throw new Error('self payment');
  const block = await providers.publicDataProvider.queryBlock();
  if (!block) throw new Error('no indexed block available');
  const blockHash = block.hash;
  const at = { type: 'blockHash' as const, blockHash };
  const [sender, receiver] = await Promise.all([payer, payee].map(addr =>
    providers.publicDataProvider.queryContractState(addr, at)));
  const [sendOp, receiveOp] = await Promise.all([
    requirePaymentOperation(providers, payer, withdrawal, 'payer', sender),
    requirePaymentOperation(providers, payee, 'deposit_unshielded', 'recipient', receiver),
  ]);
  const payerLedger = ledger(sender!.data);
  const balances = payerLedger.unshielded_balances;
  if (!balances.member(paymentColor)) throw new Error('no balance for color');
  if (balances.lookup(paymentColor) < amount) throw new Error('insufficient balance');
  const { ledgerParameters } = await getPublicStates(providers.publicDataProvider, payer, blockHash);
  const contract = new Contract(makeWitnesses());
  const time = Math.floor(Date.now() / 1000);

  async function root(address: string, circuitId: Withdrawal | 'deposit_unshielded', state: RuntimeState,
    operation: typeof sendOp, args: unknown[]) {
    // Neither circuit uses shielded coins or private wallet state.
    const ctx = createCircuitContext({ circuitId, contractAddress: address, contractState: state,
      coinPublicKeyOrZswapState: { bytes: new Uint8Array(32) }, privateState: emptyCoinStore(), time, parentBlockHash: blockHash });
    const execute = contract.impureCircuits[circuitId] as (context: typeof ctx, ...args: any[]) => Promise<{ context: typeof ctx }>;
    const result = await execute(ctx, ...args);
    const [frame] = result.context.callProofDataTrace;
    const query = new QueryContext(ContractState.deserialize(state.serialize()).data, address);
    query.block = frame.initialQueryContext.block;
    const [[guaranteed, fallible]] = partitionTranscripts([new PreTranscript(query, frame.publicTranscript)], ledgerParameters);
    // Schema-5 payment circuits have no checkpoints. Keep each complete, costed
    // transcript in the same fallible segment so the send funds the deposit.
    const transcript = fallible ?? guaranteed;
    if (!transcript || (guaranteed && fallible)) throw new Error(`expected one complete payment transcript for ${circuitId}`);
    return new ContractCallPrototype(address, circuitId, operation, undefined, transcript,
      frame.privateTranscriptOutputs, frame.input, frame.output, communicationCommitmentRandomness(),
      encodeContractKeyLocation({ contractAddress: address, circuitId, verifierKeyHash: hashVerifierKey(operation.verifierKey!) }));
  }

  let consumed = false;
  async function submit(auth: unknown[], beforeAttempt?: () => Promise<void>) {
    if (consumed) throw new Error('payment preparation already used');
    consumed = true;
    const send = await root(payer, withdrawal, sender!, sendOp, [paymentColor, amount, { bytes: destination }, ...auth]);
    const receive = await root(payee, 'deposit_unshielded', receiver!, receiveOp, [paymentColor, amount]);
    const intent = Intent.new(new Date(Date.now() + 3_600_000)).addCall(send).addCall(receive);
    const tx = Transaction.fromPartsRandomized(getNetworkId(), undefined, undefined, intent);
    const receipt = await submitWithDustRetry(withdrawal, async () => {
      await beforeAttempt?.();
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
    }, isDustRace);
    if (receipt.status !== SucceedEntirely) throw new Error(`payment ${receipt.txId} ended with ${receipt.status}`);
    return { txId: receipt.txId };
  }
  return { payerLedger, color: paymentColor.slice(), recipient: destination.slice(), submit };
}
