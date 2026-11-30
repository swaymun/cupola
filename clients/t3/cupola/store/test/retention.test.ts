/**
 * crates/wonder-store/src/retention.rs `mod tests`. Each test carries its Rust name.
 *
 * Not translated, nothing is left of them here:
 * `notification_receipts_expire_with_replay_retention`,
 * `orphaned_pending_notifications_are_dropped_once_stale` and
 * `stale_rows_for_archived_sub_agent_chats_are_retired` (the provider notification inbox and its
 * receipts belong to the chat pipeline, which is T3's);
 * `free_pages_are_returned_to_the_disk` and `new_databases_start_with_incremental_vacuuming`
 * (T3 owns the database file and its vacuum mode).
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DeviceStore } from "../src/Devices.ts";
import * as Retention from "../src/Retention.ts";
import * as Sync from "../src/Sync.ts";
import { layerFile, layerMemory } from "../src/testing.ts";
import { count, temporaryDatabase } from "./helpers.ts";

const { RetentionStore, REPLAY_MAX_EVENTS, REPLAY_MAX_BYTES, PRUNE_BATCH } = Retention;
const { SyncStore } = Sync;

/** `rows` projection rows in the journal of `epoch`, as the Rust tests insert them. */
const journalRows = Effect.fn("journalRows")(function* (rows: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<${rows}) INSERT INTO cupola_sync_journal(host_epoch,occurred_at,resource,change_kind) SELECT 'epoch','now','messages','update' FROM n`;
});

describe("replay retention and cleanup (crates/wonder-store/src/retention.rs)", () => {
  // Once a write commits, failure of optional replay maintenance must not
  // report that the durable event/delta failed.
  // Rust also streams an assistant delta with its event and retries it; the delta projection is
  // T3's, so only the published event is kept (one persisted event, not two).
  it.effect("cleanup_failure_does_not_disguise_committed_events_and_deltas", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* RetentionStore;
      const sync = yield* SyncStore;
      yield* sync.startEventEpoch("epoch");
      yield* journalRows(REPLAY_MAX_EVENTS + PRUNE_BATCH - 1);
      yield* sql.unsafe(
        "CREATE TRIGGER refuse_cleanup BEFORE DELETE ON cupola_replay_retention BEGIN SELECT RAISE(ABORT,'fixture cleanup failure'); END",
      ).raw;
      const published = yield* Sync.decodeHostEventEnvelope(
        "test",
        '{"eventId":"published","hostEpoch":"epoch","sequence":0,"occurredAt":"now","conversationId":"chat","threadId":"thread","turnId":"turn","itemId":"item","event":{"type":"assistant_delta","data":{"text":"delta"}}}',
      );
      const commit = yield* Effect.exit(sync.commitEvent(published));
      assert.strictEqual(
        yield* count("cupola_events", "event_id IN ('published','streamed')"),
        1,
        "the write actually committed",
      );
      assert.strictEqual(commit._tag, "Success", "committed writes must succeed");
      // The cleanup was attempted and refused: the journal is still over the writers' slack.
      assert.isTrue(
        (yield* retention.replayStorageUsage).eventCount >= REPLAY_MAX_EVENTS + PRUNE_BATCH,
      );
      yield* sql.unsafe("DROP TRIGGER refuse_cleanup").raw;
      yield* retention.enforceReplayCap;
      assert.isTrue((yield* retention.replayStorageUsage).eventCount <= REPLAY_MAX_EVENTS);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Rust also keeps an undelivered chat message and its history entry through all of this; those
  // rows are T3's. Its closing `eprintln!` of the measured sizes is not an assertion.
  // In memory: the Rust test's file was for the sizes it prints, not asserted here, and writing and
  // journaling the 128 MiB record to disk made this test's time follow the box's disk (up to 20 s).
  it.effect("global_count_bytes_age_and_expiry_preserve_canonical_history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const devices = yield* DeviceStore;
      const retention = yield* RetentionStore;
      const sync = yield* SyncStore;
      yield* devices.upsertOwnerDevice("owner", "Owner", "{}", "now");
      yield* sync.startEventEpoch("epoch");
      yield* journalRows(100100);
      yield* retention.pruneReplayOnWrite;
      assert.strictEqual(
        (yield* retention.replayStorageUsage).eventCount,
        REPLAY_MAX_EVENTS + 100,
      );
      yield* journalRows(156);
      yield* retention.pruneReplayOnWrite;
      assert.strictEqual((yield* retention.replayStorageUsage).eventCount, REPLAY_MAX_EVENTS);
      yield* retention.pruneReplay;
      assert.strictEqual((yield* retention.replayStorageUsage).eventCount, REPLAY_MAX_EVENTS);
      assert.strictEqual((yield* sync.replayBatch("epoch", 0))._tag, "Resync");
      // A single oversized record must also be evictable, without special cleanup.
      const large = `{"padding":"${"x".repeat(REPLAY_MAX_BYTES + 1)}"}`;
      yield* sql`INSERT INTO cupola_events(event_id,host_epoch,sequence,occurred_at,payload_json) VALUES ('large','older',1,'now',${large})`;
      yield* retention.pruneReplayOnWrite;
      const bounded = yield* retention.replayStorageUsage;
      assert.isTrue(bounded.payloadBytes <= REPLAY_MAX_BYTES, String(bounded.payloadBytes));
      assert.isTrue(bounded.eventCount <= REPLAY_MAX_EVENTS);
      yield* sync.startEventEpoch("new");
      yield* sql`INSERT INTO cupola_sync_journal(host_epoch,occurred_at,resource,change_kind) VALUES ('new','now','messages','update')`;
      yield* sql`UPDATE cupola_replay_retention SET retained_at=unixepoch()-604801`;
      yield* retention.pruneReplay;
      const finalUsage = yield* retention.replayStorageUsage;
      assert.strictEqual(finalUsage.eventCount, 0);
      assert.strictEqual(finalUsage.payloadBytes, 0);
    }).pipe(Effect.provide(layerMemory)),
  );

  // The one-second pass enforces the exact cap writers leave slack in, and
  // only reads while under it; the week's age goes with the slower pass.
  it.effect("the_cap_pass_trims_to_the_cap_and_leaves_age_to_the_slower_pass", () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* RetentionStore;
        const sync = yield* SyncStore;
        yield* sync.startEventEpoch("epoch");
        yield* journalRows(REPLAY_MAX_EVENTS + 100);
        // Within the slack a write leaves.
        yield* retention.pruneReplayOnWrite;
        const eventCount = retention.replayStorageUsage.pipe(Effect.map((u) => u.eventCount));
        assert.strictEqual(yield* eventCount, REPLAY_MAX_EVENTS + 100);
        yield* retention.enforceReplayCap;
        assert.strictEqual(yield* eventCount, REPLAY_MAX_EVENTS);
        yield* sql`UPDATE cupola_replay_retention SET retained_at=unixepoch()-604801 WHERE id IN (SELECT id FROM cupola_replay_retention ORDER BY id LIMIT 10)`;
        yield* retention.enforceReplayCap;
        assert.strictEqual(yield* eventCount, REPLAY_MAX_EVENTS, "under the cap: nothing removed");
        yield* retention.pruneReplay;
        assert.strictEqual(yield* eventCount, REPLAY_MAX_EVENTS - 10);
      }).pipe(Effect.provide(layerFile(filename)));
    }).pipe(Effect.scoped),
  );

  // Expired sessions go once past the pairing grace and spent nonces once
  // no signed action could reuse them, in bounded batches.
  it.effect("expired_sessions_and_spent_nonces_are_cleaned_up", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DeviceStore;
      const retention = yield* RetentionStore;
      yield* store.upsertOwnerDevice("owner", "Owner", "{}", "now");
      const now = 1_800_000_000_000;
      const grace = Retention.PRUNE_AFTER_EXPIRY_MS;
      for (let n = 0; n < PRUNE_BATCH + 5; n++) {
        yield* store.insertSession(`old-${n}`, "owner", "csrf", now - grace - 1, "now");
      }
      for (const [token, expires] of [
        ["in-grace", now - grace + 1_000],
        ["live", now + 3_600_000],
      ] as const) {
        yield* store.insertSession(token, "owner", "csrf", expires, "now");
      }
      for (let n = 0; n < PRUNE_BATCH + 5; n++) {
        assert.isTrue(
          yield* store.claimActionNonce(
            `spent-${n}`,
            String(now - Retention.ACTION_NONCE_RETENTION_MS - 1),
          ),
        );
      }
      for (const [nonce, used] of [
        ["recent", String(now - 60_000)],
        ["foreign", "now"],
      ] as const) {
        assert.isTrue(yield* store.claimActionNonce(nonce, used));
      }
      const cleanup = yield* retention.runPeriodicCleanup(now);
      assert.strictEqual(cleanup.expiredSessions, PRUNE_BATCH + 5);
      assert.strictEqual(cleanup.spentActionNonces, PRUNE_BATCH + 5);
      const sessions = yield* sql<{
        readonly token_hash: string;
      }>`SELECT token_hash FROM cupola_sessions`;
      assert.deepStrictEqual(sessions.map((row) => row.token_hash).sort(), ["in-grace", "live"]);
      const nonces = yield* sql<{ readonly nonce: string }>`SELECT nonce FROM cupola_action_nonces`;
      assert.deepStrictEqual(nonces.map((row) => row.nonce).sort(), ["foreign", "recent"]);
      // A recent nonce still refuses a replay.
      assert.isFalse(yield* store.claimActionNonce("recent", String(now)));
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: the ledger follows its rows. Deleting a ledger row deletes the event or
  // journal row it stands for, and the usage counters return to zero.
  it.effect("the retention ledger and its usage follow events and journal rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* RetentionStore;
      const sync = yield* SyncStore;
      const empty = yield* retention.replayStorageUsage;
      assert.strictEqual(empty.eventCount, 0);
      assert.strictEqual(empty.payloadBytes, 0);
      assert.isTrue(empty.databaseBytes > 0 && empty.freelistBytes >= 0);
      yield* sync.startEventEpoch("epoch");
      yield* sql`INSERT INTO cupola_events(event_id,host_epoch,sequence,occurred_at,payload_json) VALUES ('e','epoch',1,'now','"é"')`;
      yield* sql`INSERT INTO cupola_sync_journal(host_epoch,occurred_at,conversation_id,resource,change_kind) VALUES ('epoch','now','chat','messages','update')`;
      // 4 bytes of UTF-8 (the payload must be JSON: the conversation index reads it), and 512 + the lengths of 'chat', 'messages' and 'update'.
      const usage = yield* retention.replayStorageUsage;
      assert.strictEqual(usage.eventCount, 2);
      assert.strictEqual(usage.payloadBytes, 4 + 512 + 4 + 8 + 6);
      yield* sql`UPDATE cupola_events SET payload_json = '"a"' WHERE event_id = 'e'`;
      assert.strictEqual((yield* retention.replayStorageUsage).payloadBytes, 3 + 530);
      yield* sql`DELETE FROM cupola_replay_retention`;
      assert.strictEqual(yield* count("cupola_events"), 0);
      assert.strictEqual(yield* count("cupola_sync_journal"), 0);
      const after = yield* retention.replayStorageUsage;
      assert.strictEqual(after.eventCount, 0);
      assert.strictEqual(after.payloadBytes, 0);
    }).pipe(Effect.provide(layerMemory)),
  );
});
