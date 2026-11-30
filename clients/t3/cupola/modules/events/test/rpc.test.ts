/**
 * `events.subscribe` / `events.unsubscribe` over Cupola RPC: crates/wonderd/src/rpc/tests.rs and the
 * `limits` tests of crates/wonderd/src/rpc/server.rs that the `events` group owns.
 */
import * as Sealed from "@cupola/module-sealed/channel";
import { Sync } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";

import type { TestHost } from "@cupola/module-rpc-core/testing";
import * as Events from "../src/index.ts";
import { at, committed, fixture, initialize, owner, publish, publishReady } from "./helpers.ts";

const withHost = async (body: (host: TestHost) => Promise<void>): Promise<void> => {
  const host = await fixture();
  try {
    await body(host);
  } finally {
    await host.close();
  }
};

/** codes::for_http_status(404) */
const NOT_FOUND = -32004;

describe("crates/wonderd/src/rpc/tests.rs event subscriptions", () => {
  it("events_replay_from_a_cursor_then_follow_and_a_stale_epoch_ends", async () => {
    for (const batch of [false, true]) {
      await withHost(async (host) => {
        const client = await owner(host);
        assert.strictEqual(at(await initialize(client, "test"), "capabilities", "eventBatches"), true);
        const first = await publish(host, { type: "host_status", data: { state: "ready" } });
        // From before the first event: it is replayed.
        const subscribed = await client.ok("events.subscribe", {
          after: { hostEpoch: host.state.hostEpoch, sequence: first.sequence - 1 },
          batch,
        });
        const id = String(at(subscribed, "subscriptionId"));
        let event = await client.notification();
        assert.strictEqual(event.method, batch ? "events.batch" : "event");
        assert.strictEqual(event.params["subscriptionId"], id);
        const sequence = () =>
          batch ? at(event.params, "events", 0, "sequence") : at(event.params, "event", "sequence");
        assert.strictEqual(sequence(), first.sequence);
        // Then live events follow.
        const second = await publish(host, { type: "host_status", data: { state: "degraded" } });
        event = await client.notification();
        assert.strictEqual(sequence(), second.sequence);
        assert.deepStrictEqual(await client.ok("events.unsubscribe", { subscriptionId: id }), {});
        assert.strictEqual(await client.code("events.unsubscribe", { subscriptionId: id }), NOT_FOUND);
        // A cursor from another host epoch cannot be replayed: read state again.
        await client.ok("events.subscribe", { after: { hostEpoch: "old-epoch", sequence: 1 } });
        const ended = await client.notification();
        assert.strictEqual(ended.method, "events.ended");
        assert.strictEqual(ended.params["reason"], "resync");
        client.close();
      });
    }
  }, 20_000);

  it("batched_replay_coalesces_a_committed_burst_without_losing_sequences", () =>
    withHost(async (host) => {
      const client = await owner(host);
      await initialize(client, "batch-test");
      const before = await committed(host);
      for (let index = 0; index < 100; index += 1) await publishReady(host);
      await client.ok("events.subscribe", { batch: true, after: { hostEpoch: host.state.hostEpoch, sequence: before } });
      const frame = await client.notification();
      assert.strictEqual(frame.method, "events.batch");
      const events = frame.params["events"] as ReadonlyArray<{ sequence: number }>;
      assert.strictEqual(events.length, 100);
      events.forEach((event, index) => assert.strictEqual(event.sequence, before + index + 1));
      client.close();
    }), 15_000);

  it("ended_subscriptions_free_their_places_for_a_fresh_one", () =>
    withHost(async (host) => {
      const client = await owner(host);
      await initialize(client, "test");
      // More resyncs than a connection may hold subscriptions at once.
      for (let index = 0; index < 12; index += 1) {
        await client.ok("events.subscribe", { after: { hostEpoch: "old-epoch", sequence: 1 } });
        assert.strictEqual((await client.notification()).method, "events.ended");
      }
      // The recovery subscription is accepted and follows new events.
      await client.ok("events.subscribe", {});
      const published = await publishReady(host);
      const event = await client.notification();
      assert.strictEqual(event.method, "event");
      assert.strictEqual(at(event.params, "event", "sequence"), published.sequence);
      client.close();
    }), 15_000);
});

describe("crates/wonderd/src/rpc/server.rs limits", () => {
  it("an_event_batch_counts_the_sealing_tag_against_the_phones_bound", () => {
    const fits = Sync.EVENT_FRAME_MAX_BYTES - Sealed.TAG_BYTES;
    assert.isTrue(Events.eventFrameFits("a".repeat(fits)));
    assert.isFalse(Events.eventFrameFits("a".repeat(fits + 1)));
    // Bytes, not UTF-16 units: one "é" is two bytes on the wire.
    assert.isFalse(Events.eventFrameFits("é".repeat(fits / 2 + 1)));
  });
});
