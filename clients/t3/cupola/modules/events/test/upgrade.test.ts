/**
 * The upgrade's progress event (src/upgrade.ts): the exact bytes the phone and the extension read,
 * and how often it is sent. The server's end-to-end run is cupola/server/test/upgrade-start.e2e.ts.
 */
import { Sync } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as Events from "../src/index.ts";

describe("host_upgrade progress", () => {
  it.effect("is an activity event with done and total as JSON detail, in a committed envelope", () =>
    Effect.gen(function* () {
      const envelope = Events.eventEnvelope(
        "epoch",
        "2026-11-17T00:00:00Z",
        Events.upgradeEvent({ state: "moving", done: 3, total: 12 }),
      );
      const text = yield* Events.encodeEvent({ ...envelope, eventId: "e", sequence: 7 });
      assert.strictEqual(
        text,
        '{"eventId":"e","hostEpoch":"epoch","sequence":7,"occurredAt":"2026-11-17T00:00:00Z","requestId":null,"deviceId":null,"conversationId":null,"messageId":null,"threadId":null,"turnId":null,"itemId":null,"approvalId":null,"event":{"type":"activity","data":{"category":"host_upgrade","state":"moving","detail":"{\\"done\\":3,\\"total\\":12}"}}}',
      );
      const decoded = yield* Sync.decodeHostEventEnvelope("test", text);
      assert.deepStrictEqual(Events.readUpgradeEvent(decoded.event), { state: "moving", done: 3, total: 12 });
      const failed = Events.upgradeEvent({ state: "failed", done: 2, total: 5, message: "Moving the chats failed: x" });
      assert.deepStrictEqual(Events.readUpgradeEvent(failed), {
        state: "failed",
        done: 2,
        total: 5,
        message: "Moving the chats failed: x",
      });
      // Other events, another category, and counts that do not add up are not upgrade progress.
      const activity = (category: string, detail: string): Sync.WonderEvent => ({
        type: "activity",
        data: { category, state: "moving", detail: Option.some(detail) },
      });
      assert.isUndefined(Events.readUpgradeEvent({ type: "host_status", data: { state: "ready" } }));
      assert.isUndefined(Events.readUpgradeEvent(activity("native_status", '{"done":1,"total":2}')));
      assert.isUndefined(Events.readUpgradeEvent(activity("host_upgrade", '{"done":4,"total":3}')));
      assert.isUndefined(Events.readUpgradeEvent(activity("host_upgrade", "not json")));
    }),
  );

  it.effect("moving events are coalesced: the first, at most one a second, the last, never a repeat", () =>
    Effect.gen(function* () {
      const sent: Array<Events.UpgradeProgress> = [];
      const bus = {
        publish: (event: Sync.WonderEvent) =>
          Effect.sync(() => {
            const progress = Events.readUpgradeEvent(event);
            if (progress !== undefined) sent.push(progress);
            return Events.eventEnvelope("epoch", "now", event);
          }),
      } as unknown as Events.EventBus;
      const publisher = Events.makeUpgradePublisher(bus);
      yield* publisher.moving(0, 4);
      yield* publisher.moving(1, 4); // within the second: held
      yield* TestClock.adjust("1 second");
      yield* publisher.moving(2, 4);
      yield* publisher.moving(4, 4); // the last: always
      yield* publisher.moving(4, 4); // a repeat: never
      yield* TestClock.adjust("5 seconds");
      yield* publisher.moving(4, 4);
      yield* publisher.finished(4, 4);
      assert.deepStrictEqual(
        sent.map((progress) => `${progress.state} ${progress.done}/${progress.total}`),
        ["moving 0/4", "moving 2/4", "moving 4/4", "finished 4/4"],
      );
      yield* publisher.failed("stopped");
      assert.deepStrictEqual(sent.at(-1), { state: "failed", done: 4, total: 4, message: "stopped" });
    }),
  );
});
