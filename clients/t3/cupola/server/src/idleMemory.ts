// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- a plain timer beside the server, with no service of its own.
/**
 * Gives memory back while the host idles.
 *
 * V8 grows its heap while the server loads and works (the young generation alone to 64 MB) and
 * gives none of it back by itself: an idle process allocates nothing, so nothing collects. A host
 * is idle most of its life. Once the main thread has been quiet for a moment this runs one
 * memory-reducing collection (V8's "last resort" kind: it shrinks the young generation and compacts
 * the rest), and again after later work has grown the heap. Measured on the packaged Linux host
 * (PERF-HOST-MEM): one pause of about 100 ms, and an idle host holds 239 MB where it held 314 MB.
 *
 * Why not a small young generation from the start (`--max-semi-space-size`): it holds less at idle
 * too, but every request then collects more often. Creating a chat took 10% to 24% longer with a
 * cap of 4, 8 or 16 MB, and the idle host still held about 15 MB more than with this.
 *
 * It needs Node's `--expose-gc`, which the launcher passes (launch.ts); without it nothing is collected.
 *
 * main.ts starts this before the server is loaded, not server.ts once it answers: a start keeps the
 * main thread busy, so the first quiet moment is after it (about two seconds after the ready line,
 * measured). A start that waits two seconds on something else is quiet earlier; it is then paused
 * once while it waits, and the next collection follows the rule for later ones.
 */
import { performance, type EventLoopUtilization } from "node:perf_hooks";
import * as NodeV8 from "node:v8";

/** How often the main thread's load is looked at. */
export const CHECK_INTERVAL_MS = 1000;
/** The main thread counts as quiet when it was busy for less than this share of a check interval. */
export const QUIET_UTILIZATION = 0.1;
/** Quiet checks in a row before the first collection after a start, and before every later one. */
export const QUIET_CHECKS_FIRST = 2;
export const QUIET_CHECKS_LATER = 10;
/** A later collection waits until the heap holds this much more than it did after the last one. */
export const MIN_GROWTH_BYTES = 16 * 1024 * 1024;
/** And at least this long after the last one, so work that comes in bursts is not paused at each gap. */
export const MIN_GAP_MS = 60_000;

export interface TrimState {
  /** Checks in a row that found the main thread quiet. */
  readonly quietChecks: number;
  /** Collections so far. */
  readonly trims: number;
  /** What the heap held right after the last collection, and when that was. */
  readonly heapAfterLastTrim: number;
  readonly lastTrimAt: number;
}

export const initialTrimState: TrimState = { quietChecks: 0, trims: 0, heapAfterLastTrim: 0, lastTrimAt: 0 };

export interface TrimSample {
  /** The share of the last check interval the main thread was busy, 0 to 1. */
  readonly utilization: number;
  /** What V8's heap holds now (committed, every space). */
  readonly heapBytes: number;
  readonly now: number;
}

/** One check: whether to collect now, and the state for the next check (before any collection). */
export function nextTrim(state: TrimState, sample: TrimSample): { readonly trim: boolean; readonly state: TrimState } {
  const quietChecks = sample.utilization < QUIET_UTILIZATION ? state.quietChecks + 1 : 0;
  const first = state.trims === 0;
  const quietEnough = quietChecks >= (first ? QUIET_CHECKS_FIRST : QUIET_CHECKS_LATER);
  const grown = sample.heapBytes >= state.heapAfterLastTrim + MIN_GROWTH_BYTES;
  const rested = first || sample.now - state.lastTrimAt >= MIN_GAP_MS;
  return { trim: quietEnough && grown && rested, state: { ...state, quietChecks } };
}

/** The state after a collection that left the heap holding `heapBytes`. */
export const afterTrim = (state: TrimState, heapBytes: number, now: number): TrimState => ({
  quietChecks: 0,
  trims: state.trims + 1,
  heapAfterLastTrim: heapBytes,
  lastTrimAt: now,
});

/**
 * Starts the checks and returns what stops them. The timer never keeps the process alive.
 * `onFirstQuiet` runs once, the first time the main thread has been quiet after a start, before that
 * moment's collection (main.ts saves a release's compiled code then). Without `--expose-gc` there is
 * no collector to call: the checks then end at the first quiet moment, and with nothing to run at it
 * none are started.
 */
export function startIdleMemoryTrim(
  collect: NodeJS.GCFunction | undefined = globalThis.gc,
  onFirstQuiet?: () => void,
): () => void {
  if (collect === undefined && onFirstQuiet === undefined) return () => {};
  let state = initialTrimState;
  let last: EventLoopUtilization = performance.eventLoopUtilization();
  const timer = setInterval(() => {
    const current = performance.eventLoopUtilization();
    const { utilization } = performance.eventLoopUtilization(current, last);
    last = current;
    const now = performance.now();
    const next = nextTrim(state, { utilization, heapBytes: NodeV8.getHeapStatistics().total_heap_size, now });
    state = next.state;
    if (!next.trim) return;
    if (state.trims === 0) {
      try {
        onFirstQuiet?.();
      } catch (cause) {
        // What runs here is housekeeping: the host says so and goes on, and still collects below.
        process.emitWarning(`the step at the host's first quiet moment failed: ${String(cause)}`);
      }
    }
    if (collect === undefined) {
      clearInterval(timer);
      return;
    }
    collect({ type: "major", execution: "sync", flavor: "last-resort" });
    state = afterTrim(state, NodeV8.getHeapStatistics().total_heap_size, now);
    // Neither the collection nor what ran before it is load.
    last = performance.eventLoopUtilization();
  }, CHECK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
