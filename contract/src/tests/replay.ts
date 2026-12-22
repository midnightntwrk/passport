// Verifying-mode replay of a prepared call's public transcript onto another
// state, as the node re-executes it. Only pinned reads are judged: declared
// effects are not checked, and runTranscript enforces a gas budget set so
// that gas never decides. The declared-gas helpers at the end replay with the
// gas the ledger builder declares instead.
import { ContractState as RuntimeState, CostModel, QueryContext, type ChargedState } from '@midnight-ntwrk/compact-runtime';
import { type ChargedState as LedgerCharged, ContractState as LedgerState, LedgerParameters, PreTranscript, QueryContext as LedgerQuery,
  partitionTranscripts, type AlignedValue, type RunningCost, type Transcript } from '@midnightntwrk/ledger-v9';
import type { Prepared } from './sim.js';

// A budget, not a measurement. A bytesDeleted budget claims a deletion credit:
// the runtime rejects one above the bytes the call deletes, so it claims none.
const BUDGET = { readTime: 1n << 60n, computeTime: 1n << 60n, bytesWritten: 1n << 40n, bytesDeleted: 0n };

function replay(prepared: Prepared, onto: ChargedState): ChargedState {
  const { frame } = prepared;
  const query = new QueryContext(onto, frame.contractAddress);
  query.block = frame.initialQueryContext.block;
  return query.runTranscript(
    { gas: BUDGET, effects: frame.finalQueryContext.effects, program: frame.publicTranscript },
    CostModel.initialCostModel(),
  ).state;
}

type Outcome = { kind: 'settled'; state: ChargedState } | { kind: 'conflict'; reason: string };

// A WASM trap (heap exhausted, a runtime bug) is not a transcript rejection:
// rethrow it as itself so it is never read as a conflict or a gas verdict.
const isTrap = (error: unknown) => error instanceof WebAssembly.RuntimeError;

/** Replay onto `onto`. A rejection counts as a conflict only if the same
 *  transcript still replays on the snapshot it was built on. */
export function settle(prepared: Prepared, onto: ChargedState): Outcome {
  try {
    return { kind: 'settled', state: replay(prepared, onto) };
  } catch (error) {
    if (isTrap(error)) throw error;
    try {
      replay(prepared, prepared.snapshot);
    } catch (own) {
      if (isTrap(own)) throw own;
      throw new Error(`${prepared.circuit} does not replay on its own snapshot`, { cause: own });
    }
    return { kind: 'conflict', reason: String(error) };
  }
}

/** Replay that must succeed: a deposit or setup step landing on the chain tip. */
export function land(prepared: Prepared, onto: ChargedState): ChargedState {
  const outcome = settle(prepared, onto);
  if (outcome.kind !== 'settled') throw new Error(`${prepared.circuit} conflicts: ${outcome.reason}`);
  return outcome.state;
}

// The builder runs with the ledger's initial parameters. A node uses the chain's.
const PARAMETERS = LedgerParameters.initialParameters();
const GAS_DIMENSIONS = ['readTime', 'computeTime', 'bytesWritten', 'bytesDeleted'] as const;
// No deletion credit, as in BUDGET.
const UNBOUNDED: RunningCost = { readTime: 1n << 62n, computeTime: 1n << 62n, bytesWritten: 1n << 62n, bytesDeleted: 0n };

export interface Declared { segment: 'guaranteed' | 'fallible'; transcript: Transcript<AlignedValue> }

// WASM objects are freed by hand: finalisers run too late for long campaigns,
// and the WASM heap then aborts with `unreachable`.
const release = (...objects: unknown[]) => { for (const o of objects) (o as { free?: () => void } | undefined)?.free?.(); };
const COST_MODEL = PARAMETERS.transactionCostModel.runtimeCostModel;

/** A ledger-v9 copy of an account state. Landing calls on it avoids converting the whole state per replay. */
export class LedgerMirror {
  private constructor(private state: LedgerCharged) {}

  static of(onto: ChargedState): LedgerMirror {
    const runtime = new RuntimeState();
    runtime.data = onto;
    const contract = LedgerState.deserialize(runtime.serialize());
    const mirror = new LedgerMirror(contract.data);
    release(runtime, contract);
    return mirror;
  }

  query(prepared: Prepared): LedgerQuery {
    const query = new LedgerQuery(this.state, prepared.frame.contractAddress);
    query.block = prepared.frame.initialQueryContext.block;
    return query;
  }

  /** Land `prepared` under the gas the builder declares for it on this state. */
  land(prepared: Prepared): void {
    const query = this.query(prepared), call = declare(prepared, query);
    const after = query.runTranscript(call.transcript, COST_MODEL);
    release(this.state, query);
    this.state = after.state;
    release(after);
  }

  free(): void {
    release(this.state);
  }
}

function declare(prepared: Prepared, query: LedgerQuery): Declared {
  const pre = new PreTranscript(query, prepared.frame.publicTranscript);
  const [[guaranteed, fallible]] = partitionTranscripts([pre], PARAMETERS);
  release(pre);
  if (guaranteed && fallible) throw new Error(`${prepared.circuit} is split across both segments`);
  return guaranteed ? { segment: 'guaranteed', transcript: guaranteed } : { segment: 'fallible', transcript: fallible! };
}

/** Run `body` against a mirror of `onto`, converting a runtime state once. */
function withMirror<T>(onto: ChargedState | LedgerMirror, body: (mirror: LedgerMirror) => T): T {
  if (onto instanceof LedgerMirror) return body(onto);
  const mirror = LedgerMirror.of(onto);
  try {
    return body(mirror);
  } finally {
    mirror.free();
  }
}

/** The transcript and gas the ledger builder declares for `prepared` on its own snapshot. */
export function declared(prepared: Prepared): Declared {
  return withMirror(prepared.snapshot, mirror => {
    const query = mirror.query(prepared);
    try {
      return declare(prepared, query);
    } finally {
      release(query);
    }
  });
}

/** Replay the declared transcript onto `onto` under its declared gas, or under `gas`. */
export function replayDeclared(prepared: Prepared, call: Declared, onto: ChargedState | LedgerMirror, gas = call.transcript.gas):
  { landed: true } | { landed: false; reason: string } {
  return withMirror(onto, mirror => {
    const query = mirror.query(prepared);
    try {
      release(query.runTranscript({ ...call.transcript, gas }, COST_MODEL));
      return { landed: true };
    } catch (error) {
      if (isTrap(error)) throw error;
      return { landed: false, reason: String(error) };
    } finally {
      release(query);
    }
  });
}

/** The smallest budget the replay accepts in each spending dimension, and the
 *  largest deletion credit, the others unbounded. */
export function measuredCost(prepared: Prepared, call: Declared, onto: ChargedState | LedgerMirror = prepared.snapshot): RunningCost {
  return withMirror(onto, mirror => {
    if (!replayDeclared(prepared, call, mirror, UNBOUNDED).landed) throw new Error(`${prepared.circuit} does not replay unbounded`);
    const cost = { ...UNBOUNDED };
    for (const dimension of GAS_DIMENSIONS) {
      const fits = (value: bigint) => replayDeclared(prepared, call, mirror, { ...UNBOUNDED, [dimension]: value }).landed;
      if (dimension === 'bytesDeleted') {
        let low = 0n, high = 1n;
        while (fits(high)) [low, high] = [high, high * 2n];
        while (low + 1n < high) {
          const mid = (low + high) / 2n;
          if (fits(mid)) low = mid; else high = mid;
        }
        cost[dimension] = low;
        continue;
      }
      let low = 0n, high = 1n;
      while (!fits(high)) [low, high] = [high, high * 2n];
      if (fits(low)) high = low;
      while (low + 1n < high) {
        const mid = (low + high) / 2n;
        if (fits(mid)) high = mid; else low = mid;
      }
      cost[dimension] = high;
    }
    return cost;
  });
}

export const unboundedGas = (): RunningCost => ({ ...UNBOUNDED });
