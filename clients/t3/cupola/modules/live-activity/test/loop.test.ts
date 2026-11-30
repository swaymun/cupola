/**
 * crates/wonderd/src/live_activity_tests.rs: the running loop (`spawn`) against a real store and a
 * local Worker. The Rust tests poll every 10-20 ms; these wait for the Worker's report itself
 * (`reportArrives`). Each test carries its Rust name.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";

import { spawn } from "../src/index.ts";
import { assertPrivate, CHAT, finish, fixture, paired, statuses, take } from "./helpers.ts";

const TIMEOUT = 60_000;

/** `eprintln!`: the measured latencies, for the report. */
const report = (line: string) => process.stderr.write(`${line}\n`);
/** Wall-clock milliseconds since the epoch, from the high-resolution clock's origin. */
const utc = () => (performance.timeOrigin + performance.now()).toFixed(0);

const hasStatus = (status: string) => (body: unknown) => statuses(body).includes(status);

describe("live activity loop (crates/wonderd/src/live_activity_tests.rs)", () => {
  /** The running loop reports the end within seconds of the harness ending, with no phone involved. */
  it(
    "the_loop_reports_the_end_within_seconds_of_the_turn",
    async () => {
      const made = await fixture();
      const { worker, hub, chats } = made;
      try {
        const task = await made.run(spawn);
        hub.notificationPolicyChanged();
        await hub.milestoneArrives("disabled");
        assert.isFalse(
          hub.milestones.some(([name]) => name === "observation"),
          "zero registrations must not load activity inputs",
        );
        await paired(made);
        const message = chats.ownedTurn(CHAT, "turn");
        hub.notificationPolicyChanged();
        await worker.reportArrives(hasStatus("running"));
        hub.milestones.length = 0;
        worker.received.length = 0;
        const mutation = performance.now();
        await finish(made, message, "completed");
        const mutated = performance.now();
        await worker.reportArrives(hasStatus("done"));
        const owned = performance.now() - mutation;
        // A stage the tick ran before (the Rust test unwraps it) prints as NaN rather than failing.
        const at = (stage: string) => hub.milestones.find(([name]) => name === stage)?.[1] ?? Number.NaN;
        report(
          `DAEMON_LATENCY utc_ms=${utc()} mutation_ms=0 stored_ms=${(mutated - mutation).toFixed(3)} event_ms=${(at("event") - mutation).toFixed(3)} read_ms=${(at("observation") - mutation).toFixed(3)} aggregation_ms=${(at("aggregation") - mutation).toFixed(3)} submission_ms=${(worker.received[0]! - mutation).toFixed(3)}`,
        );
        assert.isBelow(owned, 60_000, `owned turn end took ${owned} ms`);
        // Desktop work ends through the watcher's reading.
        take(worker);
        hub.desktopReading(new Map([[CHAT, "working"]]), []);
        await worker.reportArrives(hasStatus("running"));
        hub.milestones.length = 0;
        worker.received.length = 0;
        const started = performance.now();
        hub.desktopReading(new Map(), [[CHAT, "stopped"]]);
        await worker.reportArrives(hasStatus("stopped"));
        report(
          `live activity end: owned ${owned.toFixed(1)} ms, desktop ${(performance.now() - started).toFixed(1)} ms after the watcher's reading`,
        );
        report(
          `DESKTOP_LATENCY utc_ms=${utc()} mutation_ms=0 wake_ms=${(at("wake") - started).toFixed(3)} read_ms=${(at("observation") - started).toFixed(3)} aggregation_ms=${(at("aggregation") - started).toFixed(3)} submission_ms=${(worker.received[0]! - started).toFixed(3)}`,
        );
        await made.run(Fiber.interrupt(task));
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );

  /**
   * A terminal report must make progress before an event burst ends, without producing repeated
   * reports. Uses the same real store and loop.
   */
  it(
    "terminal_submission_is_not_starved_by_sustained_events",
    async () => {
      const made = await fixture();
      const { worker, chats } = made;
      try {
        await paired(made);
        const message = chats.ownedTurn(CHAT, "turn");
        const task = await made.run(spawn);
        await worker.reportArrives(hasStatus("running"));
        const mutation = performance.now();
        await finish(made, message, "completed");
        let done = false;
        void worker.reportArrives(hasStatus("done")).then(() => {
          done = true;
        });
        // Sustain events until the terminal report lands. A starved report
        // lands only after the burst gives up at the hang guard.
        const until = performance.now() + 60_000;
        const burst = made.run(
          Effect.sync(() => chats.publishEvent()).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("20 millis"),
              while: () => performance.now() < until && !done,
            }),
            Effect.map(() => performance.now()),
          ),
        );
        await worker.reportArrives(hasStatus("done"));
        const submitted = worker.received.at(-1)!;
        const burstEnded = await burst;
        assert.isBelow(submitted, burstEnded, "Terminal submission waited for the burst to end");
        assert.strictEqual(worker.requests.filter(hasStatus("done")).length, 1);
        assertPrivate(worker.requests.at(-1), made.host.state.hostInstallationId);
        report(
          `STREAM_BOUND utc_ms=${utc()} terminal_ms=${(submitted - mutation).toFixed(3)} burst_ended_ms=${(burstEnded - mutation).toFixed(3)} end_submissions=1`,
        );
        await made.run(Fiber.interrupt(task));
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );
});
