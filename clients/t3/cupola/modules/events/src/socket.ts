/**
 * `GET /api/v1/events` and `GET /api/v1/sync/checkpoint`: crates/wonderd/src/sync.rs
 * (`checkpoint`, `stream_events`, `send_committed_events`, `send_resync`) and
 * crates/wonderd/src/lib.rs `events_socket`.
 */
import { Pairing, nowMs } from "@cupola/module-rpc-core/pairingState";
import * as Http from "@cupola/module-rpc-core/http";
import type { RouteContext } from "@cupola/module-rpc-core/router";
import * as Decode from "@cupola/module-rpc-core/decode";
import * as Serde from "@cupola/module-rpc-core/serde";
import { HostConfig, HostState } from "@cupola/module-rpc-core/state";
import { Sync } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  encodeEvent,
  type EventBus,
  eventBus,
  eventEnvelope,
  FRAME_INTERVAL_MS,
} from "./bus.ts";

/** crates/wonderd/src/sync.rs Keepalive: when an idle socket is probed, and how long the answer may take. */
export interface Keepalive {
  readonly probeAfterMs: number;
  readonly responseTimeoutMs: number;
}

/** crates/wonderd/src/sync.rs EVENT_KEEPALIVE */
export const EVENT_KEEPALIVE: Keepalive = { probeAfterMs: 15_000, responseTimeoutMs: 15_000 };

/** crates/wonderd/src/lib.rs MAX_EVENT_CLIENT_MESSAGE_BYTES: clients send only a subscription and acknowledgements. */
export const MAX_EVENT_CLIENT_MESSAGE_BYTES = 64 * 1024;

const SESSION_COOKIE = "__Host-wonder_session";
const optionalString = Decode.option(Schema.String);

/** crates/wonderd/src/sync.rs EventSubscription (unknown fields are ignored). */
const EventSubscription = Schema.Struct({
  deviceId: Schema.String,
  hostEpoch: Schema.String,
  lastSequence: Decode.U64,
  batch: Decode.withDefault(Schema.Boolean, () => false),
  csrfToken: optionalString,
  challengeId: optionalString,
  signature: optionalString,
});

/** crates/wonderd/src/sync.rs EventAcknowledgement */
const EventAcknowledgement = Schema.Struct({
  type: Schema.String,
  hostEpoch: Schema.String,
  sequence: Decode.U64,
});

/**
 * A cursor as the store reads it. Cursors are `u64` on the wire; one above the largest safe
 * integer is past any head the store can hold, which the conversion keeps.
 */
export const storeCursor = (cursor: bigint): number => Number(cursor);

/** crates/wonderd/src/sync.rs checkpoint: read before fetching independent projections. */
export const checkpoint = Effect.fn("events.checkpoint")(function* () {
  const state = yield* HostState;
  const bus = yield* eventBus;
  return yield* Effect.match(bus.committedSequence, {
    onSuccess: (lastSequence) =>
      Http.jsonValue(200, {
        hostEpoch: state.hostEpoch,
        lastSequence,
        hostInstallationId: state.hostInstallationId,
      }),
    onFailure: () => Http.text(503, "Chats could not be refreshed. Try again."),
  });
});

/** crates/wonderd/src/sync.rs send_resync: the reader must read state again. */
const sendResync = (socket: Http.HostSocket, bus: EventBus, reason: Sync.ResyncReason): Effect.Effect<void> =>
  Effect.gen(function* () {
    const sequence = yield* Effect.result(bus.committedSequence);
    if (Result.isFailure(sequence)) return;
    const envelope = eventEnvelope(bus.hostEpoch, yield* bus.occurredAt, {
      type: "resync_required",
      data: { reason },
    });
    yield* socket.send(yield* encodeEvent({ ...envelope, sequence: sequence.success }));
  });

/**
 * crates/wonderd/src/sync.rs send_committed_events: the committed events after `cursor.lastSent`,
 * one frame per event or one JSON array for a batching client. `true` if anything was sent, `false`
 * if nothing was new, `undefined` once the stream must end.
 */
const sendCommittedEvents = (
  socket: Http.HostSocket,
  bus: EventBus,
  cursor: { lastSent: bigint },
  batch: boolean,
): Effect.Effect<boolean | undefined> =>
  Effect.gen(function* () {
    const replay = yield* Effect.result(bus.store.replayBatch(bus.hostEpoch, storeCursor(cursor.lastSent)));
    if (Result.isFailure(replay)) {
      yield* sendResync(socket, bus, "replay_window_expired");
      return undefined;
    }
    if (replay.success._tag === "Resync") {
      yield* sendResync(socket, bus, replay.success.reason);
      return undefined;
    }
    const events = replay.success.events;
    if (events.length === 0) return false;
    const texts: Array<string> = [];
    for (const event of events) texts.push(yield* encodeEvent(event));
    if (batch) {
      const payload = `[${texts.join(",")}]`;
      // Array framing counts against the wire budget too.
      if (Buffer.byteLength(payload, "utf8") > Sync.EVENT_FRAME_MAX_BYTES) {
        yield* sendResync(socket, bus, "replay_window_expired");
        return undefined;
      }
      if (!(yield* socket.send(payload))) return undefined;
      cursor.lastSent = BigInt(events[events.length - 1]?.sequence ?? 0);
      return true;
    }
    for (const [index, text] of texts.entries()) {
      if (Buffer.byteLength(text, "utf8") > Sync.EVENT_FRAME_MAX_BYTES) {
        yield* sendResync(socket, bus, "replay_window_expired");
        return undefined;
      }
      if (!(yield* socket.send(text))) return undefined;
      cursor.lastSent = BigInt(events[index]?.sequence ?? 0);
    }
    return true;
  });

type Wake =
  | { readonly _tag: "Probe" }
  | { readonly _tag: "Expiry" }
  | { readonly _tag: "Flush" }
  | { readonly _tag: "Frame"; readonly message: Http.SocketMessage }
  | { readonly _tag: "Changed" }
  | { readonly _tag: "Revoked"; readonly deviceId: string };

/**
 * crates/wonderd/src/sync.rs stream_events_with_keepalive: one event socket, from its subscription
 * to its close. A paired phone proves its session, CSRF token and a fresh challenge signature in the
 * subscription; the owner presented the loopback capability on the upgrade.
 */
export const streamEvents = (
  socket: Http.HostSocket,
  sessionToken: string | undefined,
  localCapability: boolean,
  keepalive: Keepalive,
): Effect.Effect<void, never, HostState | Pairing | Sync.SyncStore> =>
  Effect.scoped(
    Effect.gen(function* () {
      const state = yield* HostState;
      const pairing = yield* Pairing;
      const bus = yield* eventBus;
      // Subscribe before authentication and replay, so a revocation cannot race the set-up window.
      const revocations = yield* PubSub.subscribe(state.revocations);
      const first = yield* socket.recv;
      if (first._tag !== "Text") return;
      const parsed = Decode.fromStr(EventSubscription, first.text);
      if (Result.isFailure(parsed)) return;
      const subscription = parsed.success;
      // A paired phone's stream ends when its session expires, as HTTP does.
      let sessionDeadline: { readonly token: string; readonly at: number } | undefined;
      const deadlineAfter = (remaining: bigint) =>
        Effect.map(Clock.currentTimeMillis, (now) => now + Number(remaining));
      if (!localCapability) {
        if (sessionToken === undefined) return;
        const csrfToken = subscription.csrfToken;
        if (csrfToken === undefined) return;
        const now = yield* nowMs;
        const verified = yield* pairing.use((held) => {
          const device = held.protocol.verifySession(sessionToken, Option.some(csrfToken), now);
          return Result.isFailure(device)
            ? undefined
            : { deviceId: device.success, expires: held.protocol.sessionExpiresAtMs(sessionToken) };
        });
        if (verified === undefined) return;
        if (Option.isSome(verified.expires)) {
          const expires = verified.expires.value;
          sessionDeadline = { token: sessionToken, at: yield* deadlineAfter(expires > now ? expires - now : 0n) };
        }
        if (verified.deviceId !== subscription.deviceId) return;
        const { challengeId, signature } = subscription;
        if (challengeId === undefined || signature === undefined) return;
        const at = yield* nowMs;
        const fresh = yield* pairing.use((held) =>
          held.protocol.verifyFreshChallenge(challengeId, verified.deviceId, signature, at),
        );
        if (Result.isFailure(fresh)) return;
      }
      const wakeups = bus.wakeups.receiver(false);
      if (subscription.hostEpoch !== state.hostEpoch) {
        yield* sendResync(socket, bus, "epoch_changed");
        return;
      }
      const cursor = { lastSent: subscription.lastSequence };
      let lastAcknowledged = subscription.lastSequence;
      const journal = yield* bus.journal.subscribe;
      // A batching client gets each wakeup's events as one JSON array. The first events after a
      // quiet period go out at once; later ones wait until FRAME_INTERVAL has passed since the
      // previous frame, so a streamed reply reaches the phone in a few frames a second.
      const batch = subscription.batch;
      let lastFrame: number | undefined;
      let flushAt: number | undefined;
      let lastReceived = yield* Clock.currentTimeMillis;
      let probePending = true;

      const sleepUntil = (at: number) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Duration.millis(Math.max(0, at - now))));
      const sent = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        lastFrame = now;
        flushAt = batch ? now + FRAME_INTERVAL_MS : now;
      });
      /** `Some(true)` → a frame went out; `None` → the stream ends. */
      const deliver = Effect.gen(function* () {
        const result = yield* sendCommittedEvents(socket, bus, cursor, batch);
        if (result === undefined) return false;
        if (result) yield* sent;
        return true;
      });
      const ready = Effect.map(
        Clock.currentTimeMillis,
        (now) => !batch || lastFrame === undefined || now - lastFrame >= FRAME_INTERVAL_MS,
      );
      const changed = Effect.gen(function* () {
        // Broadcast order and lag do not decide delivery order: the journal does.
        if (!(yield* ready)) {
          flushAt ??= lastFrame === undefined ? yield* Clock.currentTimeMillis : lastFrame + FRAME_INTERVAL_MS;
          return true;
        }
        return yield* deliver;
      });

      const step = Effect.gen(function* () {
        const wake: Wake = yield* Effect.raceAll<Effect.Effect<Wake>>([
          probePending
            ? Effect.as(sleepUntil(lastReceived + keepalive.probeAfterMs), { _tag: "Probe" } as const)
            : Effect.never,
          sessionDeadline === undefined
            ? Effect.never
            : Effect.as(sleepUntil(sessionDeadline.at), { _tag: "Expiry" } as const),
          flushAt === undefined ? Effect.never : Effect.as(sleepUntil(flushAt), { _tag: "Flush" } as const),
          Effect.map(socket.recv, (message): Wake => ({ _tag: "Frame", message })),
          Effect.as(journal.changed, { _tag: "Changed" } as const),
          Effect.as(wakeups.changed, { _tag: "Changed" } as const),
          Effect.map(PubSub.take(revocations), (deviceId): Wake => ({ _tag: "Revoked", deviceId })),
        ]);
        switch (wake._tag) {
          case "Probe":
            probePending = false;
            // Liveness needs no user data and no durable change.
            return yield* socket.ping;
          case "Expiry": {
            // Recheck against the pairing state rather than trusting the timer alone.
            const token = sessionDeadline?.token;
            sessionDeadline = undefined;
            if (token === undefined) return true;
            const now = yield* nowMs;
            const expires = yield* pairing.use((held) =>
              Result.isFailure(held.protocol.verifySession(token, Option.none(), now))
                ? undefined
                : { at: held.protocol.sessionExpiresAtMs(token) },
            );
            if (expires === undefined) return false;
            if (Option.isSome(expires.at)) {
              const remaining = expires.at.value > now ? expires.at.value - now : 0n;
              sessionDeadline = { token, at: yield* deadlineAfter(remaining > 1n ? remaining : 1n) };
            }
            return true;
          }
          case "Flush":
            flushAt = undefined;
            return yield* deliver;
          case "Frame": {
            const message = wake.message;
            if (message._tag === "Text") {
              const ack = Decode.fromStr(EventAcknowledgement, message.text);
              if (
                Result.isSuccess(ack) &&
                ack.success.type === "ack" &&
                ack.success.hostEpoch === state.hostEpoch &&
                ack.success.sequence >= lastAcknowledged &&
                ack.success.sequence <= cursor.lastSent
              ) {
                lastAcknowledged = ack.success.sequence;
                lastReceived = yield* Clock.currentTimeMillis;
                probePending = true;
              }
              return true;
            }
            if (message._tag === "Control") {
              // The socket answers a Ping itself; either way the peer is alive.
              lastReceived = yield* Clock.currentTimeMillis;
              probePending = true;
              return true;
            }
            return false;
          }
          case "Changed":
            return yield* changed;
          case "Revoked":
            return wake.deviceId !== subscription.deviceId;
        }
      });

      for (;;) {
        // Bound the whole step, storage reads and socket writes included: a half-open peer must not
        // keep the stream stuck in a blocked send.
        const deadline = lastReceived + keepalive.probeAfterMs + keepalive.responseTimeoutMs;
        const now = yield* Clock.currentTimeMillis;
        if (now >= deadline) return;
        const going = yield* Effect.timeoutOption(step, Duration.millis(deadline - now));
        if (Option.isNone(going) || !going.value) return;
      }
    }),
  );

/** crates/wonderd/src/lib.rs events_socket: `GET /api/v1/events`. */
export const eventsSocket = (keepalive: Keepalive) =>
  Effect.fn("events.socket")(function* (context: RouteContext) {
    const upgrade = Http.webSocketUpgrade(context.request);
    if (Result.isFailure(upgrade)) return upgrade.failure;
    const config = yield* HostConfig;
    const services = yield* Effect.context<HostState | Pairing | Sync.SyncStore>();
    const headers = context.request.headers;
    const localCapability = headers["x-wonder-loopback-capability"] === config.loopbackCapability;
    const session = Http.cookieValue(headers, SESSION_COOKIE);
    return {
      ...Http.status(101),
      upgrade: {
        limits: { maxFrameBytes: MAX_EVENT_CLIENT_MESSAGE_BYTES },
        serve: (socket: Http.HostSocket) =>
          Effect.provideContext(streamEvents(socket, session, localCapability, keepalive), services),
      },
    } satisfies Http.HostResponse;
  });
