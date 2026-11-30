/**
 * crates/wonder-store/src/sync.rs `mod tests`. Each test carries its Rust name.
 *
 * The Rust fixture also seeds a Project thread, a message and an assistant message; chats are T3's,
 * so the fixture here is the owner device and the epoch. Where a Rust test changed a message to make
 * its journal trigger fire, the same journal row is written directly (`journalChange`).
 *
 * Not translated, nothing is left of them without the chat tables:
 * `a_delta_event_commits_beside_its_text_and_only_when_the_text_changed`,
 * `read_acknowledgement_preserves_newer_messages_and_survives_reopen`,
 * `read_acknowledgement_rejects_pruned_or_previous_epoch_snapshots`,
 * `snapshots_never_mix_projection_rows_or_cursor_across_commits`.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { DeviceStore } from "../src/Devices.ts";
import { RetentionStore } from "../src/Retention.ts";
import * as Sync from "../src/Sync.ts";
import { layerFile, layerMemory } from "../src/testing.ts";
import { count, temporaryDatabase } from "./helpers.ts";

const { SyncStore } = Sync;

// Rust `fixture`, less the chat rows.
const fixture = Effect.gen(function* () {
  const devices = yield* DeviceStore;
  const sync = yield* SyncStore;
  yield* devices.upsertOwnerDevice("owner", "Owner", "{}", "now");
  yield* sync.startEventEpoch("epoch");
});

// Rust `event`.
const event = (id: string): Sync.HostEventEnvelope => ({
  eventId: id,
  hostEpoch: "epoch",
  sequence: 999,
  occurredAt: "now",
  requestId: Option.none(),
  deviceId: Option.none(),
  conversationId: Option.some("chat"),
  messageId: Option.none(),
  threadId: Option.none(),
  turnId: Option.none(),
  itemId: Option.none(),
  approvalId: Option.none(),
  event: { type: "host_status", data: { state: "ready" } },
});

// Rust `events`.
const events = (batch: Sync.ReplayBatch): ReadonlyArray<Sync.HostEventEnvelope> =>
  batch._tag === "Events" ? batch.events : assert.fail(JSON.stringify(batch));

/** The journal row the Rust `sync_messages_update` trigger writes when a message of `chat` changes. */
const journalChange = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO cupola_sync_journal(host_epoch, occurred_at, conversation_id, resource, change_kind) SELECT host_epoch, 'now', 'chat', 'messages', 'update' FROM cupola_sync_state WHERE singleton = 1`;
});

/**
 * Rust's `Store::connect` prunes replay and runs the periodic cleanup every time it opens a
 * database. Building the layer does neither, so a test that reopens the store does it here.
 */
const pruneAsConnectDoes = Effect.gen(function* () {
  const retention = yield* RetentionStore;
  yield* retention.pruneReplay;
  yield* retention.runPeriodicCleanup(yield* Clock.currentTimeMillis);
});

describe("committed sync (crates/wonder-store/src/sync.rs)", () => {
  it.effect("device_presence_does_not_invalidate_chats_but_identity_changes_do", () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      yield* Effect.gen(function* () {
        const store = yield* DeviceStore;
        const sync = yield* SyncStore;
        yield* sync.startEventEpoch("presence-test");
        yield* store.upsertOwnerDevice("owner", "Phone", "{}", "0");
        const original = yield* sync.committedSequence("presence-test");
        for (let n = 1; n < 100; n++) {
          assert.isTrue(yield* store.touchOwnerDevice("owner", String(n)));
        }
        assert.strictEqual(yield* sync.committedSequence("presence-test"), original);
        assert.deepStrictEqual((yield* store.listOwnerDevices)[0]!.lastSeenAt, Option.some("99"));
        yield* store.renameOwnerDevice("owner", "Renamed phone");
        const renamed = yield* sync.committedSequence("presence-test");
        assert.isTrue(renamed > original);
        yield* store.renameOwnerDevice("owner", "Renamed phone");
        assert.strictEqual(yield* sync.committedSequence("presence-test"), renamed);
        yield* store.upsertOwnerDeviceWithExpiration(
          "owner",
          "Renamed phone",
          "{}",
          Option.some(1000),
          "100",
        );
        const renewed = yield* sync.committedSequence("presence-test");
        assert.isTrue(renewed > renamed);
        yield* store.revokeOwnerDevice("owner", "101");
        assert.isTrue((yield* sync.committedSequence("presence-test")) > renewed);
      }).pipe(Effect.provide(layerFile(filename)));
    }).pipe(Effect.scoped),
  );

  // Rust updates a message inside the transaction and reads it back after the reopen, then reads a
  // conversation snapshot: those are chat rows. The journal row the update's trigger writes is
  // written directly; what is kept is that the allocated sequence is visible only inside the open
  // transaction, is gone after the connection closes without COMMIT, and replays once committed.
  it.effect("projection_and_invalidation_commit_or_rollback_together", () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      yield* Effect.gen(function* () {
        const writer = yield* SqlClient.SqlClient;
        yield* fixture;
        // A second connection, as Rust's pool gives `committed_sequence` while `tx` is open.
        yield* Effect.gen(function* () {
          const outside = yield* SyncStore;
          yield* writer.unsafe("BEGIN IMMEDIATE").raw;
          yield* journalChange.pipe(Effect.provideService(SqlClient.SqlClient, writer));
          const inside = yield* writer<{
            readonly last_sequence: number;
          }>`SELECT last_sequence FROM cupola_sync_state`;
          assert.strictEqual(inside[0]!.last_sequence, 1);
          assert.strictEqual(yield* outside.committedSequence("epoch"), 0);
          // `Layer.fresh`: a nested layer would otherwise reuse the services already built.
        }).pipe(Effect.provide(Layer.fresh(layerFile(filename))));
        // Leaving this scope closes the writer's connection with its transaction open: Rust's
        // `drop(tx)` and `pool.close()`, modelling cancellation or a crash before COMMIT.
      }).pipe(Effect.provide(layerFile(filename)));
      yield* Effect.gen(function* () {
        yield* pruneAsConnectDoes;
        const reopened = yield* SyncStore;
        assert.strictEqual(yield* reopened.committedSequence("epoch"), 0);
        yield* journalChange;
        assert.strictEqual(yield* reopened.committedSequence("epoch"), 1);
        const replay = events(yield* reopened.replayBatch("epoch", 0));
        assert.strictEqual(replay.length, 1);
        assert.deepStrictEqual(replay[0]!.conversationId, Option.some("chat"));
        assert.isTrue(
          replay[0]!.event.type === "activity" &&
            replay[0]!.event.data.category === "projection_changed",
        );
      }).pipe(Effect.provide(layerFile(filename)));
    }).pipe(Effect.scoped),
  );

  // Rust's projection write is a message update. The device table has the same kind of journal
  // trigger and is in this store, so the aborted projection write here is a device rename.
  it.effect("journal_write_failure_aborts_the_projection_write", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const devices = yield* DeviceStore;
      const sync = yield* SyncStore;
      yield* fixture;
      yield* sql.unsafe(
        "CREATE TRIGGER fail_journal BEFORE INSERT ON cupola_sync_journal BEGIN SELECT RAISE(ABORT, 'injected journal failure'); END",
      ).raw;
      const write = yield* Effect.exit(
        sql`UPDATE cupola_devices SET label = 'lost' WHERE id = 'owner'`,
      );
      assert.strictEqual(write._tag, "Failure");
      const renamed = yield* Effect.exit(devices.renameOwnerDevice("owner", "lost"));
      assert.strictEqual(renamed._tag, "Failure");
      assert.strictEqual((yield* devices.listOwnerDevices)[0]!.label, "Owner");
      assert.strictEqual(yield* sync.committedSequence("epoch"), 0);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("concurrent_publishers_allocate_only_committed_sequences", () =>
    Effect.gen(function* () {
      const sync = yield* SyncStore;
      yield* fixture;
      const workers = [];
      for (let i = 0; i < 40; i++) {
        workers.push(
          yield* Effect.forkChild(
            Effect.gen(function* () {
              if (i % 2 === 0) yield* Effect.yieldNow;
              return yield* sync.commitEvent(event(`event-${i}`));
            }),
          ),
        );
      }
      for (const worker of workers) yield* Fiber.join(worker);
      const replay = events(yield* sync.replayBatch("epoch", 0));
      assert.strictEqual(replay.length, 40);
      assert.deepStrictEqual(
        replay.map((e) => e.sequence),
        Array.from({ length: 40 }, (_, i) => i + 1),
      );
      const duplicate = yield* Effect.exit(sync.commitEvent(event("event-0")));
      assert.strictEqual(duplicate._tag, "Failure");
      assert.strictEqual(yield* sync.committedSequence("epoch"), 40);
      const next = yield* sync.commitEvent(event("next"));
      assert.strictEqual(next.sequence, 41);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Rust holds the writer on one pooled connection and reads `replay_batch` on another, which sees
  // nothing uncommitted. T3's client is one connection that every statement waits its turn on, so
  // a read cannot run beside the open transaction at all: here the reader, like the publisher, is
  // shown to wait for the commit, and what it then returns is committed and gap-free.
  it.effect("delayed_publisher_and_missing_broadcast_do_not_omit_commits", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* SyncStore;
      yield* fixture;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // Hold the SQLite writer after N is allocated. N+1 cannot commit first.
      const holder = yield* sql
        .withTransaction(
          journalChange.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const later = yield* Effect.forkChild(sync.commitEvent(event("later")), {
        startImmediately: true,
      });
      const reader = yield* Effect.forkChild(sync.replayBatch("epoch", 0), {
        startImmediately: true,
      });
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      assert.isUndefined(reader.pollUnsafe());
      assert.isUndefined(later.pollUnsafe());
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      assert.strictEqual((yield* Fiber.join(later)).sequence, 2);
      const seen = events(yield* Fiber.join(reader));
      assert.isTrue(seen.length >= 1);
      assert.deepStrictEqual(
        seen.map((e) => e.sequence),
        seen.map((_, i) => i + 1),
      );
      // No broadcast was sent, yet reconnect sees both committed entries.
      assert.strictEqual(events(yield* sync.replayBatch("epoch", 0)).length, 2);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("replay_detects_interior_tail_empty_future_and_epoch_gaps", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* SyncStore;
      yield* fixture;
      assert.deepStrictEqual(yield* sync.replayBatch("old", 0), {
        _tag: "Resync",
        reason: "epoch_changed",
      });
      assert.strictEqual((yield* sync.replayBatch("epoch", 1))._tag, "Resync");
      for (let i = 0; i < 3; i++) yield* sync.commitEvent(event(String(i)));
      yield* sql`DELETE FROM cupola_sync_journal WHERE sequence = 2`;
      assert.strictEqual((yield* sync.replayBatch("epoch", 0))._tag, "Resync");
      yield* sql`DELETE FROM cupola_sync_journal WHERE sequence = 3`;
      assert.strictEqual((yield* sync.replayBatch("epoch", 2))._tag, "Resync");
      yield* sql`DELETE FROM cupola_sync_journal`;
      assert.strictEqual((yield* sync.replayBatch("epoch", 0))._tag, "Resync");
      assert.deepStrictEqual(events(yield* sync.replayBatch("epoch", 3)), []);
      yield* sync.startEventEpoch("new");
      assert.strictEqual(yield* sync.committedSequence("new"), 3);
      assert.strictEqual((yield* sync.replayBatch("new", 0))._tag, "Resync");
      assert.deepStrictEqual(events(yield* sync.replayBatch("new", 3)), []);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("a_committed_event_payload_is_stored_once_and_replays_unchanged", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* SyncStore;
      yield* fixture;
      const committed = [];
      for (let i = 0; i < 3; i++) committed.push(yield* sync.commitEvent(event(String(i))));
      assert.deepStrictEqual(
        [
          yield* count("cupola_sync_journal", "payload_json IS NOT NULL"),
          yield* count("cupola_events"),
        ],
        [0, 3],
        "the journal must not keep a second payload copy",
      );
      const replay = events(yield* sync.replayBatch("epoch", 0));
      assert.deepStrictEqual(replay, committed);
      assert.deepStrictEqual(
        yield* Effect.forEach(replay, (e) => Sync.encodeHostEventEnvelope("test", e)),
        yield* Effect.forEach(committed, (e) => Sync.encodeHostEventEnvelope("test", e)),
      );
      // A journal entry whose payload is gone is a window gap, not a
      // projection invalidation.
      yield* sql`DELETE FROM cupola_events WHERE sequence = 2`;
      assert.strictEqual((yield* sync.replayBatch("epoch", 0))._tag, "Resync");
      assert.strictEqual(events(yield* sync.replayBatch("epoch", 2)).length, 1);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Rust also checks the chat message is untouched; that row is T3's.
  it.effect("oversized_replay_is_rejected_before_json_decode_without_changing_history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* SyncStore;
      yield* fixture;
      // Fewer characters than the budget, but more UTF-8 bytes. Invalid JSON
      // also proves the preflight happens before any payload is decoded.
      const payload = "🧪".repeat(Sync.EVENT_FRAME_MAX_BYTES / 4 + 1);
      yield* sql`INSERT INTO cupola_sync_journal(host_epoch, occurred_at, payload_json) VALUES ('epoch', 'now', ${payload})`;
      assert.strictEqual((yield* sync.replayBatch("epoch", 0))._tag, "Resync");
      const stored = yield* sql<{
        readonly payload_json: string;
      }>`SELECT payload_json FROM cupola_sync_journal WHERE sequence=1`;
      assert.isTrue(
        stored[0]!.payload_json === payload,
        "snapshot recovery must not delete retained data",
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  // Rust makes the 1030 journal rows with 1030 message updates and ends by checking the chat's
  // snapshot is gone; the rows are written directly and the snapshot is T3's.
  it.effect("retained_window_is_bounded_and_reset_erases_journal_payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const devices = yield* DeviceStore;
      const retention = yield* RetentionStore;
      const sync = yield* SyncStore;
      yield* fixture;
      for (let i = 0; i < 1030; i++) yield* journalChange;
      yield* sql`UPDATE cupola_replay_retention SET retained_at=0 WHERE source='journal' AND CAST(source_id AS INTEGER)<=6`;
      yield* retention.pruneReplay;
      assert.strictEqual((yield* sync.replayBatch("epoch", 0))._tag, "Resync");
      let cursor = 6;
      const replay: Array<Sync.HostEventEnvelope> = [];
      for (;;) {
        const batch = events(yield* sync.replayBatch("epoch", cursor));
        assert.isTrue(batch.length <= 256);
        if (batch.length === 0) break;
        cursor = batch[batch.length - 1]!.sequence;
        replay.push(...batch);
      }
      assert.strictEqual(replay.length, 1024);
      yield* devices.resetWorkspace("owner", "now");
      const rows = yield* sql<{
        readonly resource: string | null;
        readonly payload_json: string | null;
      }>`SELECT resource, payload_json FROM cupola_sync_journal`;
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0]!.resource, "workspace");
      assert.isNull(rows[0]!.payload_json);
    }).pipe(Effect.provide(layerMemory)),
  );
});

describe("the event ledger (crates/wonder-store/src/lib.rs)", () => {
  // Not a Rust test: the stored payload is byte for byte what serde_json writes for
  // `HostEventEnvelope` (every `Option` field present as null, struct field order, `type` then
  // `data`), and the sequence in it is the allocated one.
  it.effect("a committed payload is the Rust host's JSON", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* SyncStore;
      yield* fixture;
      const committed = yield* sync.commitEvent({
        ...event("one"),
        event: { type: "activity", data: { category: "c", state: "s", detail: Option.none() } },
      });
      assert.strictEqual(committed.sequence, 1);
      const rows = yield* sql<{
        readonly payload_json: string;
      }>`SELECT payload_json FROM cupola_events WHERE event_id = 'one'`;
      assert.strictEqual(
        rows[0]!.payload_json,
        '{"eventId":"one","hostEpoch":"epoch","sequence":1,"occurredAt":"now","requestId":null,"deviceId":null,"conversationId":"chat","messageId":null,"threadId":null,"turnId":null,"itemId":null,"approvalId":null,"event":{"type":"activity","data":{"category":"c","state":"s"}}}',
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: serde's `alias` names, absent `Option` fields, a `null` detail and unknown
  // fields decode as the Rust struct does; a u64 above 2^53 - 1 and a repeated field are refused.
  it.effect("an envelope decodes as serde does", () =>
    Effect.gen(function* () {
      const decoded = yield* Sync.decodeHostEventEnvelope(
        "test",
        '{"event_id":"e","host_epoch":"epoch","sequence":9007199254740991,"occurred_at":"now","conversation_id":"chat","extra":1,"event":{"type":"activity","data":{"category":"c","state":"s","detail":null}}}',
      );
      assert.deepStrictEqual(decoded, {
        ...event("e"),
        sequence: Number.MAX_SAFE_INTEGER,
        event: { type: "activity", data: { category: "c", state: "s", detail: Option.none() } },
      });
      for (const payload of [
        '{"eventId":"e","hostEpoch":"epoch","sequence":9007199254740992,"occurredAt":"now","event":{"type":"host_status","data":{"state":"ready"}}}',
        '{"eventId":"e","hostEpoch":"epoch","sequence":-1,"occurredAt":"now","event":{"type":"host_status","data":{"state":"ready"}}}',
        '{"eventId":"e","event_id":"e","hostEpoch":"epoch","sequence":1,"occurredAt":"now","event":{"type":"host_status","data":{"state":"ready"}}}',
        '{"eventId":"e","hostEpoch":"epoch","sequence":1,"occurredAt":"now","event":{"type":"unknown_kind","data":{}}}',
        "not json",
      ]) {
        const error = yield* Effect.flip(Sync.decodeHostEventEnvelope("test", payload));
        assert.strictEqual(error._tag, "StoreDecodeError");
      }
    }),
  );

  // Not a Rust test: a projection row replays as the activity the Rust host builds for it;
  // serde_json writes the detail's keys sorted.
  it.effect("a projection row replays as projection_changed", () =>
    Effect.gen(function* () {
      const sync = yield* SyncStore;
      yield* fixture;
      yield* journalChange;
      assert.deepStrictEqual(events(yield* sync.replayBatch("epoch", 0)), [
        {
          ...event("projection:epoch:1"),
          sequence: 1,
          event: {
            type: "activity",
            data: {
              category: "projection_changed",
              state: "updated",
              detail: Option.some('{"change":"update","resource":"messages"}'),
            },
          },
        },
      ]);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: a stored envelope that no longer decodes, or is not text, asks for a resync
  // instead of failing every reconnect (the `Decode` / `ColumnDecode` arm of `replay_batch`).
  it.effect("a corrupt replay payload is a resync, not an error", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* SyncStore;
      yield* fixture;
      yield* sync.commitEvent(event("one"));
      assert.strictEqual(events(yield* sync.replayBatch("epoch", 0)).length, 1);
      for (const corrupt of ["'{}'", "x'7b7d'"]) {
        yield* sql.unsafe(`UPDATE cupola_events SET payload_json = ${corrupt}`).raw;
        assert.deepStrictEqual(yield* sync.replayBatch("epoch", 0), {
          _tag: "Resync",
          reason: "replay_window_expired",
        });
      }
      assert.strictEqual(yield* count("cupola_events"), 1);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test (wonderd's history tests use these two through chat fixtures): the legacy
  // insert keeps the first copy of an event id, and the read returns one chat's events in order.
  it.effect("append_event and events_for_conversation", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* SyncStore;
      yield* sync.appendEvent({ ...event("b"), sequence: 2 });
      yield* sync.appendEvent({ ...event("a"), sequence: 1 });
      yield* sync.appendEvent({ ...event("a"), sequence: 7 });
      yield* sync.appendEvent({
        ...event("other"),
        sequence: 3,
        conversationId: Option.some("elsewhere"),
      });
      yield* sync.appendEvent({ ...event("none"), sequence: 4, conversationId: Option.none() });
      assert.deepStrictEqual(yield* sync.eventsForConversation("chat"), [
        { ...event("a"), sequence: 1 },
        { ...event("b"), sequence: 2 },
      ]);
      assert.deepStrictEqual(yield* sync.eventsForConversation("missing"), []);
      yield* sql`UPDATE cupola_events SET payload_json = '{"conversationId":"chat"}' WHERE event_id = 'b'`;
      const error = yield* Effect.flip(sync.eventsForConversation("chat"));
      assert.strictEqual(error._tag, "StoreDecodeError");
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: an epoch that is not the active one cannot publish, and nothing is allocated.
  it.effect("commit_event refuses an inactive epoch", () =>
    Effect.gen(function* () {
      const sync = yield* SyncStore;
      yield* fixture;
      const error = yield* Effect.flip(sync.commitEvent({ ...event("x"), hostEpoch: "inactive" }));
      assert.strictEqual(error._tag, "StoreProtocolError");
      assert.strictEqual(error.message, "event epoch is not active");
      assert.strictEqual(yield* sync.committedSequence("epoch"), 0);
      const missing = yield* Effect.flip(sync.committedSequence("inactive"));
      assert.strictEqual(missing._tag, "StoreRowNotFoundError");
    }).pipe(Effect.provide(layerMemory)),
  );
});
