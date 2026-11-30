// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- SHA-256 for the test phone's CSRF hash; keepalive deadlines are measured on the wall clock, as the Rust tests do.
/**
 * crates/wonderd/src/sync.rs tests: `GET /api/v1/sync/checkpoint` and the `/api/v1/events` socket,
 * over the real loopback listener. Where Rust binds a chat to a Project to make a projection write
 * that sends no broadcast, these store a device row (the Cupola table the journal triggers watch).
 */
import * as NodeCrypto from "node:crypto";

import { sessionTokenHash } from "@cupola/api/protocol";
import { Sync } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import { TEST_ORIGIN, type TestHost } from "@cupola/module-rpc-core/testing";
import { publicJwk, signChallenge, type SigningKey } from "../../../api/test/helpers.ts";
import * as Events from "../src/index.ts";
import {
  committed,
  connect,
  fixture,
  openSocket,
  pause,
  projectionWrite,
  publish,
  publishReady,
  TEST_KEEPALIVE,
  type WireEvent,
} from "./helpers.ts";

const withHost = async (body: (host: TestHost) => Promise<void>, keepalive?: Events.Keepalive): Promise<void> => {
  const host = await fixture(keepalive);
  try {
    await body(host);
  } finally {
    await host.close();
  }
};

const deadline = TEST_KEEPALIVE.probeAfterMs + TEST_KEEPALIVE.responseTimeoutMs;

const same = (received: WireEvent, published: { readonly eventId: string; readonly sequence: number }): void => {
  assert.strictEqual(received.eventId, published.eventId);
  assert.strictEqual(received.sequence, published.sequence);
};

describe("crates/wonderd/src/sync.rs checkpoint", () => {
  it("checkpoint_requires_auth_and_reads_committed_head", () =>
    withHost(async (host) => {
      const unauthenticated = await host.request({ method: "GET", path: "/api/v1/sync/checkpoint" });
      assert.strictEqual(unauthenticated.status, 403);
      await projectionWrite(host, "d19b0f7e-97bb-45d7-8206-324a62386dd9");
      const response = await host.owner("GET", "/api/v1/sync/checkpoint");
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(Object.keys(response.json as object).sort(), [
        "hostEpoch",
        "hostInstallationId",
        "lastSequence",
      ]);
      assert.strictEqual(response.json && (response.json as { hostEpoch: string }).hostEpoch, host.state.hostEpoch);
      assert.strictEqual((response.json as { lastSequence: number }).lastSequence, await committed(host));
      assert.strictEqual(
        (response.json as { hostInstallationId: string }).hostInstallationId,
        host.state.hostInstallationId,
      );
    }), 10_000);
});

describe("crates/wonderd/src/sync.rs the event socket", () => {
  // The event socket owns subscription lifetime; the WebSocket library owns the Pong reply. A
  // control frame must not prevent the next committed event arriving.
  it("event_socket_answers_ping_and_keeps_streaming", () =>
    withHost(async (host) => {
      const client = await connect(host, host.state.hostEpoch, 0);
      const first = await publishReady(host);
      same(await client.receive(), first);
      const payload = Buffer.from("control-probe");
      client.socket.ping(payload);
      for (;;) {
        const reply = await client.next(2_000);
        if (reply._tag === "Ping") continue;
        assert.strictEqual(reply._tag, "Pong", "Ping must receive a Pong");
        if (reply._tag === "Pong") assert.isTrue(reply.data.equals(payload));
        break;
      }
      // An unsolicited Pong is valid too, and must not end the subscription.
      client.socket.pong(Buffer.alloc(0));
      const second = await publishReady(host);
      same(await client.receive(), second);
      client.close();
    }), 15_000);

  it("event_socket_times_out_a_client_that_does_not_answer_its_probe", () =>
    withHost(async (host) => {
      // This client never answers a Ping: it stays connected but never responds.
      const client = await connect(host, host.state.hostEpoch, 0, { autoPong: false });
      const first = await publishReady(host);
      same(await client.receive(), first);
      const probe = await client.next();
      assert.strictEqual(probe._tag, "Ping");
      const probed = Date.now();
      assert.isFalse(
        await client.closes(TEST_KEEPALIVE.responseTimeoutMs / 2),
        "the client did not get its response grace period",
      );
      assert.isTrue(
        await client.closes(TEST_KEEPALIVE.responseTimeoutMs),
        "a half-open socket exceeded the keepalive deadline",
      );
      assert.isBelow(Date.now() - probed, (TEST_KEEPALIVE.responseTimeoutMs * 3) / 2);
      assert.strictEqual(await committed(host), first.sequence);
    }, TEST_KEEPALIVE), 20_000);

  it("event_socket_pongs_keep_an_idle_subscription_alive", () =>
    withHost(async (host) => {
      const client = await connect(host, host.state.hostEpoch, 0);
      const first = await publishReady(host);
      same(await client.receive(), first);
      const started = Date.now();
      let probes = 0;
      // Outlast a whole deadline with Pongs (sent by the library) as the only inbound activity.
      while (Date.now() - started <= deadline) {
        const message = await client.next();
        assert.strictEqual(message._tag, "Ping");
        probes += 1;
      }
      assert.isAbove(probes, 0);
      assert.strictEqual(await committed(host), first.sequence);
      const next = await publishReady(host);
      same(await client.receive(), next);
      client.close();
    }, TEST_KEEPALIVE), 20_000);

  it("event_socket_valid_acknowledgements_keep_the_subscription_alive", () =>
    withHost(async (host) => {
      // No automatic Pongs can mask a failure to count valid acknowledgements as inbound activity.
      const client = await connect(host, host.state.hostEpoch, 0, { autoPong: false });
      const first = await publishReady(host);
      same(await client.receive(), first);
      const ack = JSON.stringify({ type: "ack", hostEpoch: host.state.hostEpoch, sequence: first.sequence });
      const started = Date.now();
      while (Date.now() - started <= (deadline * 3) / 2) {
        await pause(TEST_KEEPALIVE.probeAfterMs);
        assert.isTrue(await client.send(ack), "the socket closed while acknowledgements kept arriving");
      }
      assert.strictEqual(await committed(host), first.sequence);
      const next = await publishReady(host);
      same(await client.receive(), next);
      client.close();
    }, TEST_KEEPALIVE), 20_000);

  it("event_socket_invalid_acks_and_outbound_events_do_not_extend_the_deadline", () =>
    withHost(async (host) => {
      const client = await connect(host, host.state.hostEpoch, 0, { autoPong: false });
      const epoch = host.state.hostEpoch;
      const first = await publishReady(host);
      same(await client.receive(), first);
      const second = await publishReady(host);
      same(await client.receive(), second);
      const started = Date.now();
      assert.isTrue(await client.send(JSON.stringify({ type: "ack", hostEpoch: epoch, sequence: second.sequence })));
      const invalid = [
        "not json",
        JSON.stringify({ type: "other", hostEpoch: epoch, sequence: second.sequence }),
        JSON.stringify({ type: "ack", hostEpoch: "other", sequence: second.sequence }),
        JSON.stringify({ type: "ack", hostEpoch: epoch, sequence: first.sequence }),
        `{"type":"ack","hostEpoch":${JSON.stringify(epoch)},"sequence":18446744073709551615}`,
      ];
      let published = 0;
      let unread = 0;
      let closed = false;
      for (let index = 0; Date.now() - started < deadline * 3; index += 1) {
        if (!(await client.send(invalid[index % invalid.length] ?? ""))) {
          closed = true;
          break;
        }
        await publishReady(host);
        published += 1;
        await pause(TEST_KEEPALIVE.probeAfterMs / 2);
        let message;
        try {
          message = await client.next(TEST_KEEPALIVE.probeAfterMs);
        } catch {
          continue;
        }
        if (message._tag === "Closed") {
          closed = true;
          break;
        }
        unread += 1;
      }
      assert.isTrue(closed, "invalid acknowledgements or outbound events extended the deadline");
      assert.isAbove(unread, 0);
      assert.isAtLeast(Date.now() - started, deadline);
      assert.strictEqual(await committed(host), second.sequence + published);
    }, TEST_KEEPALIVE), 30_000);

  // A paired phone's socket lasts only as long as its session: HTTP stops accepting an expired
  // session, and so does an already open stream.
  it("event_socket_closes_when_its_session_expires", () =>
    withHost(async (host) => {
      const key: SigningKey = { scalar: new Uint8Array(32).fill(13) };
      const now = BigInt(await host.run(Clock.currentTimeMillis));
      const challenge = await host.run(
        host.pairing.use((state) => {
          state.protocol.restoreDevice("phone", publicJwk(key.scalar), false, Option.none());
          state.protocol.restoreSession(
            sessionTokenHash("session-token"),
            "phone",
            new Uint8Array(NodeCrypto.createHash("sha256").update("csrf-token").digest()),
            now + 1_500n,
          );
          return state.protocol.issueFreshChallenge("phone", TEST_ORIGIN, host.state.hostInstallationId, now);
        }),
      );
      if (Result.isFailure(challenge)) return assert.fail("no challenge");
      const issued = challenge.success;
      const signature = signChallenge(key, {
        challengeId: issued.challengeId,
        deviceId: "phone",
        nonce: issued.nonce,
        origin: issued.origin,
        hostInstallationId: issued.hostInstallationId,
        offerId: issued.offerId,
        issuedAtMs: issued.issuedAtMs,
        expiresAtMs: issued.expiresAtMs,
      });
      const { port } = await host.listen();
      const socket = await openSocket(`ws://127.0.0.1:${port}/api/v1/events`, {
        cookie: "__Host-wonder_session=session-token",
        origin: TEST_ORIGIN,
      });
      assert.isTrue(
        await socket.send(
          JSON.stringify({
            deviceId: "phone",
            hostEpoch: host.state.hostEpoch,
            lastSequence: 0,
            csrfToken: "csrf-token",
            challengeId: issued.challengeId,
            signature,
          }),
        ),
      );
      // The stream is authorized: a committed event arrives.
      await projectionWrite(host, "d19b0f7e-97bb-45d7-8206-324a62386dd9");
      assert.strictEqual((await socket.receive()).sequence, 1);
      assert.isTrue(await socket.closes(4_000), "the socket outlived its session");
    }), 15_000);

  it("websocket_reads_durable_order_despite_missing_and_reversed_wakeups", () =>
    withHost(async (host) => {
      const client = await connect(host, host.state.hostEpoch, 0);
      // Projection writes don't send broadcasts. The durable journal still streams them.
      await projectionWrite(host, "d19b0f7e-97bb-45d7-8206-324a62386dd9");
      const first = await client.receive();
      assert.strictEqual(first.sequence, 1);
      assert.strictEqual(first.event.type, "activity");
      assert.strictEqual(first.event.data["category"], "projection_changed");
      const second = await publishReady(host);
      assert.strictEqual((await client.receive()).sequence, second.sequence);
      await host.run(
        Effect.gen(function* () {
          const bus = yield* Events.eventBus;
          yield* bus.wake;
          yield* bus.wake;
        }),
      );
      const third = await publishReady(host);
      assert.strictEqual((await client.receive()).sequence, third.sequence);
      // Reconnect after 1 replays 2,3 exactly once, irrespective of wakeups.
      const reconnected = await connect(host, host.state.hostEpoch, 1);
      assert.strictEqual((await reconnected.receive()).sequence, second.sequence);
      assert.strictEqual((await reconnected.receive()).sequence, third.sequence);
      await host.run(PubSub.publish(host.state.revocations, "test-device"));
      assert.isTrue(await reconnected.closes(2_000));
      client.close();
    }), 15_000);

  // A reconnect after more than one replay batch (256 rows) must drain the whole backlog without
  // waiting for a new commit to wake the stream.
  it("backlog_over_one_replay_batch_drains_on_an_idle_host", async () => {
    for (const batch of [false, true]) {
      await withHost(async (host) => {
        const head = await committed(host);
        // Another subscriber keeps the shared watcher alive, as on a real host.
        const other = await connect(host, host.state.hostEpoch, head);
        for (let index = 0; index < 300; index += 1) await publishReady(host);
        // Let the watcher see the final cursor, so no further commit wakes the new socket: only
        // its own replay may drain the backlog.
        await pause(300);
        const last = await committed(host);
        const client = await connect(host, host.state.hostEpoch, head, { batch });
        let received = head;
        while (received < last) {
          const text = await client.text().catch(() => assert.fail(`batch=${batch}: stalled at ${received} of ${last}`));
          const events = batch ? (JSON.parse(text) as ReadonlyArray<WireEvent>) : [JSON.parse(text) as WireEvent];
          for (const event of events) {
            assert.strictEqual(event.sequence, received + 1);
            received = event.sequence;
          }
        }
        client.close();
        other.close();
      });
    }
  }, 30_000);

  it("oversized_replay_resyncs_before_exceeding_the_phone_receive_limit", () =>
    withHost(async (host) => {
      const head = await committed(host);
      for (let index = 0; index < 2; index += 1) {
        await publish(host, { type: "assistant_delta", data: { text: "x".repeat(600 * 1024) } });
      }
      const client = await connect(host, host.state.hostEpoch, head, { batch: true });
      const text = await client.text(2_000);
      assert.isAtMost(Buffer.byteLength(text), 1_048_576, `replay frame was ${Buffer.byteLength(text)} bytes`);
      assert.strictEqual((JSON.parse(text) as WireEvent).event.type, "resync_required");
      client.close();
      // The client installs the checkpoint and reconnects after it. New work must arrive normally
      // instead of repeating the oversized backlog.
      const latest = await committed(host);
      const recovered = await connect(host, host.state.hostEpoch, latest, { batch: true });
      const next = await publish(host, { type: "assistant_delta", data: { text: "new reply" } });
      const frame = await recovered.frame(2_000);
      assert.deepStrictEqual(
        frame.map((event) => [event.eventId, event.sequence]),
        [[next.eventId, next.sequence]],
      );
      recovered.close();
    }), 15_000);

  it("replay_budget_includes_array_framing", () =>
    withHost(async (host) => {
      const head = await committed(host);
      const empty = Events.eventEnvelope(host.state.hostEpoch, "now", { type: "assistant_delta", data: { text: "" } });
      const overhead = Buffer.byteLength(await host.run(Events.encodeEvent({ ...empty, sequence: head + 1 })));
      const full = Events.eventEnvelope(host.state.hostEpoch, "now", {
        type: "assistant_delta",
        data: { text: "x".repeat(Sync.EVENT_FRAME_MAX_BYTES - overhead) },
      });
      await host.run(
        Effect.gen(function* () {
          const bus = yield* Events.eventBus;
          const stored = yield* Effect.orDie(bus.store.commitEvent(full));
          assert.strictEqual(Buffer.byteLength(yield* Events.encodeEvent(stored)), Sync.EVENT_FRAME_MAX_BYTES);
          const replay = yield* Effect.orDie(bus.store.replayBatch(host.state.hostEpoch, head));
          assert.strictEqual(replay._tag, "Events");
        }),
      );
      const client = await connect(host, host.state.hostEpoch, head, { batch: true });
      assert.strictEqual((await client.receive()).event.type, "resync_required");
      client.close();
    }), 15_000);

  it("batching_client_gets_the_first_event_at_once_then_coalesced_frames", () =>
    withHost(async (host) => {
      const head = await committed(host);
      const client = await connect(host, host.state.hostEpoch, head, { batch: true });
      const started = Date.now();
      const first = await publishReady(host);
      assert.deepStrictEqual(
        (await client.frame()).map((event) => event.sequence),
        [first.sequence],
      );
      // A burst right after a frame waits for the frame interval and then arrives whole, in order,
      // with no gap or repeat. Retry until one burst commits within one frame interval.
      const all: Array<number> = [];
      let coalesced: number | undefined;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const committing = Date.now();
        const burst = await Promise.all(Array.from({ length: 5 }, () => publishReady(host)));
        const fast = Date.now() - committing < Events.FRAME_INTERVAL_MS;
        const sorted = burst.map((event) => event.sequence).sort((a, b) => a - b);
        const received: Array<number> = [];
        let frames = 0;
        while (received.length < sorted.length) {
          received.push(...(await client.frame()).map((event) => event.sequence));
          frames += 1;
        }
        assert.deepStrictEqual(received, sorted);
        all.push(...sorted);
        if (fast) {
          coalesced = frames;
          break;
        }
      }
      if (coalesced !== undefined) assert.isBelow(coalesced, 5, "the burst was not coalesced");
      assert.isAtLeast(Date.now() - started, Events.FRAME_INTERVAL_MS);
      // Reconnecting after the first event replays the rest exactly once.
      const replayed = await connect(host, host.state.hostEpoch, first.sequence, { batch: true });
      const replay: Array<number> = [];
      while (replay.length < all.length) replay.push(...(await replayed.frame()).map((event) => event.sequence));
      assert.deepStrictEqual(replay, all);
      client.close();
      replayed.close();
    }), 20_000);

  it("websocket_resyncs_future_empty_epoch_and_interior_gaps_without_partial_replay", () =>
    withHost(async (host) => {
      for (const [epoch, cursor] of [
        ["old", "0"],
        [host.state.hostEpoch, "18446744073709551615"],
      ] as const) {
        const client = await connect(host, epoch, cursor);
        const event = await client.receive();
        assert.strictEqual(event.event.type, "resync_required");
        assert.strictEqual(event.sequence, 0);
        assert.strictEqual(event.hostEpoch, host.state.hostEpoch);
        client.close();
      }
      for (let index = 0; index < 3; index += 1) await publishReady(host);
      await host.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* Effect.orDie(sql`DELETE FROM cupola_sync_journal WHERE sequence = 2`);
        }),
      );
      const client = await connect(host, host.state.hostEpoch, 0);
      const event = await client.receive();
      assert.strictEqual(event.event.type, "resync_required");
      assert.strictEqual(event.event.data["reason"], "replay_window_expired");
      assert.strictEqual(event.sequence, 3);
      client.close();
    }), 15_000);
});
