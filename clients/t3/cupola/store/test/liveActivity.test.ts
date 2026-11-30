/**
 * crates/wonder-store/src/live_activity.rs `mod tests`. Each test carries its Rust name.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { DeviceStore } from "../src/Devices.ts";
import { LiveActivityStore } from "../src/LiveActivity.ts";
import { PushStore } from "../src/Push.ts";
import { layerMemory } from "../src/testing.ts";
import { count } from "./helpers.ts";

describe("live activity (crates/wonder-store/src/live_activity.rs)", () => {
  it.effect("reports_go_to_active_registrations_only", () =>
    Effect.gen(function* () {
      const devices = yield* DeviceStore;
      const push = yield* PushStore;
      const store = yield* LiveActivityStore;
      for (const id of ["phone-a", "phone-b"]) {
        yield* devices.upsertOwnerDevice(id, id, "{}", "now");
      }
      yield* push.registerPush("phone-a", "reg-a", "https://push.test", "secret-a");
      yield* push.registerPush("phone-b", "reg-b", "https://push.test", "secret-b");
      assert.deepStrictEqual(
        (yield* store.liveActivityRegistrations).map((target) => target.registrationId),
        ["reg-a", "reg-b"],
      );
      // Turning notifications off, or revoking the device, ends reports to it.
      yield* push.revokePush("phone-a");
      yield* devices.revokeOwnerDevice("phone-b", "now");
      assert.deepStrictEqual(yield* store.liveActivityRegistrations, []);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: a thread's route is reused while recent and is resolved by `push_route`.
  it.effect("a thread's route is stable until it is nearly pruned", () =>
    Effect.gen(function* () {
      const devices = yield* DeviceStore;
      const push = yield* PushStore;
      const store = yield* LiveActivityStore;
      const sql = yield* SqlClient.SqlClient;
      yield* devices.upsertOwnerDevice("phone-a", "phone-a", "{}", "now");
      const route = yield* store.liveActivityThreadRoute("phone-a", "parent");
      assert.strictEqual(yield* store.liveActivityThreadRoute("phone-a", "parent"), route);
      assert.notStrictEqual(yield* store.liveActivityThreadRoute("phone-a", "other"), route);
      assert.deepStrictEqual(yield* push.pushRoute("phone-a", route), Option.some("parent"));
      assert.notStrictEqual(yield* store.liveActivityRoute("phone-a", "parent"), route);
      assert.strictEqual(yield* count("cupola_push_routes"), 3);
      // Older than six days: a new route, before the week-old one is pruned.
      yield* sql`UPDATE cupola_push_routes SET created_at=unixepoch()-518400 WHERE conversation_id='parent'`;
      assert.notStrictEqual(yield* store.liveActivityThreadRoute("phone-a", "parent"), route);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: the outcome is the newest `message_state` event's state.
  it.effect("the newest outcome comes from the last message_state event", () =>
    Effect.gen(function* () {
      const store = yield* LiveActivityStore;
      const sql = yield* SqlClient.SqlClient;
      assert.isTrue(Option.isNone(yield* store.newestOwnedOutcome));
      assert.isTrue(Option.isNone(yield* store.latestOwnedOutcome("parent")));
      const append = (sequence: number, conversation: string | null, event: unknown) =>
        sql`INSERT INTO cupola_events (event_id, host_epoch, sequence, occurred_at, payload_json) VALUES (${`event-${sequence}`}, 'epoch', ${sequence}, 'now', ${JSON.stringify({ conversationId: conversation, event })})`;
      const state = (value: string) => ({ type: "message_state", data: { state: value } });
      yield* append(1, "parent", state("completed"));
      yield* append(2, "other", state("failed"));
      yield* append(3, "parent", { type: "assistant_delta", data: { text: "later" } });
      assert.deepStrictEqual(yield* store.newestOwnedOutcome, Option.some(["other", "failed"]));
      assert.deepStrictEqual(yield* store.latestOwnedOutcome("parent"), Option.some("completed"));
      assert.isTrue(Option.isNone(yield* store.latestOwnedOutcome("missing")));
      yield* append(4, null, state("uncertain"));
      assert.deepStrictEqual(yield* store.newestOwnedOutcome, Option.some(["", "uncertain"]));
    }).pipe(Effect.provide(layerMemory)),
  );
});
