/**
 * crates/wonderd/src/sync.rs JournalWake: one fallback journal poll per host, shared by every
 * socket and subscription.
 *
 * SQL-triggered invalidations (a device row written, say) do not pass through `publish`. The
 * watcher keeps that safety net, but wakes readers only when the committed cursor changes. It polls
 * every 100 ms for a second after a change, then every 500 ms until the next one, so a quiet host is
 * not woken ten times a second. It stops when its last reader leaves.
 */
import type { Sync } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

/** crates/wonderd/src/sync.rs JOURNAL_POLL */
export const JOURNAL_POLL_MS = 100;
/** crates/wonderd/src/sync.rs JOURNAL_QUIET_POLL */
export const JOURNAL_QUIET_POLL_MS = 500;
/** crates/wonderd/src/sync.rs JOURNAL_ACTIVE */
export const JOURNAL_ACTIVE_MS = 1_000;

/**
 * A `tokio::sync::watch` of `()`: a version every reader compares with the one it last saw. A
 * reader made "changed" sees the current version as new (Rust: `mark_changed`).
 */
export class Signal {
  #version = 0;
  readonly #waiters = new Set<() => void>();

  get version(): number {
    return this.#version;
  }

  /** `send_replace(())`: wakes every reader. */
  notify(): void {
    this.#version += 1;
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) waiter();
  }

  receiver(changed: boolean): Receiver {
    return new Receiver(this, changed ? this.#version - 1 : this.#version);
  }

  /** @internal */
  wait(waiter: () => void): () => void {
    this.#waiters.add(waiter);
    return () => void this.#waiters.delete(waiter);
  }
}

/** `watch::Receiver<()>` */
export class Receiver {
  readonly #signal: Signal;
  #seen: number;

  constructor(signal: Signal, seen: number) {
    this.#signal = signal;
    this.#seen = seen;
  }

  /** `changed()`: waits for a version this reader has not seen. Interrupting the wait loses nothing. */
  readonly changed: Effect.Effect<void> = Effect.callback<void>((resume) => {
    if (this.#signal.version !== this.#seen) {
      this.#seen = this.#signal.version;
      resume(Effect.void);
      return;
    }
    const remove = this.#signal.wait(() => {
      this.#seen = this.#signal.version;
      resume(Effect.void);
    });
    return Effect.sync(remove);
  });

  /** `borrow_and_update()`: the current version counts as seen. */
  markSeen(): void {
    this.#seen = this.#signal.version;
  }
}

interface Watcher {
  readonly signal: Signal;
  readers: number;
  fiber: Fiber.Fiber<never> | undefined;
}

export class JournalWake {
  readonly #store: Sync.SyncStore["Service"];
  readonly #epoch: string;
  #watcher: Watcher | undefined;
  #polls = 0;

  constructor(store: Sync.SyncStore["Service"], epoch: string) {
    this.#store = store;
    this.#epoch = epoch;
  }

  /** How many times the journal was read (Rust: the `polls` test counter). */
  get polls(): number {
    return this.#polls;
  }

  /** No watcher is running (Rust: `inner.upgrade().is_none()`). */
  get retired(): boolean {
    return this.#watcher === undefined;
  }

  /**
   * crates/wonderd/src/sync.rs JournalWake::subscribe. A reader for the life of the scope, already
   * marked changed so the caller replays at once (an empty journal included). The first reader
   * starts the watcher; the last one to leave stops it.
   */
  readonly subscribe: Effect.Effect<Receiver, never, Scope.Scope> = Effect.map(
    Effect.acquireRelease(
      Effect.suspend(() => this.#join()),
      ({ watcher }) => this.#leave(watcher),
    ),
    ({ receiver }) => receiver,
  );

  #join(): Effect.Effect<{ readonly watcher: Watcher; readonly receiver: Receiver }> {
    const current = this.#watcher;
    if (current !== undefined) {
      current.readers += 1;
      return Effect.succeed({ watcher: current, receiver: current.signal.receiver(true) });
    }
    const watcher: Watcher = { signal: new Signal(), readers: 1, fiber: undefined };
    this.#watcher = watcher;
    const receiver = watcher.signal.receiver(true);
    return Effect.map(Effect.forkDetach(this.#poll(watcher)), (fiber) => {
      watcher.fiber = fiber;
      return { watcher, receiver };
    });
  }

  #leave(watcher: Watcher): Effect.Effect<void> {
    return Effect.suspend(() => {
      watcher.readers -= 1;
      if (watcher.readers > 0) return Effect.void;
      // A reader and the final leave cannot race here (one thread), so retiring is atomic with
      // choosing or creating a watcher, as the Rust lock makes it.
      if (this.#watcher === watcher) this.#watcher = undefined;
      const fiber = watcher.fiber;
      return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
    });
  }

  #poll(watcher: Watcher): Effect.Effect<never> {
    const self = this;
    return Effect.gen(function* () {
      let previous: number | undefined;
      let changedAt = yield* Clock.currentTimeMillis;
      for (;;) {
        const now = yield* Clock.currentTimeMillis;
        const period = now - changedAt < JOURNAL_ACTIVE_MS ? JOURNAL_POLL_MS : JOURNAL_QUIET_POLL_MS;
        yield* Effect.sleep(Duration.millis(period));
        self.#polls += 1;
        const read = yield* Effect.result(self.#store.committedSequence(self.#epoch));
        const current = read._tag === "Success" ? read.success : undefined;
        if (current !== previous || current === undefined) {
          if (current !== previous) changedAt = yield* Clock.currentTimeMillis;
          previous = current;
          watcher.signal.notify();
        }
      }
    });
  }
}

/** A shared watcher for one host epoch. */
export const makeJournalWake = (store: Sync.SyncStore["Service"], epoch: string): JournalWake =>
  new JournalWake(store, epoch);
