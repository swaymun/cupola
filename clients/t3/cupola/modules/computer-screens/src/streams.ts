// @effect-diagnostics nodeBuiltinImport:off -- a picture's SHA-256 is node:crypto's.
/**
 * The registry of this computer's remote screens (Experimental): the screens agents added, or
 * asked to add, with `wonder_stream_screen`, as the owner's phone sees and answers them. Ported
 * from crates/wonderd/src/thread_tools/stream.rs `Streams` and its plain types.
 *
 * The agent's tool itself (probe, add, the SSH transports, the picture loop) is the agent tools'
 * port, not this group's; it fills this registry with `open`, `publish` and `finish`, and sets an
 * entry's `stop` and `task` when it starts a connection.
 */
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

export const MAX_PER_PROJECT = 2;
export const MAX_PER_COMPUTER = 4;
/** How long the owner's Allow lasts before the agent must ask again. */
export const APPROVAL_TTL = Duration.hours(1);
/** How long an ended stream stays listed. */
export const ENDED_RETENTION = Duration.minutes(5);
/** How long `stop` waits for a connection to end before it is cut. */
export const REAP = Duration.seconds(3);

/** crates/wonderd/src/thread_tools/stream.rs State, by its wire name (`State::as_str`). */
export type State = "awaiting_approval" | "allowed" | "connecting" | "live" | "stopped" | "failed";

const ended = (state: State): boolean => state === "stopped" || state === "failed";

export type Transport = "x11" | "vnc" | "screenshot";

/** crates/wonderd/src/thread_tools/stream.rs Fail: a stable code and fixed words. */
export interface Fail {
  readonly code: string;
  readonly message: string;
}

/** crates/wonderd/src/thread_tools.rs ToolError, as `open` refuses. */
export interface ToolError {
  readonly code: string;
  readonly message: string;
}

/** crates/wonderd/src/thread_tools/stream.rs Picture: a prepared JPEG. */
export interface Picture {
  readonly jpeg: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/** crates/wonderd/src/thread_tools/stream.rs Frame: Cupola's own JPEG, never the host's bytes. */
export interface Frame extends Picture {
  readonly sequence: bigint;
  readonly sha256: string;
  readonly at: number;
}

/** crates/wonderd/src/thread_tools/stream.rs Entry. Times are the clock's milliseconds. */
export interface Entry {
  readonly id: string;
  readonly projectId: string;
  readonly conversationId: string;
  readonly agent: string;
  readonly host: string;
  name: string;
  intent: string;
  transport: Transport | undefined;
  display: string | undefined;
  state: State;
  reason: Fail | undefined;
  readonly created: number;
  ended: number | undefined;
  /** While awaiting approval: when the waiting call gives up. */
  approvalDeadline: number | undefined;
  approvedUntil: number | undefined;
  request: string | undefined;
  frame: Frame | undefined;
  viewed: number | undefined;
  intervalMs: number;
  /** Tells the connection to stop (`oneshot::Sender<()>`). */
  stop: (() => void) | undefined;
  /** The connection (`JoinHandle<()>`). */
  task: Fiber.Fiber<void> | undefined;
}

/** crates/wonderd/src/thread_tools/stream.rs StreamView: what the phone and the tool see of an entry. */
export type StreamView = {
  readonly id: string;
  readonly name: string;
  readonly host: string;
  readonly transport: Transport | null;
  readonly state: State;
  readonly reason: string | null;
  readonly reasonCode: string | null;
  readonly agent: string;
  readonly intent: string;
  readonly experimental: true;
  readonly ageSeconds: number;
  readonly frameAgeSeconds: number | null;
};

/** A view with the fields `#[serde(skip)]` leaves off the wire. */
export interface View {
  readonly wire: StreamView;
  readonly kind: State;
  readonly projectId: string;
  readonly conversationId: string;
}

/** crates/wonderd/src/thread_tools/stream.rs Open: a request to use a host, from `probe` or `add`. */
export interface Open {
  readonly projectId: string;
  readonly conversationId: string;
  readonly agent: string;
  readonly host: string;
  readonly intent: string;
  readonly timeout: Duration.Duration;
}

const seconds = (millis: number): number => Math.trunc(Math.max(0, millis) / 1000);

/** crates/wonderd/src/thread_tools/stream.rs Entry::view */
function viewOf(entry: Entry, now: number): View {
  return {
    wire: {
      id: entry.id,
      name: entry.name,
      host: entry.host,
      transport: entry.transport ?? null,
      state: entry.state,
      reason: entry.reason?.message ?? null,
      reasonCode: entry.reason?.code ?? null,
      agent: entry.agent,
      intent: entry.intent,
      experimental: true,
      ageSeconds: seconds(now - entry.created),
      frameAgeSeconds: entry.frame === undefined ? null : seconds(now - entry.frame.at),
    },
    kind: entry.state,
    projectId: entry.projectId,
    conversationId: entry.conversationId,
  };
}

/** crates/wonderd/src/thread_tools/stream.rs Entry::end */
function end(entry: Entry, state: State, reason: Fail | undefined, now: number): void {
  if (ended(entry.state)) return;
  entry.state = state;
  entry.reason = reason;
  entry.ended = now;
}

/** crates/wonderd/src/thread_tools/stream.rs Streams: one per host. */
export class Streams {
  /** By id, sorted as the Rust `BTreeMap` is (`views` sorts by age; ties keep id order). */
  readonly entries = new Map<string, Entry>();

  /** crates/wonderd/src/thread_tools/stream.rs Streams::sweep: ends what has run out, forgets old ended entries. */
  #sweep(now: number): void {
    for (const entry of this.entries.values()) {
      if (entry.state === "awaiting_approval" && entry.approvalDeadline !== undefined && now >= entry.approvalDeadline) {
        end(entry, "stopped", { code: "expired", message: "The owner did not answer in time. Ask again later." }, now);
      } else if (entry.state === "allowed" && entry.approvedUntil !== undefined && now >= entry.approvedUntil) {
        end(entry, "stopped", { code: "expired", message: "The owner's Allow ran out after an hour. Ask again." }, now);
      }
    }
    const retention = Duration.toMillis(ENDED_RETENTION);
    for (const [id, entry] of this.entries) {
      if (entry.ended !== undefined && now - entry.ended >= retention) this.entries.delete(id);
    }
  }

  /** `self.lock()`: the entries after a sweep, at the clock's time. */
  #locked<A>(use: (entries: Map<string, Entry>, now: number) => A): Effect.Effect<A> {
    return Effect.map(Clock.currentTimeMillis, (now) => {
      this.#sweep(now);
      return use(this.entries, now);
    });
  }

  /** crates/wonderd/src/thread_tools/stream.rs Streams::open: a live request for this host is reused. */
  open(open: Open): Effect.Effect<Result.Result<string, ToolError>> {
    return this.#locked((entries, now) => {
      const deadline = now + Duration.toMillis(open.timeout);
      for (const existing of entries.values()) {
        if (existing.conversationId !== open.conversationId || existing.host !== open.host || ended(existing.state)) {
          continue;
        }
        if (existing.state === "awaiting_approval") existing.approvalDeadline = deadline;
        if (existing.state === "awaiting_approval" || existing.state === "allowed") existing.intent = open.intent;
        return Result.succeed(existing.id);
      }
      const active = [...entries.values()].filter((entry) => !ended(entry.state));
      if (
        active.length >= MAX_PER_COMPUTER ||
        active.filter((entry) => entry.projectId === open.projectId).length >= MAX_PER_PROJECT
      ) {
        return Result.fail({
          code: "too_many_streams",
          message: `At most ${MAX_PER_PROJECT} remote screens per Project (${MAX_PER_COMPUTER} on this computer). Stop one first.`,
        });
      }
      const id = NodeCrypto.randomUUID();
      this.#insert({
        id,
        projectId: open.projectId,
        conversationId: open.conversationId,
        agent: open.agent,
        host: open.host,
        name: open.host,
        intent: open.intent,
        transport: undefined,
        display: undefined,
        state: "awaiting_approval",
        reason: undefined,
        created: now,
        ended: undefined,
        approvalDeadline: deadline,
        approvedUntil: undefined,
        request: undefined,
        frame: undefined,
        viewed: undefined,
        intervalMs: 1000,
        stop: undefined,
        task: undefined,
      });
      return Result.succeed(id);
    });
  }

  /** Inserts keeping the map in id order, as the Rust `BTreeMap`. */
  #insert(entry: Entry): void {
    const all = [...this.entries.values(), entry].toSorted((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    );
    this.entries.clear();
    for (const kept of all) this.entries.set(kept.id, kept);
  }

  /** crates/wonderd/src/thread_tools/stream.rs Streams::view */
  view(id: string): Effect.Effect<View | undefined> {
    return this.#locked((entries, now) => {
      const entry = entries.get(id);
      return entry === undefined ? undefined : viewOf(entry, now);
    });
  }

  /** crates/wonderd/src/thread_tools/stream.rs Streams::views: every stream on this computer, oldest first. */
  views(): Effect.Effect<Array<View>> {
    return this.#locked((entries, now) =>
      [...entries.values()]
        .map((entry) => viewOf(entry, now))
        .toSorted((left, right) => right.wire.ageSeconds - left.wire.ageSeconds),
    );
  }

  /** crates/wonderd/src/thread_tools/stream.rs Streams::allow: the owner's Allow; undefined when the request is gone. */
  allow(id: string): Effect.Effect<View | undefined> {
    return this.#locked((entries, now) => {
      const entry = entries.get(id);
      if (entry === undefined) return undefined;
      if (entry.state === "awaiting_approval") {
        entry.state = "allowed";
        entry.approvedUntil = now + Duration.toMillis(APPROVAL_TTL);
        entry.approvalDeadline = undefined;
      }
      return viewOf(entry, now);
    });
  }

  /** crates/wonderd/src/thread_tools/stream.rs Streams::decline: the waiting tool call returns `declined`. */
  decline(id: string): Effect.Effect<View | undefined> {
    return this.#locked((entries, now) => {
      const entry = entries.get(id);
      if (entry === undefined) return undefined;
      if (entry.state === "awaiting_approval" || entry.state === "allowed") {
        end(entry, "stopped", { code: "declined", message: "The owner declined to share that computer's screen." }, now);
      }
      return viewOf(entry, now);
    });
  }

  /** crates/wonderd/src/thread_tools/stream.rs Streams::frame: marks the stream as looked at. */
  frame(id: string): Effect.Effect<Frame | undefined> {
    return this.#locked((entries, now) => {
      const entry = entries.get(id);
      if (entry === undefined) return undefined;
      entry.viewed = now;
      return entry.frame;
    });
  }

  /**
   * crates/wonderd/src/thread_tools/stream.rs Streams::stop: stops one stream (or request) and
   * waits for its connection to end. Idempotent; undefined when unknown.
   */
  stop(id: string): Effect.Effect<View | undefined> {
    const streams = this;
    return Effect.gen(function* () {
      const taken = yield* streams.#locked((entries, now) => {
        const entry = entries.get(id);
        if (entry === undefined) return undefined;
        const stop = entry.stop;
        const task = entry.task;
        entry.stop = undefined;
        entry.task = undefined;
        if (task === undefined) end(entry, "stopped", undefined, now);
        return { stop, task };
      });
      if (taken === undefined) return undefined;
      taken.stop?.();
      if (taken.task !== undefined) {
        const task = taken.task;
        const joined = yield* Effect.timeoutOption(Fiber.await(task), REAP);
        // The connection owns its child: interrupting it ends the child.
        if (Option.isNone(joined)) yield* Fiber.interrupt(task);
        yield* streams.#locked((entries, now) => {
          const entry = entries.get(id);
          if (entry !== undefined) end(entry, "stopped", undefined, now);
        });
      }
      return yield* streams.view(id);
    });
  }

  /** crates/wonderd/src/thread_tools/stream.rs Streams::shutdown: the host is quitting, nothing may outlive it. */
  shutdown(): Effect.Effect<void> {
    const streams = this;
    return Effect.gen(function* () {
      const ids = yield* streams.#locked((entries) =>
        [...entries.values()].filter((entry) => !ended(entry.state)).map((entry) => entry.id),
      );
      for (const id of ids) yield* streams.stop(id);
    });
  }

  /** crates/wonderd/src/thread_tools/stream.rs Streams::publish: the next picture of a stream that has not ended. */
  publish(id: string, picture: Picture): Effect.Effect<void> {
    return Effect.map(Clock.currentTimeMillis, (now) => {
      const entry = this.entries.get(id);
      if (entry === undefined || ended(entry.state)) return;
      entry.frame = {
        sequence: entry.frame === undefined ? 1n : entry.frame.sequence + 1n,
        sha256: NodeCrypto.createHash("sha256").update(picture.jpeg).digest("hex"),
        jpeg: picture.jpeg,
        width: picture.width,
        height: picture.height,
        at: now,
      };
      entry.state = "live";
    });
  }

  /** crates/wonderd/src/thread_tools/stream.rs Streams::finish */
  finish(id: string, state: State, reason: Fail | undefined): Effect.Effect<void> {
    return Effect.map(Clock.currentTimeMillis, (now) => {
      const entry = this.entries.get(id);
      if (entry !== undefined) end(entry, state, reason, now);
    });
  }
}
