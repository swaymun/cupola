/**
 * crates/wonderd/src/update_admission.rs `mod tests` and the tests of
 * crates/wonderd/src/update_handoff.rs that do not drive the Rust host's own chat runtime, each
 * under its Rust name. The chat runtime (running replies, their pause and continuation) is T3's in
 * the fork and reaches this module through the `UpdateWork` seam; these tests give it a test layer.
 */
import * as RpcCore from "@cupola/module-rpc-core";
import { makeTestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";

import {
  admitsWork,
  guardNewWork,
  layerAdmission,
  layerNoChatRuntime,
  layerRoutes,
  makeUpdateAdmission,
  UpdateAdmission,
  UpdateAdmissionError,
  UpdateWork,
  WORK_STARTED,
} from "../src/index.ts";

/** The chat runtime as these tests set it: `running` replies, and what a pause did. */
const testWork = Effect.gen(function* () {
  const running = yield* Ref.make(0);
  const paused = yield* Ref.make<ReadonlyArray<string>>([]);
  const work = UpdateWork.of({
    runningReplies: Ref.get(running),
    hasUnsafeChatWork: Effect.succeed(false),
    pauseChat: Effect.fn("UpdateWork.pauseChat")(function* (request: string) {
      yield* Ref.update(paused, (all) => [...all, request]);
    }),
  });
  return { running, paused, work };
});

const admissionWith = Effect.gen(function* () {
  const { running, paused, work } = yield* testWork;
  const admission = yield* makeUpdateAdmission(work, Effect.succeed(false));
  return { admission, running, paused };
});

const refusal = (exit: Exit.Exit<unknown, UpdateAdmissionError>): { status: number; message: string } => {
  if (Exit.isSuccess(exit)) return assert.fail("expected a refusal");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return error === undefined || error._tag !== "Fail"
    ? assert.fail("expected a typed refusal")
    : { status: error.error.status, message: error.error.message };
};

describe("crates/wonderd/src/update_admission.rs", () => {
  it("gate_covers_all_work_admissions", () => {
    for (const path of [
      "/api/v1/conversations/id/messages",
      "/api/v1/messages/id/retry",
      "/api/v1/automations/id/run",
      "/api/v1/computer/sessions",
      "/api/v1/computer/sessions/id/admission",
      "/api/v1/computer/sessions/id/control/acquire",
    ]) {
      assert.isTrue(admitsWork("POST", path), path);
    }
    assert.isFalse(admitsWork("POST", "/api/v1/projects/id/threads"));
    assert.isTrue(admitsWork("PUT", "/api/v1/conversations/id/goal"));
    assert.isFalse(admitsWork("DELETE", "/api/v1/conversations/id/goal"));
    assert.isFalse(admitsWork("POST", "/api/v1/host/update/cancel"));
    assert.isFalse(admitsWork("GET", "/api/v1/conversations/id/messages"));
  });

  // The Rust test also queues a chat message before the pause and checks it is still pending
  // after: that queue is T3's in the fork, so the test checks the admission barrier alone.
  it.effect("preparation_waits_for_admission_and_preserves_queued_work", () =>
    Effect.gen(function* () {
      const { admission } = yield* admissionWith;
      const inFlight = yield* admission.claimGuard;
      assert.isTrue(Option.isSome(inFlight));
      const preparing = yield* Effect.forkChild(admission.prepareUpdate("request"));
      yield* TestClock.adjust("20 millis");
      assert.isUndefined(preparing.pollUnsafe());
      yield* Option.getOrThrow(inFlight);
      assert.isTrue(Exit.isSuccess(yield* Fiber.await(preparing)));
      assert.isTrue(Option.isNone(yield* admission.claimGuard));
    }),
  );

  it.effect("lease_blocks_admission_until_cancel_or_expiry", () =>
    Effect.gen(function* () {
      const { admission } = yield* admissionWith;
      yield* admission.prepareUpdate("first");
      assert.isTrue(Option.isNone(yield* admission.claimGuard));
      assert.deepStrictEqual(refusal(yield* Effect.exit(admission.prepareUpdate("second"))), {
        status: 409,
        message: "Another update is being prepared.",
      });
      assert.isFalse(yield* admission.cancelLease("second"));
      assert.isTrue(Option.isNone(yield* admission.claimGuard));
      yield* admission.prepareUpdate("first");
      assert.isTrue(yield* admission.cancelLease("first"));
      const claimed = yield* admission.claimGuard;
      assert.isTrue(Option.isSome(claimed));
      yield* Option.getOrThrow(claimed);
      yield* admission.prepareUpdate("first");
      // Rust sets the lease's expiry a second into the past; here the clock moves past it.
      yield* TestClock.adjust("61 seconds");
      assert.isTrue(Option.isSome(yield* admission.claimGuard));
    }),
  );

  // The Rust test sends both requests through the whole router; the goal routes are T3's chat
  // in the fork, so they reach `guardNewWork` here with a handler that answers 404 as before.
  it.effect("prepared_update_rejects_goal_mutation_but_allows_goal_clear", () =>
    Effect.gen(function* () {
      const { admission } = yield* admissionWith;
      yield* admission.prepareUpdate("update");
      assert.isTrue(admission.workPaused());
      const missing = Effect.succeed(RpcCore.Http.status(404));
      const put = yield* guardNewWork(admission, "PUT", "/api/v1/conversations/missing/goal", missing);
      assert.strictEqual(put.status, 409);
      const clear = yield* guardNewWork(admission, "DELETE", "/api/v1/conversations/missing/goal", missing);
      assert.strictEqual(clear.status, 404);
    }),
  );

  it("work_report_is_local_owner_only_and_pauses_nothing", { timeout: 30_000 }, async () => {
    let admission: UpdateAdmission["Service"] | undefined;
    const capture = Layer.effectDiscard(
      Effect.gen(function* () {
        admission = yield* UpdateAdmission;
      }),
    );
    const module = Layer.mergeAll(layerRoutes, capture).pipe(
      Layer.provide(layerAdmission),
      Layer.provide(layerNoChatRuntime),
    );
    const host = await makeTestHost({ modules: [RpcCore.layer, module] });
    try {
      const remote = await host.request({ method: "GET", path: "/api/v1/host/update/work" });
      assert.isTrue(remote.status >= 400 && remote.status < 500, String(remote.status));
      const local = await host.owner("GET", "/api/v1/host/update/work");
      assert.strictEqual(local.status, 200);
      assert.deepStrictEqual(local.json, { running: 0, blocksUpdate: false });
      const held = admission ?? assert.fail("the module made no admission");
      assert.isFalse(held.workPaused());
      assert.isTrue(Option.isSome(await Effect.runPromise(held.claimGuard)));
    } finally {
      await host.close();
    }
  });

  it.effect("background_dispatch_waits_for_cancel_and_remote_clients_have_no_update_authority", () =>
    Effect.gen(function* () {
      const { admission } = yield* admissionWith;
      const request = "0b9a3a30-4e0c-4c6a-9d19-1f6f3f5c2a11";
      yield* admission.prepareUpdate(request);
      const dispatch = yield* Effect.forkChild(admission.withDispatchGuard(Effect.succeed("dispatched")));
      yield* TestClock.adjust("20 millis");
      assert.isUndefined(dispatch.pollUnsafe());
      assert.isTrue(yield* admission.cancelLease(request));
      yield* TestClock.adjust("60 seconds");
      assert.strictEqual(yield* Fiber.join(dispatch), "dispatched");
    }),
  );
});

describe("crates/wonderd/src/update_handoff.rs", () => {
  it.effect("update_refuses_work_that_started_after_the_owner_was_asked", () =>
    Effect.gen(function* () {
      const { admission, running, paused } = yield* admissionWith;
      // The owner saw an idle host; a reply started before the prepare.
      yield* Ref.set(running, 1);
      const refused = refusal(yield* Effect.exit(admission.prepareConsentedUpdate("asked-idle", 0n)));
      assert.strictEqual(refused.status, 409);
      assert.isTrue(refused.message.startsWith(WORK_STARTED));
      // Nothing was paused or fenced, and the reply keeps running.
      assert.isFalse(admission.workPaused());
      const claimed = yield* admission.claimGuard;
      assert.isTrue(Option.isSome(claimed));
      yield* Option.getOrThrow(claimed);
      assert.deepStrictEqual(yield* Ref.get(paused), []);
      // Consent that covers the running reply pauses it as before.
      yield* admission.prepareConsentedUpdate("asked-busy", 1n);
      assert.deepStrictEqual(yield* Ref.get(paused), ["asked-busy"]);
      assert.isTrue(Option.isNone(yield* admission.claimGuard));
      assert.isTrue(yield* admission.cancelLease("asked-busy"));
    }),
  );
});
