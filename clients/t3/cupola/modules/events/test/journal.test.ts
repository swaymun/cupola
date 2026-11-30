/**
 * crates/wonderd/src/sync.rs tests: the shared journal watcher (`JournalWake`). The Rust tests count
 * polls against the wall clock; these run the same steps on the TestClock, so the counts are exact.
 */
import { Sync } from "@cupola/store";
import * as StoreTesting from "@cupola/store/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as Events from "../src/index.ts";

const EPOCH = "epoch";

/** Moves the TestClock in steps of `step`, letting each woken poll finish before the next. */
const advance = Effect.fn("advance")(function* (ms: number, step = 10) {
  for (let passed = 0; passed < ms; passed += step) {
    yield* TestClock.adjust(`${Math.min(step, ms - passed)} millis`);
    yield* Effect.yieldNow;
  }
});

const setUp = Effect.gen(function* () {
  const store = yield* Sync.SyncStore;
  yield* Effect.orDie(store.startEventEpoch(EPOCH));
  return { store, wake: Events.makeJournalWake(store, EPOCH) };
});

const publishReady = (store: Sync.SyncStore["Service"]) =>
  Effect.orDie(
    store.commitEvent(Events.eventEnvelope(EPOCH, "now", { type: "host_status", data: { state: "ready" } })),
  );

describe("crates/wonderd/src/sync.rs JournalWake", () => {
  it.effect("journal_wakeup_is_shared_and_retires_with_its_last_reader", () =>
    Effect.gen(function* () {
      const { wake } = yield* setUp;
      const readers = yield* Scope.make();
      for (let index = 0; index < 20; index += 1) {
        yield* Scope.provide(readers)(wake.subscribe);
      }
      yield* advance(510);
      const polls = wake.polls;
      assert.isAbove(polls, 0);
      assert.isAtMost(polls, Math.floor(510 / 100) + 3, `twenty readers must share one polling cadence: ${polls}`);
      yield* Scope.close(readers, Exit.void);
      assert.isTrue(wake.retired, "the watcher retires with its last reader");
      yield* advance(120);
      assert.strictEqual(wake.polls, polls, "no watcher remains without clients");
      // Reopening after retirement starts a fresh live receiver.
      const next = yield* Scope.provide(yield* Scope.make())(wake.subscribe);
      const changed = yield* Effect.forkChild(next.changed);
      yield* advance(10);
      yield* Fiber.join(changed);
    }).pipe(Effect.provide(StoreTesting.layerMemory)),
    10_000,
  );

  // B-425: a host whose journal stopped changing polls it twice a second, not ten times; a change
  // brings the quick cadence back at once.
  it.effect("a_quiet_journal_is_polled_less_often_until_it_changes", () =>
    Effect.gen(function* () {
      const { store, wake } = yield* setUp;
      const reader = yield* Scope.provide(yield* Scope.make())(wake.subscribe);
      yield* advance(Events.JOURNAL_ACTIVE_MS + 300);
      const before = wake.polls;
      yield* advance(2_000);
      const quiet = wake.polls - before;
      assert.isAtMost(quiet, 6, `${quiet} polls in 2 s while quiet`);
      reader.markSeen();
      yield* publishReady(store);
      const changed = yield* Effect.forkChild(reader.changed);
      yield* advance(Events.JOURNAL_QUIET_POLL_MS);
      yield* Fiber.join(changed);
      // Over the next second: about ten looks, against two while quiet.
      const again = wake.polls;
      yield* advance(1_000);
      const active = wake.polls - again;
      assert.isAtLeast(active, 5, `quick again after a change: ${active} polls in 1 s`);
    }).pipe(Effect.provide(StoreTesting.layerMemory)),
    10_000,
  );
});
