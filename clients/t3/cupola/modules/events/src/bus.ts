// @effect-diagnostics nodeBuiltinImport:off -- event ids are random UUIDs, as Rust's `Uuid::new_v4`.
/**
 * The host's event stream: committing an event and waking its readers (crates/wonderd/src/lib.rs
 * `publish_event`, `event_envelope`, `AppState.events`), and the event frames as the readers send
 * them.
 *
 * Snapshot and replay read committed storage; the wakeup is only a wakeup.
 */
import * as NodeCrypto from "node:crypto";

import { HostState, type HostStateShape } from "@cupola/module-rpc-core/state";
import * as Serde from "@cupola/module-rpc-core/serde";
import * as Sealed from "@cupola/module-sealed/channel";
import { type Errors, Sync } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { JournalWake, Signal } from "./journal.ts";

/** crates/wonderd/src/sync.rs FRAME_INTERVAL: the least time between a batching client's frames. */
export const FRAME_INTERVAL_MS = 50;

/** crates/wonderd/src/lib.rs EventContext: what an event is about. */
export interface EventContext {
  readonly requestId?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly approvalId?: string | undefined;
}

/**
 * `OffsetDateTime::now_utc().format(&Rfc3339)`: the `time` crate writes the fraction of a second
 * with its trailing zeros dropped, and none when it is zero. JavaScript's clock has milliseconds.
 */
export function rfc3339(ms: number): string {
  const iso = DateTime.formatIso(DateTime.makeUnsafe(ms));
  const fraction = iso.slice(20, 23).replace(/0+$/, "");
  return `${iso.slice(0, 19)}${fraction === "" ? "" : `.${fraction}`}Z`;
}

/** crates/wonderd/src/lib.rs event_envelope: an uncommitted envelope; its sequence is given when it is journaled. */
export function eventEnvelope(
  hostEpoch: string,
  occurredAt: string,
  event: Sync.WonderEvent,
  context: EventContext = {},
): Sync.HostEventEnvelope {
  return {
    eventId: NodeCrypto.randomUUID(),
    hostEpoch,
    sequence: 0,
    occurredAt,
    requestId: Option.fromUndefinedOr(context.requestId),
    deviceId: Option.none(),
    conversationId: Option.fromUndefinedOr(context.conversationId),
    messageId: Option.fromUndefinedOr(context.messageId),
    threadId: Option.fromUndefinedOr(context.threadId),
    turnId: Option.fromUndefinedOr(context.turnId),
    itemId: Option.fromUndefinedOr(context.itemId),
    approvalId: Option.fromUndefinedOr(context.approvalId),
    event,
  };
}

/** `serde_json::to_string(&event)`: the envelope in the struct's field order. */
export const encodeEvent = (event: Sync.HostEventEnvelope): Effect.Effect<string> =>
  Effect.orDie(Sync.encodeHostEventEnvelope("event", event));

/** `serde_json::to_value(&event)`: the same, as a `Value` (its keys sorted when written). */
export const eventValue = (event: Sync.HostEventEnvelope): Effect.Effect<Serde.Value> =>
  Effect.map(encodeEvent(event), (text) => {
    const parsed = Serde.parse(text);
    return Result.isSuccess(parsed) ? parsed.success : null;
  });

/** crates/wonderd/src/rpc/server.rs event_frame_fits: an event frame fits the phone's bound once sealed, tag included. */
export function eventFrameFits(text: string): boolean {
  return Buffer.byteLength(text, "utf8") + Sealed.TAG_BYTES <= Sync.EVENT_FRAME_MAX_BYTES;
}

/** The host's event stream: one per host state. */
export interface EventBus {
  readonly hostEpoch: string;
  readonly store: Sync.SyncStore["Service"];
  /** `AppState.events`: woken by every published event. Readers ignore what it carries. */
  readonly wakeups: Signal;
  /** `AppState.journal_wake` */
  readonly journal: JournalWake;
  /** The newest committed sequence of this epoch. */
  readonly committedSequence: Effect.Effect<number, Errors.StoreError>;
  /** crates/wonderd/src/lib.rs publish_event, publish_event_with_context: commits the event, then wakes readers. */
  readonly publish: (
    event: Sync.WonderEvent,
    context?: EventContext,
  ) => Effect.Effect<Sync.HostEventEnvelope, Errors.StoreError>;
  /** `state.events.send(..)` without a commit: a wakeup that carries nothing new. */
  readonly wake: Effect.Effect<void>;
  /** The time to write in a new envelope's `occurredAt`. */
  readonly occurredAt: Effect.Effect<string>;
}

const buses = new WeakMap<HostStateShape, EventBus>();

const makeBus = (state: HostStateShape, store: Sync.SyncStore["Service"]): EventBus => {
  const wakeups = new Signal();
  const occurredAt = Effect.map(Clock.currentTimeMillis, rfc3339);
  return {
    hostEpoch: state.hostEpoch,
    store,
    wakeups,
    journal: new JournalWake(store, state.hostEpoch),
    committedSequence: store.committedSequence(state.hostEpoch),
    publish: Effect.fn("EventBus.publish")(function* (event: Sync.WonderEvent, context: EventContext = {}) {
      const envelope = eventEnvelope(state.hostEpoch, yield* occurredAt, event, context);
      const committed = yield* store.commitEvent(envelope);
      wakeups.notify();
      return committed;
    }),
    wake: Effect.sync(() => wakeups.notify()),
    occurredAt,
  };
};

/**
 * The event stream of this host. Every module that publishes or reads events gets the same one
 * (it belongs to the host state, as `AppState.events` does), whatever Layer it was built in.
 */
export const eventBus: Effect.Effect<EventBus, never, HostState | Sync.SyncStore> = Effect.gen(function* () {
  const state = yield* HostState;
  const store = yield* Sync.SyncStore;
  const known = buses.get(state);
  if (known !== undefined) return known;
  const bus = makeBus(state, store);
  buses.set(state, bus);
  return bus;
});
