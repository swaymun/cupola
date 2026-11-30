/**
 * The control tests of the Rust host, each under its Rust name: `supervisor_tests` of
 * crates/wonderd/src/computer_sessions.rs from `copy_from_mac_without_text_keeps_control_and_explains_why`
 * to `window_sources_accept_acquire_heartbeat_and_input_with_a_verified_provider`. The signaling
 * tests of that range are in `cupola/modules/computer-signaling/test/signaling.test.ts`; the two
 * dock tests (`dock_route_lists_the_hosts_dock_and_serves_its_icons`,
 * `installed_apps_open_only_with_the_current_control_lease`) belong to group `computer-dock`.
 *
 * Where a Rust test builds a `ManagedHelper` by hand and plays the helper on its command channel,
 * the test here does the same (`fakeHelper`, `playHelper`, `serveUntil`).
 */
import type { Serde } from "@cupola/module-rpc-core";
import type { ComputerSessions } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";

import { Channel } from "../src/channel.ts";
import * as Sessions from "../src/sessions.ts";
import { desiredMediaState, SignalingState, signalingSnapshot } from "../src/signalingState.ts";
import { nowMillis, nowText, textAt } from "../src/state.ts";
import {
  applyHelperValueWithSignaling,
  ComputerSessionSupervisor,
  type HelperCommand,
  SignalingHandle,
  type TakeoverState,
} from "../src/supervisor.ts";
import * as Wire from "../src/wire.ts";
import {
  device,
  eventually,
  fakeHelper,
  fixture,
  type Fixture,
  json,
  reply,
  request,
  storedSession,
} from "./support.ts";
import {
  answer,
  assertHttpContract,
  control,
  leaseFor,
  liveSession,
  nextCommand,
  param,
  playHelper,
  serveUntil,
  turns,
  watch,
  wire,
} from "./supportControl.ts";

const TIMEOUT = 120_000;

type Create = ComputerSessions.ComputerSessionCreate;

const acquire = async (fx: Fixture, create: Create, body: unknown, as = create.ownerDeviceId) =>
  reply(
    await fx.run(Sessions.acquireControl(fx.state, device(as), create.id, request(Wire.AcquireControlRequest, body))),
  );

const heartbeat = async (fx: Fixture, create: Create, body: unknown) =>
  reply(
    await fx.run(
      Sessions.heartbeatControl(
        fx.state,
        device(create.ownerDeviceId),
        create.id,
        request(Wire.LeaseBindingRequest, body),
      ),
    ),
  );

const input = async (fx: Fixture, create: Create, body: unknown) =>
  reply(
    await fx.run(
      Sessions.inputControl(fx.state, device(create.ownerDeviceId), create.id, request(Wire.InputBatchRequest, body)),
    ),
  );

const release = async (fx: Fixture, create: Create, body: unknown) =>
  reply(
    await fx.run(
      Sessions.releaseControl(
        fx.state,
        device(create.ownerDeviceId),
        create.id,
        request(Wire.LeaseBindingRequest, body),
      ),
    ),
  );

const setSource = async (fx: Fixture, create: Create, body: unknown) =>
  reply(
    await fx.run(
      Sessions.setSource(
        fx.state,
        device(create.ownerDeviceId),
        create.id,
        request(Wire.SourceRebindRequest, body),
      ),
    ),
  );

const insert = (fx: Fixture, create: Create) => fx.run(fx.state.store.insertComputerSession(create));

const lease = async (fx: Fixture, id: string): Promise<ComputerSessions.StoredComputerControlLease> =>
  Option.getOrThrow(await fx.run(fx.state.store.computerControlLease(id)));

const durable = async (fx: Fixture, id: string): Promise<ComputerSessions.StoredComputerSession> =>
  Option.getOrThrow(await fx.run(fx.state.store.computerSession(id)));

const unexpected = (method: string): never => assert.fail(`unexpected helper request ${method}`);

describe("crates/wonderd/src/computer_sessions.rs supervisor_tests (control)", () => {
  /**
   * Copy from Mac without text (permission, private marker, nothing to copy) is delivered input:
   * the lease advances and control stays active.
   */
  it("copy_from_mac_without_text_keeps_control_and_explains_why", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    try {
      const state = fx.state;
      state.supervisor.setControlCapable(true);
      const create = liveSession(fx, { sourceId: Option.some("display:1"), sourceKind: Option.some("display") });
      await insert(fx, create);
      const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
      const copies = [
        { accepted: true, clipboardReason: "clipboard_permission_denied" },
        { accepted: true, clipboardReason: "clipboard_permission_prompt" },
        { accepted: true, clipboardText: "fixture" },
      ];
      const worker = playHelper(fake.requests, (queued) => {
        const command = control(queued);
        if (command.method === "control.consent") answer(command, { granted: true });
        else if (command.method === "control.activate") answer(command, { activated: true });
        else if (command.method === "control.input") answer(command, copies.shift());
        else unexpected(command.method);
        return undefined;
      });
      const acquired = await acquire(fx, create, {
        clientRequestId: "copy-control",
        generation: 1,
        geometryRevision: 0,
        sourceId: "display:1",
      });
      assert.strictEqual(acquired.json.granted, true);
      const reasons: string[] = [];
      for (const sequence of [1, 2, 3]) {
        const sent = await input(fx, create, {
          leaseId: acquired.json.lease.id,
          generation: 1,
          geometryRevision: 0,
          sourceId: "display:1",
          sequence,
          actions: [{ type: "clipboard", operation: "copyToPhone" }],
        });
        assert.strictEqual(sent.status, 200);
        const value = sent.json;
        assertHttpContract("computerControlActionResponse", value);
        assert.strictEqual(value.acknowledged, true);
        assert.strictEqual(value.status, "active");
        assert.strictEqual(value.lease.status, "active");
        assert.strictEqual(value.lease.lastSequence, sequence);
        reasons.push(String(value.reason));
        assert.strictEqual(value.clipboardText, sequence === 3 ? "fixture" : undefined);
      }
      assert.include(reasons[0], "Privacy & Security");
      assert.include(reasons[1], "Allow Paste");
      // The button carries the computer's name, so the step names only its verb.
      assert.isTrue(reasons[1]!.endsWith("tap Copy again.") && !reasons[1]!.includes("Copy from Mac"));
      assert.strictEqual(reasons[2], "Input accepted.");
      await worker.abort();
    } finally {
      await fx.close();
    }
  });

  /**
   * Missing providers and source-specific gates reject every control entry point with a recovery
   * reason, before reserving or delivering input.
   */
  it("unavailable_hosts_reject_control_acquire_heartbeat_and_input_with_reason", { timeout: TIMEOUT }, async () => {
    const cases: ReadonlyArray<readonly [kind: string, windowBlocked: boolean]> = [
      ["window", false],
      ["display", false],
      ["simulator", false],
      ["window", true],
    ];
    for (const [kind, windowBlocked] of cases) {
      const fx = await fixture();
      try {
        const state = fx.state;
        if (windowBlocked) {
          state.supervisor.setControlCapable(true);
          state.supervisor.windowControlBlocked = true;
        }
        const create = liveSession(fx, { sourceId: Option.some("window:42"), sourceKind: Option.some(kind) });
        const stored = await insert(fx, create);
        const snapshot = wire(Sessions.response(state, stored)) as { control: { available: boolean } };
        assert.strictEqual(snapshot.control.available, false);
        assertHttpContract("computerSession", snapshot);
        const body = {
          clientRequestId: "window-control",
          leaseId: "old-window-lease",
          generation: 1,
          geometryRevision: 0,
          sourceId: "window:42",
          sequence: 1,
          actions: [{ type: "pointer", x: 0.5, y: 0.5, phase: "move" }],
        };
        const acquired = await acquire(fx, create, body);
        const renewed = await heartbeat(fx, create, body);
        const sent = await input(fx, create, body);
        for (const answered of [acquired, renewed, sent]) {
          assert.strictEqual(answered.status, 503);
          const value = answered.json;
          assert.strictEqual(value.granted, false);
          assert.strictEqual(value.control.available, false);
          assert.strictEqual(
            value.reason,
            kind === "simulator"
              ? Wire.SIMULATOR_CONTROL_PENDING_REASON
              : windowBlocked
                ? Wire.WINDOW_VIEW_ONLY_REASON
                : Wire.CONTROL_UNAVAILABLE_REASON,
          );
          assertHttpContract("computerControlActionResponse", value);
        }
        assert.isTrue(
          Option.isNone(
            await fx.run(state.store.computerControlLeaseByRequest(create.ownerDeviceId, "window-control")),
          ),
        );
        state.supervisor.windowControlBlocked = false;
        state.supervisor.setControlCapable(true);
        for (const supportedKind of ["display", "window"]) {
          const supported = storedSession({ sourceKind: Option.some(supportedKind) });
          assert.isTrue(Sessions.sessionControlCapability(state, supported).available);
        }
      } finally {
        await fx.close();
      }
    }
  });

  /**
   * A simulator view is controllable only when the helper said so for that exact device. The
   * Mac's own Accessibility and window gates do not apply; the owner's control switch does.
   * Reasons are user language.
   */
  it("simulator_control_follows_the_helper_answer_for_its_exact_device", () => {
    const source = "simulator:201B72F4-1302-4474-A801-737B18507A1A";
    const answerWith = (simulatorControl: unknown): Serde.Value =>
      json({ id: 1, result: { protocolVersion: 1, simulatorControl } });
    const ready = answerWith({
      sourceID: source,
      available: true,
      provider: "simulator-hid-v1",
      requiresAccessibility: false,
      reason: null,
    });
    assert.deepStrictEqual(Wire.helperSimulatorControl(ready, source), {
      sourceId: source,
      available: true,
      reason: undefined,
    });
    const otherDevice = Wire.helperSimulatorControl(ready, "simulator:00000000-0000-0000-0000-000000000001");
    assert.isFalse(otherDevice.available);
    const olderHelper = json({ id: 1, result: { protocolVersion: 1 } });
    assert.isFalse(Wire.helperSimulatorControl(olderHelper, source).available);
    const stopped = answerWith({
      sourceID: source,
      available: false,
      provider: "simulator-hid-v1",
      requiresAccessibility: false,
      reason: "simulator_not_booted",
    });

    const phone = (value: Serde.Value, block: number) =>
      Wire.simulatorControlCapability(Wire.helperSimulatorControl(value, source), block);
    const on = phone(ready, 0);
    assert.isTrue(on.available);
    assert.strictEqual(on.reason, Wire.SIMULATOR_CONTROL_AVAILABLE_REASON);
    // Accessibility is a Mac-input permission, not a simulator one.
    assert.isTrue(phone(ready, 1).available);
    const off = phone(ready, 5);
    assert.isFalse(off.available);
    assert.strictEqual(off.reason, Wire.CONTROL_DISABLED_REASON);
    assert.strictEqual(phone(olderHelper, 0).reason, Wire.SIMULATOR_VIEW_ONLY_REASON);
    assert.strictEqual(phone(stopped, 0).reason, Wire.SIMULATOR_STOPPED_REASON);
    assert.strictEqual(
      Wire.simulatorControlCapability(undefined, 0).reason,
      Wire.SIMULATOR_CONTROL_PENDING_REASON,
    );
    for (const capability of [on, off, phone(olderHelper, 0), Wire.simulatorControlCapability(undefined, 0)]) {
      assert.strictEqual(capability.action, "none");
      assert.isTrue(!capability.reason.includes("simulator:") && !capability.reason.includes("dtuhid"));
      assertHttpContract("computerControlCapability", wire(capability));
    }

    const supervisor = new ComputerSessionSupervisor();
    supervisor.setSimulatorControl(Wire.helperSimulatorControl(ready, source));
    assert.isDefined(supervisor.simulatorControlFor(source));
    assert.isUndefined(supervisor.simulatorControlFor("simulator:other"));
    assert.isUndefined(supervisor.simulatorControlFor(undefined));
    // A helper restart forgets the answer until the new helper reports.
    supervisor.setControlCapable(false);
    assert.isUndefined(supervisor.simulatorControlFor(source));
  });

  /**
   * Simulator input reuses the lease: touch, buttons, keys and US-keyboard text reach the helper
   * unchanged; Mac-only actions and other text are refused before a sequence or the helper is
   * used. (The Rust test also asks `open_app` for a Mac app and gets 409; that route is group
   * `computer-dock`'s, and its unit carries that assertion.)
   */
  it("simulator_input_uses_the_lease_and_refuses_what_a_simulator_cannot_take", { timeout: TIMEOUT }, async () => {
    const source = "simulator:201B72F4-1302-4474-A801-737B18507A1A";
    const fx = await fixture();
    try {
      const state = fx.state;
      // No Mac input provider (Accessibility missing): simulators still work.
      state.supervisor.setControlCapable(false);
      state.supervisor.setSimulatorControl({ sourceId: source, available: true, reason: undefined });
      const create = liveSession(fx, { sourceId: Option.some(source), sourceKind: Option.some("simulator") });
      await insert(fx, create);
      const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
      const delivered: unknown[] = [];
      const worker = playHelper(fake.requests, (queued) => {
        const command = control(queued);
        if (command.method === "control.consent") answer(command, { granted: true });
        else if (command.method === "control.activate") answer(command, { activated: true });
        else if (command.method === "control.input") {
          delivered.push(param(command, "actions"));
          answer(command, { accepted: true });
        } else unexpected(command.method);
        return undefined;
      });
      const acquired = await acquire(fx, create, {
        clientRequestId: "sim-control",
        generation: 1,
        geometryRevision: 0,
        sourceId: source,
      });
      assert.strictEqual(acquired.status, 200);
      assert.strictEqual(acquired.json.granted, true);
      assert.strictEqual(acquired.json.control.available, true);
      assert.strictEqual(acquired.json.control.reason, Wire.SIMULATOR_CONTROL_AVAILABLE_REASON);
      const batch = (sequence: number, actions: unknown) => ({
        leaseId: acquired.json.lease.id,
        generation: 1,
        geometryRevision: 0,
        sourceId: source,
        sequence,
        actions,
      });
      const gesture = [
        { type: "touch", x: 0.5, y: 0.9, phase: "down", delayMs: null },
        { type: "touch", x: 0.5, y: 0.2, phase: "move", delayMs: null },
        { type: "touch", x: 0.5, y: 0.2, phase: "up", delayMs: 800 },
        { type: "button", button: "home", phase: "press" },
        { type: "key", key: "return", phase: "press", modifiers: 0 },
        { type: "text", text: "Hello, World!" },
      ];
      assertHttpContract("computerInputBatchRequest", batch(1, gesture));
      const sent = await input(fx, create, batch(1, gesture));
      assert.strictEqual(sent.status, 200);
      assertHttpContract("computerControlActionResponse", sent.json);
      assert.strictEqual(sent.json.lease.lastSequence, 1);
      assert.strictEqual(sent.json.control.available, true);
      assert.deepStrictEqual(delivered.shift(), gesture);

      const refused: ReadonlyArray<readonly [actions: unknown, status: number]> = [
        [[{ type: "pointer", x: 0.5, y: 0.5, phase: "down", button: "left" }], 400],
        [[{ type: "clipboard", operation: "copyToPhone" }], 400],
        [[{ type: "button", button: "power", phase: "press" }], 400],
        [[{ type: "touch", x: 1.5, y: 0.5, phase: "down" }], 400],
        [[{ type: "text", text: "café" }], 422],
      ];
      for (const [actions, expected] of refused) {
        const answered = await input(fx, create, batch(2, actions));
        assert.strictEqual(answered.status, expected);
        if (expected === 422) {
          assertHttpContract("computerControlActionResponse", answered.json);
          assert.strictEqual(answered.json.status, "unsupported");
          assert.strictEqual(answered.json.reason, Wire.SIMULATOR_TEXT_REASON);
          // Control continues: the phone can paste instead.
          assert.strictEqual(answered.json.control.available, true);
        }
      }
      assert.strictEqual(delivered.length, 0, "refused input never reaches the helper");
      const held = await lease(fx, String(acquired.json.lease.id));
      assert.deepStrictEqual([held.status, held.lastSequence], ["active", 1]);
      await worker.abort();

      // Computers never take simulator touch or buttons.
      const never: ReadonlyArray<readonly [actions: unknown, kind: string]> = [
        [[{ type: "touch", x: 0.5, y: 0.5, phase: "down" }], "display"],
        [[{ type: "button", button: "home", phase: "press" }], "window"],
      ];
      for (const [plain, kind] of never) {
        const actions = (plain as ReadonlyArray<unknown>).map((action) => request(Wire.InputAction, action));
        assert.isTrue(actions.every(Wire.validateInputAction));
        assert.isFalse(Wire.actionsFitSource(kind, actions));
        assert.isTrue(Wire.actionsFitSource("simulator", actions));
      }
    } finally {
      await fx.close();
    }
  });

  // Contract owner: acquisition/release, not the lease poller. A reservation, failed activation,
  // lost heartbeat, or another chat's control never means the owner accepted and handed back
  // this request.
  it("takeover_failed_acquisition_is_never_handback", { timeout: TIMEOUT }, async () => {
    await takeoverCompletionCases(["consent_denied", "activation_failed"]);
  });

  it("takeover_lease_loss_is_never_handback", { timeout: TIMEOUT }, async () => {
    await takeoverCompletionCases(["lease_lost", "lease_expired"]);
  });

  it("takeover_only_completes_the_explicitly_accepted_request", { timeout: TIMEOUT }, async () => {
    await takeoverCompletionCases(["returned", "unrelated"]);
  });

  // Closing or releasing must cancel a pending native decision, including a late grant, without
  // waiting for the 120-second consent deadline.
  it("end_and_release_during_pending_consent_return_promptly", { timeout: TIMEOUT }, async () => {
    for (const ending of [true, false]) {
      const fx = await fixture();
      try {
        const state = fx.state;
        state.supervisor.setControlCapable(true);
        const create = liveSession(fx);
        await insert(fx, create);
        const previous = await leaseFor(fx, create, "previous-lease", "previous-request", 120);
        assert.strictEqual((await fx.run(state.store.acquireComputerControlLease(previous)))._tag, "Granted");
        await fx.run(state.store.releaseComputerControlLease(previous.id, create.ownerDeviceId, previous.now));
        const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
        const pending = { clientRequestId: "pending-consent", generation: 1, geometryRevision: 0 };
        const acquiring = acquire(fx, create, pending);
        const acquiringState = watch(acquiring);
        const lateConsent = control(await nextCommand(fake.requests), "missing consent");
        assert.strictEqual(lateConsent.method, "control.consent");
        const leaseId = String(param(lateConsent, "leaseID"));
        // One session's consent must not block another session.
        const unrelatedEnd = reply(
          await fx.run(
            Sessions.end(state, device(create.ownerDeviceId), "another-session", { generation: undefined }),
          ),
        );
        assert.strictEqual(unrelatedEnd.status, 204);
        // A retry must not wait on native consent.
        const retry = await acquire(fx, create, pending);
        assert.strictEqual(retry.status, 409);
        // A delayed release of an older lease must not cancel this new request, even when both
        // use the same session/view revision.
        const staleRelease = release(fx, create, { leaseId: previous.id, generation: 1, geometryRevision: 0 });
        const oldRelease = control(await nextCommand(fake.requests), "missing release");
        assert.strictEqual(oldRelease.method, "control.release");
        assert.strictEqual(param(oldRelease, "leaseID"), previous.id);
        answer(oldRelease, { released: false });
        assert.strictEqual((await staleRelease).status, 200);
        await turns();
        assert.isFalse(acquiringState.finished(), "an old lease release cancelled a new decision");
        assert.isFalse(lateConsent.response.closed);
        const cancelling = ending
          ? fx
              .run(Sessions.end(state, device(create.ownerDeviceId), create.id, { generation: 1n }))
              .then(reply)
          : release(fx, create, { leaseId, generation: 1, geometryRevision: 0 });
        // The helper can acknowledge cancellation without deciding consent; it answers releases
        // only until the end/release call returns.
        const cancelled = await serveUntil(fake.requests, cancelling, (queued) => {
          const command = control(queued);
          assert.strictEqual(command.method, "control.release", "a cancelled decision must never activate");
          answer(command, { released: true });
        });
        assert.strictEqual(cancelled.status, ending ? 204 : 200, `ending=${ending}`);
        const acquired = await acquiring;
        assert.notStrictEqual(acquired.status, 200);
        assert.strictEqual((await lease(fx, leaseId)).status, "released");
        // A stale native answer must have no waiting acquisition to activate.
        assert.isFalse(answer(lateConsent, { granted: true }), "a cancelled acquisition still waited for consent");
        await turns();
        assert.isUndefined(fake.requests.tryRecv());
        assert.strictEqual((await lease(fx, leaseId)).status, "released");
        assert.strictEqual((await durable(fx, create.id)).state, ending ? "ended" : "live");
        state.supervisor.active = undefined;
      } finally {
        await fx.close();
      }
    }
  });

  it(
    "source_rebind_refuses_lease_mismatches_and_unavailable_windows_before_helper_delivery",
    { timeout: TIMEOUT },
    async () => {
      for (const requested of [null, "wrong-lease", "held-lease"]) {
        const fx = await fixture();
        try {
          const state = fx.state;
          state.supervisor.setControlCapable(true);
          state.supervisor.windowControlBlocked = true;
          const create = liveSession(fx);
          const stored = await insert(fx, create);
          const held = await leaseFor(fx, create, "held-lease", "held-request", 120);
          assert.strictEqual((await fx.run(state.store.acquireComputerControlLease(held)))._tag, "Granted");
          const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
          const answered = await setSource(fx, create, {
            generation: 1,
            geometryRevision: 0,
            leaseId: requested,
            source: { id: "app:editor#43", kind: "window" },
          });
          if (requested === "held-lease") {
            assert.strictEqual(answered.status, 200);
            assert.strictEqual(answered.json.accepted, false);
            assert.strictEqual(answered.json.lease.id, held.id);
            assert.include(String(answered.json.reason), "Give control back");
          } else {
            assert.strictEqual(answered.status, 409);
          }
          assert.isUndefined(fake.requests.tryRecv());
          assert.isFalse(fake.requests.closed);
          const unchanged = await durable(fx, create.id);
          assert.strictEqual(unchanged.state, "live");
          assert.deepStrictEqual(unchanged.sourceId, stored.sourceId);
          assert.strictEqual(unchanged.geometryRevision, stored.geometryRevision);
          assert.isFalse(fake.signaling.sourceRebinding);
          assert.strictEqual((await lease(fx, held.id)).status, "active");
          state.supervisor.active = undefined;
        } finally {
          await fx.close();
        }
      }
    },
  );

  /**
   * An explicit refusal before the helper changes its binding must leave the current view and
   * lease usable. An ambiguous delivery still fails closed.
   */
  it("source_rebind_refusal_keeps_the_current_view_and_lease", { timeout: TIMEOUT }, async () => {
    // A closed or minimized shared window leaves capture suspended; a refused switch from it must
    // keep the view too (measured on macOS 26).
    const cases: ReadonlyArray<readonly [moved: boolean, capture: string]> = [
      [false, "capturing"],
      [true, "capturing"],
      [false, "suspended"],
    ];
    for (const [moved, capture] of cases) {
      const fx = await fixture();
      try {
        const state = fx.state;
        state.supervisor.setControlCapable(true);
        const create = liveSession(fx, { sourceId: Option.some("window:42"), sourceKind: Option.some("window") });
        const stored = await insert(fx, create);
        const held = await leaseFor(fx, create, "held-lease", "held-request", 120, { sourceId: stored.sourceId });
        assert.strictEqual((await fx.run(state.store.acquireComputerControlLease(held)))._tag, "Granted");
        const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
        const worker = playHelper(fake.requests, (queued) => {
          const command = control(queued, "missing rebind");
          assert.strictEqual(command.method, "capture.rebind");
          answer(command, {
            accepted: false,
            errorCode: "source_not_found",
            status: {
              sessionID: param(command, "sessionID"),
              generation: param(command, "generation"),
              state: capture,
              sourceID: moved ? "window:43" : "window:42",
              geometryRevision: moved ? 1 : 0,
            },
          });
          return true;
        });
        const answered = await setSource(fx, create, {
          generation: 1,
          geometryRevision: 0,
          sourceId: "window:42",
          leaseId: held.id,
          source: { id: "app:editor#43", kind: "window" },
        });
        assert.isTrue(await worker.done);
        const after = await durable(fx, create.id);
        const afterLease = await lease(fx, held.id);
        if (moved) {
          assert.strictEqual(answered.status, 503);
          assert.strictEqual(after.state, "failed");
          assert.notStrictEqual(afterLease.status, "active");
        } else {
          assert.strictEqual(answered.status, 200);
          assert.strictEqual(answered.json.accepted, false);
          assert.include(String(answered.json.reason), "window");
          assert.strictEqual(answered.json.session.id, stored.id);
          assert.strictEqual(answered.json.lease.id, held.id);
          assert.strictEqual(after.state, "live");
          assert.deepStrictEqual(after.sourceId, stored.sourceId);
          assert.strictEqual(after.geometryRevision, stored.geometryRevision);
          assert.strictEqual(afterLease.status, "active");
          assert.isFalse(fake.signaling.sourceRebinding);
          assert.isUndefined(fake.requests.tryRecv());
        }
        state.supervisor.active = undefined;
      } finally {
        await fx.close();
      }
    }
  });

  it("a_closed_or_hidden_shared_window_keeps_the_view_live", () => {
    const signaling = new SignalingState();
    signaling.captureState = "suspended";
    signaling.peerState = "connected";
    signaling.firstFrameObserved = true;
    assert.strictEqual(desiredMediaState(signaling)[0], "live");
    assert.strictEqual(signaling.publicState(), "live");
    signaling.firstFrameObserved = false;
    assert.strictEqual(desiredMediaState(signaling)[0], "preparing");
    signaling.firstFrameObserved = true;
    signaling.captureState = "sourceRemoved";
    assert.strictEqual(desiredMediaState(signaling)[0], "failed");
  });

  it("failure_reasons_reach_the_phone_in_plain_words", { timeout: TIMEOUT }, async () => {
    const sck = (code: number): string =>
      `stream_error_com.apple.ScreenCaptureKit.SCStreamErrorDomain_${code}`;
    assert.strictEqual(
      Wire.failureWords(sck(-3805), "window"),
      "Your computer interrupted screen sharing. Try again.",
    );
    assert.include(Wire.failureWords(sck(-3801), undefined), "Screen & System Audio Recording");
    assert.include(Wire.failureWords(sck(-3815), undefined), "no longer available");
    assert.strictEqual(Wire.failureWords("source_removed", "simulator"), "This simulator has stopped.");
    assert.include(Wire.failureWords("source_removed", "window"), "window closed");
    const sentence = "The computer view changed. Reopen it.";
    assert.strictEqual(Wire.failureWords(sentence, undefined), sentence);
    // A Wayland login names the missing X11 session instead of a generic stop.
    assert.isTrue(
      Wire.failureWords("wayland_unsupported", undefined).startsWith("Computer view needs an X11 session"),
    );
    assert.include(Wire.failureWords("x11_display_required", undefined), "X11 desktop");
    // Helper stops, startup failures and connection setup each say what happened instead of one
    // stopped-sharing sentence.
    const generic = Wire.failureWords("some_future_code", undefined);
    const helperStopped = Wire.failureWords("helper_exited", undefined);
    const notStarted = Wire.failureWords("helper_startup_timeout", undefined);
    const setup = Wire.failureWords("vp8_unavailable", undefined);
    const dropped = Wire.failureWords("peer_connection_disconnected", undefined);
    const grouped: ReadonlyArray<readonly [group: string, codes: ReadonlyArray<string>]> = [
      [helperStopped, ["helper_output_closed", "helper_protocol_error"]],
      [notStarted, ["computer_provider_failed_to_start"]],
      [setup, ["offer_failed", "peer_setup_timeout", "remote_description_failed"]],
    ];
    for (const [group, codes] of grouped) {
      for (const code of codes) assert.strictEqual(Wire.failureWords(code, undefined), group, code);
    }
    const groups = [generic, helperStopped, notStarted, setup, dropped];
    for (const [index, group] of groups.entries()) {
      assert.isFalse(groups.slice(index + 1).includes(group), group);
    }
    const codes = [
      sck(-3802),
      sck(-3805),
      sck(-3811),
      sck(-3817),
      sck(-3821),
      "stream_error_NSOSStatusErrorDomain_-50",
      "helper_capture_failed",
      "helper_exited",
      "helper_output_closed",
      "helper_protocol_error",
      "helper_startup_timeout",
      "computer_provider_failed_to_start",
      "vp8_unavailable",
      "peer_setup_timeout",
      "computer_media_unavailable",
      "peer_connection_disconnected",
      "viewer_timeout",
      "source_rebind_failed",
      "screen_recording_permission_required",
      "window_not_found",
      "no_display",
      "capture_unavailable",
      "some_future_code",
    ];
    for (const code of codes) {
      const words = Wire.failureWords(code, "window");
      assert.isTrue(!words.includes("_") && !words.includes("-38"), `${code} -> ${words}`);
      // The signaling contract bounds the reason at 128 characters.
      assert.isAtMost([...words].length, 128, `${code} -> ${words}`);
    }

    const fx = await fixture();
    try {
      const stored = storedSession({
        failureReason: Option.some(sck(-3805)),
        sourceKind: Option.some("window"),
      });
      const session = wire(Sessions.response(fx.state, stored)) as { failureReason: unknown };
      assert.strictEqual(session.failureReason, "Your computer interrupted screen sharing. Try again.");
      const signaling = new SignalingState();
      signaling.failureReason = sck(-3805);
      const snapshot = wire(
        signalingSnapshot(stored.id, stored.generation, Option.getOrUndefined(stored.sourceKind), signaling, 0n),
      ) as { failureReason: unknown };
      assert.strictEqual(snapshot.failureReason, "Your computer interrupted screen sharing. Try again.");
      assertHttpContract("computerSignalingResponse", snapshot);
    } finally {
      await fx.close();
    }
  });

  it("refused_input_says_which_lease_or_sequence_problem_stopped_control", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    try {
      const state = fx.state;
      const create = liveSession(fx, { sourceId: Option.some("display:1") });
      await insert(fx, create);
      const handle = new SignalingHandle(
        new SignalingState(),
        new Channel<HelperCommand>(1),
        new Channel<true>(1),
      );
      const leaseOf = (id: string, seconds: number) =>
        leaseFor(fx, create, id, `${id}-request`, seconds, { sourceId: create.sourceId });
      const code = (leaseId: string, reason: string) =>
        fx.run(Sessions.inputRefusalCode(state, handle, leaseId, reason));

      // The phone's lease timed out: the store still holds it, past expiry.
      await fx.run(state.store.acquireComputerControlLease(await leaseOf("stale", -1)));
      assert.strictEqual(await code("stale", "lease binding is stale"), "lease_expired");
      // Released (by the phone or the end of the view).
      const now = await fx.run(nowText);
      await fx.run(state.store.releaseComputerControlLease("stale", create.ownerDeviceId, now));
      await fx.run(state.store.acquireComputerControlLease(await leaseOf("held", 120)));
      assert.strictEqual(await code("held", "lease binding is stale"), "view_changed");
      await fx.run(state.store.releaseComputerControlLease("held", create.ownerDeviceId, now));
      assert.strictEqual(await code("held", "lease binding is stale"), "lease_released");
      assert.strictEqual(await code("missing", "lease not found"), "lease_released");
      // Stopped at the Mac: the helper's revoke reason wins, for store and helper refusals.
      handle.signaling.revokedLease = ["held", "local_stop"];
      assert.strictEqual(await code("held", "lease binding is stale"), "local_stop");
      assert.strictEqual(await code("held", "lease_not_active"), "local_stop");
      assert.strictEqual(await code("other", "lease_not_active"), "lease_not_active");
      assert.strictEqual(await code("held", "input sequence must increase by one"), "input_out_of_order");
      assert.strictEqual(
        await code("held", "computer helper did not acknowledge the request"),
        "helper_unavailable",
      );
      assert.strictEqual(await code("held", "window_not_focused"), "window_not_focused");

      const fallback = Wire.inputFailureReason("unrecognized");
      const seen = new Set<string>();
      for (const reason of [
        "local_stop",
        "lease_expired",
        "lease_released",
        "input_out_of_order",
        "sequence_payload_conflict",
        "capture_not_live",
        "view_changed",
        "input_delivery_failed",
        "helper_unavailable",
        "lease_unavailable",
        "input_unavailable",
        "window_not_focused",
        "control_disabled",
        "input_desktop_unavailable",
        "input_timed_out",
        "request_timed_out",
        "xclip_required",
        "display_unavailable",
        "clipboard_too_large",
      ]) {
        const words = Wire.inputFailureReason(reason);
        assert.notStrictEqual(words, fallback, `${reason} must say what stopped control`);
        assert.isFalse(words.includes("_"), `${reason} -> ${words}`);
        seen.add(words);
      }
      assert.include(Wire.inputFailureReason("local_stop"), "stopped on the computer");
      assert.include(Wire.inputFailureReason("lease_expired"), "timed out");
      assert.include(Wire.inputFailureReason("input_out_of_order"), "out of order");
      assert.isAtLeast(seen.size, 11, "lease, sequence and delivery refusals read differently");
      // Linux and Windows helpers report these too.
      for (const reason of ["clipboard_no_text", "clipboard_too_large", undefined]) {
        assert.isFalse(Wire.clipboardCopyReason(reason).includes("Mac"), String(reason));
      }
    } finally {
      await fx.close();
    }
  });

  it("text_field_focus_reaches_the_controlling_phone", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    try {
      const state = fx.state;
      const create = liveSession(fx, { sourceId: Option.some("window:7"), geometryRevision: 2 });
      const stored = await insert(fx, create);
      const held = await leaseFor(fx, create, "lease", "request", 120, {
        sourceId: Option.some("window:7"),
        geometryRevision: 2,
      });
      await fx.run(state.store.acquireComputerControlLease(held));
      const signaling = new SignalingState();
      const event = (geometryRevision: number, textInput: unknown): Serde.Value =>
        json({
          event: "control.textFocus",
          sessionID: stored.id,
          generation: stored.generation,
          leaseID: "lease",
          requestID: "request",
          geometryRevision,
          sourceID: "window:7",
          textInput,
        });
      const snapshot = () =>
        wire(signalingSnapshot(stored.id, stored.generation, undefined, signaling, 0n)) as {
          readonly [key: string]: unknown;
        };
      const apply = (value: Serde.Value) =>
        fx.run(applyHelperValueWithSignaling(state, stored, value, signaling));
      assert.isFalse(Object.hasOwn(snapshot(), "textInputFocused"), "Unknown until the computer reports");

      const applied = await apply(event(2, true));
      assert.strictEqual(applied._tag, "None");
      const focused = snapshot();
      assert.strictEqual(focused["textInputFocused"], true);
      assertHttpContract("computerSignalingResponse", focused);

      // A report from the view before a window switch cannot raise the keyboard.
      signaling.sourceBindingRevision = 3;
      await apply(event(2, false));
      assert.strictEqual(signaling.textInputFocused, true);
      await apply(event(3, false));
      assert.strictEqual(snapshot()["textInputFocused"], false);

      const malformed = await apply(event(3, "yes"));
      assert.strictEqual(malformed._tag, "ProtocolError");
      await apply(
        json({
          event: "control.textFocus",
          sessionID: "other-session",
          generation: stored.generation,
          leaseID: "lease",
          requestID: "request",
          geometryRevision: 3,
          sourceID: "window:7",
          textInput: true,
        }),
      );
      assert.strictEqual(signaling.textInputFocused, false);
      await apply(
        json({
          event: "control.textFocus",
          sessionID: stored.id,
          generation: stored.generation,
          leaseID: "lease",
          requestID: "another-request",
          geometryRevision: 3,
          sourceID: "window:7",
          textInput: true,
        }),
      );
      assert.isUndefined(signaling.textInputFocused);

      signaling.clearEphemeral();
      assert.isFalse(Object.hasOwn(snapshot(), "textInputFocused"));
    } finally {
      await fx.close();
    }
  });

  /**
   * Control can end on the computer while it reads which element has focus. That late report
   * must not raise the keyboard after control ended.
   */
  it("text_field_focus_from_an_ended_lease_is_dropped", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    try {
      const state = fx.state;
      const create = liveSession(fx);
      const stored = await insert(fx, create);
      const leaseOf = (id: string, seconds: number) => leaseFor(fx, create, id, `${id}-request`, seconds);
      const signaling = new SignalingState();
      const report = async (leaseId: string, textInput: boolean): Promise<boolean | undefined> => {
        const applied = await fx.run(
          applyHelperValueWithSignaling(
            state,
            stored,
            json({
              event: "control.textFocus",
              sessionID: stored.id,
              generation: stored.generation,
              leaseID: leaseId,
              requestID: `${leaseId}-request`,
              geometryRevision: 0,
              textInput,
            }),
            signaling,
          ),
        );
        assert.strictEqual(applied._tag, "None");
        return signaling.textInputFocused;
      };

      await fx.run(state.store.acquireComputerControlLease(await leaseOf("held", 120)));
      assert.strictEqual(await report("held", true), true);
      // Stopped on the computer: the helper's revoke reached the daemon before the store released
      // the lease, then a read finished late.
      signaling.revokedLease = ["held", "local_stop"];
      assert.isUndefined(await report("held", true));
      // Released by the phone or by the end of the view.
      signaling.revokedLease = undefined;
      const now = await fx.run(nowText);
      await fx.run(state.store.releaseComputerControlLease("held", stored.ownerDeviceId, now));
      signaling.textInputFocused = true;
      assert.isUndefined(await report("held", true));
      // Timed out, and a lease that never existed.
      await fx.run(state.store.acquireComputerControlLease(await leaseOf("stale", -1)));
      assert.isUndefined(await report("stale", true));
      assert.isUndefined(await report("unknown", true));
    } finally {
      await fx.close();
    }
  });

  it(
    "slow_input_allows_heartbeat_and_authenticated_release_before_delivery_finishes",
    { timeout: TIMEOUT },
    async () => {
      // The Rust test pauses tokio's clock once the input is with the helper; here the host's
      // clock is the test's from the start, and nothing before that point waits on it.
      const fx = await fixture({ paused: true });
      try {
        const state = fx.state;
        state.supervisor.setControlCapable(true);
        const create = liveSession(fx, { sourceId: Option.some("display:1"), sourceKind: Option.some("display") });
        await insert(fx, create);
        const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
        let started = false;
        let pendingInput: ReturnType<typeof control> | undefined;
        const worker = playHelper(fake.requests, (queued) => {
          const command = control(queued);
          switch (command.method) {
            case "control.consent":
              answer(command, { granted: true });
              return undefined;
            case "control.activate":
              answer(command, { activated: true });
              return undefined;
            case "control.heartbeat":
              answer(command, { renewed: true });
              return undefined;
            case "control.input":
              pendingInput = command;
              started = true;
              return undefined;
            case "control.release":
              if (pendingInput !== undefined) {
                answer(pendingInput, { accepted: false, reason: "lease_not_active" });
                pendingInput = undefined;
              }
              answer(command, { released: true });
              return true;
            default:
              return unexpected(command.method);
          }
        });
        const acquired = await acquire(fx, create, {
          clientRequestId: "input-control",
          generation: 1,
          geometryRevision: 0,
          sourceId: "display:1",
        });
        assert.strictEqual(acquired.status, 200);
        const binding = {
          leaseId: acquired.json.lease.id,
          generation: 1,
          geometryRevision: 0,
          sourceId: "display:1",
        };
        const sending = input(fx, create, {
          ...binding,
          sequence: 1,
          actions: [{ type: "text", text: "owned fixture" }],
        });
        const sendingState = watch(sending);
        await eventually("the input to reach the helper", () => started);
        // The input deadline differs from admission: advance beyond the old two-second deadline
        // while keeping the helper's delivery pending.
        await fx.advance(Duration.seconds(3));
        await turns();
        assert.isFalse(sendingState.finished());
        const renewed = await heartbeat(fx, create, binding);
        assert.strictEqual(renewed.status, 200);
        assert.isFalse(sendingState.finished());
        const released = await release(fx, create, binding);
        assert.strictEqual(released.status, 200);
        assert.strictEqual((await sending).status, 409);
        assert.isTrue(await worker.done);
        state.supervisor.active = undefined;
      } finally {
        await fx.close();
      }
    },
  );

  it(
    "window_sources_accept_acquire_heartbeat_and_input_with_a_verified_provider",
    { timeout: TIMEOUT },
    async () => {
      for (const kind of ["window", "display"]) {
        const fx = await fixture();
        try {
          const state = fx.state;
          state.supervisor.setControlCapable(true);
          const create = liveSession(fx, { sourceId: Option.some("window:42"), sourceKind: Option.some(kind) });
          await insert(fx, create);
          const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
          const methods: string[] = [];
          const worker = playHelper(fake.requests, (queued) => {
            const command = control(queued);
            methods.push(command.method);
            switch (command.method) {
              case "control.consent":
                answer(command, { granted: true });
                break;
              case "control.activate":
                answer(command, { activated: true });
                break;
              case "control.heartbeat":
                answer(command, { renewed: true });
                break;
              case "control.input":
                answer(command, { accepted: true });
                break;
              case "capture.rebind": {
                // Match the real helper boundary, including switches while merely viewing (no
                // control lease exists).
                assert.strictEqual(param(command, "sessionID"), create.id);
                assert.strictEqual(param(command, "generation"), 1);
                const next = param(command, "nextSourceID");
                const id = typeof next === "string" ? next : "display:1";
                answer(command, {
                  accepted: true,
                  status: {
                    state: "capturing",
                    sessionID: param(command, "sessionID"),
                    generation: param(command, "generation"),
                    sourceID: id,
                    geometryRevision: Number(param(command, "geometryRevision")) + 1,
                    configuration: { width: 1600, height: 900 },
                  },
                  source: {
                    id,
                    title: "Selected view",
                    kind: id.startsWith("app:") ? "window" : "display",
                    width: 800,
                    height: 600,
                    scale: 1.0,
                    contentRect: { x: 0, y: 0, width: 800, height: 600 },
                  },
                });
                break;
              }
              default:
                unexpected(command.method);
            }
            return methods.length === 9 ? methods : undefined;
          });
          const viewed = await setSource(fx, create, {
            generation: 1,
            geometryRevision: 0,
            sourceId: "window:42",
            source: { id: "app:editor#42", kind: "window" },
          });
          assert.strictEqual(viewed.status, 200);
          assert.strictEqual(viewed.json.accepted, true);
          assert.strictEqual(viewed.json.session.id, create.id);
          assert.strictEqual(viewed.json.session.state, "live");
          assert.strictEqual(viewed.json.session.source.id, "app:editor#42");
          assert.strictEqual(viewed.json.session.geometryRevision, 1);
          assert.isNull(viewed.json.lease);
          const acquired = await acquire(fx, create, {
            clientRequestId: "window-control",
            generation: 1,
            geometryRevision: 1,
            sourceId: "app:editor#42",
          });
          assert.strictEqual(acquired.status, 200);
          assert.strictEqual(acquired.json.granted, true);
          const binding = {
            leaseId: acquired.json.lease.id,
            generation: 1,
            geometryRevision: 1,
            sourceId: "app:editor#42",
          };
          assert.strictEqual((await heartbeat(fx, create, binding)).status, 200);
          const batch: { [key: string]: unknown } = {
            ...binding,
            sequence: 1,
            actions: [{ type: "pointer", x: 0.25, y: 0.5, phase: "move" }],
          };
          assert.strictEqual((await input(fx, create, batch)).status, 200);
          const createAs = async (as: string, conversationId: string, rebind: unknown) =>
            reply(
              await fx.run(
                Sessions.create(
                  state,
                  device(as),
                  request(Wire.StartRequest, {
                    clientRequestId: create.clientRequestId,
                    conversationId,
                    hostInstallationId: create.hostInstallationId,
                    rebind,
                  }),
                ),
              ),
            );
          const strangers: ReadonlyArray<readonly [as: string, conversation: string]> = [
            ["other-phone", create.conversationId],
            [create.ownerDeviceId, "another-conversation"],
          ];
          for (const [as, conversation] of strangers) {
            assert.strictEqual((await createAs(as, conversation, binding)).status, 404);
          }
          const currentBinding: { [key: string]: unknown } = { ...binding };
          for (const target of ["app:editor#43", null]) {
            // Exercise the existing sessions endpoint's explicit rebind command, including its
            // owner/request/conversation dispatch.
            const answered = await createAs(create.ownerDeviceId, create.conversationId, {
              ...currentBinding,
              source: target === null ? null : { id: target, kind: "window" },
            });
            assert.strictEqual(answered.status, 200);
            const switched = answered.json;
            assert.strictEqual(switched.accepted, true);
            assert.strictEqual(switched.session.supportsControlSourceRebind, true);
            assert.strictEqual(switched.session.id, create.id);
            assert.strictEqual(switched.session.source.width, 1600);
            assert.strictEqual(switched.session.source.height, 900);
            assert.strictEqual(switched.session.source.crop.width, 800.0);
            assert.strictEqual(switched.lease.id, acquired.json.lease.id);
            assert.strictEqual(switched.lease.lastSequence, 1);
            assert.strictEqual(switched.lease.acquiredAt, acquired.json.lease.acquiredAt);
            currentBinding["geometryRevision"] = switched.session.geometryRevision;
            currentBinding["sourceId"] = switched.session.source.id;
          }
          // An already queued old-view batch and heartbeat cannot reach the newly selected
          // window, even with the same lease and next sequence.
          batch["sequence"] = 2;
          assert.strictEqual((await input(fx, create, batch)).status, 409);
          assert.strictEqual((await heartbeat(fx, create, binding)).status, 409);
          batch["geometryRevision"] = currentBinding["geometryRevision"];
          batch["sourceId"] = currentBinding["sourceId"];
          assert.strictEqual((await input(fx, create, batch)).status, 200);
          assert.strictEqual((await heartbeat(fx, create, currentBinding)).status, 200);
          const held = await lease(fx, String(acquired.json.lease.id));
          assert.strictEqual(held.lastSequence, 2);
          assert.strictEqual(held.geometryRevision, 3);
          assert.strictEqual(Option.getOrUndefined(held.sourceId), "display:1");
          assert.deepStrictEqual(await worker.done, [
            "capture.rebind",
            "control.consent",
            "control.activate",
            "control.heartbeat",
            "control.input",
            "capture.rebind",
            "capture.rebind",
            "control.input",
            "control.heartbeat",
          ]);
          state.supervisor.active = undefined;
        } finally {
          await fx.close();
        }
      }
    },
  );
});

/** supervisor_tests `takeover_completion_cases` */
async function takeoverCompletionCases(outcomes: ReadonlyArray<string>): Promise<void> {
  for (const outcome of outcomes) {
    const fx = await fixture();
    try {
      const state = fx.state;
      state.supervisor.setControlCapable(true);
      const create = liveSession(fx);
      await insert(fx, create);
      const opened: ReadonlyArray<readonly [id: string, conversation: string]> = [
        ["accepted", "fake-chat"],
        ["same-chat", "fake-chat"],
        ["other-chat", "other-chat"],
      ];
      for (const [id, conversationId] of opened) {
        await fx.run(
          Sessions.requestTakeover(state, {
            id,
            conversationId,
            agent: "Claude",
            reason: "Sign in",
            app: "Google Chrome",
            timeout: Duration.seconds(60),
          }),
        );
      }
      const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
      const takeover = (id: string): Promise<TakeoverState | undefined> => fx.run(Sessions.takeoverState(state, id));
      // The accepted card must belong to this chat; invalid identities fail before consent,
      // reservations or helper calls.
      for (const takeoverRequestId of ["other-chat", "missing"]) {
        const refused = await acquire(fx, create, {
          clientRequestId: "invalid-takeover",
          generation: 1,
          geometryRevision: 0,
          takeoverRequestId,
        });
        assert.strictEqual(refused.status, 409);
        assert.isUndefined(fake.requests.tryRecv());
      }
      const contractRequest = {
        clientRequestId: "takeover-control",
        generation: 1,
        geometryRevision: 0,
        sourceId: null,
        takeoverRequestId: outcome === "unrelated" ? null : "accepted",
      };
      assertHttpContract("acquireComputerControlRequest", contractRequest);
      let observedReservation: TakeoverState | undefined;
      const acquired = await serveUntil(fake.requests, acquire(fx, create, contractRequest), async (queued) => {
        const command = control(queued);
        if (command.method === "control.consent") {
          observedReservation = await takeover("accepted");
          answer(command, { granted: outcome !== "consent_denied" });
        } else if (command.method === "control.activate") {
          answer(command, { activated: outcome !== "activation_failed" });
        } else if (command.method === "control.release") {
          answer(command, { released: true });
        } else {
          unexpected(command.method);
        }
      });
      const failed = outcome === "consent_denied" || outcome === "activation_failed";
      if (failed) {
        assert.strictEqual(observedReservation, "waiting", `${outcome}: reservation isn't control`);
      }
      assert.strictEqual(acquired.status, failed ? 409 : 200);
      const expected: TakeoverState = failed || outcome === "unrelated" ? "waiting" : "in_control";
      assert.strictEqual(await takeover("accepted"), expected, outcome);
      if (outcome !== "lease_lost") {
        for (const other of ["same-chat", "other-chat"]) {
          assert.strictEqual(await takeover(other), "waiting", `${outcome}: ${other}`);
        }
      }
      if (failed) continue;
      if (outcome !== "unrelated") {
        // Retrying one acquisition with a different accepted card must not bind that same native
        // control to a second request.
        const retry = await acquire(fx, create, {
          clientRequestId: "takeover-control",
          generation: 1,
          geometryRevision: 0,
          takeoverRequestId: "same-chat",
        });
        assert.strictEqual(retry.status, 409);
        assert.isUndefined(fake.requests.tryRecv());
      }
      if (outcome === "lease_lost") {
        // Same durable effect as heartbeat expiry/session loss, with no call to the owner's Give
        // control back route.
        await fx.run(state.store.releaseComputerControlLeaseForSession(create.id, await fx.run(nowText)));
        assert.strictEqual(
          await takeover("accepted"),
          "expired",
          "lost control must finish the wait without claiming hand-back",
        );
        const declined = reply(
          await fx.run(Sessions.declineTakeover(state, device(create.ownerDeviceId), "accepted")),
        );
        assert.strictEqual(declined.status, 204);
        assert.strictEqual(await takeover("accepted"), "expired");
        continue;
      }
      if (outcome === "lease_expired") {
        const millis = await fx.run(nowMillis);
        const renewed = await fx.run(
          state.store.heartbeatComputerControlLease(
            String(acquired.json.lease.id),
            create.ownerDeviceId,
            create.hostInstallationId,
            create.id,
            create.conversationId,
            1,
            Option.none(),
            0,
            textAt(millis),
            textAt(millis - 1000),
          ),
        );
        assert.isTrue(Option.isSome(renewed));
        assert.isFalse(await fx.run(Sessions.ownerHasControl(state)));
        assert.strictEqual(await takeover("accepted"), "expired", "expired control must finish the wait");
      }
      const released = await serveUntil(
        fake.requests,
        release(fx, create, { leaseId: acquired.json.lease.id, generation: 1, geometryRevision: 0 }),
        (queued) => {
          const command = control(queued);
          assert.strictEqual(command.method, "control.release");
          answer(command, { released: true });
        },
      );
      assert.strictEqual(released.status, 200);
      assert.strictEqual(
        await takeover("accepted"),
        outcome === "returned" ? "returned" : outcome === "lease_expired" ? "expired" : "waiting",
      );
      for (const other of ["same-chat", "other-chat"]) {
        assert.strictEqual(await takeover(other), "waiting");
      }
      if (outcome === "lease_expired") {
        assert.strictEqual(
          state.supervisor.advanceTakeover("accepted", (await fx.run(nowMillis)) + 61_000),
          "expired",
        );
      }
      state.supervisor.active = undefined;
    } finally {
      await fx.close();
    }
  }
}
