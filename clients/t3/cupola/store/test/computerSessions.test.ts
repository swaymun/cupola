/**
 * crates/wonder-store/src/computer_sessions.rs `mod tests`, and the computer part of
 * crates/wonder-store/src/lib.rs `update_readiness_rejects_inflight_submission_and_computer_control`.
 * Each test carries its Rust name.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  type ComputerControlLeaseCreate,
  type ComputerSessionCreate,
  ComputerSessionStore,
  HOST_VIEW_CONVERSATION_ID,
} from "../src/ComputerSessions.ts";
import { layerMemory } from "../src/testing.ts";
import { count } from "./helpers.ts";

const none = Option.none();

describe("computer sessions and control leases (crates/wonder-store/src/computer_sessions.rs)", () => {
  it.effect("a_failed_view_keeps_its_first_failure_reason", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const view = yield* store.insertComputerSession({
        id: "view",
        clientRequestId: "view-request",
        ownerDeviceId: "phone",
        hostInstallationId: "host",
        conversationId: HOST_VIEW_CONVERSATION_ID,
        generation: 1,
        state: "preparing",
        videoQuality: "standard",
        videoMaxFps: 15,
        sourceId: none,
        sourceName: none,
        sourceKind: none,
        sourceWidth: none,
        sourceHeight: none,
        sourceScale: none,
        cropJson: none,
        geometryRevision: 0,
        failureReason: none,
        now: "01",
      });
      const fail = (reason: string, now: string) =>
        store
          .transitionComputerSession(
            "view",
            1,
            "failed",
            none,
            none,
            none,
            none,
            none,
            none,
            none,
            0,
            Option.some(reason),
            now,
          )
          .pipe(Effect.map(Option.getOrThrow));
      assert.deepStrictEqual(
        (yield* fail("permission_denied", "02")).failureReason,
        Option.some("permission_denied"),
      );
      // The helper exiting afterwards does not hide why the view failed.
      assert.deepStrictEqual(
        (yield* fail("helper_exited", "03")).failureReason,
        Option.some("permission_denied"),
      );
      assert.deepStrictEqual(view.failureReason, Option.none());
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("source_rebind_commits_session_and_lease_together_without_resetting_sequence", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const initial = yield* store.insertComputerSession({
        id: "view",
        clientRequestId: "view-request",
        ownerDeviceId: "phone",
        hostInstallationId: "host",
        conversationId: HOST_VIEW_CONVERSATION_ID,
        generation: 1,
        state: "live",
        videoQuality: "standard",
        videoMaxFps: 15,
        sourceId: Option.some("display:1"),
        sourceName: Option.some("Screen"),
        sourceKind: Option.some("display"),
        sourceWidth: Option.some(1920),
        sourceHeight: Option.some(1080),
        sourceScale: Option.some(1.0),
        cropJson: none,
        geometryRevision: 1,
        failureReason: none,
        now: "01",
      });
      const acquired = yield* store.acquireComputerControlLease({
        id: "lease",
        clientRequestId: "consent",
        sessionId: initial.id,
        ownerDeviceId: initial.ownerDeviceId,
        hostInstallationId: initial.hostInstallationId,
        conversationId: initial.conversationId,
        sessionGeneration: 1,
        sourceId: initial.sourceId,
        geometryRevision: 1,
        now: "01",
        expiresAt: "09",
      });
      if (acquired._tag !== "Granted") return assert.fail("lease refused");
      const lease = acquired.lease;
      yield* store.acceptComputerInputBatch(
        lease.id,
        "phone",
        "host",
        initial.id,
        HOST_VIEW_CONVERSATION_ID,
        1,
        initial.sourceId,
        1,
        1,
        "02",
      );
      const selected = {
        ...initial,
        sourceId: Option.some("app:editor#42"),
        sourceKind: Option.some("window"),
        sourceWidth: Option.some(800),
        sourceHeight: Option.some(600),
        geometryRevision: 2,
      };
      for (const wrongLease of [Option.none(), Option.some("other")]) {
        assert.isTrue(
          Option.isNone(
            yield* store.rebindComputerSessionSource(initial, selected, wrongLease, "03", "10"),
          ),
        );
        assert.deepStrictEqual(yield* store.computerSession(initial.id), Option.some(initial));
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.computerControlLease(lease.id)).sourceId,
          initial.sourceId,
        );
      }
      const [changed, reboundLease] = Option.getOrThrow(
        yield* store.rebindComputerSessionSource(
          initial,
          selected,
          Option.some(lease.id),
          "03",
          "10",
        ),
      );
      const rebound = Option.getOrThrow(reboundLease);
      assert.strictEqual(changed.id, initial.id);
      assert.strictEqual(changed.generation, 1);
      assert.strictEqual(rebound.id, lease.id);
      assert.strictEqual(rebound.clientRequestId, lease.clientRequestId);
      assert.strictEqual(rebound.acquiredAt, lease.acquiredAt);
      assert.strictEqual(rebound.lastSequence, 1);
      assert.deepStrictEqual(rebound.sourceId, changed.sourceId);
      assert.strictEqual(rebound.geometryRevision, changed.geometryRevision);
      assert.isTrue(
        Option.isNone(
          yield* store.transitionComputerSession(
            initial.id,
            1,
            "live",
            initial.sourceId,
            none,
            Option.some("display"),
            none,
            none,
            none,
            none,
            1,
            none,
            "04",
          ),
        ),
        "A delayed helper event cannot restore the previous source",
      );
      assert.deepStrictEqual(yield* store.computerSession(initial.id), Option.some(changed));

      assert.isTrue(
        Option.isNone(
          yield* store.rebindComputerSessionSource(
            initial,
            selected,
            Option.some(lease.id),
            "04",
            "11",
          ),
        ),
        "Old view cannot rebind again",
      );
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(
            store.prepareComputerInputBatch(
              lease.id,
              "phone",
              "host",
              initial.id,
              HOST_VIEW_CONVERSATION_ID,
              1,
              initial.sourceId,
              1,
              2,
              "04",
            ),
          ),
        ),
      );
      assert.isTrue(
        Option.isNone(
          yield* store.heartbeatComputerControlLease(
            lease.id,
            "phone",
            "host",
            initial.id,
            HOST_VIEW_CONVERSATION_ID,
            1,
            initial.sourceId,
            1,
            "04",
            "11",
          ),
        ),
      );
      // A duplicate receipt retains its sequence; the next batch continues.
      assert.strictEqual(
        (yield* store.advanceComputerInputBatch(
          lease.id,
          "phone",
          "host",
          initial.id,
          HOST_VIEW_CONVERSATION_ID,
          1,
          changed.sourceId,
          2,
          1,
          "04",
        )).lastSequence,
        1,
      );
      assert.strictEqual(
        (yield* store.advanceComputerInputBatch(
          lease.id,
          "phone",
          "host",
          initial.id,
          HOST_VIEW_CONVERSATION_ID,
          1,
          changed.sourceId,
          2,
          2,
          "04",
        )).lastSequence,
        2,
      );
      yield* store.releaseComputerControlLease(lease.id, "phone", "05");
      const screen = {
        ...changed,
        sourceId: Option.some("display:1"),
        sourceKind: Option.some("display"),
        geometryRevision: 3,
      };
      const [viewing, control] = Option.getOrThrow(
        yield* store.rebindComputerSessionSource(changed, screen, Option.none(), "05", "12"),
      );
      assert.strictEqual(viewing.id, initial.id);
      assert.deepStrictEqual(viewing.sourceId, screen.sourceId);
      assert.isTrue(Option.isNone(control), "Viewing a different source must never acquire control");
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("computer_session_is_idempotent_and_end_retires_generation", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const request: ComputerSessionCreate = {
        id: "session-1",
        clientRequestId: "request-1",
        ownerDeviceId: "phone-1",
        hostInstallationId: "host-1",
        conversationId: "project-chat",
        generation: 1,
        state: "unavailable",
        videoQuality: "medium",
        videoMaxFps: 30,
        sourceId: Option.some("display-1"),
        sourceName: Option.some("Mac display"),
        sourceKind: Option.some("display"),
        sourceWidth: Option.some(1280),
        sourceHeight: Option.some(720),
        sourceScale: Option.some(2.0),
        cropJson: none,
        geometryRevision: 0,
        failureReason: Option.some("provider unavailable"),
        now: "2026-09-12T00:00:00Z",
      };
      const inserted = yield* store.insertComputerSession(request);
      assert.strictEqual(inserted.state, "unavailable");
      assert.strictEqual(inserted.videoQuality, "medium");
      assert.strictEqual(inserted.videoMaxFps, 30);
      const same = Option.getOrThrow(yield* store.computerSessionByRequest("phone-1", "request-1"));
      assert.strictEqual(same.id, "session-1");
      assert.strictEqual(same.videoQuality, "medium");
      const ended = Option.getOrThrow(
        yield* store.endComputerSession("session-1", "phone-1", Option.some(1), "later"),
      );
      assert.strictEqual(ended.state, "ended");
      assert.strictEqual(ended.generation, 2);
      assert.isTrue(
        Option.isSome(
          yield* store.endComputerSession("session-1", "phone-1", Option.some(1), "later"),
        ),
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("quality_change_requires_current_owner_generation_and_live_session", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const request: ComputerSessionCreate = {
        id: "session-1",
        clientRequestId: "request-1",
        ownerDeviceId: "phone-1",
        hostInstallationId: "host-1",
        conversationId: "project-chat",
        generation: 1,
        state: "live",
        videoQuality: "standard",
        videoMaxFps: 15,
        sourceId: none,
        sourceName: none,
        sourceKind: none,
        sourceWidth: none,
        sourceHeight: none,
        sourceScale: none,
        cropJson: none,
        geometryRevision: 1,
        failureReason: none,
        now: "now",
      };
      yield* store.insertComputerSession(request);
      assert.isTrue(
        Option.isNone(
          yield* store.updateComputerSessionVideoQuality(
            "session-1",
            "other",
            1,
            "high",
            15,
            "later",
          ),
        ),
      );
      assert.isTrue(
        Option.isNone(
          yield* store.updateComputerSessionVideoQuality(
            "session-1",
            "phone-1",
            2,
            "high",
            15,
            "later",
          ),
        ),
      );
      const updated = Option.getOrThrow(
        yield* store.updateComputerSessionVideoQuality(
          "session-1",
          "phone-1",
          1,
          "medium",
          60,
          "later",
        ),
      );
      assert.strictEqual(updated.videoQuality, "medium");
      assert.strictEqual(updated.videoMaxFps, 60);
      assert.strictEqual(updated.geometryRevision, 1);
      yield* store.endComputerSession("session-1", "phone-1", Option.some(1), "ended");
      assert.isTrue(
        Option.isNone(
          yield* store.updateComputerSessionVideoQuality(
            "session-1",
            "phone-1",
            2,
            "high",
            15,
            "later",
          ),
        ),
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("helper_transition_is_compare_and_set_and_monotonic_for_geometry", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      yield* store.insertComputerSession({
        id: "session-cas",
        clientRequestId: "request-cas",
        ownerDeviceId: "phone-1",
        hostInstallationId: "host-1",
        conversationId: "project-chat",
        generation: 1,
        state: "preparing",
        videoQuality: "standard",
        videoMaxFps: 15,
        sourceId: none,
        sourceName: none,
        sourceKind: none,
        sourceWidth: none,
        sourceHeight: none,
        sourceScale: none,
        cropJson: none,
        geometryRevision: 0,
        failureReason: none,
        now: "now",
      });

      const awaiting = Option.getOrThrow(
        yield* store.transitionComputerSession(
          "session-cas",
          1,
          "awaitingSource",
          none,
          none,
          none,
          none,
          none,
          none,
          none,
          2,
          none,
          "later",
        ),
      );
      assert.strictEqual(awaiting.state, "awaitingSource");
      assert.strictEqual(awaiting.geometryRevision, 2);

      const retained = Option.getOrThrow(
        yield* store.transitionComputerSession(
          "session-cas",
          1,
          "preparing",
          Option.some("display:1"),
          Option.some("Display 1"),
          Option.some("display"),
          Option.some(1280),
          Option.some(720),
          Option.some(2.0),
          Option.some('{"x":0,"y":0,"width":1280,"height":720}'),
          1,
          none,
          "older",
        ),
      );
      assert.strictEqual(retained.state, "preparing");
      assert.strictEqual(retained.geometryRevision, 2);
      assert.deepStrictEqual(retained.sourceId, Option.some("display:1"));
      assert.deepStrictEqual(retained.sourceName, Option.some("Display 1"));
      assert.deepStrictEqual(retained.sourceKind, Option.some("display"));
      assert.deepStrictEqual(
        retained.cropJson,
        Option.some('{"x":0,"y":0,"width":1280,"height":720}'),
      );

      assert.isTrue(
        Option.isNone(
          yield* store.transitionComputerSession(
            "session-cas",
            2,
            "failed",
            none,
            none,
            none,
            none,
            none,
            none,
            none,
            3,
            Option.some("stale_generation"),
            "stale",
          ),
        ),
      );

      const ended = Option.getOrThrow(
        yield* store.endComputerSession("session-cas", "phone-1", Option.some(1), "ended"),
      );
      assert.strictEqual(ended.state, "ended");
      assert.isTrue(
        Option.isNone(
          yield* store.transitionComputerSession(
            "session-cas",
            2,
            "failed",
            none,
            none,
            none,
            none,
            none,
            none,
            none,
            4,
            Option.some("late_event"),
            "late",
          ),
        ),
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("control_lease_is_host_wide_sequenced_and_release_is_idempotent", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      yield* store.insertComputerSession({
        id: "session-live",
        clientRequestId: "session-request",
        ownerDeviceId: "phone-1",
        hostInstallationId: "host-1",
        conversationId: "project-chat",
        generation: 1,
        state: "live",
        videoQuality: "standard",
        videoMaxFps: 15,
        sourceId: Option.some("display-1"),
        sourceName: Option.some("Mac display"),
        sourceKind: Option.some("display"),
        sourceWidth: Option.some(1280),
        sourceHeight: Option.some(720),
        sourceScale: Option.some(2.0),
        cropJson: none,
        geometryRevision: 4,
        failureReason: none,
        now: "2026-09-12T00:00:00Z",
      });
      yield* store.insertComputerSession({
        id: "session-live-2",
        clientRequestId: "session-request-2",
        ownerDeviceId: "phone-2",
        hostInstallationId: "host-1",
        conversationId: "other-chat",
        generation: 1,
        state: "live",
        videoQuality: "standard",
        videoMaxFps: 15,
        sourceId: Option.some("display-1"),
        sourceName: Option.some("Mac display"),
        sourceKind: Option.some("display"),
        sourceWidth: Option.some(1280),
        sourceHeight: Option.some(720),
        sourceScale: Option.some(2.0),
        cropJson: none,
        geometryRevision: 4,
        failureReason: none,
        now: "2026-09-12T00:00:00Z",
      });
      const request: ComputerControlLeaseCreate = {
        id: "lease-1",
        clientRequestId: "control-request-1",
        sessionId: "session-live",
        ownerDeviceId: "phone-1",
        hostInstallationId: "host-1",
        conversationId: "project-chat",
        sessionGeneration: 1,
        sourceId: Option.some("display-1"),
        geometryRevision: 4,
        now: "2026-09-12T00:00:01Z",
        expiresAt: "2026-09-12T00:00:11Z",
      };
      const granted = yield* store.acquireComputerControlLease(request);
      if (granted._tag !== "Granted") {
        return assert.fail(`unexpected lease result: ${granted._tag}`);
      }
      const lease = granted.lease;
      assert.strictEqual(lease.status, "active");
      assert.strictEqual(lease.lastSequence, 0);
      assert.strictEqual((yield* store.acquireComputerControlLease(request))._tag, "Existing");
      assert.deepStrictEqual(
        yield* store.acquireComputerControlLease({ ...request, geometryRevision: 5 }),
        { _tag: "Conflict" },
      );
      assert.strictEqual(
        (yield* store.acquireComputerControlLease({
          ...request,
          id: "lease-2",
          clientRequestId: "control-request-2",
          ownerDeviceId: "phone-2",
          sessionId: "session-live-2",
          conversationId: "other-chat",
        }))._tag,
        "Busy",
      );
      assert.strictEqual(
        (yield* store.acceptComputerInputBatch(
          lease.id,
          "phone-1",
          "host-1",
          "session-live",
          "project-chat",
          1,
          Option.some("display-1"),
          4,
          1,
          "2026-09-12T00:00:02Z",
        )).lastSequence,
        1,
      );
      assert.strictEqual(
        (yield* Effect.flip(
          store.acceptComputerInputBatch(
            lease.id,
            "phone-1",
            "host-1",
            "session-live",
            "project-chat",
            1,
            Option.some("display-1"),
            4,
            1,
            "2026-09-12T00:00:03Z",
          ),
        )).reason,
        "input sequence must increase by one",
      );
      // A helper can have delivered sequence 1 before the durable CAS
      // response was lost. Retrying the same request must be allowed to
      // finalize the already-advanced durable sequence without reinjection.
      assert.strictEqual(
        (yield* store.prepareComputerInputBatch(
          lease.id,
          "phone-1",
          "host-1",
          "session-live",
          "project-chat",
          1,
          Option.some("display-1"),
          4,
          1,
          "2026-09-12T00:00:03Z",
        )).lastSequence,
        1,
      );
      assert.strictEqual(
        (yield* store.advanceComputerInputBatch(
          lease.id,
          "phone-1",
          "host-1",
          "session-live",
          "project-chat",
          1,
          Option.some("display-1"),
          4,
          1,
          "2026-09-12T00:00:03Z",
        )).lastSequence,
        1,
      );
      assert.strictEqual(
        (yield* Effect.flip(
          store.acceptComputerInputBatch(
            lease.id,
            "phone-1",
            "host-1",
            "session-live",
            "project-chat",
            1,
            Option.some("display-1"),
            5,
            2,
            "2026-09-12T00:00:03Z",
          ),
        )).reason,
        "lease binding is stale",
      );
      const released = Option.getOrThrow(
        yield* store.releaseComputerControlLease(lease.id, "phone-1", "2026-09-12T00:00:04Z"),
      );
      assert.strictEqual(released.status, "released");
      assert.strictEqual(
        Option.getOrThrow(
          yield* store.releaseComputerControlLease(lease.id, "phone-1", "2026-09-12T00:00:05Z"),
        ).status,
        "released",
      );
    }).pipe(Effect.provide(layerMemory)),
  );
});

describe("computer sessions and update readiness (crates/wonder-store/src/lib.rs)", () => {
  it.effect("update_readiness_rejects_inflight_submission_and_computer_control", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const sql = yield* SqlClient.SqlClient;
      assert.isFalse(yield* store.hasUnsafeUpdateWork("host"));
      // Rust then pairs a device, inserts a chat message and walks it through dispatch
      // (dispatching, uncertain, completed), asserting readiness at each step. Messages are T3's,
      // so those five assertions are left out; the computer session and lease steps follow as is.
      yield* sql`INSERT INTO cupola_computer_sessions(id,client_request_id,owner_device_id,host_installation_id,conversation_id,generation,state,geometry_revision,created_at,updated_at,last_state_at) VALUES ('session','request','device','host','project',1,'paused',0,'now','now','now')`;
      assert.isTrue(yield* store.hasUnsafeUpdateWork("host"));
      assert.isFalse(yield* store.hasUnsafeUpdateWork("other-host"));
      yield* sql`UPDATE cupola_computer_sessions SET state='ended' WHERE id='session'`;
      yield* sql`INSERT INTO cupola_computer_control_leases(id,client_request_id,session_id,owner_device_id,host_installation_id,conversation_id,session_generation,geometry_revision,status,acquired_at,updated_at,expires_at) VALUES ('control','control-request','session','device','host','project',1,0,'active','now','now','later')`;
      assert.isTrue(yield* store.hasUnsafeUpdateWork("host"));
      yield* sql`UPDATE cupola_computer_control_leases SET status='released' WHERE id='control'`;
      assert.isFalse(yield* store.hasUnsafeUpdateWork("host"));
    }).pipe(Effect.provide(layerMemory)),
  );
});

// Not Rust tests: behavior of the ported functions and tables that the Rust tests leave uncovered.
describe("computer sessions and control leases (not Rust tests)", () => {
  const live = (id: string, ownerDeviceId: string): ComputerSessionCreate => ({
    id,
    clientRequestId: `${id}-request`,
    ownerDeviceId,
    hostInstallationId: "host",
    conversationId: HOST_VIEW_CONVERSATION_ID,
    generation: 1,
    state: "live",
    videoQuality: "standard",
    videoMaxFps: 15,
    sourceId: Option.some("display:1"),
    sourceName: none,
    sourceKind: none,
    sourceWidth: none,
    sourceHeight: none,
    sourceScale: none,
    cropJson: none,
    geometryRevision: 1,
    failureReason: none,
    now: "01",
  });
  const leaseFor = (
    session: ComputerSessionCreate,
    id: string,
    now: string,
    expiresAt: string,
  ): ComputerControlLeaseCreate => ({
    id,
    clientRequestId: `${id}-request`,
    sessionId: session.id,
    ownerDeviceId: session.ownerDeviceId,
    hostInstallationId: session.hostInstallationId,
    conversationId: session.conversationId,
    sessionGeneration: session.generation,
    sourceId: session.sourceId,
    geometryRevision: session.geometryRevision,
    now,
    expiresAt,
  });

  // Not a Rust test
  it.effect("the host view label is the Rust constant", () =>
    Effect.sync(() => assert.strictEqual(HOST_VIEW_CONVERSATION_ID, "wonder-host-view")),
  );

  // Not a Rust test
  it.effect("medium quality is stored as standard in the original column and read back", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.insertComputerSession({ ...live("view", "phone"), videoQuality: "medium" });
      const columns = sql<{ readonly video_quality: string; readonly video_quality_v2: unknown }>`
        SELECT video_quality, video_quality_v2 FROM cupola_computer_sessions WHERE id = 'view'
      `;
      assert.deepStrictEqual(yield* columns, [
        { video_quality: "standard", video_quality_v2: "medium" },
      ]);
      yield* store.updateComputerSessionVideoQuality("view", "phone", 1, "high", 120, "02");
      assert.deepStrictEqual(yield* columns, [{ video_quality: "high", video_quality_v2: "high" }]);
      // A session written before the second column existed is read from the first.
      yield* sql`UPDATE cupola_computer_sessions SET video_quality_v2 = NULL, video_quality = 'auto' WHERE id = 'view'`;
      assert.strictEqual(Option.getOrThrow(yield* store.computerSession("view")).videoQuality, "auto");
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test
  it.effect("the table refuses an unknown quality, a frame rate out of range and a repeated request", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const refused = (request: ComputerSessionCreate) =>
        store.insertComputerSession(request).pipe(
          Effect.flip,
          Effect.map((error) => error._tag),
        );
      assert.strictEqual(
        yield* refused({ ...live("a", "phone"), videoQuality: "ultra" }),
        "StoreSqlError",
      );
      assert.strictEqual(
        yield* refused({ ...live("b", "phone"), videoMaxFps: 14 }),
        "StoreSqlError",
      );
      assert.strictEqual(
        yield* refused({ ...live("c", "phone"), videoMaxFps: 121 }),
        "StoreSqlError",
      );
      yield* store.insertComputerSession({ ...live("d", "phone"), videoMaxFps: 120 });
      assert.strictEqual(
        yield* refused({ ...live("e", "phone"), clientRequestId: "d-request" }),
        "StoreSqlError",
      );
      assert.strictEqual(yield* count("cupola_computer_sessions"), 1);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test
  it.effect("ending needs the owner and the current generation, and active sessions list newest first", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      yield* store.insertComputerSession(live("one", "phone"));
      yield* store.insertComputerSession({ ...live("two", "phone"), state: "paused", now: "02" });
      yield* store.insertComputerSession({ ...live("three", "phone"), state: "failed", now: "03" });
      assert.deepStrictEqual(
        (yield* store.activeComputerSessionsForHost("host")).map((session) => session.id),
        ["two", "one"],
      );
      assert.strictEqual(
        Option.getOrThrow(yield* store.activeComputerSessionForHost("host")).id,
        "two",
      );
      assert.isTrue(Option.isNone(yield* store.activeComputerSessionForHost("other-host")));

      assert.isTrue(Option.isNone(yield* store.endComputerSession("missing", "phone", none, "04")));
      assert.isTrue(Option.isNone(yield* store.endComputerSession("two", "other", none, "04")));
      const mismatch = yield* Effect.flip(
        store.endComputerSession("two", "phone", Option.some(7), "04"),
      );
      assert.strictEqual(mismatch._tag, "StoreProtocolError");
      assert.strictEqual(mismatch.message, "computer session generation mismatch");
      const ended = Option.getOrThrow(yield* store.endComputerSession("two", "phone", none, "04"));
      assert.deepStrictEqual(ended.endedAt, Option.some("04"));
      assert.strictEqual(ended.lastStateAt, "04");
      assert.deepStrictEqual(
        (yield* store.activeComputerSessionsForHost("host")).map((session) => session.id),
        ["one"],
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test
  it.effect("a lease needs a live session with the same binding, and an expired lease frees the host", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const first = live("first", "phone-1");
      const second = live("second", "phone-2");
      yield* store.insertComputerSession(first);
      yield* store.insertComputerSession(second);

      const stale = yield* Effect.flip(
        store.acquireComputerControlLease({
          ...leaseFor(first, "stale", "02", "05"),
          geometryRevision: 9,
        }),
      );
      assert.strictEqual(stale._tag, "StoreProtocolError");
      assert.strictEqual(stale.message, "computer session is stale");

      assert.strictEqual(
        (yield* store.acquireComputerControlLease(leaseFor(first, "lease-1", "02", "05")))._tag,
        "Granted",
      );
      assert.deepStrictEqual(
        Option.map(
          yield* store.activeComputerControlLeaseForSession("first", "04"),
          (lease) => lease.id,
        ),
        Option.some("lease-1"),
      );
      // At its expiry instant a lease is no longer active.
      assert.isTrue(Option.isNone(yield* store.activeComputerControlLeaseForSession("first", "05")));
      assert.isTrue(
        Option.isNone(
          yield* store.heartbeatComputerControlLease(
            "lease-1",
            "phone-1",
            "host",
            "first",
            HOST_VIEW_CONVERSATION_ID,
            1,
            first.sourceId,
            1,
            "05",
            "09",
          ),
        ),
      );
      const renewed = Option.getOrThrow(
        yield* store.heartbeatComputerControlLease(
          "lease-1",
          "phone-1",
          "host",
          "first",
          HOST_VIEW_CONVERSATION_ID,
          1,
          first.sourceId,
          1,
          "03",
          "06",
        ),
      );
      assert.strictEqual(renewed.updatedAt, "03");
      assert.strictEqual(renewed.expiresAt, "06");

      assert.strictEqual(
        (yield* store.acquireComputerControlLease(leaseFor(second, "lease-2", "05", "08")))._tag,
        "Busy",
      );
      const taken = yield* store.acquireComputerControlLease(leaseFor(second, "lease-2", "06", "09"));
      assert.strictEqual(taken._tag, "Granted");
      const expired = Option.getOrThrow(yield* store.computerControlLease("lease-1"));
      assert.strictEqual(expired.status, "expired");
      assert.deepStrictEqual(expired.releasedAt, Option.some("06"));
      assert.deepStrictEqual(
        Option.map(
          yield* store.computerControlLeaseByRequest("phone-2", "lease-2-request"),
          (lease) => lease.id,
        ),
        Option.some("lease-2"),
      );

      // Another device cannot release it; ending control for the session does.
      assert.isTrue(
        Option.isNone(yield* store.releaseComputerControlLease("lease-2", "phone-1", "07")),
      );
      yield* store.releaseComputerControlLeaseForSession("second", "07");
      const released = Option.getOrThrow(yield* store.computerControlLease("lease-2"));
      assert.strictEqual(released.status, "released");
      assert.deepStrictEqual(released.releasedAt, Option.some("07"));
      assert.strictEqual(
        (yield* Effect.flip(
          store.prepareComputerInputBatch(
            "lease-2",
            "phone-2",
            "host",
            "second",
            HOST_VIEW_CONVERSATION_ID,
            1,
            second.sourceId,
            1,
            1,
            "07",
          ),
        )).reason,
        "lease binding is stale",
      );
      assert.strictEqual(
        (yield* Effect.flip(
          store.prepareComputerInputBatch(
            "missing",
            "phone-2",
            "host",
            "second",
            HOST_VIEW_CONVERSATION_ID,
            1,
            second.sourceId,
            1,
            1,
            "07",
          ),
        )).reason,
        "lease not found",
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test
  it.effect("a refused acquire or rebind leaves an expired lease as it was", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const view = live("view", "phone");
      const initial = yield* store.insertComputerSession(view);
      yield* store.acquireComputerControlLease(leaseFor(view, "lease", "01", "03"));
      // Rust returns from both without committing, so the expiry they wrote is rolled back.
      yield* Effect.flip(
        store.acquireComputerControlLease({
          ...leaseFor(view, "other", "05", "09"),
          sessionGeneration: 2,
        }),
      );
      assert.strictEqual(
        Option.getOrThrow(yield* store.computerControlLease("lease")).status,
        "active",
      );
      const selected = { ...initial, sourceId: Option.some("display:2"), geometryRevision: 2 };
      assert.isTrue(
        Option.isNone(
          yield* store.rebindComputerSessionSource(
            initial,
            selected,
            Option.some("lease"),
            "05",
            "09",
          ),
        ),
      );
      assert.strictEqual(
        Option.getOrThrow(yield* store.computerControlLease("lease")).status,
        "active",
      );
      assert.deepStrictEqual(yield* store.computerSession("view"), Option.some(initial));
      // With no lease named, the same rebind commits and the expiry with it.
      assert.isTrue(
        Option.isSome(
          yield* store.rebindComputerSessionSource(initial, selected, Option.none(), "05", "09"),
        ),
      );
      assert.strictEqual(
        Option.getOrThrow(yield* store.computerControlLease("lease")).status,
        "expired",
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test
  it.effect("deleting a session deletes its leases, and one host has one active lease", () =>
    Effect.gen(function* () {
      const store = yield* ComputerSessionStore;
      const sql = yield* SqlClient.SqlClient;
      const view = live("view", "phone");
      yield* store.insertComputerSession(view);
      yield* store.acquireComputerControlLease(leaseFor(view, "lease", "01", "09"));
      const second = yield* Effect.exit(
        sql`INSERT INTO cupola_computer_control_leases(id,client_request_id,session_id,owner_device_id,host_installation_id,conversation_id,session_generation,geometry_revision,status,acquired_at,updated_at,expires_at) VALUES ('second','second-request','view','phone','host','c',1,1,'active','01','01','09')`,
      );
      assert.isTrue(Exit.isFailure(second));
      const orphan = yield* Effect.exit(
        sql`INSERT INTO cupola_computer_control_leases(id,client_request_id,session_id,owner_device_id,host_installation_id,conversation_id,session_generation,geometry_revision,status,acquired_at,updated_at,expires_at) VALUES ('orphan','orphan-request','missing','phone','other-host','c',1,1,'active','01','01','09')`,
      );
      assert.isTrue(Exit.isFailure(orphan));
      yield* sql`DELETE FROM cupola_computer_sessions WHERE id = 'view'`;
      assert.strictEqual(yield* count("cupola_computer_control_leases"), 0);
    }).pipe(Effect.provide(layerMemory)),
  );
});
