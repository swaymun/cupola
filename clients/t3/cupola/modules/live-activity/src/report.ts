/**
 * The loop that reads the host's status, steps the aggregate and reports this Mac's rows to every
 * phone registration's push Worker. Ported from crates/wonderd/src/live_activity.rs
 * (`read_inputs`, `evaluate`, `send`, `deliver`, `report`, `spawn`), one Rust function to one
 * function.
 *
 * Times are seconds (`now_seconds`) except where Rust used `now_ms()`.
 */
import { Serde } from "@cupola/module-rpc-core";
import { LiveActivity as LiveActivityStore, Push } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { ChatActivity } from "./chatActivity.ts";
import { type Hub, LiveActivityHub, Notify, REPORTED_DEFAULT, type Reported } from "./hub.ts";
import {
  type Aggregate,
  cloneAggregate,
  endedPhase,
  fromMessageState,
  HEARTBEAT_SECONDS,
  type Inputs,
  isFinished,
  type Phase,
  PROJECT_CHARS,
  type ReportRow,
  reportRowWire,
  ROW_LIMIT,
  type Row,
  shorten,
  TICK_MS,
  TITLE_CHARS,
  Tracker,
  UNSTORED_RETRY_SECONDS,
} from "./tracker.ts";

/** What the loop needs. */
export type LoopServices =
  | HttpClient.HttpClient
  | LiveActivityHub
  | ChatActivity
  | LiveActivityStore.LiveActivityStore
  | Push.PushStore;

/** `reqwest`'s timeout for the Worker: the request and its body. */
export const WORKER_TIMEOUT_MS = 15_000;
/** Coalesce a burst of streaming events into one read. */
const EVENT_COALESCE_MS = 250;

const nowMs = Clock.currentTimeMillis;

// crates/wonderd/src/live_activity.rs now_seconds
const nowSeconds = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1000));

/** `Option<T>` from a failing read: `.ok()`. */
const ok = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, never, R> =>
  Effect.map(Effect.result(effect), (result) => (Result.isSuccess(result) ? Option.some(result.success) : Option.none()));

/** crates/wonderd/src/live_activity.rs read_inputs. None when any read failed (`.ok()?`). */
export const readInputs: Effect.Effect<Option.Option<Inputs>, never, LiveActivityHub | ChatActivity> = Effect.gen(
  function* () {
    const hub = yield* LiveActivityHub;
    const chats = yield* ChatActivity;
    hub.milestone("observation");
    const read = Effect.gen(function* () {
      const visible = new Set(yield* chats.visibleConversations);
      const muted = new Set(yield* chats.mutedNotificationConversations);
      for (const id of muted) visible.delete(id);
      const owned = yield* chats.ownedActivity(yield* nowMs);
      let mutedActivity = [...owned.running, ...owned.approvals].some((id) => muted.has(id));
      const running = owned.running.filter((id) => visible.has(id));
      // An approval not routed yet preserves the attention phase. Tracker
      // deliberately excludes that empty ID from the running-thread count.
      const approvals = owned.approvals.filter((id) => id === "" || visible.has(id));
      // Questions stay stored in the child task that asked them. Resolve the
      // same verified Project ancestor as owned running turns before filtering.
      const questions = new Set<string>();
      for (const conversation of owned.questions) {
        const parent = Option.getOrElse(yield* chats.owningProjectConversation(conversation), () => conversation);
        mutedActivity ||= muted.has(parent);
        if (visible.has(parent)) questions.add(parent);
      }
      const desktop = new Map(hub.desktop);
      mutedActivity ||= [...desktop.keys()].some((id) => muted.has(id));
      // A turn Wonder owns is counted once, from its own record.
      for (const id of [...desktop.keys()]) if (!visible.has(id) || running.includes(id)) desktop.delete(id);
      const inputs: Inputs = { mutedActivity, muted, owned: new Set(running), desktop, approvals, questions };
      return inputs;
    });
    return yield* ok(read);
  },
);

/** `Tracker::default()` in place: `*tracker = Tracker::default()`. */
function resetTracker(tracker: Tracker): void {
  Object.assign(tracker, new Tracker());
}

/** crates/wonderd/src/live_activity.rs evaluate. Read the host, step the aggregate and publish it to the hub. */
export const evaluate = Effect.fn("liveActivity.evaluate")(function* (tracker: Tracker, now: number) {
  const hub = yield* LiveActivityHub;
  const chats = yield* ChatActivity;
  const found = yield* readInputs;
  if (Option.isNone(found)) return Option.none<Aggregate>();
  const inputs = found.value;
  // Muting is removal from the aggregate, not a successful/failed finish.
  for (const id of [...tracker.active]) if (inputs.muted.has(id)) tracker.active.delete(id);
  for (const id of [...tracker.owned]) if (inputs.muted.has(id)) tracker.owned.delete(id);
  const outcomesBefore = tracker.outcomes.size;
  for (const id of [...tracker.outcomes.keys()]) if (inputs.muted.has(id)) tracker.outcomes.delete(id);
  if (tracker.outcomes.size !== outcomesBefore && tracker.finished !== undefined) {
    tracker.finished.phase = tracker.worstOutcome();
  }
  const participantsMuted =
    tracker.participants.size > 0 && [...tracker.participants].every((id) => inputs.muted.has(id));
  const empty =
    inputs.owned.size === 0 && inputs.desktop.size === 0 && inputs.questions.size === 0 && inputs.approvals.length === 0;
  let latestMuted = false;
  if (empty && tracker.participants.size === 0 && inputs.muted.size > 0) {
    const newest = yield* ok(chats.newestOwnedOutcome);
    if (Option.isNone(newest)) return Option.none<Aggregate>();
    if (Option.isSome(newest.value)) {
      const id = newest.value.value[0];
      const owner = yield* ok(chats.owningProjectConversation(id));
      if (Option.isNone(owner)) return Option.none<Aggregate>();
      latestMuted = inputs.muted.has(Option.getOrElse(owner.value, () => id));
    }
  }
  if (empty && (inputs.mutedActivity || participantsMuted || (tracker.participants.size === 0 && latestMuted))) {
    // Muted work gets no heartbeat or Done row, including after host
    // restart: report nothing, so rows the Worker holds for it are dropped.
    hub.current = undefined;
    yield* report([], now);
    return Option.none<Aggregate>();
  }
  if (participantsMuted) resetTracker(tracker);
  for (const id of [...tracker.participants]) if (inputs.muted.has(id)) tracker.participants.delete(id);
  const left = [...tracker.active].filter(
    (id) =>
      !inputs.owned.has(id) && !inputs.desktop.has(id) && !inputs.questions.has(id) && !inputs.approvals.includes(id),
  );
  const ownedOutcomes = new Map<string, Phase>();
  for (const id of left) {
    if (tracker.owned.has(id)) {
      const outcome = Option.flatten(yield* ok(chats.latestOwnedOutcome(id)));
      ownedOutcomes.set(id, fromMessageState(Option.getOrUndefined(outcome)));
    }
  }
  const desktopEnded = hub.desktopEnded;
  hub.desktopEnded = new Map();
  const aggregate = tracker.step(inputs, now, (id, owned) =>
    owned ? endedPhase(ownedOutcomes, id) : endedPhase(desktopEnded, id),
  );
  for (const row of aggregate.rows) {
    const label = yield* ok(chats.liveActivityThreadLabel(row.thread));
    if (Option.isSome(label) && Option.isSome(label.value)) {
      row.title = label.value.value[0];
      row.project = label.value.value[1];
    }
  }
  hub.current = cloneAggregate(aggregate);
  hub.milestone("aggregation");
  return Option.some(aggregate);
});

/** crates/wonderd/src/live_activity.rs Sent */
export type Sent =
  | { readonly _tag: "Delivered"; readonly reply: Serde.Value }
  | /** The Worker refused it (the registration is gone or the request invalid). */ { readonly _tag: "Rejected" }
  | { readonly _tag: "Retry" };

/** `value[key]` of a `serde_json::Value`: `Null` for a missing key or a value that is not an object. */
export function valueField(value: Serde.Value, key: string): Serde.Value {
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof Serde.Float) return null;
  const object = value as { readonly [key: string]: Serde.Value };
  return Object.hasOwn(object, key) ? object[key]! : null;
}

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

/** `Value::as_i64` */
export function asI64(value: Serde.Value): bigint | undefined {
  if (typeof value === "number") return Number.isInteger(value) ? BigInt(value) : undefined;
  if (typeof value === "bigint") return value >= I64_MIN && value <= I64_MAX ? value : undefined;
  return undefined;
}

/** `Value::as_bool` */
export const asBool = (value: Serde.Value): boolean | undefined => (typeof value === "boolean" ? value : undefined);

/**
 * crates/wonderd/src/live_activity.rs send. `activity` reports this Mac's chats; `activity-state`
 * forwards the phone's word about its card. No redirects are followed (`Policy::none()`): a
 * redirect is neither a success nor a refusal, so it is retried. The 15 s budget covers the
 * request and its body, as reqwest's `timeout` does.
 */
export const send = Effect.fn("liveActivity.send")(function* (
  target: LiveActivityStore.LiveActivityTarget,
  action: string,
  body: Serde.Writable,
) {
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.post(
    `${target.endpoint}/v1/registrations/${target.registrationId}/${action}`,
  ).pipe(
    HttpClientRequest.bearerToken(target.senderSecret),
    // `.json(body)` of a `json!` value: every object's keys sorted.
    HttpClientRequest.bodyText(Serde.toStringSorted(body), "application/json"),
  );
  const answered = yield* client.execute(request).pipe(
    Effect.flatMap((response): Effect.Effect<Sent, HttpClientError.HttpClientError> => {
      if (response.status >= 200 && response.status < 300) {
        // `response.json().await.unwrap_or_default()`: a body that is not JSON reads as `Null`.
        return Effect.map(response.arrayBuffer, (buffer) => {
          const parsed = Serde.parseSlice(new Uint8Array(buffer));
          return { _tag: "Delivered", reply: Result.isSuccess(parsed) ? parsed.success : null };
        });
      }
      return Effect.succeed([400, 403, 410].includes(response.status) ? { _tag: "Rejected" } : { _tag: "Retry" });
    }),
    Effect.timeout(WORKER_TIMEOUT_MS),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.result,
  );
  return Result.isSuccess(answered) ? answered.success : ({ _tag: "Retry" } satisfies Sent);
});

/** crates/wonderd/src/live_activity.rs deliver: report this Mac's rows to every registration that has not seen them. */
export const deliver = (aggregate: Aggregate, now: number) => report(aggregate.rows, now);

/** crates/wonderd/src/live_activity.rs report */
export const report = Effect.fn("liveActivity.report")(function* (rows: ReadonlyArray<Row>, now: number) {
  const hub = yield* LiveActivityHub;
  const chats = yield* ChatActivity;
  const store = yield* LiveActivityStore.LiveActivityStore;
  const registrations = yield* ok(store.liveActivityRegistrations);
  if (Option.isNone(registrations)) return;
  const targets = registrations.value;
  // A policy can change after the observation but before transport.
  const shown: Row[] = [];
  for (const row of rows) {
    const level = yield* ok(chats.chatNotificationLevel(row.thread));
    if (Option.isNone(level) || Option.getOrUndefined(level.value) === "mute") continue;
    shown.push(row);
  }
  shown.length = Math.min(shown.length, ROW_LIMIT);
  const working = shown.some((row) => !isFinished(row.status));
  for (const id of [...hub.reported.keys()]) {
    if (!targets.some((target) => target.registrationId === id)) hub.reported.delete(id);
  }
  for (const target of targets) {
    const previous = hub.reported.get(target.registrationId);
    if (previous !== undefined && previous.nextAttempt > now) continue;
    const bodyRows: ReportRow[] = [];
    for (const row of shown) {
      // Reuses the device's route while the chat is the same.
      const route = yield* ok(store.liveActivityThreadRoute(target.deviceId, row.thread));
      if (Option.isSome(route)) {
        bodyRows.push({
          routeId: route.value,
          title: shorten(row.title, TITLE_CHARS),
          project: shorten(row.project, PROJECT_CHARS),
          status: row.status,
          startedAt: row.since,
        });
      }
    }
    const wire = bodyRows.map(reportRowWire);
    const encoded = Serde.toStringOrdered(wire);
    if (previous !== undefined) {
      const heartbeat = working && now - previous.at >= HEARTBEAT_SECONDS;
      const revisit = previous.revisitAt !== undefined && BigInt(now) >= previous.revisitAt;
      if (previous.encoded === encoded && !heartbeat && !revisit) continue;
    }
    const sent = yield* send(target, "activity", { rows: wire });
    let entry: Reported;
    if (sent._tag === "Delivered") {
      const stored = asBool(valueField(sent.reply, "stored")) ?? true;
      const unstored = !stored && bodyRows.length > 0;
      const revisit = asI64(valueField(sent.reply, "revisit"));
      entry = {
        // A phone with no card yet stores nothing; ask again soon.
        encoded: unstored ? "" : encoded,
        at: now,
        nextAttempt: unstored ? now + UNSTORED_RETRY_SECONDS : 0,
        failures: 0,
        revisitAt: revisit === undefined ? undefined : BigInt.asIntN(64, BigInt(now) + revisit),
      };
    } else {
      const failures = (previous?.failures ?? 0) + 1;
      entry = {
        ...(previous ?? REPORTED_DEFAULT),
        nextAttempt: now + Math.min(300, 5 * 2 ** Math.min(failures, 6)),
        failures,
      };
    }
    hub.reported.set(target.registrationId, entry);
  }
});

/**
 * The body of crates/wonderd/src/live_activity.rs spawn: wait for the tick, a wake or a host
 * event; skip while notifications are off; otherwise evaluate and deliver.
 *
 * `tokio::select!` picks among ready branches at random; here a wake goes first, then an event,
 * then the tick, so a stored wake is never passed over (the other branches stay ready and run next).
 * The interval's first tick is immediate and a missed tick is delayed (`MissedTickBehavior::Delay`).
 */
export const runLoop: Effect.Effect<void, never, LoopServices> = Effect.scoped(
  Effect.gen(function* () {
    const hub: Hub = yield* LiveActivityHub;
    const chats = yield* ChatActivity;
    const push = yield* Push.PushStore;
    const events = new Notify();
    let closed = false;
    yield* Effect.forkScoped(
      chats.changes.pipe(
        Stream.runForEach(() => Effect.sync(() => events.notifyOne())),
        Effect.ensuring(
          Effect.sync(() => {
            closed = true;
            events.notifyOne();
          }),
        ),
      ),
    );
    let tracker: Tracker | undefined;
    let nextTick = yield* nowMs;
    for (;;) {
      const now = yield* nowMs;
      if (hub.wake.take()) {
        hub.milestone("wake");
      } else if (events.pending) {
        events.take();
        if (closed) return;
        hub.milestone("event");
        // Coalesce a burst of streaming events into one read.
        yield* Effect.sleep(EVENT_COALESCE_MS);
        events.take();
      } else if (now >= nextTick) {
        nextTick = Math.max(now, nextTick) + TICK_MS;
      } else {
        yield* Effect.raceFirst(hub.wake.changed, events.changed).pipe(
          Effect.timeoutOrElse({ duration: nextTick - now, orElse: () => Effect.void }),
        );
        continue;
      }
      const enabled = yield* Effect.result(push.pushEnabled);
      if (Result.isFailure(enabled)) continue;
      if (!enabled.success) {
        tracker = undefined;
        hub.current = undefined;
        hub.reported.clear();
        hub.desktopEnded.clear();
        hub.milestone("disabled");
        continue;
      }
      if (tracker === undefined) {
        tracker = new Tracker();
        const newest = Option.flatten(yield* ok(chats.newestOwnedOutcome));
        tracker.initial = fromMessageState(Option.getOrUndefined(Option.map(newest, ([, outcome]) => outcome)));
      }
      const seconds = yield* nowSeconds;
      const aggregate = yield* evaluate(tracker, seconds);
      if (Option.isSome(aggregate)) yield* deliver(aggregate.value, seconds);
    }
  }),
);

/** crates/wonderd/src/live_activity.rs spawn: the loop on its own fiber; `Fiber.interrupt` is `JoinHandle::abort`. */
export const spawn = Effect.forkDetach(runLoop);
