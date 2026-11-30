// @effect-diagnostics nodeBuiltinImport:off -- helper scripts, their side files and a FIFO gate for tests.
/**
 * The supervisor tests of the Rust host, each under its Rust name: crates/wonderd/src/computer_sessions.rs
 * `mod supervisor_tests`, from `unbound_preparing_viewer_activity_lease_expires` to the end, except
 * the six about the signaling relay (cupola/modules/computer-signaling/test/relay.test.ts).
 *
 * Helpers are real `/bin/sh` scripts, as in Rust. Where the Rust test paused tokio's clock the
 * fixture runs on a test clock (`fixture({ paused: true })`): it moves only with `fx.advance`, so
 * a test advances to the instant the Rust test waited for.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ComputerSessions } from "@cupola/store";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { Channel, Oneshot } from "../src/channel.ts";
import { HelperLineError, LineBuffer, MAX_HELPER_LINE_BYTES, MAX_SESSION_HELPER_LINE_BYTES } from "../src/helper.ts";
import { end, sessionControlCapability } from "../src/sessions.ts";
import { isOpening, SignalingState, type ViewPhase } from "../src/signalingState.ts";
import { nowMillis, nowText, providerAvailable, textAt } from "../src/state.ts";
import {
  applyHelperValue,
  applyHelperValueWithSignaling,
  ComputerSessionSupervisor,
  DEFAULT_VIEW_TIMINGS,
  endSessionForOwner,
  failSession,
  HELPER_EXIT_DRAIN,
  type HelperCommand,
  type ManagedHelper,
  OpeningDeadline,
  PEER_RECOVERY_GRACE,
  PeerRecoveryTimer,
  sleepUntil,
  type StopCommand,
  ViewerActivityLease,
  type ViewTimings,
} from "../src/supervisor.ts";
import { failureWords, MAX_SHARED_CLIPBOARD_BYTES, signalBindingError } from "../src/wire.ts";
import { assertHttpContract } from "./httpContract.ts";
import { device, eventually, type Fixture, fixture, type FixtureOptions, json, script, session, storedSession, useHelper } from "./support.ts";
import {
  activeHelper,
  durable,
  endedRecords,
  linesOf,
  openView,
  peerStateEvent,
  pollAsPhone,
  processAlive,
  sessionState,
  settle,
  started,
  startupHelper,
  startupReplies,
  startViewWithoutFrames,
  untilSlotEmpty,
  viewerHelper,
  waitUntilControlCapable,
  WAITS_FOR_STOP,
} from "./supportSupervisor.ts";

const HELPER_TEST_TIMEOUT = 120_000;

const fixtures: Array<Fixture> = [];

/** `crate::ingestion::tests::fixture()`; closed after the test (`state.projects.codex…shutdown()`). */
async function open(options: FixtureOptions = {}): Promise<Fixture> {
  const fx = await fixture(options);
  fixtures.push(fx);
  return fx;
}

afterEach(async () => {
  for (const fx of fixtures.splice(0)) await fx.close();
});

/**
 * The `select!` loop the two lease tests run beside a `ViewerActivityLease`: the timer ends it,
 * activity resets the lease, a closed activity channel ends it.
 */
const leaseLoop = (lease: ViewerActivityLease, activity: Channel<true>): Effect.Effect<string> =>
  Effect.gen(function* () {
    for (;;) {
      const woke = yield* Effect.raceFirst(
        Effect.as(sleepUntil(lease.deadline), "timer" as const),
        Effect.map(activity.recv, (item) => (item === undefined ? ("closed" as const) : ("activity" as const))),
      );
      if (woke !== "activity") return "viewer_timeout";
      lease.reset(yield* nowMillis);
    }
  });

/** A `ManagedHelper` with no process, as the Rust tests build by hand for a bare supervisor. */
function managedHelper(activity: Channel<true>): ManagedHelper {
  return {
    sessionId: "session",
    ownerDeviceId: "owner",
    stop: new Oneshot<StopCommand>(),
    join: Effect.runFork(Effect.void),
    signaling: new SignalingState(),
    commands: new Channel<HelperCommand>(1),
    viewerActivity: activity,
  };
}

describe("computer_sessions.rs supervisor_tests: viewer lease and opening deadline", () => {
  it("unbound_preparing_viewer_activity_lease_expires", async () => {
    const fx = await open({ paused: true });
    const activity = new Channel<true>(1);
    const lease = ViewerActivityLease.withDuration(Duration.millis(50), await fx.run(nowMillis));
    const task = fx.run(leaseLoop(lease, activity));
    await settle();
    // The Rust test sleeps 75 ms of real time past the 50 ms lease.
    await fx.advance(Duration.millis(75));
    assert.strictEqual(await task, "viewer_timeout");
  });

  it("signaling_handle_refreshes_only_after_endpoint_validation", async () => {
    const supervisor = new ComputerSessionSupervisor();
    const activity = new Channel<true>(1);
    supervisor.active = managedHelper(activity);

    assert.isUndefined(supervisor.signalingHandle("session", "other-owner"));
    const handle = supervisor.signalingHandle("session", "owner");
    assert.isDefined(handle, "the authenticated owner should resolve its active helper");
    assert.isUndefined(activity.tryRecv());
    handle?.markViewerActive();
    assert.strictEqual(await Effect.runPromise(activity.recv), true);

    supervisor.active = undefined;
  });

  it("validated_owner_scoped_signaling_activity_keeps_viewer_lease_alive", async () => {
    const fx = await open({ paused: true });
    const supervisor = new ComputerSessionSupervisor();
    const activity = new Channel<true>(1);
    supervisor.active = managedHelper(activity);

    const lease = ViewerActivityLease.withDuration(Duration.millis(100), await fx.run(nowMillis));
    let finished: string | undefined;
    const task = fx.run(leaseLoop(lease, activity)).then((outcome) => {
      finished = outcome;
      return outcome;
    });
    await settle();

    for (let round = 0; round < 2; round += 1) {
      await fx.advance(Duration.millis(60));
      const handle = supervisor.signalingHandle("session", "owner");
      assert.isDefined(handle, "the authenticated owner should resolve its active helper");
      handle?.markViewerActive();
      await settle();
    }

    await fx.advance(Duration.millis(60));
    await settle();
    assert.isUndefined(finished);
    await fx.advance(Duration.millis(60));
    await settle();
    assert.strictEqual(await task, "viewer_timeout");

    supervisor.active = undefined;
  });

  it("opening_deadline_follows_the_phase_not_the_polling", () => {
    const now = 1_000;
    const deadline = OpeningDeadline.withBudget(Duration.seconds(20), now);
    assert.isFalse(deadline.armed);
    deadline.sync("Preparing", now);
    assert.isTrue(deadline.armed);
    const first = deadline.deadline;
    deadline.sync("Connecting", now + 5);
    assert.strictEqual(deadline.deadline, first, "moving within opening keeps the clock");
    deadline.sync("AwaitingSource", now + 5);
    assert.isFalse(deadline.armed, "choosing a source has no deadline");
    deadline.sync("Live", now + 5);
    assert.isFalse(deadline.armed);
    // The Rust test sleeps 20 ms here.
    deadline.sync("Preparing", now + 20);
    assert.isTrue(deadline.armed);
    assert.isAbove(deadline.deadline, first, "re-entering opening restarts the clock");
  });

  it("view_phase_names_each_stage_and_only_opening_phases_run_the_deadline", () => {
    const signaling = new SignalingState();
    assert.strictEqual(signaling.phase(), "Preparing");
    signaling.captureState = "awaitingSource";
    assert.strictEqual(signaling.phase(), "AwaitingSource");
    signaling.captureState = "capturing";
    signaling.firstFrameObserved = true;
    // A frame without the phone's link is still opening.
    assert.strictEqual(signaling.phase(), "Preparing");
    signaling.peerState = "connected";
    assert.strictEqual(signaling.phase(), "Live");
    signaling.peerInterruptedSince = 1_000;
    assert.strictEqual(signaling.phase(), "Reconnecting");
    signaling.peerInterruptedSince = undefined;
    signaling.fail("first_frame_timeout");
    assert.strictEqual(signaling.phase(), "Failed");
    const notOpening: ReadonlyArray<ViewPhase> = ["Closed", "Failed", "Reconnecting", "Live", "AwaitingSource"];
    for (const phase of notOpening) assert.isFalse(isOpening(phase), phase);
    const opening: ReadonlyArray<ViewPhase> = ["Preparing", "OfferReady", "Connecting"];
    for (const phase of opening) assert.isTrue(isOpening(phase), phase);
  });

  it("the_recovery_timer_follows_the_first_drop_and_disarms_on_return", () => {
    const grace = Duration.seconds(15);
    const recovery = PeerRecoveryTimer.withGrace(grace);
    assert.isFalse(recovery.armed());
    const dropped = 1_000;
    recovery.sync(dropped);
    assert.isTrue(recovery.armed());
    assert.strictEqual(recovery.deadline, dropped + 15_000);
    // Ten seconds later (`tokio::time::advance`), a later report of the same drop does not
    // restart the grace.
    recovery.sync(dropped);
    assert.strictEqual(recovery.deadline, dropped + 15_000);
    recovery.sync(undefined);
    assert.isFalse(recovery.armed());
    // A second drop gets a full grace of its own.
    const again = dropped + 10_000;
    recovery.sync(again);
    assert.strictEqual(recovery.deadline, again + 15_000);
  });
});

describe("computer_sessions.rs supervisor_tests: helper reports", () => {
  it("frame_metadata_is_identity_bound_and_refreshes_changed_geometry", async () => {
    const fx = await open();
    const { state } = fx;
    const stored = await fx.run(
      state.store.insertComputerSession(
        session({
          sourceId: Option.some("display:1"),
          sourceWidth: Option.some(1920),
          sourceHeight: Option.some(1080),
          sourceScale: Option.some(1.0),
        }),
      ),
    );
    const signaling = new SignalingState();
    const frame = (
      revision: number,
      lastFrame: { sessionID: string; generation: number; sourceWidth: number; sourceHeight: number },
    ) =>
      json({
        event: "capture.frameMetadata",
        status: {
          state: "capturing",
          sessionID: stored.id,
          generation: stored.generation,
          sourceID: "display:1",
          geometryRevision: revision,
          lastFrame: { ...lastFrame, scale: 2.0 },
        },
      });
    const stale = frame(1, {
      sessionID: "stale-session",
      generation: stored.generation + 1,
      sourceWidth: 3024,
      sourceHeight: 1964,
    });

    assert.deepStrictEqual(await fx.run(applyHelperValueWithSignaling(state, stored, stale, signaling)), {
      _tag: "None",
    });
    const current = await durable(fx, stored.id);
    assert.strictEqual(current.state, "preparing");
    assert.deepStrictEqual(current.sourceWidth, Option.some(1920));
    assert.deepStrictEqual(current.sourceHeight, Option.some(1080));
    assert.deepStrictEqual(current.sourceScale, Option.some(1.0));
    assert.strictEqual(current.geometryRevision, 1);
    // Native rotation geometry must still reach the phone after first-frame notification
    // coalescing has taken effect.
    for (const [revision, width, height] of [
      [2, 720, 1280],
      [3, 1280, 720],
    ] as const) {
      const valid = frame(revision, {
        sessionID: stored.id,
        generation: stored.generation,
        sourceWidth: width,
        sourceHeight: height,
      });
      await fx.run(applyHelperValueWithSignaling(state, stored, valid, signaling));
      const updated = await durable(fx, stored.id);
      assert.deepStrictEqual(updated.sourceWidth, Option.some(width));
      assert.deepStrictEqual(updated.sourceHeight, Option.some(height));
      assert.strictEqual(updated.geometryRevision, revision);
    }
  });

  // The helper's own order on open, measured from Wonder 1.0.179's helper picking a real window:
  // `capture.prepared` (awaitingSource) at ~100 ms, the pick reply (still awaitingSource), then
  // `capture.sourceSelected` (ready) or `capture.failed` (window_not_found) ~70 ms later. A
  // session that names its window never tells the phone to choose a source.
  it("requested_source_never_reads_awaiting_source_while_the_pick_applies", async () => {
    const fx = await open();
    const { state } = fx;
    const rows: ReadonlyArray<readonly [string, string | undefined, string, string, string]> = [
      ["window requested", "app:com.example#7", "capture.sourceSelected", "preparing", "preparing"],
      ["missing window", "app:com.example#8", "capture.failed", "preparing", "failed"],
      ["first default display", undefined, "capture.sourceSelected", "awaitingSource", "preparing"],
    ];
    for (const [index, [name, source, outcome, opening, settled]] of rows.entries()) {
      const stored = await fx.run(
        state.store.insertComputerSession(
          session({
            id: `source-session-${index}`,
            clientRequestId: `source-request-${index}`,
            sourceId: Option.fromUndefinedOr(source),
          }),
        ),
      );
      const signaling = new SignalingState();
      const selectedSource = source ?? "display:1";
      const status = (captureState: string, reason: string | null) => ({
        state: captureState,
        sessionID: stored.id,
        generation: stored.generation,
        sourceID: captureState === "ready" ? selectedSource : null,
        geometryRevision: 1,
        reason,
      });
      const ended = outcome === "capture.failed" ? status("failed", "window_not_found") : status("ready", null);
      const sequence: ReadonlyArray<readonly [unknown, string]> = [
        [{ event: "capture.prepared", status: status("awaitingSource", null) }, opening],
        [{ id: 3, result: { status: status("awaitingSource", null) } }, opening],
        [
          {
            event: outcome,
            status: ended,
            source:
              outcome === "capture.sourceSelected"
                ? {
                    id: selectedSource,
                    title: "Chosen view",
                    kind: source === undefined ? "display" : "window",
                    width: 800,
                    height: 600,
                  }
                : null,
          },
          settled,
        ],
      ];
      for (const [step, [value, expected]] of sequence.entries()) {
        const action = await fx.run(applyHelperValueWithSignaling(state, stored, json(value), signaling));
        const current = await durable(fx, stored.id);
        assert.strictEqual(current.state, expected, `${name} step ${step}`);
        if (step === 2 && outcome === "capture.sourceSelected") {
          assert.deepStrictEqual(current.sourceId, Option.some(selectedSource), name);
          assert.deepStrictEqual(action, { _tag: "StartCapture" }, name);
        }
        const publicState = signaling.publicState();
        assert.strictEqual(
          publicState === "awaitingSource",
          expected === "awaitingSource",
          `${name} step ${step}: stream reads ${publicState}`,
        );
      }
      if (outcome === "capture.failed") {
        const current = await durable(fx, stored.id);
        assert.deepStrictEqual(current.failureReason, Option.some("window_not_found"), name);
      }
    }
  });

  it("helper_control_revocation_requires_the_complete_session_bound_identity", async () => {
    const fx = await open();
    const stored = storedSession();
    const signaling = new SignalingState();
    const event = {
      event: "control.revoked",
      sessionID: stored.id,
      generation: stored.generation,
      leaseID: "lease",
      requestID: "request",
      geometryRevision: 7,
      sourceID: "display:1",
      reason: "local_stop",
    };
    assert.deepStrictEqual(await fx.run(applyHelperValueWithSignaling(fx.state, stored, json(event), signaling)), {
      _tag: "ControlRevoked",
      leaseId: "lease",
      requestId: "request",
      generation: stored.generation,
      geometryRevision: 7,
      sourceId: "display:1",
      reason: "local_stop",
    });

    const malformed: Record<string, unknown> = { ...event };
    delete malformed["requestID"];
    assert.deepStrictEqual(
      await fx.run(applyHelperValueWithSignaling(fx.state, stored, json(malformed), signaling)),
      { _tag: "ProtocolError" },
    );
  });

  // A Wi-Fi roam reports `disconnected`; the view must pause, not end, and come back live when
  // the connection does. `failed` still ends it at once.
  it("a_dropped_connection_pauses_the_view_until_it_comes_back", async () => {
    const fx = await open();
    const { state } = fx;
    const stored = await fx.run(state.store.insertComputerSession(session({ state: "live" })));
    const signaling = new SignalingState();
    signaling.peerRevision = "peer";
    signaling.peerState = "connected";
    signaling.captureState = "capturing";
    signaling.firstFrameObserved = true;
    const apply = (peerState: string) =>
      fx.run(applyHelperValueWithSignaling(state, stored, json(peerStateEvent(stored, peerState)), signaling));

    for (let round = 0; round < 2; round += 1) {
      assert.deepStrictEqual(
        await apply("disconnected"),
        { _tag: "None" },
        `round ${round}: a drop must not stop capture`,
      );
      const paused = await durable(fx, stored.id);
      // Input and control require a live view, so they wait too.
      assert.strictEqual(paused.state, "preparing", `round ${round}`);
      assert.deepStrictEqual(paused.failureReason, Option.none(), `round ${round}`);
      assert.strictEqual(signaling.publicState(), "reconnecting", `round ${round}`);
      assert.isDefined(signaling.peerInterruptedSince);
      // Signaling keeps answering the phone while it reconnects.
      const binding = {
        hostInstallationId: paused.hostInstallationId,
        conversationId: paused.conversationId,
        generation: BigInt(paused.generation),
        peerRevision: undefined,
      };
      assert.isUndefined(signalBindingError(paused, binding));

      const first = signaling.peerInterruptedSince;
      await apply("checking");
      // Still checking: the grace keeps counting from the first drop.
      assert.strictEqual(signaling.peerInterruptedSince, first);

      await apply("connected");
      assert.strictEqual((await durable(fx, stored.id)).state, "live", `round ${round}`);
      assert.isUndefined(signaling.peerInterruptedSince);
      assert.strictEqual(signaling.publicState(), "live");
    }

    assert.deepStrictEqual(await apply("failed"), { _tag: "StopCapture", reason: "peer_connection_terminal" });
    const failed = await durable(fx, stored.id);
    assert.strictEqual(failed.state, "failed");
    assert.deepStrictEqual(failed.failureReason, Option.some("peer_connection_failed"));
  });

  it("viewer_timeout_ends_a_failed_view_without_replacing_its_cause", async () => {
    const fx = await open();
    const { state } = fx;
    const stored = await fx.run(state.store.insertComputerSession(session({ state: "live" })));
    await fx.run(failSession(state, stored, "peer_setup_timeout"));
    await fx.run(endSessionForOwner(state, stored, "viewer_timeout"));
    const current = await durable(fx, stored.id);
    assert.strictEqual(current.state, "ended");
    assert.deepStrictEqual(current.failureReason, Option.some("peer_setup_timeout"));
  });

  it("a_stale_view_cannot_change_the_live_views_capabilities", async () => {
    const supervisor = new ComputerSessionSupervisor();
    const control = (available: boolean) =>
      json({
        id: 1,
        result: {
          protocolVersion: 1,
          control: { available, provider: "core-graphics-v1", requiresAccessibility: true },
        },
      });
    supervisor.claimCapabilities("live");
    supervisor.setSessionCapabilities("live", control(true));
    supervisor.setSessionCapabilities("old", control(false));
    supervisor.releaseCapabilities("old");
    // `clear_if` is async in Rust (it takes the slot's lock); the port has no lock to wait for.
    supervisor.clearIf("old");
    assert.isTrue(supervisor.controlCapable);
    supervisor.releaseCapabilities("live");
    assert.isFalse(supervisor.controlCapable);
  });

  it("provider_availability_requires_enabled_executable", async () => {
    const fx = await open();
    const { state } = fx;
    const helper = NodePath.join(fx.directory, "provider");
    NodeFS.writeFileSync(helper, "#!/bin/sh\n", { mode: 0o644 });
    NodeFS.chmodSync(helper, 0o644);
    state.config.computerUseBin = helper;
    state.config.computerUseEnabled = true;
    assert.isFalse(providerAvailable(state));
    NodeFS.chmodSync(helper, 0o755);
    assert.isTrue(providerAvailable(state));
    state.config.computerUseEnabled = false;
    assert.isFalse(providerAvailable(state));
  });

  it("helper_output_framing_delivers_without_eof_and_rejects_oversize", () => {
    const utf8 = new TextEncoder();
    const text = (line: Uint8Array | undefined): string | undefined =>
      line === undefined ? undefined : Buffer.from(line).toString("utf8");
    const kindOf = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        if (Schema.is(HelperLineError)(error)) return error.kind;
        throw error;
      }
      return "no error";
    };

    // The writer stays open: a complete helper line must not wait for EOF.
    const open = new LineBuffer(MAX_HELPER_LINE_BYTES);
    const lines = open.push(utf8.encode("first\nsecond\n"));
    assert.deepStrictEqual(lines.map(text), ["first", "second"]);

    const oversized = new Uint8Array(MAX_HELPER_LINE_BYTES + 1).fill(0x78);
    assert.strictEqual(
      kindOf(() => new LineBuffer(MAX_HELPER_LINE_BYTES).push(oversized)),
      "InvalidData",
    );

    // A supervisor branch can cancel the read after consuming bytes. Resuming must keep those
    // bytes, including during the exit drain.
    const resumed = new LineBuffer(MAX_HELPER_LINE_BYTES);
    assert.deepStrictEqual(resumed.push(utf8.encode("last failure")), []);
    assert.deepStrictEqual(resumed.push(utf8.encode(" reason\n")).map(text), ["last failure reason"]);
    // The buffer is empty again: the end of the output finds no partial line.
    resumed.end();
    // And a partial line at the end of the output is the unterminated-line error.
    const unterminated = new LineBuffer(MAX_HELPER_LINE_BYTES);
    unterminated.push(utf8.encode("partial"));
    assert.strictEqual(
      kindOf(() => unterminated.end()),
      "UnexpectedEof",
    );

    // Only the session helper's output may carry a fully escaped shared clipboard; the dialog
    // watcher and discovery keep the default bound.
    const clipboard = utf8.encode(
      `${JSON.stringify({
        id: 9,
        result: { clipboard: { status: "watching", text: "\u0001".repeat(MAX_SHARED_CLIPBOARD_BYTES) } },
      })}\n`,
    );
    assert.isAbove(clipboard.length, MAX_SHARED_CLIPBOARD_BYTES * 6);
    assert.strictEqual(
      kindOf(() => new LineBuffer(MAX_HELPER_LINE_BYTES).push(clipboard)),
      "InvalidData",
    );
    const sessionLines = new LineBuffer(MAX_SESSION_HELPER_LINE_BYTES).push(clipboard);
    assert.strictEqual(sessionLines.length, 1);
    assert.strictEqual((sessionLines[0]?.length ?? 0) + 1, clipboard.length);
    const tooLong = new Uint8Array(MAX_SESSION_HELPER_LINE_BYTES + 1).fill(0x78);
    assert.strictEqual(
      kindOf(() => new LineBuffer(MAX_SESSION_HELPER_LINE_BYTES).push(tooLong)),
      "InvalidData",
    );
  });
});

describe("computer_sessions.rs supervisor_tests: helper process", () => {
  it(
    "fake_jsonl_helper_is_handshaken_idempotent_and_reaped",
    async () => {
      // This is a healthy handshake fixture. OS startup and store I/O must not consume its
      // protocol startup or viewer lease clocks: the clock stands still (`tokio::time::pause()`).
      const fx = await open({ paused: true });
      const { state } = fx;
      const helperLog = NodePath.join(fx.directory, "computer-helper.jsonl");
      const stopped = NodePath.join(fx.directory, "computer-helper.stopped");
      const capabilities = JSON.stringify({
        id: 1,
        result: {
          protocolVersion: 1,
          control: {
            available: true,
            provider: "core-graphics-v1",
            requiresAccessibility: true,
            windowControlAvailable: false,
          },
        },
      });
      const status = { state: "awaitingSource", sessionID: "fake-session", generation: 1, sourceID: null, geometryRevision: 0 };
      const response = JSON.stringify({ id: 2, result: { status } });
      const responseTwo = JSON.stringify({ id: 3, result: { status } });
      const helper = script(
        fx.directory,
        "fake-computer-helper.sh",
        [
          "#!/bin/sh",
          "read first",
          String.raw`printf '%s\n' "$first" > '${helperLog}'`,
          String.raw`printf '%s\n' '${capabilities}'`,
          "read second",
          String.raw`printf '%s\n' "$second" >> '${helperLog}'`,
          String.raw`printf '%s\n' '${response}'`,
          "read third",
          String.raw`printf '%s\n' "$third" >> '${helperLog}'`,
          String.raw`printf '%s\n' '${responseTwo}'`,
          `while IFS= read -r line; do case "$line" in *stop*) touch '${stopped}' ; exit 0;; esac; done`,
          "",
        ].join("\n"),
      );
      useHelper(state, helper);

      const stored = await fx.run(
        state.store.insertComputerSession(session({ videoQuality: "medium", videoMaxFps: 60 })),
      );
      const supervisor = state.supervisor;
      started(await fx.run(supervisor.start(state, stored)));
      // Retrying the same owner/session must not spawn another worker.
      started(await fx.run(supervisor.start(state, stored)));
      const parsed = (): Array<{ method?: string; params?: Record<string, unknown> }> =>
        linesOf(helperLog).flatMap((line) => {
          try {
            return [JSON.parse(line) as { method?: string; params?: Record<string, unknown> }];
          } catch {
            return [];
          }
        });
      await eventually(
        "the helper's three startup requests and the awaiting-source state",
        async () => {
          const current = await durable(fx, "fake-session");
          assert.notStrictEqual(
            current.state,
            "failed",
            `capture helper failed: ${JSON.stringify(Option.getOrNull(current.failureReason))}`,
          );
          // The prepare reply alone does not prove the third request was received. Wait for
          // complete records before reading them.
          return current.state === "awaitingSource" && parsed().length === 3;
        },
        { seconds: 60 },
      );

      const requests = linesOf(helperLog).map(
        (line) => JSON.parse(line) as { method: string; params: Record<string, unknown> },
      );
      assert.strictEqual(requests.length, 3);
      assert.strictEqual(requests[0]?.method, "capabilities");
      assert.strictEqual(requests[1]?.method, "capture.prepare");
      assert.strictEqual(requests[2]?.method, "capture.pick");
      assert.isTrue(requests.every((sent) => !sent.method.startsWith("control.")));
      assert.strictEqual(requests[1]?.params["sessionID"], "fake-session");
      assert.strictEqual(requests[1]?.params["generation"], 1);
      assert.strictEqual(requests[1]?.params["videoQuality"], "medium");
      assert.strictEqual(requests[1]?.params["videoMaxFramesPerSecond"], 60);
      const handshake = requests[1]?.params["handshake"];
      assert.isTrue(typeof handshake === "string" && handshake !== "");
      assert.isTrue(supervisor.controlCapable);
      const windowControl = sessionControlCapability(state, { ...stored, sourceKind: Option.some("window") });
      assert.isFalse(windowControl.available);
      assert.strictEqual(
        windowControl.reason,
        "This window is view only. Show the whole screen to control the Mac.",
      );
      assert.isTrue(sessionControlCapability(state, { ...stored, sourceKind: Option.some("display") }).available);

      const stale = json({
        event: "capture.sourceSelected",
        status: {
          state: "ready",
          sessionID: "other-session",
          generation: 1,
          sourceID: "display:stale",
          geometryRevision: 99,
        },
      });
      assert.isTrue(await fx.run(applyHelperValue(state, stored, stale)));
      const current = await durable(fx, "fake-session");
      assert.strictEqual(current.state, "awaitingSource");
      assert.strictEqual(current.geometryRevision, 0);

      await fx.run(supervisor.stop(state, stored.id, "test_cleanup"));
      assert.isTrue(NodeFS.existsSync(stopped));
    },
    HELPER_TEST_TIMEOUT,
  );

  it(
    "unviewed_helper_timeout_stops_and_ends_durable_session",
    async () => {
      // The Rust test runs a 500 ms viewer lease on the real clock. Here the clock stands still
      // until the helper has started, then moves past the lease: the same expiry, not raced by
      // how long the shell takes to start.
      const fx = await open({ paused: true });
      const { state } = fx;
      const capabilities = JSON.stringify({
        id: 1,
        result: {
          protocolVersion: 1,
          control: { available: false, provider: "core-graphics-v1", requiresAccessibility: true },
        },
      });
      const status = { state: "awaitingSource", sessionID: "fake-session", generation: 1, sourceID: null, geometryRevision: 0 };
      const helper = script(
        fx.directory,
        "fake-computer-helper-timeout.sh",
        [
          "#!/bin/sh",
          "read first",
          String.raw`printf '%s\n' '${capabilities}'`,
          "read second",
          String.raw`printf '%s\n' '${JSON.stringify({ id: 2, result: { status } })}'`,
          "read third",
          String.raw`printf '%s\n' '${JSON.stringify({ id: 3, result: { status } })}'`,
          WAITS_FOR_STOP,
          "",
        ].join("\n"),
      );
      useHelper(state, helper);
      const stored = await fx.run(state.store.insertComputerSession(session()));
      const supervisor = state.supervisor;
      const timings: ViewTimings = { ...DEFAULT_VIEW_TIMINGS, viewerActivityLease: Duration.millis(500) };
      started(await fx.run(supervisor.startWithTimings(state, stored, timings)));
      await eventually("the helper's startup replies", async () => (await sessionState(fx, stored.id)) === "awaitingSource", {
        seconds: 60,
      });
      await fx.advance(Duration.millis(500));

      await eventually(
        "the unviewed session to end and its helper to be reaped",
        async () => (await sessionState(fx, stored.id)) === "ended" && supervisor.active === undefined,
        { seconds: 60 },
      );

      const current = await durable(fx, stored.id);
      assert.strictEqual(current.state, "ended");
      assert.deepStrictEqual(current.failureReason, Option.some("viewer_timeout"));
      assert.isTrue(Option.isSome(current.endedAt));
      assert.isUndefined(supervisor.active);
    },
    HELPER_TEST_TIMEOUT,
  );

  // SM-03: the helper accepted the pick and never sent a frame while the phone kept polling (each
  // poll renews the idle lease). The view must fail on its own clock with a reason the phone can
  // retry from.
  it(
    "view_with_no_first_frame_fails_while_the_phone_keeps_polling",
    async () => {
      // The Rust test waits the 10 s opening deadline out on the real clock, polling every 50 ms.
      // Here the same polls happen on a test clock that each one moves 50 ms.
      const fx = await open({ paused: true });
      const { state } = fx;
      const timings: ViewTimings = {
        viewerActivityLease: Duration.seconds(10),
        openingDeadline: Duration.seconds(10),
      };
      const supervisor = state.supervisor;
      const stored = await startViewWithoutFrames(fx, "starting", timings);
      // The opening deadline is armed once the helper's replies put the view in an opening phase.
      await eventually(
        "the helper to accept the pick",
        () => supervisor.active?.signaling.captureState === "starting",
        { seconds: 60 },
      );
      let elapsed = 0;
      while (pollAsPhone(supervisor) && elapsed < 10_000) {
        await fx.advance(Duration.millis(50));
        await settle(2);
        elapsed += 50;
      }
      assert.isAtLeast(elapsed, 10_000, `ended after ${elapsed} ms, not at the 10 s opening deadline`);
      // The deadline has passed on the clock; the phone keeps polling while the host stops the
      // helper, which takes real time and none of the clock's.
      await eventually("the view to end at its opening deadline", () => !pollAsPhone(supervisor), { seconds: 30 });
      const row = await durable(fx, stored.id);
      assert.strictEqual(row.state, "failed", `after ${elapsed} ms`);
      assert.deepStrictEqual(row.failureReason, Option.some("first_frame_timeout"));
      assert.isBelow(elapsed, 30_000, `ended after ${elapsed} ms, not at the 10 s opening deadline`);
      await untilSlotEmpty(supervisor, { seconds: 10 });
      const ended = endedRecords(state);
      assert.strictEqual(ended.length, 1);
      assert.strictEqual(ended[0].closedBy, "first_frame_timeout");
      assert.strictEqual(
        failureWords("first_frame_timeout", "simulator"),
        "This simulator didn’t show a picture in time. Try again.",
      );
    },
    HELPER_TEST_TIMEOUT,
  );

  it(
    "helper_that_closes_its_output_but_stays_up_is_reaped_and_frees_the_view",
    async () => {
      const fx = await open();
      const { state } = fx;
      // Authenticate, close stdout, then stay up without reading or exiting.
      useHelper(
        state,
        startupHelper(fx.directory, "silent-helper", startupReplies("fake-session"), "exec 1>&-\nexec sleep 60"),
      );
      const stored = await fx.run(state.store.insertComputerSession(session()));
      const supervisor = state.supervisor;
      started(await fx.run(supervisor.start(state, stored)));
      await untilSlotEmpty(supervisor, { seconds: 10 });

      const current = await durable(fx, stored.id);
      assert.strictEqual(current.state, "failed");
      assert.deepStrictEqual(current.failureReason, Option.some("helper_output_closed"));
      const pid = NodeFS.readFileSync(NodePath.join(fx.directory, "silent-helper.pid"), "utf8").trim();
      assert.isFalse(processAlive(Number(pid)), `helper ${pid} was not reaped`);
      const records = endedRecords(state);
      assert.strictEqual(records.length, 1, JSON.stringify(records));
      assert.strictEqual(records[0].reason, "helper_output_closed");
      assert.strictEqual(records[0].stage, "connecting");
      assert.strictEqual(records[0].severity, "warn");
      assert.isTrue(typeof records[0].helperSignal === "number" || typeof records[0].helperExitCode === "number");

      // The freed slot takes the next view.
      useHelper(state, startupHelper(fx.directory, "next-helper", startupReplies("fake-session-2"), WAITS_FOR_STOP));
      const next = await fx.run(
        state.store.insertComputerSession(session({ id: "fake-session-2", clientRequestId: "fake-request-2" })),
      );
      started(await fx.run(supervisor.start(state, next)));
      assert.strictEqual(supervisor.active?.sessionId, next.id);
      await fx.run(supervisor.stop(state, next.id, "test_cleanup"));
    },
    HELPER_TEST_TIMEOUT,
  );

  it(
    "the_last_report_before_a_helper_exits_is_the_kept_cause",
    async () => {
      // Real child and SQLite I/O runs while the supervisor clock stays still. OS scheduling
      // cannot consume the production 500 ms drain budget.
      const fx = await open({ paused: true });
      const { state } = fx;
      state.config.computerUseEnabled = true;
      const supervisor = state.supervisor;
      for (let run = 0; run < 9; run += 1) {
        const create = session({ id: `exiting-session-${run}`, clientRequestId: `exiting-request-${run}` });
        const replies = startupReplies(create.id);
        if (run === 8) {
          // Only the final pick reply reaches awaitingSource, so observing that state proves
          // the startup replies are all in before advancing.
          const preparing = JSON.parse(replies[1]) as { result: { status: { state: string } } };
          preparing.result.status.state = "starting";
          replies[1] = JSON.stringify(preparing);
        }
        const failed = JSON.stringify({
          event: "capture.failed",
          status: {
            state: "failed",
            reason: "capture_backend_failed",
            sessionID: create.id,
            generation: 1,
            sourceID: null,
            geometryRevision: 0,
          },
        });
        // Hold both FIFO ends before launching the helper. Releasing through this owned
        // nonblocking descriptor cannot wait for a late reader, and lets the suffix writer finish.
        const gatePath = NodePath.join(fx.directory, `suffix-${run}`);
        let gate: number | undefined;
        let released = false;
        const release = (): void => {
          if (released) return;
          if (gate !== undefined) NodeFS.writeSync(gate, "release\n");
          released = true;
        };
        try {
          let rest: string;
          if (run < 4) {
            rest = [String.raw`printf '%s\n' '${failed}'`, "exit 3"].join("\n");
          } else {
            NodeChildProcess.execFileSync("mkfifo", [gatePath]);
            gate = NodeFS.openSync(gatePath, NodeFS.constants.O_RDWR | NodeFS.constants.O_NONBLOCK);
            // Open the reader before forking: a reaped main helper proves its background writer
            // inherited an already-open FIFO descriptor.
            const half = Math.floor(failed.length / 2);
            const head = failed.slice(0, half);
            const tail = failed.slice(half);
            rest = [
              `exec 3< '${gatePath}'`,
              `printf '%s' '${head}'`,
              String.raw`(IFS= read -r release <&3; printf '%s\n' '${tail}') &`,
              "exit 3",
            ].join("\n");
          }
          const name = `exiting-helper-${run}`;
          state.config.computerUseBin = startupHelper(fx.directory, name, replies, rest);
          const stored = await fx.run(state.store.insertComputerSession(create));
          started(await fx.run(supervisor.start(state, stored)));
          if (run >= 4) {
            const pidFile = NodePath.join(fx.directory, `${name}.pid`);
            const pid = await eventually("the helper's pid file", () => {
              const text = linesOf(pidFile)[0];
              const parsed = text === undefined ? Number.NaN : Number.parseInt(text.trim(), 10);
              return Number.isInteger(parsed) ? parsed : undefined;
            });
            await eventually("the helper's main process to exit", () => !processAlive(pid), { seconds: 60 });
            assert.isDefined(supervisor.active, "a partial line must wait for its suffix or drain deadline");
            if (run === 8) {
              await eventually(
                "the final pick reply to be published",
                () =>
                  fx.events.some(
                    (envelope) =>
                      envelope.event.type === "computer_session_changed" &&
                      envelope.event.data.session_id === stored.id &&
                      envelope.event.data.state === "awaitingSource",
                  ),
                { seconds: 60 },
              );
              // Publication follows the final pick's journal write; no producer I/O remains. A
              // writer that never finishes cannot hold the view forever: the drain deadline does.
              // Bounded clock steps let the exit be seen before the drain deadline is armed.
              let steps = 0;
              await eventually(
                "the drain deadline to free the view",
                async () => {
                  if (supervisor.active === undefined) return true;
                  assert.isBelow(steps, 200, "the drain deadline never freed the view");
                  steps += 1;
                  await settle();
                  await fx.advance(HELPER_EXIT_DRAIN);
                  return supervisor.active === undefined;
                },
                { seconds: 60 },
              );
            } else {
              release();
            }
          }
          await eventually(
            "the view slot to be freed and its end recorded",
            () => supervisor.active === undefined && endedRecords(state).length >= run + 1,
            { seconds: 60 },
          );
          if (run === 8) release();
          const current = await durable(fx, stored.id);
          assert.strictEqual(current.state, "failed");
          assert.deepStrictEqual(
            current.failureReason,
            Option.some(run === 8 ? "helper_exited" : "capture_backend_failed"),
            `run ${run}`,
          );
        } finally {
          try {
            release();
          } finally {
            if (gate !== undefined) NodeFS.closeSync(gate);
          }
        }
      }
      const records = endedRecords(state);
      assert.strictEqual(records.length, 9);
      for (const [run, record] of records.entries()) {
        assert.strictEqual(record.reason, run === 8 ? "helper_exited" : "capture_backend_failed", `run ${run}`);
        assert.strictEqual(record.helperExitCode, 3, `run ${run}`);
        assert.strictEqual(record.stage, "connecting", `run ${run}`);
      }
    },
    HELPER_TEST_TIMEOUT,
  );

  it(
    "a_refused_startup_pick_fails_the_view_instead_of_preparing",
    async () => {
      for (const reason of ["source_not_found", "wayland_unsupported", "x11_display_required"]) {
        const fx = await open();
        const { state } = fx;
        const replies = startupReplies("fake-session");
        // Preparing advances the binding past the launch-time revision; the refusal must still
        // fail the row.
        replies[1] = JSON.stringify({
          id: 2,
          result: {
            status: {
              state: "awaitingSource",
              sessionID: "fake-session",
              generation: 1,
              sourceID: "app:closed#1",
              geometryRevision: 2,
            },
          },
        });
        replies[2] =
          reason === "source_not_found"
            ? JSON.stringify({
                id: 3,
                result: {
                  accepted: false,
                  action: "pick",
                  errorCode: "source_not_found",
                  status: {
                    state: "awaitingSource",
                    sessionID: "fake-session",
                    generation: 1,
                    sourceID: null,
                    geometryRevision: 0,
                  },
                },
              })
            : JSON.stringify({ id: 3, error: { code: reason } });
        useHelper(state, startupHelper(fx.directory, "refusing-helper", replies, WAITS_FOR_STOP));
        const stored = await fx.run(
          state.store.insertComputerSession(
            session({ sourceId: Option.some("app:closed#1"), sourceKind: Option.some("window") }),
          ),
        );
        const supervisor = state.supervisor;
        started(await fx.run(supervisor.start(state, stored)));
        // Well before the 30 s viewer timeout that used to end it.
        await untilSlotEmpty(supervisor, { seconds: 10 });
        const current = await durable(fx, stored.id);
        assert.strictEqual(current.state, "failed", reason);
        assert.deepStrictEqual(current.failureReason, Option.some(reason));
        const records = endedRecords(state);
        assert.strictEqual(records[0].reason, reason);
        assert.strictEqual(records[0].closedBy, "capture_pick_refused");
        assert.strictEqual(records[0].stage, "startup");
        assert.strictEqual(records[0].helperExitCode, 0);
      }
    },
    HELPER_TEST_TIMEOUT,
  );
});

describe("computer_sessions.rs supervisor_tests: one viewer", () => {
  const owners = async (fx: Fixture, devices: ReadonlyArray<readonly [string, string]>): Promise<void> => {
    for (const [id, label] of devices) {
      await fx.run(fx.state.devices.upsertOwnerDevice(id, label, "{}", "now"));
    }
  };

  it(
    "an_older_phones_mac_dialog_source_opens_the_main_screen",
    async () => {
      const fx = await open();
      const { state } = fx;
      useHelper(state, viewerHelper(fx.directory, "viewer", "awaitingSource"));
      await owners(fx, [["phone", "iPhone"]]);
      // Cupola no longer brings a dialog's window forward or crops to it: the dialog intent is
      // the default (main) screen, never a window source and never a 410/503.
      const opened = await openView(fx, "phone", "dialog-1", { source: { id: "mac-dialog", name: "Mac dialog", kind: "window" } });
      assert.strictEqual(opened.status, 201, opened.text);
      const stored = await durable(fx, String(opened.json.id));
      assert.isTrue(Option.isNone(stored.sourceId));
      assert.isTrue(Option.isNone(stored.sourceKind));
      assert.isTrue(Option.isNone(stored.cropJson));
    },
    HELPER_TEST_TIMEOUT,
  );

  it(
    "host_replaces_its_own_view_and_offers_take_over_to_another_device",
    async () => {
      const fx = await open();
      const { state } = fx;
      useHelper(state, viewerHelper(fx.directory, "viewer", "awaitingSource"));
      await owners(fx, [
        ["phone", "iPhone"],
        ["pad", "iPad"],
        ["old", "Old iPad"],
      ]);
      await fx.run(state.devices.revokeOwnerDevice("old", "now"));

      const first = await openView(fx, "phone", "open-1");
      assert.strictEqual(first.status, 201, first.text);
      const firstId = String(first.json.id);

      // App death or a lost close: the same phone reopening replaces its own view at once
      // instead of waiting out the old one.
      const second = await openView(fx, "phone", "open-2");
      assert.strictEqual(second.status, 201, second.text);
      const secondId = String(second.json.id);
      assert.strictEqual(await sessionState(fx, firstId), "ended");
      assert.strictEqual(activeHelper(state), secondId);
      // Only the replaced view's helper is stopped. It records the stop when it exits within
      // `stopChild`'s grace; on a loaded machine it may be killed first, which ends it as
      // surely but records nothing.
      const stops = linesOf(NodePath.join(fx.directory, "viewer.stops"));
      assert.isTrue(
        stops.every((stoppedId) => stoppedId === firstId),
        stops.join(","),
      );

      // Another device is told who is viewing and is never silently switched.
      const busy = await openView(fx, "pad", "pad-1");
      assert.strictEqual(busy.status, 409);
      assertHttpContract("computerViewerConflict", busy.json);
      assert.strictEqual(busy.json.code, "viewerBusy");
      assert.strictEqual(busy.json.deviceName, "iPhone");
      assert.strictEqual(busy.json.message, "This computer is being viewed on iPhone.");
      assert.strictEqual(busy.json.sessionId, secondId);
      assert.notStrictEqual(await sessionState(fx, secondId), "ended");

      // Take over names the view it saw; a view that changed since is refused.
      const unnamed = await openView(fx, "pad", "pad-2", { takeOver: true });
      assert.strictEqual(unnamed.status, 400);
      const changed = await openView(fx, "pad", "pad-3", {
        takeOver: true,
        replaces: { sessionId: firstId, generation: 1 },
      });
      assert.strictEqual(changed.status, 409);
      assertHttpContract("computerViewerConflict", changed.json);
      assert.strictEqual(changed.json.code, "viewChanged");
      assert.strictEqual(changed.json.sessionId, secondId);

      await waitUntilControlCapable(state);
      const taken = await openView(fx, "pad", "pad-4", {
        takeOver: true,
        replaces: { sessionId: secondId, generation: busy.json.generation },
      });
      assert.strictEqual(taken.status, 201, taken.text);
      const takenId = String(taken.json.id);
      assert.strictEqual(await sessionState(fx, secondId), "ended");
      assert.strictEqual(activeHelper(state), takenId);

      // The phone's late close of its replaced view leaves the iPad's control on.
      await waitUntilControlCapable(state);
      const closed = await fx.run(end(state, device("phone"), secondId, { generation: 1n }));
      assert.strictEqual(closed.status, 204);
      assert.isTrue(state.supervisor.controlCapable);
      assert.strictEqual(activeHelper(state), takenId);
      assert.notStrictEqual(await sessionState(fx, takenId), "ended");

      // A revoked device cannot end someone else's view.
      const revoked = await openView(fx, "old", "old-1", {
        takeOver: true,
        replaces: { sessionId: takenId, generation: 1 },
      });
      assert.strictEqual(revoked.status, 401);
      assert.notStrictEqual(await sessionState(fx, takenId), "ended");

      // Simultaneous replacements of one view: one wins, the other is told the view changed,
      // and one helper serves the one active row.
      const replaces = { replaces: { sessionId: takenId, generation: 1 } };
      const [left, right] = await Promise.all([
        openView(fx, "pad", "pad-5", replaces),
        openView(fx, "pad", "pad-6", replaces),
      ]);
      assert.deepStrictEqual([left.status, right.status].toSorted(), [201, 409]);
      const [winner, loser] = left.status === 201 ? [left, right] : [right, left];
      assert.strictEqual(loser.json.code, "viewChanged");
      const active = await fx.run(state.store.activeComputerSessionsForHost(state.hostInstallationId));
      assert.strictEqual(active.length, 1);
      assert.strictEqual(active[0]?.id, winner.json.id);
      assert.strictEqual(activeHelper(state), active[0]?.id);

      await fx.run(state.supervisor.shutdown(state));
    },
    HELPER_TEST_TIMEOUT,
  );

  it(
    "take_over_is_decided_again_when_it_reaches_the_host",
    async () => {
      const fx = await open();
      const { state } = fx;
      useHelper(state, viewerHelper(fx.directory, "viewer", "awaitingSource"));
      await owners(fx, [
        ["phone", "iPhone"],
        ["pad", "iPad"],
      ]);

      // A take over of a view that has since closed is stale: the iPad is told the view changed
      // rather than opening on a decision about it.
      const first = await openView(fx, "phone", "open-1");
      assert.strictEqual(first.status, 201, first.text);
      const firstId = String(first.json.id);
      const closed = await fx.run(end(state, device("phone"), firstId, { generation: 1n }));
      assert.strictEqual(closed.status, 204);
      const changed = await openView(fx, "pad", "pad-1", {
        takeOver: true,
        replaces: { sessionId: firstId, generation: 1 },
      });
      assert.strictEqual(changed.status, 409, changed.text);
      assertHttpContract("computerViewerConflict", changed.json);
      assert.strictEqual(changed.json.code, "viewChanged");
      assert.strictEqual(changed.json.sessionId, firstId);
      // The phone reopening its own closed view just opens a new one.
      const second = await openView(fx, "phone", "open-2", { replaces: { sessionId: firstId, generation: 1 } });
      assert.strictEqual(second.status, 201, second.text);
      const secondId = String(second.json.id);

      // A device revoked while its take over waits for the host is refused and leaves the
      // phone's view alone. The test holds the host's lifecycle lock meanwhile.
      await fx.run(Semaphore.take(state.supervisor.lifecycle, 1));
      let queued: Promise<Awaited<ReturnType<typeof openView>>>;
      try {
        queued = openView(fx, "pad", "pad-2", {
          takeOver: true,
          replaces: { sessionId: secondId, generation: 1 },
        });
        // The take over holds the replaced view's input lock while it waits for the lifecycle
        // owner (Rust: `session_control(&second_id).try_lock()` fails).
        await eventually("the take over to reach the lifecycle owner", async () => {
          const free = await fx.run(
            Semaphore.withPermitsIfAvailable(state.supervisor.sessionControl(secondId).lock, 1)(Effect.void),
          );
          return Option.isNone(free);
        });
        await fx.run(state.devices.revokeOwnerDevice("pad", "now"));
      } finally {
        await fx.run(Semaphore.release(state.supervisor.lifecycle, 1));
      }
      const refused = await queued;
      assert.strictEqual(refused.status, 401);
      assert.notStrictEqual(await sessionState(fx, secondId), "ended");
      assert.strictEqual(activeHelper(state), secondId);

      await fx.run(state.supervisor.shutdown(state));
    },
    HELPER_TEST_TIMEOUT,
  );

  it(
    "failed_capture_retires_its_helper_at_once_and_keeps_the_first_reason",
    async () => {
      const fx = await open();
      const { state } = fx;
      useHelper(state, viewerHelper(fx.directory, "failing", "permissionDenied"));
      await owners(fx, [["phone", "iPhone"]]);
      const failed = await openView(fx, "phone", "open-1");
      assert.strictEqual(failed.status, 201, failed.text);
      const failedId = String(failed.json.id);
      // Well inside the 30-second viewer lease that used to hold the slot.
      await eventually("the failed view's helper to be retired", () => activeHelper(state) === undefined);
      const current = await durable(fx, failedId);
      assert.strictEqual(current.state, "failed");
      assert.deepStrictEqual(current.failureReason, Option.some("first_failure"));

      useHelper(state, viewerHelper(fx.directory, "retry", "awaitingSource"));
      const retry = await openView(fx, "phone", "open-2");
      assert.strictEqual(retry.status, 201, retry.text);
      assert.strictEqual(activeHelper(state), retry.json.id);

      // The failed view's late close ends only that view: the retry keeps control.
      await waitUntilControlCapable(state);
      const closed = await fx.run(end(state, device("phone"), failedId, { generation: 1n }));
      assert.strictEqual(closed.status, 204);
      assert.strictEqual(await sessionState(fx, failedId), "ended");
      assert.isTrue(state.supervisor.controlCapable);
      assert.strictEqual(activeHelper(state), retry.json.id);
      await fx.run(state.supervisor.shutdown(state));
    },
    HELPER_TEST_TIMEOUT,
  );
});

describe("computer_sessions.rs supervisor_tests: a dropped connection", () => {
  /**
   * supervisor_tests `dropped_connection_fixture`: runs a fake helper whose connection drops once
   * the view is set up. With `recovers`, the helper reconnects when told to let go of input.
   */
  async function droppedConnectionFixture(recovers: boolean): Promise<void> {
    // Time stands still unless advanced, so only the recovery grace moves.
    const fx = await open({ paused: true });
    const { state } = fx;
    const helperLog = NodePath.join(fx.directory, "computer-helper.jsonl");
    const capabilities = JSON.stringify({ id: 1, result: { protocolVersion: 1 } });
    const status = (id: number): string =>
      JSON.stringify({
        id,
        result: {
          status: {
            state: "awaitingSource",
            sessionID: "fake-session",
            generation: 1,
            sourceID: null,
            geometryRevision: 0,
          },
        },
      });
    const peer = (event: string, peerState?: string): string =>
      JSON.stringify({
        event,
        sessionID: "fake-session",
        generation: 1,
        peerRevision: "peer",
        ...(peerState === undefined ? {} : { state: peerState }),
      });
    const onRelease = recovers ? String.raw`printf '%s\n' '${peer("signal.peerState", "connected")}'` : ":";
    const helper = script(
      fx.directory,
      "fake-computer-helper-drop.sh",
      [
        "#!/bin/sh",
        "read first",
        String.raw`printf '%s\n' '${capabilities}'`,
        "read second",
        String.raw`printf '%s\n' '${status(2)}'`,
        "read third",
        String.raw`printf '%s\n' '${status(3)}'`,
        String.raw`printf '%s\n' '${peer("signal.peerReady")}'`,
        String.raw`printf '%s\n' '${peer("signal.peerState", "disconnected")}'`,
        String.raw`while IFS= read -r line; do printf '%s\n' "$line" >> '${helperLog}'; case "$line" in *releaseAll*) ${onRelease};; esac; case "$line" in *stop*) exit 0;; esac; done`,
        "",
      ].join("\n"),
    );
    useHelper(state, helper);
    // Control is granted only on a live view.
    const stored = await fx.run(state.store.insertComputerSession(session({ state: "live" })));
    const now = await fx.run(nowMillis);
    const lease: ComputerSessions.ComputerControlLeaseCreate = {
      id: "drop-lease",
      clientRequestId: "drop-request",
      sessionId: stored.id,
      ownerDeviceId: stored.ownerDeviceId,
      hostInstallationId: stored.hostInstallationId,
      conversationId: stored.conversationId,
      sessionGeneration: stored.generation,
      sourceId: Option.none(),
      geometryRevision: 0,
      now: await fx.run(nowText),
      expiresAt: textAt(now + 120_000),
    };
    const granted = await fx.run(state.store.acquireComputerControlLease(lease));
    assert.strictEqual(granted._tag, "Granted");
    const supervisor = state.supervisor;
    const log = (): string => linesOf(helperLog).join("\n");
    started(await fx.run(supervisor.start(state, stored)));
    const handle = supervisor.signalingHandle(stored.id, stored.ownerDeviceId);
    assert.isDefined(handle);
    const signaling = handle?.signaling ?? new SignalingState();
    await eventually(
      "the drop to release input (and the helper to reconnect)",
      () => log().includes("control.releaseAll") && (!recovers || signaling.peerState === "connected"),
      { seconds: 60 },
    );
    // The drop ends control at once instead of waiting for the lease.
    const leaseStatus = Option.getOrThrow(await fx.run(state.store.computerControlLease(lease.id))).status;
    assert.strictEqual(leaseStatus, "released");
    const settledState = async (): Promise<string> => {
      await settle(200);
      return (await durable(fx, stored.id)).state;
    };
    await fx.advance(Duration.subtract(PEER_RECOVERY_GRACE, Duration.seconds(1)));
    const insideGrace = await settledState();
    assert.isFalse(log().includes("capture.stop"), "the view ended inside the grace");
    assert.notStrictEqual(insideGrace, "failed");
    // Exactly to the grace's end: one step further could also expire stopChild's reap timeout in
    // the same adjust, and the helper would be killed before it logs `capture.stop`.
    await fx.advance(Duration.seconds(1));
    if (recovers) {
      const afterGrace = await settledState();
      assert.isFalse(log().includes("capture.stop"), "a recovered view ended");
      assert.notStrictEqual(afterGrace, "failed");
      assert.isDefined(supervisor.active);
      await fx.run(supervisor.stop(state, stored.id, "test_done"));
    } else {
      await eventually(
        "the view to end after the grace",
        () => log().includes("capture.stop") && supervisor.active === undefined,
        { seconds: 60 },
      );
      const failed = await durable(fx, stored.id);
      assert.strictEqual(failed.state, "failed");
      assert.deepStrictEqual(failed.failureReason, Option.some("peer_connection_disconnected"));
    }
  }

  it(
    "a_connection_that_stays_down_ends_the_view_after_the_grace",
    () => droppedConnectionFixture(false),
    HELPER_TEST_TIMEOUT,
  );

  it("a_connection_that_comes_back_keeps_the_view", () => droppedConnectionFixture(true), HELPER_TEST_TIMEOUT);
});
