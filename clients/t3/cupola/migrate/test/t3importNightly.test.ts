/**
 * Import chats from T3 Code, against a home written by T3 Code Nightly itself
 * (`fixtures/t3-nightly/statev2.sqlite`, rebuilt by `fixtures/t3-nightly/build.sh`): the installed
 * Nightly server on a throwaway home, Projects and threads made with its own CLI, turns answered by
 * a scripted stand-in agent.
 *
 * The fixture was 19 migrations ahead of T3 Code v0.1.10. T3 Code v0.1.11 (102 migrations) passed
 * it (100), and no T3 Code is ahead of v0.1.11 as this is written, so there is no real home to
 * record that is newer than this server. The home as it is now proves the older path on a schema
 * between two stable releases; the newer path runs on the same home brought to this server's
 * schema by T3's own migrator and then given what a later T3 Code adds (`laterT3Code`). Rebuild
 * the fixture when Nightly is ahead again (fixtures/t3-nightly/README.md).
 *
 * The home has four Projects (Attic removed in T3 Code) and five chats (Old boxes deleted with
 * Attic). "Plan the spring beds" has three turns: a tool call, a plan and a file change.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { migrationManifest } from "t3/src/persistence/Migrations.ts";
import * as Sqlite from "t3/src/persistence/Sqlite.ts";

import * as T3Import from "../src/t3import.ts";
import { cupolaLayer } from "./support/t3importFixture.ts";

const FIXTURE = NodePath.join(import.meta.dirname, "fixtures", "t3-nightly", "statev2.sqlite");

const scratch = (name: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), `cupola-t3nightly-${name}-`))),
    (dir) => Effect.sync(() => NodeFs.rmSync(dir, { recursive: true, force: true })),
  );

type Row = Record<string, string | number | null>;

/** Rows of a T3 database file, read with plain SQLite (no T3 store in between). */
function rows(databasePath: string, query: string, ...values: Array<string>): Array<Row> {
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    return database.prepare(query).all(...values) as Array<Row>;
  } finally {
    database.close();
  }
}

/** A copy of the Nightly home in `dir`, changed by `statements` first (to stage a skip). */
function nightlyHome(dir: string, statements: ReadonlyArray<string> = []) {
  const home = NodePath.join(dir, "home");
  const databasePath = T3Import.t3DatabasePath(home);
  NodeFs.mkdirSync(NodePath.dirname(databasePath), { recursive: true });
  NodeFs.copyFileSync(FIXTURE, databasePath);
  if (statements.length > 0) {
    const database = new NodeSqlite.DatabaseSync(databasePath);
    try {
      for (const statement of statements) database.exec(statement);
    } finally {
      database.close();
    }
  }
  const threads = rows(
    databasePath,
    "SELECT thread_id, title FROM orchestration_v2_projection_threads ORDER BY title",
  );
  const threadId = (title: string) => {
    const found = threads.find((thread) => thread["title"] === title);
    if (found === undefined) throw new Error(`The Nightly fixture has no thread titled ${title}`);
    return String(found["thread_id"]);
  };
  return { home, databasePath, threadId };
}

/** What a person sees of a thread: its runs, messages and turn items, as stored. */
const THREAD_TABLES = [
  ["runs", "SELECT run_id AS id, ordinal, status FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY run_id"],
  [
    "messages",
    "SELECT message_id AS id, role, json_extract(payload_json, '$.text') AS text FROM orchestration_v2_projection_messages WHERE thread_id = ? ORDER BY message_id",
  ],
  [
    "turn items",
    "SELECT turn_item_id AS id, type, status, ordinal FROM orchestration_v2_projection_turn_items WHERE thread_id = ? ORDER BY turn_item_id",
  ],
] as const;

const CHATS = ["Plan the spring beds", "Ridge loop", "Seed order", "Sunday soup"];

const KNOWN_MIGRATION = Math.max(...migrationManifest.map(([id]) => id));
const recordedMigrations = (databasePath: string) =>
  rows(databasePath, "SELECT migration_id FROM effect_sql_migrations").map((row) => Number(row["migration_id"]));

/**
 * Makes the home one a later T3 Code wrote: T3's own migrator brings it to this server's schema
 * (what opening it in this T3 Code does), then it gets what later migrations add beside the tables
 * the import reads: a migration this server lacks, a table, and a column on a table the import reads.
 */
const laterT3Code = Effect.fn("test.laterT3Code")(function* (databasePath: string) {
  yield* Effect.void.pipe(
    Effect.provide(Sqlite.layerFromPath(databasePath).pipe(Layer.provide(NodeServices.layer))),
  );
  const database = new NodeSqlite.DatabaseSync(databasePath);
  try {
    database.exec(`
      CREATE TABLE a_later_t3_code_table (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);
      ALTER TABLE orchestration_v2_projection_threads ADD COLUMN a_later_t3_code_column TEXT;
      INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${KNOWN_MIGRATION + 1}, 'ALaterT3Code');
    `);
  } finally {
    database.close();
  }
});

describe("Import chats from a T3 Code Nightly home", () => {
  const bringsEveryChat = Effect.fn("test.bringsEveryChat")(function* (name: string, schema: "older" | "newer") {
    const dir = yield* scratch(name);
    const { home, databasePath, threadId } = nightlyHome(dir);
    const cupolaPath = NodePath.join(dir, "cupola.sqlite");
    const input = { t3Home: home, attachmentsDir: NodePath.join(dir, "attachments"), scratchDir: dir };

    // The home is what the test says it is, beside this server's migration list.
    if (schema === "newer") {
      yield* laterT3Code(databasePath);
      assert.isAbove(Math.max(...recordedMigrations(databasePath)), KNOWN_MIGRATION);
    } else {
      // T3 Code Nightly 0.1.11-nightly.20261119.4941 had run 100 migrations; this server has more.
      assert.equal(Math.max(...recordedMigrations(databasePath)), 100);
      assert.isBelow(Math.max(...recordedMigrations(databasePath)), KNOWN_MIGRATION);
    }
    assert.equal(T3Import.sourceSchemaOf(databasePath), schema);
    const before = NodeFs.readFileSync(databasePath);
    const migrationsBefore = recordedMigrations(databasePath);

    const outcome = yield* Effect.gen(function* () {
      const importer = yield* T3Import.T3Import;
      const offered = yield* importer.preview(input);
      const first = yield* importer.run(input);
      const offeredAfter = yield* importer.preview(input);
      const second = yield* importer.run(input);
      return { offered, first, offeredAfter, second };
    }).pipe(Effect.provide(cupolaLayer(cupolaPath)), Effect.scoped);

    const deleted: T3Import.T3ImportNotImported = [{ reason: "deleted", chats: 1, helpers: 0 }];
    assert.deepEqual(outcome.offered, {
      source: "ready",
      t3Home: home,
      sourceSchema: schema,
      newChats: CHATS.length,
      runningChats: 0,
      threadsFound: CHATS.length + 1,
      alreadyImported: 0,
      updatedChats: 0,
      archivedChats: 0,
      emptyChats: 0,
      notImported: deleted,
    });

    const { first } = outcome;
    assert.equal(first.sourceSchema, schema);
    assert.equal(first.threadsFound, CHATS.length + 1);
    assert.equal(first.threadsImported, CHATS.length);
    assert.equal(first.chatsImported, CHATS.length);
    assert.equal(first.projectsFound, 3);
    assert.equal(first.projectsImported, 3);
    assert.equal(first.unknownEvents, 0);
    assert.deepEqual(
      first.skipped.map((entry) => [entry.threadId, entry.reason]),
      [[threadId("Old boxes"), "deleted"]],
    );
    assert.deepEqual(first.notImported, deleted);

    // Thread by thread, Cupola's store holds what T3 Code Nightly's does.
    for (const title of CHATS) {
      for (const [what, query] of THREAD_TABLES) {
        const theirs = rows(databasePath, query, threadId(title));
        assert.isAbove(theirs.length, 0, `${title}: the fixture has ${what}`);
        assert.deepEqual(rows(cupolaPath, query, threadId(title)), theirs, `${title}: ${what}`);
      }
    }
    assert.equal(
      rows(cupolaPath, THREAD_TABLES[0][1], threadId("Plan the spring beds")).length,
      3,
      "the three-turn chat has its three runs",
    );
    assert.deepEqual(
      rows(cupolaPath, "SELECT title FROM projection_projects WHERE deleted_at IS NULL ORDER BY title"),
      [{ title: "Garden planner" }, { title: "Recipe box" }, { title: "Trail map" }],
    );

    // Again: nothing new, and the offer says the chats are already here.
    assert.equal(outcome.second.threadsImported, 0);
    assert.equal(outcome.second.eventsWritten, 0);
    assert.equal(outcome.second.threadsAlreadyImported, CHATS.length);
    assert.equal(outcome.offeredAfter.newChats, 0);
    assert.equal(outcome.offeredAfter.alreadyImported, CHATS.length);
    assert.deepEqual(outcome.offeredAfter.notImported, deleted);

    // T3 Code's database is the same bytes (no migration ran on it), and no copy of it is left behind.
    assert.isTrue(NodeFs.readFileSync(databasePath).equals(before));
    assert.deepEqual(recordedMigrations(databasePath), migrationsBefore);
    assert.deepEqual(
      NodeFs.readdirSync(dir).filter((name) => name.startsWith("cupola-t3import-")),
      [],
    );
  });

  it.effect(
    "brings every chat with its runs, messages and turn items from the home as Nightly wrote it, older than this server",
    () => bringsEveryChat("all-older", "older"),
    120_000,
  );

  it.effect(
    "reads a newer schema as it is and brings every chat with its runs, messages and turn items",
    () => bringsEveryChat("all-newer", "newer"),
    120_000,
  );

  it.effect(
    "says why each chat is not imported, in the offer and in the result",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch("reasons");
        const fixture = nightlyHome(dir);
        const soup = fixture.threadId("Sunday soup");
        const ridge = fixture.threadId("Ridge loop");
        const seeds = fixture.threadId("Seed order");
        const beds = fixture.threadId("Plan the spring beds");
        const { home, databasePath, threadId } = nightlyHome(dir, [
          // Still running in T3 Code.
          `UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE thread_id = '${ridge}'`,
          // An event this server cannot decode.
          `UPDATE orchestration_events SET payload_json = '{"unexpected":true}'
           WHERE stream_id = '${soup}' AND event_type = 'run.created'`,
          // Its Project is gone from T3 Code's database altogether.
          `UPDATE orchestration_v2_projection_threads SET project_id = 'no-such-project' WHERE thread_id = '${seeds}'`,
        ]);
        // The old host's map: a Cupola chat already is "Plan the spring beds".
        const oldDatabasePath = NodePath.join(dir, "wonder.sqlite3");
        const old = new NodeSqlite.DatabaseSync(oldDatabasePath);
        old.exec("CREATE TABLE t3_code_threads (conversation_id TEXT, t3_thread_id TEXT, updated_at TEXT)");
        old.prepare("INSERT INTO t3_code_threads VALUES ('conv-beds', ?, '2026-11-01T00:00:00.000Z')").run(beds);
        old.close();
        const input = { t3Home: home, oldDatabasePath, scratchDir: dir };

        const outcome = yield* Effect.gen(function* () {
          const importer = yield* T3Import.T3Import;
          const offered = yield* importer.preview(input);
          const run = yield* importer.run(input);
          const sql = yield* SqlClient.SqlClient;
          const threads = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads
          `;
          return { offered, run, threads: threads.length };
        }).pipe(Effect.provide(cupolaLayer(NodePath.join(dir, "cupola.sqlite"))), Effect.scoped);

        const reasons: T3Import.T3ImportNotImported = [
          { reason: "linked", chats: 1, helpers: 0 },
          { reason: "failed", why: "unreadable: find the thread's Project", chats: 1, helpers: 0 },
          { reason: "failed", why: "unreadable: read the thread's events", chats: 1, helpers: 0 },
          { reason: "running", chats: 1, helpers: 0 },
          { reason: "deleted", chats: 1, helpers: 0 },
        ];
        const byReason = (entries: T3Import.T3ImportNotImported) =>
          [...entries].sort((a, b) => `${a.reason}${a.why ?? ""}`.localeCompare(`${b.reason}${b.why ?? ""}`));

        // The offer: nothing left to bring, one chat running, and every other chat accounted for.
        assert.equal(outcome.offered.newChats, 0);
        assert.equal(outcome.offered.runningChats, 1);
        assert.equal(outcome.offered.threadsFound, 5);
        assert.deepEqual(byReason(outcome.offered.notImported), byReason(reasons));
        assert.equal(
          outcome.offered.notImported.reduce((total, entry) => total + entry.chats + entry.helpers, 0),
          outcome.offered.threadsFound,
        );

        // The result says the same, and names each thread with its reason.
        assert.equal(outcome.run.threadsImported, 0);
        assert.equal(outcome.threads, 0);
        assert.deepEqual(byReason(outcome.run.notImported), byReason(reasons));
        const skipped = new Map(outcome.run.skipped.map((entry) => [entry.threadId, entry]));
        assert.equal(skipped.size, 5);
        assert.deepEqual(skipped.get(beds), {
          threadId: beds,
          title: "Plan the spring beds",
          reason: "linked",
          detail: "conv-beds",
        });
        assert.equal(skipped.get(ridge)?.reason, "running");
        assert.equal(skipped.get(threadId("Old boxes"))?.reason, "deleted");
        assert.equal(skipped.get(seeds)?.reason, "failed");
        assert.equal(skipped.get(seeds)?.detail, "unreadable: find the thread's Project");
        assert.equal(skipped.get(soup)?.reason, "failed");
        // The step, then what went wrong under it: more than the step alone.
        const soupDetail = skipped.get(soup)?.detail ?? "";
        assert.isTrue(soupDetail.startsWith("unreadable: read the thread's events: "), soupDetail);
        assert.isAtMost(soupDetail.length, "unreadable: read the thread's events: ".length + 201);
      }),
    120_000,
  );

  it.effect(
    "leaves out an event of a type it does not know and still brings the chat as T3 Code records it",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch("unknown-event");
        const ridge = nightlyHome(dir).threadId("Ridge loop");
        // The event that ended the run becomes one a later T3 Code might write: without it the
        // events alone leave the run running; T3 Code's own record says it completed.
        const { home, databasePath } = nightlyHome(dir, [
          `UPDATE orchestration_events SET event_type = 'run.archived-somewhere-new'
           WHERE sequence = (
             SELECT MAX(sequence) FROM orchestration_events
             WHERE stream_id = '${ridge}' AND event_type = 'run.updated'
           )`,
        ]);
        const cupolaPath = NodePath.join(dir, "cupola.sqlite");

        const outcome = yield* Effect.gen(function* () {
          const importer = yield* T3Import.T3Import;
          const input = { t3Home: home, scratchDir: dir };
          const offered = yield* importer.preview(input);
          const run = yield* importer.run(input);
          return { offered, run };
        }).pipe(Effect.provide(cupolaLayer(cupolaPath)), Effect.scoped);

        assert.equal(outcome.offered.newChats, CHATS.length);
        assert.deepEqual(outcome.offered.notImported, [{ reason: "deleted", chats: 1, helpers: 0 }]);
        assert.equal(outcome.run.chatsImported, CHATS.length);
        assert.equal(outcome.run.unknownEvents, 1);
        assert.deepEqual(
          outcome.run.skipped.map((entry) => entry.reason),
          ["deleted"],
        );
        for (const [what, query] of THREAD_TABLES) {
          const theirs = rows(databasePath, query, ridge);
          assert.deepEqual(rows(cupolaPath, query, ridge), theirs, `Ridge loop: ${what}`);
        }
        assert.deepEqual(
          rows(cupolaPath, THREAD_TABLES[0][1], ridge).map((run) => run["status"]),
          ["completed"],
        );
      }),
    120_000,
  );

  it.effect(
    "brings both of two T3 Code chats that run on one provider session",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch("shared-session");
        const fixture = nightlyHome(dir);
        const beds = fixture.threadId("Plan the spring beds");
        const seeds = fixture.threadId("Seed order");
        const session = String(
          rows(
            fixture.databasePath,
            "SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS id FROM orchestration_v2_projection_provider_threads WHERE thread_id = ?",
            beds,
          )[0]?.["id"],
        );
        assert.isTrue(session.startsWith("fixture-garden-"), session);
        // "Seed order" now runs on the session "Plan the spring beds" runs on, in its events and its record.
        const { home, databasePath } = nightlyHome(dir, [
          `UPDATE orchestration_v2_projection_provider_threads
           SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', '${session}')
           WHERE thread_id = '${seeds}'`,
          `UPDATE orchestration_events
           SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', '${session}')
           WHERE stream_id = '${seeds}' AND event_type = 'provider-thread.updated'
             AND json_extract(payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL`,
        ]);
        const shared = rows(
          databasePath,
          "SELECT thread_id FROM orchestration_v2_projection_provider_threads WHERE json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?",
          session,
        );
        assert.equal(shared.length, 2);

        const outcome = yield* Effect.gen(function* () {
          const importer = yield* T3Import.T3Import;
          const input = { t3Home: home, scratchDir: dir };
          const offered = yield* importer.preview(input);
          const progress: Array<T3Import.T3ImportProgress> = [];
          const run = yield* importer.run(input, (step) => Effect.sync(() => void progress.push(step)));
          return { offered, run, progress };
        }).pipe(Effect.provide(cupolaLayer(NodePath.join(dir, "cupola.sqlite"))), Effect.scoped);

        // The offer and the run agree, and neither chat is held back for the other.
        assert.equal(outcome.offered.newChats, CHATS.length);
        assert.equal(outcome.run.chatsImported, CHATS.length);
        assert.deepEqual(
          outcome.run.skipped.map((entry) => entry.reason),
          ["deleted"],
        );
        assert.deepEqual(outcome.progress.at(-1), { done: CHATS.length, total: CHATS.length });
      }),
    120_000,
  );
});
