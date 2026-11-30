/**
 * Global replay budgets and periodic cleanup of records that can no longer be used
 * (`cupola_replay_retention`, `cupola_replay_usage`, and through their triggers `cupola_events`
 * and `cupola_sync_journal`; expired `cupola_sessions` and spent `cupola_action_nonces`).
 *
 * Ported from crates/wonder-store/src/retention.rs, one Rust function to one function. The pruning
 * functions are plain functions over a `SqlClient` because `SyncStore.commitEvent` prunes after its
 * commit; `RetentionStore` is the same functions as a service.
 *
 * Not ported: `prune_notification_receipts_batch` and `prune_orphaned_pending_notifications` (the
 * provider notification inbox is part of the chat pipeline, which is T3's), and
 * `reclaim_free_pages` / `convert_to_incremental_vacuum` (T3 owns the database file and its vacuum
 * mode: `persistence/Sqlite.ts`, `persistence/DatabaseMaintenance.ts`).
 *
 * Rust's `Store::connect` runs `prune_replay` and `run_periodic_cleanup` each time it opens the
 * database. Building this layer runs neither: the host calls them at startup and on its timers.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type StoreError, StoreRowNotFoundError } from "./Errors.ts";
import * as Sql from "./Sql.ts";

export const REPLAY_MAX_EVENTS = 100_000;
export const REPLAY_MAX_BYTES = 128 * 1024 * 1024;
export const REPLAY_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
export const PRUNE_BATCH = 256;
/**
 * How often the maintenance loop runs `runPeriodicCleanup`; the Rust `Store::connect` also runs it
 * once at startup.
 */
export const PERIODIC_CLEANUP_INTERVAL = Duration.minutes(10);
/**
 * A signed action is refused once its issue time is a minute away from the host clock, so a nonce
 * cannot be replayed two minutes after its claim. An hour leaves room for clock corrections.
 */
export const ACTION_NONCE_RETENTION_MS = 60 * 60 * 1000;
/** crates/wonder-api/src/pairing_protocol.rs PRUNE_AFTER_EXPIRY_MS */
export const PRUNE_AFTER_EXPIRY_MS = 10 * 60 * 1000;

/**
 * crates/wonder-store/src/retention.rs PeriodicCleanup
 *
 * Rust also reports `undeliverable_notifications` and `reclaimed_bytes`; neither cleanup is in this
 * store (see the file comment), so only these two counts remain.
 */
export interface PeriodicCleanup {
  readonly expiredSessions: number;
  readonly spentActionNonces: number;
}

/** crates/wonder-store/src/retention.rs ReplayStorageUsage */
export interface ReplayStorageUsage {
  readonly eventCount: number;
  readonly payloadBytes: number;
  readonly databaseBytes: number;
  readonly freelistBytes: number;
}

/** An `i64` counter or byte total that stays far below 2^53. */
const StoredI64 = Schema.Int.check(
  Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
);

const ReplayUsageRow = Schema.Struct({ eventCount: StoredI64, payloadBytes: StoredI64 });

// `SELECT event_count, payload_bytes FROM replay_usage WHERE singleton=1` with sqlx `fetch_one`.
const replayUsage = Effect.fn("RetentionStore.replayUsage")(function* (
  sql: SqlClient.SqlClient,
  operation: string,
) {
  const row = yield* Sql.optional(
    operation,
    ReplayUsageRow,
    sql`SELECT event_count AS "eventCount", payload_bytes AS "payloadBytes" FROM cupola_replay_usage WHERE singleton=1`,
  );
  if (Option.isNone(row)) return yield* new StoreRowNotFoundError({ operation });
  return row.value;
});

// crates/wonder-store/src/retention.rs prune_replay_batch
const pruneReplayBatch = Effect.fn("RetentionStore.pruneReplayBatch")((sql: SqlClient.SqlClient) =>
  Sql.transaction(
    sql,
    "pruneReplayBatch",
    Effect.gen(function* () {
      // A single statement avoids upgrading a stale read transaction to write.
      const ageRemoved = yield* Sql.affected(
        "pruneReplayBatch",
        sql`DELETE FROM cupola_replay_retention WHERE id IN (SELECT id FROM cupola_replay_retention WHERE retained_at < unixepoch() - ${REPLAY_MAX_AGE_SECONDS} ORDER BY retained_at, id LIMIT ${PRUNE_BATCH})`,
      );
      const { eventCount: count, payloadBytes: bytes } = yield* replayUsage(
        sql,
        "pruneReplayBatch",
      );
      const overflow = count > REPLAY_MAX_EVENTS || bytes > REPLAY_MAX_BYTES;
      if (overflow) {
        // Count-only overflow removes only the excess; byte overflow retires
        // one bounded prefix, which may intentionally leave spare capacity.
        const batch = Math.min(
          bytes > REPLAY_MAX_BYTES ? PRUNE_BATCH : Math.min(count - REPLAY_MAX_EVENTS, PRUNE_BATCH),
          PRUNE_BATCH - ageRemoved,
        );
        yield* Sql.execute(
          "pruneReplayBatch",
          sql`DELETE FROM cupola_replay_retention WHERE id IN (SELECT id FROM cupola_replay_retention ORDER BY id LIMIT ${batch})`,
        );
      }
      return ageRemoved === PRUNE_BATCH || overflow;
    }),
  ),
);

/**
 * Each writer lock deletes at most 256 rows; release it between batches so controls can commit
 * even after a long offline interval or an upgrade. Rust goes on to prune the provider
 * notification receipts, which are not in this store.
 */
// crates/wonder-store/src/retention.rs prune_replay
export const pruneReplay = Effect.fn("RetentionStore.pruneReplay")(function* (
  sql: SqlClient.SqlClient,
) {
  while (yield* pruneReplayBatch(sql)) {
    yield* Effect.yieldNow;
  }
});

/**
 * The exact count and byte cap, which writers may leave slack in (`pruneReplayOnWrite`): a read
 * only while under it.
 */
// crates/wonder-store/src/retention.rs enforce_replay_cap
export const enforceReplayCap = Effect.fn("RetentionStore.enforceReplayCap")(function* (
  sql: SqlClient.SqlClient,
) {
  const { eventCount: count, payloadBytes: bytes } = yield* replayUsage(sql, "enforceReplayCap");
  if (count > REPLAY_MAX_EVENTS || bytes > REPLAY_MAX_BYTES) {
    while (yield* pruneReplayBatch(sql)) {
      yield* Effect.yieldNow;
    }
  }
});

/**
 * Streaming writers may leave less than one prune batch of row slack; the one-second maintenance
 * pass enforces the exact cap (`enforceReplayCap`), and a pass every few minutes (and at startup)
 * the age (`pruneReplay`). The O(1) usage read avoids opening a writer transaction per token.
 * A byte overflow is still reclaimed immediately, including huge events.
 */
// crates/wonder-store/src/retention.rs prune_replay_on_write
export const pruneReplayOnWrite = Effect.fn("RetentionStore.pruneReplayOnWrite")(function* (
  sql: SqlClient.SqlClient,
) {
  const { eventCount: count, payloadBytes: bytes } = yield* replayUsage(sql, "pruneReplayOnWrite");
  if (bytes > REPLAY_MAX_BYTES) {
    yield* pruneReplay(sql);
  } else if (count >= REPLAY_MAX_EVENTS + PRUNE_BATCH) {
    yield* pruneReplayBatch(sql);
  }
});

/**
 * A committed event is publishable even if the following maintenance fails. Reporting a write
 * failure here would suppress delivery and make retry hit an already-consumed receipt. The
 * periodic cap/age passes retry cleanup; keep the failure visible without undoing the receipt.
 */
// crates/wonder-store/src/retention.rs prune_replay_after_commit
export const pruneReplayAfterCommit = Effect.fn("RetentionStore.pruneReplayAfterCommit")(
  (sql: SqlClient.SqlClient) =>
    pruneReplayOnWrite(sql).pipe(
      Effect.catch((error: StoreError) =>
        Effect.logWarning("Cupola replay cleanup deferred until maintenance").pipe(
          Effect.annotateLogs({ error }),
        ),
      ),
    ),
);

// crates/wonder-store/src/retention.rs delete_in_batches
const deleteInBatches = Effect.fn("RetentionStore.deleteInBatches")(function* (
  deleteBatch: Effect.Effect<number, StoreError>,
) {
  let removed = 0;
  for (;;) {
    const affected = yield* deleteBatch;
    removed += affected;
    if (affected < PRUNE_BATCH) return removed;
    yield* Effect.yieldNow;
  }
});

/** An expired session is refused already; its row only waits out the pairing grace before it goes. */
// crates/wonder-store/src/retention.rs prune_expired_sessions
const pruneExpiredSessions = Effect.fn("RetentionStore.pruneExpiredSessions")(
  (sql: SqlClient.SqlClient, nowMs: number) => {
    // Rust: `now_ms.saturating_sub(..)` on an i64. A JavaScript integer cannot reach that bound.
    const cutoff = String(nowMs - PRUNE_AFTER_EXPIRY_MS);
    return deleteInBatches(
      Sql.affected(
        "pruneExpiredSessions",
        sql`DELETE FROM cupola_sessions WHERE rowid IN (SELECT rowid FROM cupola_sessions WHERE expires_at_ms < CAST(${cutoff} AS INTEGER) LIMIT ${PRUNE_BATCH})`,
      ),
    );
  },
);

/**
 * Only the host's millisecond claim times are compared, as text of equal length so the index
 * serves the range.
 */
// crates/wonder-store/src/retention.rs prune_spent_action_nonces
const pruneSpentActionNonces = Effect.fn("RetentionStore.pruneSpentActionNonces")(
  (sql: SqlClient.SqlClient, nowMs: number) => {
    const cutoff = String(nowMs - ACTION_NONCE_RETENTION_MS);
    return deleteInBatches(
      Sql.affected(
        "pruneSpentActionNonces",
        sql`DELETE FROM cupola_action_nonces WHERE rowid IN (
               SELECT rowid FROM cupola_action_nonces
               WHERE used_at < ${cutoff} AND length(used_at) = length(${cutoff})
                 AND used_at NOT GLOB '*[^0-9]*'
               LIMIT ${PRUNE_BATCH})`,
      ),
    );
  },
);

/**
 * Expired sessions and spent nonces, in bounded batches. Rust then drops undeliverable provider
 * notifications and returns free pages to the disk; neither is in this store (see the file
 * comment), so `PeriodicCleanup` has only `expiredSessions` and `spentActionNonces`.
 */
// crates/wonder-store/src/retention.rs run_periodic_cleanup
export const runPeriodicCleanup = Effect.fn("RetentionStore.runPeriodicCleanup")(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
) {
  const expiredSessions = yield* pruneExpiredSessions(sql, nowMs);
  const spentActionNonces = yield* pruneSpentActionNonces(sql, nowMs);
  return { expiredSessions, spentActionNonces } satisfies PeriodicCleanup;
});

// One PRAGMA value with sqlx `fetch_one`; the column is named after the pragma.
const pragma = Effect.fn("RetentionStore.pragma")(function* (
  sql: SqlClient.SqlClient,
  name: "page_count" | "page_size" | "freelist_count",
) {
  const value = yield* Sql.scalarOptional(
    "replayStorageUsage",
    StoredI64,
    sql.unsafe(`SELECT ${name} AS value FROM pragma_${name}()`),
  );
  if (Option.isNone(value)) {
    return yield* new StoreRowNotFoundError({ operation: "replayStorageUsage" });
  }
  return value.value;
});

/** Rust builds this only for tests (`test-support`); it is the way to read the usage counters. */
// crates/wonder-store/src/retention.rs replay_storage_usage
export const replayStorageUsage = Effect.fn("RetentionStore.replayStorageUsage")(function* (
  sql: SqlClient.SqlClient,
) {
  const row = yield* replayUsage(sql, "replayStorageUsage");
  const pages = yield* pragma(sql, "page_count");
  const pageSize = yield* pragma(sql, "page_size");
  const free = yield* pragma(sql, "freelist_count");
  return {
    eventCount: row.eventCount,
    payloadBytes: row.payloadBytes,
    databaseBytes: pages * pageSize,
    freelistBytes: free * pageSize,
  } satisfies ReplayStorageUsage;
});

export class RetentionStore extends Context.Service<
  RetentionStore,
  {
    /** Removes everything past the replay age, then trims to the caps, in batches of 256. */
    readonly pruneReplay: Effect.Effect<void, StoreError>;
    /** Trims to the exact count and byte cap; only a read while under it. */
    readonly enforceReplayCap: Effect.Effect<void, StoreError>;
    /** What a writer runs after its commit: a byte overflow at once, a count overflow past the slack. */
    readonly pruneReplayOnWrite: Effect.Effect<void, StoreError>;
    /** `pruneReplayOnWrite` whose failure is logged and never fails the committed write. */
    readonly pruneReplayAfterCommit: Effect.Effect<void>;
    /** Deletes sessions expired past the pairing grace and nonces claimed over an hour ago. */
    readonly runPeriodicCleanup: (nowMs: number) => Effect.Effect<PeriodicCleanup, StoreError>;
    readonly replayStorageUsage: Effect.Effect<ReplayStorageUsage, StoreError>;
  }
>()("@cupola/store/Retention/RetentionStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return RetentionStore.of({
    pruneReplay: pruneReplay(sql),
    enforceReplayCap: enforceReplayCap(sql),
    pruneReplayOnWrite: pruneReplayOnWrite(sql),
    pruneReplayAfterCommit: pruneReplayAfterCommit(sql),
    runPeriodicCleanup: Effect.fn("RetentionStore.runPeriodicCleanup")((nowMs) =>
      runPeriodicCleanup(sql, nowMs),
    ),
    replayStorageUsage: replayStorageUsage(sql),
  });
});

export const layer = Layer.effect(RetentionStore, make);
