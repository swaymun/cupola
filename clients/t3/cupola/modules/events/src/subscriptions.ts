// @effect-diagnostics nodeBuiltinImport:off -- subscription ids are random UUIDs, as Rust's `Uuid::new_v4`.
/**
 * `events.subscribe` and `events.unsubscribe` on a Cupola RPC connection: crates/wonderd/src/rpc/server.rs
 * (`Session::subscribe`, `start`, `unsubscribe`, `Subscription`, `stream`, `subscription_frame`).
 */
import * as NodeCrypto from "node:crypto";

import * as Protocol from "@cupola/module-rpc-core/protocol";
import * as Decode from "@cupola/module-rpc-core/decode";
import * as Serde from "@cupola/module-rpc-core/serde";
import type { Connection, ProtocolHandler } from "@cupola/module-rpc-core/server";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import {
  type EventBus,
  eventBus,
  eventFrameFits,
  eventValue,
  FRAME_INTERVAL_MS,
} from "./bus.ts";
import { storeCursor } from "./socket.ts";

const { codes, RpcError } = Protocol;
type Reply = Protocol.Reply;

/** crates/wonderd/src/rpc/server.rs MAX_SUBSCRIPTIONS: event subscriptions one connection may hold. */
export const MAX_SUBSCRIPTIONS = 8;

/** crates/wonderd/src/rpc/mod.rs EventCursor */
const EventCursor = Decode.strict({ hostEpoch: Schema.String, sequence: Decode.U64 });
type EventCursor = { readonly hostEpoch: string; readonly sequence: bigint };

/** crates/wonderd/src/rpc/mod.rs EventsSubscribeParams */
const EventsSubscribeParams = Decode.strict({
  batch: Decode.withDefault(Schema.Boolean, () => false),
  after: Decode.option(EventCursor),
});

/** crates/wonderd/src/rpc/mod.rs EventsUnsubscribeParams */
const EventsUnsubscribeParams = Decode.strict({ subscriptionId: Schema.String });

/** crates/wonderd/src/rpc/server.rs Subscription */
interface Subscription {
  fiber: Fiber.Fiber<void> | undefined;
  /** Set before `events.ended` is queued, so a client that reads it and subscribes again finds the place free. */
  ended: boolean;
  finished: boolean;
}

const running = (subscription: Subscription): boolean => !subscription.ended && !subscription.finished;

/** Each connection's subscriptions, by the connection's scope (it lives exactly as long). */
const connections = new WeakMap<Scope.Scope, Map<string, Subscription>>();

const subscriptionsOf = (connection: Connection): Map<string, Subscription> => {
  const known = connections.get(connection.scope);
  if (known !== undefined) return known;
  const fresh = new Map<string, Subscription>();
  connections.set(connection.scope, fresh);
  return fresh;
};

/**
 * crates/wonderd/src/rpc/server.rs subscription_frame: the `event` or `events.batch` frame of one
 * subscription, equal to `notification(method, EventNotification | EventBatchNotification)`.
 */
export const subscriptionFrame = (
  method: string,
  subscriptionId: string,
  field: string,
  events: Serde.Value,
): string => Protocol.notification(method, { subscriptionId, [field]: events });

/** crates/wonderd/src/rpc/server.rs stream: one subscription's events, in journal order, from `after`. */
const stream = (
  bus: EventBus,
  connection: Connection,
  subscriptionId: string,
  after: EventCursor,
  batch: boolean,
  subscription: Subscription,
): Effect.Effect<void> =>
  Effect.scoped(
    Effect.gen(function* () {
      // Subscribe before the first read so no commit falls between them.
      const wakeups = bus.wakeups.receiver(false);
      const journal = yield* bus.journal.subscribe;
      const ended = (detail: string): string => {
        subscription.ended = true;
        return Protocol.notification("events.ended", { subscriptionId, reason: "resync", detail });
      };
      if (after.hostEpoch !== bus.hostEpoch) {
        yield* connection.notify(ended("epochChanged"));
        return;
      }
      let last = after.sequence;
      for (;;) {
        const replay = yield* Effect.result(bus.store.replayBatch(bus.hostEpoch, storeCursor(last)));
        if (Result.isFailure(replay)) {
          yield* connection.notify(ended("replayWindowExpired"));
          return;
        }
        if (replay.success._tag === "Resync") {
          // `serde_json::to_value(reason)`: the reason's own snake_case name.
          yield* connection.notify(ended(replay.success.reason));
          return;
        }
        const events = replay.success.events;
        if (events.length === 0) {
          yield* Effect.raceFirst(wakeups.changed, journal.changed);
          continue;
        }
        const values: Array<Serde.Value> = [];
        for (const event of events) values.push(yield* eventValue(event));
        if (batch) {
          const sequence = events[events.length - 1]?.sequence ?? 0;
          const text = subscriptionFrame("events.batch", subscriptionId, "events", values);
          if (!eventFrameFits(text)) {
            yield* connection.notify(ended("replayWindowExpired"));
            return;
          }
          if (!(yield* connection.notify(text))) return;
          last = BigInt(sequence);
          // The first frame is immediate; later commits coalesce into at most 20 frames a second,
          // as on the event socket.
          yield* Effect.sleep(Duration.millis(FRAME_INTERVAL_MS));
          continue;
        }
        for (const [index, event] of events.entries()) {
          // A slow reader holds the stream here; the journal, not memory, keeps what it has not read.
          if (!(yield* connection.notify(subscriptionFrame("event", subscriptionId, "event", values[index] ?? null)))) {
            return;
          }
          last = BigInt(event.sequence);
        }
      }
    }),
  );

/** crates/wonderd/src/rpc/server.rs Session::subscribe and Session::start */
export const subscribe = (bus: EventBus): ProtocolHandler =>
  Effect.fn("events.subscribe")(function* (connection, params) {
    const parsed = Protocol.parse(EventsSubscribeParams, params);
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure) as Reply;
    const subscriptions = subscriptionsOf(connection);
    // A subscription that ended (`events.ended`) no longer holds a place.
    for (const [id, subscription] of subscriptions) {
      if (!running(subscription)) subscriptions.delete(id);
    }
    if (subscriptions.size >= MAX_SUBSCRIPTIONS) {
      return Result.fail(new RpcError(codes.BUSY, "Too many event subscriptions on this connection.")) as Reply;
    }
    let after: EventCursor;
    if (parsed.success.after !== undefined) {
      after = parsed.success.after;
    } else {
      const head = yield* Effect.result(bus.committedSequence);
      if (Result.isFailure(head)) {
        return Result.fail(
          new RpcError(codes.forHttpStatus(503), "Chats could not be refreshed. Try again."),
        ) as Reply;
      }
      after = { hostEpoch: bus.hostEpoch, sequence: BigInt(head.success) };
    }
    const subscriptionId = NodeCrypto.randomUUID();
    const subscription: Subscription = { fiber: undefined, ended: false, finished: false };
    // Forked, not started: the subscription's first event follows its result, which the
    // connection queues as soon as this handler returns.
    subscription.fiber = yield* Effect.forkIn(
      stream(bus, connection, subscriptionId, after, parsed.success.batch, subscription).pipe(
        Effect.ensuring(Effect.sync(() => void (subscription.finished = true))),
      ),
      connection.scope,
    );
    subscriptions.set(subscriptionId, subscription);
    return Result.succeed({
      subscriptionId,
      cursor: { hostEpoch: after.hostEpoch, sequence: after.sequence },
    }) as Reply;
  });

/** crates/wonderd/src/rpc/server.rs Session::unsubscribe */
export const unsubscribe: ProtocolHandler = Effect.fn("events.unsubscribe")(function* (connection, params) {
  const parsed = Protocol.parse(EventsUnsubscribeParams, params);
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure) as Reply;
  const subscriptions = subscriptionsOf(connection);
  const subscription = subscriptions.get(parsed.success.subscriptionId);
  if (subscription === undefined) {
    return Result.fail(new RpcError(codes.forHttpStatus(404), "No such subscription on this connection.")) as Reply;
  }
  subscriptions.delete(parsed.success.subscriptionId);
  if (subscription.fiber !== undefined) yield* Fiber.interrupt(subscription.fiber);
  return Result.succeed({}) as Reply;
});

/** The handlers for this host's event stream. */
export const makeSubscriptionHandlers = Effect.gen(function* () {
  const bus = yield* eventBus;
  return { subscribe: subscribe(bus), unsubscribe };
});

