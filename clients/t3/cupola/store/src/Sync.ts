/**
 * The committed sync boundary and the host-only event ledger (`cupola_sync_state`,
 * `cupola_sync_journal`, `cupola_events`). The journal carries invalidations, not commands to
 * append text to a client cache. Clients replace projections from snapshots.
 *
 * Ported from crates/wonder-store/src/sync.rs, and `append_event` / `events_for_conversation` from
 * crates/wonder-store/src/lib.rs, one Rust function to one member.
 *
 * Not ported, because they read or write chat tables, which are T3's:
 * `acknowledge_conversation_read` (it updates `project_conversations`) and
 * `committed_conversation_snapshot` with `CommittedConversationSnapshot` (messages and history).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import {
  StoreDecodeError,
  type StoreError,
  StoreProtocolError,
  StoreRowNotFoundError,
} from "./Errors.ts";
import * as Retention from "./Retention.ts";
import * as Sql from "./Sql.ts";

/**
 * crates/wonder-api/src/lib.rs EVENT_FRAME_MAX_BYTES: keep event frames within Foundation's
 * default WebSocket receive limit.
 */
export const EVENT_FRAME_MAX_BYTES = 1024 * 1024;

/** The rows one `replayBatch` returns at most. */
const REPLAY_BATCH_ROWS = 256;

/**
 * A `u64` that only grows from zero (a journal sequence, a session generation). It is a `number`,
 * so a value above 2^53 - 1 is refused instead of losing precision.
 */
const CheckedU64 = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);

/** crates/wonder-api/src/lib.rs DeliveryState (`rename_all = "snake_case"`) */
export const DeliveryState = Schema.Literals([
  "draft_on_device",
  "submitting",
  "accepted_by_wonder",
  "dispatching_to_codex",
  "accepted_by_codex",
  "streaming",
  "completed",
  "interrupted",
  "failed",
  "uncertain",
  "safe_to_retry",
]);
export type DeliveryState = typeof DeliveryState.Type;

/** crates/wonder-api/src/lib.rs ResyncReason (`rename_all = "snake_case"`) */
export const ResyncReason = Schema.Literals(["epoch_changed", "replay_window_expired"]);
export type ResyncReason = typeof ResyncReason.Type;

// `#[serde(tag = "type", content = "data")]`: `type` is written first, then `data`.
const variant = <const Type extends string, const Fields extends Schema.Struct.Fields>(
  type: Type,
  data: Fields,
) => Schema.Struct({ type: Schema.Literal(type), data: Schema.Struct(data) });

/**
 * crates/wonder-api/src/lib.rs WonderEvent
 *
 * `#[serde(tag = "type", content = "data", rename_all = "snake_case")]`: the variant names are
 * snake_case, and so are the fields inside `data`, which the attribute does not rename.
 */
export const WonderEvent = Schema.Union([
  variant("host_status", { state: Schema.String }),
  variant("message_state", { state: DeliveryState }),
  variant("assistant_delta", { text: Schema.String }),
  variant("assistant_completed", { text: Schema.String }),
  variant("computer_use_screenshot", { image_url: Schema.String }),
  variant("computer_session_changed", {
    session_id: Schema.String,
    generation: CheckedU64,
    state: Schema.String,
  }),
  variant("activity", {
    category: Schema.String,
    state: Schema.String,
    // `skip_serializing_if = "Option::is_none"`: absent when `None`; `null` also decodes to `None`.
    detail: Schema.OptionFromOptionalNullOr(Schema.String),
  }),
  variant("terminal_error", { message: Schema.String }),
  variant("approval_opened", { request_id: Schema.String }),
  variant("approval_resolved", { request_id: Schema.String, decision: Schema.String }),
  variant("resync_required", { reason: ResyncReason }),
]);
export type WonderEvent = typeof WonderEvent.Type;

// An `Option<String>` without `skip_serializing_if`: written as `null`, read from `null` or absent.
const OptionalString = Schema.OptionFromOptionalNullOr(Schema.String, { onNoneEncoding: null });

/**
 * crates/wonder-api/src/lib.rs HostEventEnvelope
 *
 * `#[serde(rename_all = "camelCase")]`; the fields are in the Rust struct's order, which is the
 * order serde_json writes them in. The `#[serde(alias = "event_id")]` names are accepted by
 * `decodeHostEventEnvelope`, never written.
 */
export const HostEventEnvelope = Schema.Struct({
  eventId: Schema.String,
  hostEpoch: Schema.String,
  sequence: CheckedU64,
  occurredAt: Schema.String,
  requestId: OptionalString,
  deviceId: OptionalString,
  conversationId: OptionalString,
  messageId: OptionalString,
  threadId: OptionalString,
  turnId: OptionalString,
  itemId: OptionalString,
  approvalId: OptionalString,
  event: WonderEvent,
});
export type HostEventEnvelope = typeof HostEventEnvelope.Type;

// `#[serde(alias = ...)]` on HostEventEnvelope: the snake_case name is read as the field.
const ENVELOPE_ALIASES = [
  ["event_id", "eventId"],
  ["host_epoch", "hostEpoch"],
  ["occurred_at", "occurredAt"],
  ["request_id", "requestId"],
  ["device_id", "deviceId"],
  ["conversation_id", "conversationId"],
  ["message_id", "messageId"],
  ["thread_id", "threadId"],
  ["turn_id", "turnId"],
  ["item_id", "itemId"],
  ["approval_id", "approvalId"],
] as const;

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEnvelope = Schema.decodeUnknownEffect(HostEventEnvelope);
const encodeEnvelope = Schema.encodeEffect(Schema.fromJsonString(HostEventEnvelope));

/**
 * `serde_json::from_str::<HostEventEnvelope>`: unknown fields are ignored, an absent `Option`
 * field is `None`, and a field given under both its name and its alias is refused as a duplicate.
 */
export const decodeHostEventEnvelope = Effect.fn("SyncStore.decodeHostEventEnvelope")(function* (
  operation: string,
  payload: string,
) {
  const decodeError = (cause: unknown) => new StoreDecodeError({ operation, cause });
  const json = yield* decodeJson(payload).pipe(Effect.mapError(decodeError));
  if (!Predicate.isObject(json)) return yield* decodeError("expected an event object");
  const fields: Record<string, unknown> = { ...json };
  for (const [alias, name] of ENVELOPE_ALIASES) {
    if (!Object.hasOwn(fields, alias)) continue;
    if (Object.hasOwn(fields, name)) return yield* decodeError(`duplicate field \`${name}\``);
    fields[name] = fields[alias];
  }
  return yield* decodeEnvelope(fields).pipe(Effect.mapError(decodeError));
});

/** `serde_json::to_string(&HostEventEnvelope)`: the same bytes the Rust host stores and sends. */
export const encodeHostEventEnvelope = Effect.fn("SyncStore.encodeHostEventEnvelope")(
  (operation: string, event: HostEventEnvelope) =>
    encodeEnvelope(event).pipe(
      Effect.mapError((cause) => new StoreDecodeError({ operation, cause })),
    ),
);

/** crates/wonder-store/src/sync.rs ReplayBatch */
export type ReplayBatch =
  | { readonly _tag: "Events"; readonly events: ReadonlyArray<HostEventEnvelope> }
  | { readonly _tag: "Resync"; readonly reason: ResyncReason };

const resync = (reason: ResyncReason): ReplayBatch => ({ _tag: "Resync", reason });

const SyncStateRow = Schema.Struct({
  hostEpoch: Schema.String,
  startSequence: CheckedU64,
  lastSequence: CheckedU64,
});

const ReplayBoundsRow = Schema.Struct({
  count: CheckedU64,
  last: Schema.OptionFromNullOr(CheckedU64),
});

const JournalRow = Schema.Struct({
  sequence: CheckedU64,
  hostEpoch: Schema.String,
  occurredAt: Schema.String,
  conversationId: Schema.OptionFromNullOr(Schema.String),
  resource: Schema.OptionFromNullOr(Schema.String),
  changeKind: Schema.OptionFromNullOr(Schema.String),
  // Checked in `journalEvent`: a payload that is not text is a decode error there, as in Rust.
  payloadJson: Schema.OptionFromNullOr(Schema.Unknown),
});
type JournalRow = typeof JournalRow.Type;

const InsertResult = Schema.Struct({
  changes: Schema.Union([Schema.Number, Schema.BigInt]),
  lastInsertRowid: Schema.Union([Schema.Number, Schema.BigInt]),
});
const decodeInsertResult = Schema.decodeUnknownEffect(InsertResult);
const decodeSequence = Schema.decodeUnknownEffect(CheckedU64);

/**
 * sqlx `rows_affected()` with `last_insert_rowid()`, which `Sql.affected` does not give. The rowid
 * is the statement's own row: SQLite restores it after the insert's triggers have run.
 */
const inserted = Effect.fn("SyncStore.inserted")(function* (
  operation: string,
  statement: Statement.Statement<unknown>,
) {
  const decodeError = (cause: unknown) => new StoreDecodeError({ operation, cause });
  const raw = yield* statement.raw.pipe(Effect.mapError(Sql.sqlError(operation)));
  const result = yield* decodeInsertResult(raw).pipe(Effect.mapError(decodeError));
  return {
    rowsAffected: Number(result.changes),
    lastInsertRowid: yield* decodeSequence(Number(result.lastInsertRowid)).pipe(
      Effect.mapError(decodeError),
    ),
  };
});

// `serde_json::json!({"resource": .., "change": ..})`: without `preserve_order` its keys are
// written sorted, `change` then `resource`.
const encodeProjectionDetail = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ change: Schema.NullOr(Schema.String), resource: Schema.String }),
  ),
);

// crates/wonder-store/src/sync.rs journal_event
const journalEvent = Effect.fn("SyncStore.journalEvent")(function* (row: JournalRow) {
  if (Option.isSome(row.payloadJson)) {
    const payload = row.payloadJson.value;
    if (!Predicate.isString(payload)) {
      return yield* new StoreDecodeError({ operation: "replayBatch", cause: "payload_json" });
    }
    return Option.some(yield* decodeHostEventEnvelope("replayBatch", payload));
  }
  // An event row without its `events` payload was pruned out from under
  // the window. Only projection rows can be reconstructed without it.
  if (Option.isNone(row.resource)) return Option.none<HostEventEnvelope>();
  const event: HostEventEnvelope = {
    eventId: `projection:${row.hostEpoch}:${row.sequence}`,
    hostEpoch: row.hostEpoch,
    sequence: row.sequence,
    occurredAt: row.occurredAt,
    requestId: Option.none(),
    deviceId: Option.none(),
    conversationId: row.conversationId,
    messageId: Option.none(),
    threadId: Option.none(),
    turnId: Option.none(),
    itemId: Option.none(),
    approvalId: Option.none(),
    event: {
      type: "activity",
      data: {
        category: "projection_changed",
        state: "updated",
        detail: Option.some(
          yield* encodeProjectionDetail({
            change: Option.getOrNull(row.changeKind),
            resource: row.resource.value,
          }).pipe(
            Effect.mapError((cause) => new StoreDecodeError({ operation: "replayBatch", cause })),
          ),
        ),
      },
    },
  };
  return Option.some(event);
});

export class SyncStore extends Context.Service<
  SyncStore,
  {
    /**
     * Called once at host startup, before accepting work. Sequence numbers stay monotonic across
     * epochs; epoch identity still fences old clients.
     */
    readonly startEventEpoch: (hostEpoch: string) => Effect.Effect<void, StoreError>;
    /** The newest committed sequence. Fails with `StoreRowNotFoundError` for an epoch that is not the active one. */
    readonly committedSequence: (hostEpoch: string) => Effect.Effect<number, StoreError>;
    /**
     * Allocation, durable presentation event, and retention are one commit. SQLite's writer lock
     * orders this with projection-triggered invalidations. Returns the event with the sequence it
     * was given (Rust writes it into the caller's `&mut` event); the `sequence` passed in is ignored.
     * Fails with `StoreProtocolError` "event epoch is not active" when the event's epoch is not
     * the active one. Replay cleanup runs after the commit and never fails it.
     *
     * The Rust function also projects the event into chat tables inside the same transaction.
     * Those projections are T3's now and are not done here: an `approval_resolved` event with no
     * chat and no turn taking its chat from the `approvals` row; a task checklist update being
     * merged with the checklist saved in `history_entries` (`prepare_task_history`, which rewrites
     * the event's detail); and the event being saved to the transcript (`save_history_event`).
     * The assistant-delta writers that journal their event beside the text
     * (`upsert_assistant_delta_with_event`) are chat functions too.
     */
    readonly commitEvent: (event: HostEventEnvelope) => Effect.Effect<HostEventEnvelope, StoreError>;
    /**
     * Journals `event` inside the caller's transaction, so a projection write and the event
     * describing it get adjacent sequences and commit together. The caller wraps both in one
     * transaction and prunes after its commit (`RetentionStore.pruneReplayAfterCommit`). See
     * `commitEvent` for what the Rust function also does with chat tables.
     */
    readonly commitEventIn: (
      event: HostEventEnvelope,
    ) => Effect.Effect<HostEventEnvelope, StoreError>;
    /**
     * Read bounds, head and all retained rows from the same database view. Validate the entire
     * window, including empty, future and interior gaps. At most 256 events, and only when their
     * stored payloads fit one event frame.
     */
    readonly replayBatch: (hostEpoch: string, after: number) => Effect.Effect<ReplayBatch, StoreError>;
    /**
     * Legacy history insertion (including old fixtures; Rust builds it only for tests). Host
     * publishers use `commitEvent` so the committed sync journal receives the event too.
     */
    readonly appendEvent: (event: HostEventEnvelope) => Effect.Effect<void, StoreError>;
    readonly eventsForConversation: (
      conversationId: string,
    ) => Effect.Effect<ReadonlyArray<HostEventEnvelope>, StoreError>;
  }
>()("@cupola/store/Sync/SyncStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // crates/wonder-store/src/sync.rs commit_event_in
  const commitEventIn = Effect.fn("SyncStore.commitEventIn")(function* (event: HostEventEnvelope) {
    const result = yield* inserted(
      "commitEvent",
      sql`INSERT INTO cupola_sync_journal(host_epoch, occurred_at, conversation_id) SELECT host_epoch, ${event.occurredAt}, ${Option.getOrNull(event.conversationId)} FROM cupola_sync_state WHERE singleton = 1 AND host_epoch = ${event.hostEpoch}`,
    );
    if (result.rowsAffected !== 1) {
      return yield* new StoreProtocolError({
        operation: "commitEvent",
        reason: "event epoch is not active",
      });
    }
    const committed: HostEventEnvelope = { ...event, sequence: result.lastInsertRowid };
    const payload = yield* encodeHostEventEnvelope("commitEvent", committed);
    // The journal row only orders the event; `events` holds its one payload
    // copy and replay reads it back by (epoch, sequence).
    yield* Sql.execute(
      "commitEvent",
      sql`INSERT INTO cupola_events(event_id, host_epoch, sequence, occurred_at, payload_json) VALUES (${committed.eventId}, ${committed.hostEpoch}, ${committed.sequence}, ${committed.occurredAt}, ${payload})`,
    );
    return committed;
  });

  return SyncStore.of({
    // crates/wonder-store/src/sync.rs start_event_epoch
    startEventEpoch: Effect.fn("SyncStore.startEventEpoch")((hostEpoch) =>
      Sql.execute(
        "startEventEpoch",
        sql`INSERT INTO cupola_sync_state(singleton, host_epoch, start_sequence, last_sequence) VALUES (1, ${hostEpoch}, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'cupola_sync_journal'), 0), COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'cupola_sync_journal'), 0)) ON CONFLICT(singleton) DO UPDATE SET host_epoch = excluded.host_epoch, start_sequence = excluded.start_sequence, last_sequence = excluded.last_sequence WHERE cupola_sync_state.host_epoch != excluded.host_epoch`,
      ),
    ),

    // crates/wonder-store/src/sync.rs committed_sequence
    committedSequence: Effect.fn("SyncStore.committedSequence")(function* (hostEpoch) {
      const sequence = yield* Sql.scalarOptional(
        "committedSequence",
        CheckedU64,
        sql`SELECT last_sequence AS value FROM cupola_sync_state WHERE singleton = 1 AND host_epoch = ${hostEpoch}`,
      );
      if (Option.isNone(sequence)) {
        return yield* new StoreRowNotFoundError({ operation: "committedSequence" });
      }
      return sequence.value;
    }),

    // crates/wonder-store/src/sync.rs commit_event
    commitEvent: Effect.fn("SyncStore.commitEvent")(function* (event) {
      const committed = yield* Sql.transaction(sql, "commitEvent", commitEventIn(event));
      yield* Retention.pruneReplayAfterCommit(sql);
      return committed;
    }),

    commitEventIn,

    // crates/wonder-store/src/sync.rs replay_batch
    replayBatch: Effect.fn("SyncStore.replayBatch")((hostEpoch, after) =>
      Sql.transaction(
        sql,
        "replayBatch",
        Effect.gen(function* () {
          const state = yield* Sql.optional(
            "replayBatch",
            SyncStateRow,
            sql`SELECT host_epoch AS "hostEpoch", start_sequence AS "startSequence", last_sequence AS "lastSequence" FROM cupola_sync_state WHERE singleton = 1`,
          );
          if (Option.isNone(state)) {
            return yield* new StoreRowNotFoundError({ operation: "replayBatch" });
          }
          if (state.value.hostEpoch !== hostEpoch) return resync("epoch_changed");
          const start = state.value.startSequence;
          const head = state.value.lastSequence;
          if (after < start || after > head) return resync("replay_window_expired");
          // Validate continuity over the indexed range before decoding a bounded
          // batch. A larger global retention window must not become one giant
          // allocation or WebSocket write loop.
          const bounds = yield* Sql.optional(
            "replayBatch",
            ReplayBoundsRow,
            sql`SELECT COUNT(*) AS count, MAX(sequence) AS last FROM cupola_sync_journal WHERE host_epoch=${hostEpoch} AND sequence>${after}`,
          );
          if (Option.isNone(bounds)) {
            return yield* new StoreRowNotFoundError({ operation: "replayBatch" });
          }
          if (
            bounds.value.count !== head - after ||
            Option.exists(bounds.value.last, (last) => last !== head)
          ) {
            return resync("replay_window_expired");
          }
          // Count alone does not bound large replies/tool results. Check the
          // next batch's stored bytes before allocating or decoding its payloads;
          // a fresh snapshot recovers current state without replaying that backlog.
          const payloadBytes = yield* Sql.scalarOptional(
            "replayBatch",
            CheckedU64,
            sql`SELECT COALESCE(SUM(bytes), 0) AS value FROM (SELECT length(CAST(COALESCE(j.payload_json, e.payload_json) AS BLOB)) AS bytes FROM cupola_sync_journal j LEFT JOIN cupola_events e ON e.host_epoch = j.host_epoch AND e.sequence = j.sequence WHERE j.host_epoch = ${hostEpoch} AND j.sequence > ${after} ORDER BY j.sequence LIMIT ${REPLAY_BATCH_ROWS})`,
          );
          if (Option.getOrElse(payloadBytes, () => 0) > EVENT_FRAME_MAX_BYTES) {
            return resync("replay_window_expired");
          }
          const rows = yield* Sql.all(
            "replayBatch",
            JournalRow,
            sql`SELECT j.sequence, j.host_epoch AS "hostEpoch", j.occurred_at AS "occurredAt", j.conversation_id AS "conversationId", j.resource, j.change_kind AS "changeKind", COALESCE(j.payload_json, e.payload_json) AS "payloadJson" FROM cupola_sync_journal j LEFT JOIN cupola_events e ON e.host_epoch = j.host_epoch AND e.sequence = j.sequence WHERE j.host_epoch = ${hostEpoch} AND j.sequence > ${after} ORDER BY j.sequence LIMIT ${REPLAY_BATCH_ROWS}`,
          );
          const events: Array<HostEventEnvelope> = [];
          let expected = after;
          for (const row of rows) {
            if (expected + 1 !== row.sequence) return resync("replay_window_expired");
            // Canonical projections can recover a corrupt replay envelope.
            // Keep the row for diagnosis, but do not trap reconnects in a
            // permanent decode error. SQL/schema errors still propagate.
            const event = yield* journalEvent(row).pipe(
              Effect.catchTag("StoreDecodeError", () =>
                Effect.succeed(Option.none<HostEventEnvelope>()),
              ),
            );
            if (Option.isNone(event)) return resync("replay_window_expired");
            if (event.value.sequence !== row.sequence || event.value.hostEpoch !== hostEpoch) {
              return resync("replay_window_expired");
            }
            expected = row.sequence;
            events.push(event.value);
          }
          return { _tag: "Events", events } satisfies ReplayBatch;
        }),
      ),
    ),

    // crates/wonder-store/src/lib.rs append_event
    appendEvent: Effect.fn("SyncStore.appendEvent")(function* (event) {
      const payloadJson = yield* encodeHostEventEnvelope("appendEvent", event);
      yield* Sql.execute(
        "appendEvent",
        sql`INSERT INTO cupola_events (event_id, host_epoch, sequence, occurred_at, payload_json) VALUES (${event.eventId}, ${event.hostEpoch}, ${event.sequence}, ${event.occurredAt}, ${payloadJson}) ON CONFLICT(event_id) DO NOTHING`,
      );
      yield* Retention.pruneReplay(sql);
    }),

    // crates/wonder-store/src/lib.rs events_for_conversation
    eventsForConversation: Effect.fn("SyncStore.eventsForConversation")(function* (conversationId) {
      const payloads = yield* Sql.scalarAll(
        "eventsForConversation",
        Schema.String,
        sql`SELECT payload_json AS value FROM cupola_events WHERE json_extract(payload_json, '$.conversationId') = ${conversationId} ORDER BY sequence ASC`,
      );
      const events: Array<HostEventEnvelope> = [];
      for (const payload of payloads) {
        const event = yield* decodeHostEventEnvelope("eventsForConversation", payload);
        if (Option.getOrNull(event.conversationId) === conversationId) events.push(event);
      }
      return events;
    }),
  });
});

export const layer = Layer.effect(SyncStore, make);
