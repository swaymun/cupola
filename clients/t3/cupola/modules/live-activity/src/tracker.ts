/**
 * The aggregate a phone's one Live Activity shows for this computer, and its rows: one per chat
 * with work, most urgent first. Pure: `Tracker.step` reads what one evaluation observed.
 *
 * Ported from crates/wonderd/src/live_activity.rs (`Phase`, `Row`, `Desktop`, `Aggregate`,
 * `Inputs`, `Tracker`, `ReportRow`, `shorten`, `ended_phase`), one Rust function to one function.
 * Rust's `BTreeSet`/`BTreeMap` iterate in byte order; here sets are sorted with `byteOrder` where
 * the order shows.
 */
import { Serde } from "@cupola/module-rpc-core";

/** Working chats are reported again this often so the Worker's running rows (which expire after two hours) and the card never go stale. */
export const HEARTBEAT_SECONDS = 4 * 60;
/** Rows reported to the Worker; the Worker shows five and counts the rest. */
export const ROW_LIMIT = 20;
/** A finished chat's row is reported for this long, so a report that failed once still lands. The Worker keeps a finished row 15 minutes from its first report. */
export const ROW_FINISHED_SECONDS = 120;
/** A phone with no Live Activity token yet stores no rows: ask again after this. */
export const UNSTORED_RETRY_SECONDS = 60;
/** Titles and Project names are cut to these lengths in the push. */
export const TITLE_CHARS = 40;
export const PROJECT_CHARS = 24;
/** The loop's backstop; host events and the desktop watcher wake it sooner. */
export const TICK_MS = 2_000;

/** crates/wonderd/src/live_activity.rs Phase, as serde writes it (`rename_all = "camelCase"`). */
export type Phase = "running" | "needsApproval" | "needsInput" | "done" | "failed" | "stopped";

// crates/wonderd/src/live_activity.rs Phase::is_finished
export const isFinished = (phase: Phase): boolean => phase === "done" || phase === "failed" || phase === "stopped";

const worstRank = (phase: Phase): number => (phase === "failed" ? 3 : phase === "stopped" ? 2 : 1);

/**
 * crates/wonderd/src/live_activity.rs Phase::worst. The outcome shown when several threads ended:
 * a failure wins, then a stop, then done.
 */
export const worst = (self: Phase, other: Phase): Phase => (worstRank(other) > worstRank(self) ? other : self);

/**
 * crates/wonderd/src/live_activity.rs Phase::from_message_state: a Wonder-owned turn's final
 * message state. `uncertain`: the turn ended with an outcome Wonder cannot read.
 */
export function fromMessageState(state: string | undefined): Phase {
  if (state === "failed" || state === "uncertain") return "failed";
  if (state === "interrupted") return "stopped";
  return "done";
}

/** crates/wonderd/src/live_activity.rs Phase::row_rank: rows list what needs the owner first, then work, then endings. */
export function rowRank(phase: Phase): number {
  switch (phase) {
    case "needsApproval":
      return 0;
    case "needsInput":
      return 1;
    case "running":
      return 2;
    case "failed":
      return 3;
    case "stopped":
      return 4;
    case "done":
      return 5;
  }
}

/** crates/wonderd/src/live_activity.rs Row: one thread's row in the activity. */
export interface Row {
  /** Never sent; each device gets a random route. */
  readonly thread: string;
  readonly status: Phase;
  /** When the thread began work (or, for a finished row, ended). Seconds. */
  readonly since: number;
  title: string;
  project: string;
}

/** crates/wonderd/src/live_activity.rs Desktop: work in another app on the Mac, as the desktop watcher last read it. */
export type Desktop = "working" | /** Waiting on the owner at the Mac (a permission prompt or question). */ "waiting";

/**
 * crates/wonderd/src/live_activity.rs Aggregate: the one activity a phone shows for this Mac: the
 * most urgent state across every thread with work, and how many there are.
 */
export interface Aggregate {
  phase: Phase;
  /** Threads with agent work: running, waiting on approval or input. */
  readonly running: number;
  /** Active parent conversations waiting on approval or input, counted once. */
  readonly needsInput: number;
  /** Internal push-start grace/deduplication boundary, never displayed or sent. */
  readonly startedAt: number;
  /** The thread a tap opens: the one needing the owner, or the only thread with work. Never sent. */
  readonly target: string | undefined;
  /** Up to `ROW_LIMIT` threads, most urgent first. */
  readonly rows: Row[];
  /** Threads beyond the rows. */
  readonly more: number;
}

/** crates/wonderd/src/live_activity.rs Inputs: what one evaluation reads from the host. */
export interface Inputs {
  /** Wonder-owned turns in progress (top-level conversations). */
  readonly owned: Set<string>;
  readonly muted: Set<string>;
  readonly mutedActivity: boolean;
  readonly desktop: Map<string, Desktop>;
  /** Pending approvals' conversations (`""` before one is routed). */
  readonly approvals: string[];
  readonly questions: Set<string>;
}

/** `Inputs::default()`. */
export const emptyInputs = (): Inputs => ({
  owned: new Set(),
  muted: new Set(),
  mutedActivity: false,
  desktop: new Map(),
  approvals: [],
  questions: new Set(),
});

/** Rust's `str` `Ord`: byte order of the UTF-8. */
export const byteOrder = Serde.compareStr;

const sorted = (items: Iterable<string>): string[] => [...items].sort(byteOrder);

/** crates/wonderd/src/live_activity.rs Tracker: the loop's memory between evaluations. */
export class Tracker {
  active = new Set<string>();
  participants = new Set<string>();
  owned = new Set<string>();
  startedAt: number | undefined = undefined;
  outcomes = new Map<string, Phase>();
  finished: Aggregate | undefined = undefined;
  /** When each active thread began work. */
  rowSince = new Map<string, number>();
  /** Threads that just ended, with how and when, until their row drops. */
  recent = new Map<string, readonly [Phase, number]>();
  /**
   * Before anything ran since the Mac started: how the newest Wonder-owned turn ended (after a
   * restart, a turn the restart failed reads failed).
   */
  initial: Phase | undefined = undefined;

  /**
   * crates/wonderd/src/live_activity.rs Tracker::step. The next aggregate. `outcome` says how a
   * thread that left the active set ended (owned turns from their message, desktop work from the
   * watcher).
   */
  step(inputs: Inputs, now: number, outcome: (id: string, owned: boolean) => Phase): Aggregate {
    const working = new Set<string>(inputs.owned);
    for (const [id, state] of inputs.desktop) if (state === "working") working.add(id);
    const waiting = new Set<string>(inputs.questions);
    for (const [id, state] of inputs.desktop) if (state === "waiting") waiting.add(id);
    const approvals = new Set<string>(inputs.approvals.filter((id) => id !== ""));
    const active = new Set<string>([...working, ...waiting, ...approvals]);
    for (const left of sorted(this.active)) {
      if (active.has(left)) continue;
      const ended = outcome(left, this.owned.has(left));
      const seen = this.outcomes.get(left);
      this.outcomes.set(left, seen === undefined ? ended : worst(seen, ended));
      this.recent.set(left, [ended, now]);
    }
    for (const id of [...this.rowSince.keys()]) if (!active.has(id)) this.rowSince.delete(id);
    for (const id of sorted(active)) {
      if (!this.rowSince.has(id)) this.rowSince.set(id, now);
      this.recent.delete(id);
    }
    for (const [id, [, at]] of [...this.recent]) if (!(now - at < ROW_FINISHED_SECONDS)) this.recent.delete(id);
    if (this.startedAt === undefined && active.size > 0) this.participants.clear();
    for (const id of active) this.participants.add(id);
    this.active = new Set(active);
    this.owned = new Set(inputs.owned);
    if (active.size === 0 && inputs.approvals.length === 0) {
      const startedAt = this.startedAt;
      this.startedAt = undefined;
      if (startedAt !== undefined) {
        this.finished = {
          ...this.rows(new Map()),
          phase: this.worstOutcome(),
          running: 0,
          needsInput: 0,
          startedAt,
          target: undefined,
        };
      }
      // Nothing ran since the Mac started: an activity a phone opens
      // now ends at once rather than claim work the Mac cannot see.
      this.finished ??= {
        phase: this.initial ?? "done",
        running: 0,
        needsInput: 0,
        startedAt: now,
        target: undefined,
        rows: [],
        more: 0,
      };
      return cloneAggregate(this.finished);
    }
    if (this.startedAt === undefined) {
      this.outcomes.clear();
      this.finished = undefined;
    }
    this.startedAt ??= now;
    const startedAt = this.startedAt;
    const statuses = new Map<string, Phase>();
    for (const id of sorted(active)) {
      statuses.set(id, approvals.has(id) ? "needsApproval" : waiting.has(id) ? "needsInput" : "running");
    }
    let phase: Phase;
    let target: string | undefined;
    if (inputs.approvals.length > 0) {
      phase = "needsApproval";
      target = sorted(approvals)[0];
    } else if (waiting.size > 0) {
      phase = "needsInput";
      target = sorted(waiting)[0];
    } else {
      phase = "running";
      target = undefined;
    }
    const only = active.size === 1 ? [...active][0] : undefined;
    // Waiting and approvals can refer to the same parent, including
    // several child tasks. Unknown approval routes preserve the existing
    // minimum of one agent without inventing another conversation.
    const attention = new Set<string>([...waiting, ...approvals]).size;
    return {
      ...this.rows(statuses),
      phase,
      running: Math.max(active.size, 1),
      needsInput: Math.max(attention, inputs.approvals.length > 0 ? 1 : 0),
      startedAt,
      target: target ?? only,
    };
  }

  /** `self.outcomes.values().copied().reduce(Phase::worst).unwrap_or(Phase::Done)`. */
  worstOutcome(): Phase {
    let result: Phase | undefined;
    for (const phase of this.outcomes.values()) result = result === undefined ? phase : worst(result, phase);
    return result ?? "done";
  }

  /**
   * crates/wonderd/src/live_activity.rs Tracker::rows. The rows for the active threads' statuses
   * plus the recently finished ones, most urgent first and capped. Only `rows` and `more` are set.
   */
  rows(statuses: ReadonlyMap<string, Phase>): Aggregate {
    const all: Row[] = [];
    for (const [id, status] of statuses) {
      all.push({ thread: id, status, since: this.rowSince.get(id) ?? 0, title: "", project: "" });
    }
    for (const [id, [status, at]] of this.recent) {
      all.push({ thread: id, status, since: at, title: "", project: "" });
    }
    all.sort(
      (a, b) => rowRank(a.status) - rowRank(b.status) || a.since - b.since || byteOrder(a.thread, b.thread),
    );
    const more = Math.max(0, all.length - ROW_LIMIT);
    all.length = Math.min(all.length, ROW_LIMIT);
    return { phase: "done", running: 0, needsInput: 0, startedAt: 0, target: undefined, rows: all, more };
  }
}

/** `Aggregate::clone`: the rows are copied, as Rust's `Vec<Row>` clone is. */
export const cloneAggregate = (aggregate: Aggregate): Aggregate => ({
  ...aggregate,
  rows: aggregate.rows.map((row) => ({ ...row })),
});

/**
 * crates/wonderd/src/live_activity.rs ended_phase. How a thread that left the inputs ended. With no
 * recorded outcome it is `Stopped`: missing evidence never shows Done.
 */
export const endedPhase = (outcomes: ReadonlyMap<string, Phase>, id: string): Phase => outcomes.get(id) ?? "stopped";

/**
 * crates/wonderd/src/live_activity.rs ReportRow: one chat as reported: a short title and Project
 * name, a status, a start time and this phone's random route. No conversation ID.
 */
export interface ReportRow {
  readonly routeId: string;
  readonly title: string;
  readonly project: string;
  readonly status: Phase;
  readonly startedAt: number;
}

/** `serde_json::to_string(&row)`: the struct's fields in declaration order. */
export const reportRowWire = (row: ReportRow): Serde.Writable => ({
  routeId: row.routeId,
  title: row.title,
  project: row.project,
  status: row.status,
  startedAt: row.startedAt,
});

export const encodeReportRow = (row: ReportRow): string => Serde.toStringOrdered(reportRowWire(row));

/** Rust `char::is_whitespace` (Unicode White_Space): JavaScript's `\s` without U+FEFF, plus U+0085. */
const RUST_WHITESPACE = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u;
const RUST_TRAILING_WHITESPACE = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/u;
/** Rust `char::is_control`: the Unicode category Cc. */
const CONTROL = /\p{Cc}/gu;

/**
 * crates/wonderd/src/live_activity.rs shorten. Cut to `limit` characters on a character boundary,
 * with control characters and runs of whitespace flattened. Characters are code points, as Rust's
 * `chars()`.
 */
export function shorten(raw: string, limit: number): string {
  const flat = raw
    .split(RUST_WHITESPACE)
    .filter((part) => part !== "")
    .join(" ")
    .replace(CONTROL, "");
  const chars = [...flat];
  if (chars.length <= limit) return flat;
  const cut = chars
    .slice(0, Math.max(0, limit - 1))
    .join("")
    .replace(RUST_TRAILING_WHITESPACE, "");
  return `${cut}…`;
}
