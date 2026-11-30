/**
 * Import chats from T3 Code, against a home written by the stable release Cupola was pinned to
 * before the last pull (`fixtures/t3-previous-release/statev2.sqlite`, rebuilt in each pull by its
 * `build.sh` from the tree before the import). A person who has not updated T3 Code has this home:
 * T3's migrations bring the import's copy up to this server's schema, and every thread comes over
 * as that release recorded it.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { migrationManifest } from "t3/src/persistence/Migrations.ts";

import * as T3Import from "../src/t3import.ts";
import { cupolaLayer } from "./support/t3importFixture.ts";

const FIXTURE_DIR = NodePath.join(import.meta.dirname, "fixtures", "t3-previous-release");

const scratch = Effect.acquireRelease(
  Effect.sync(() => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-t3previous-"))),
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

/** The builder's four chats, the Codex chat's helper thread and the Kiro chat's fork. */
const THREADS = [
  "/root/say_hello",
  "Forked thread",
  "Replay fixture: kiro_fork_from_turn-kiro",
  "Replay fixture: multi_turn-claudeAgent",
  "Replay fixture: multi_turn-codex",
  "Replay fixture: subagent_v2-codex",
];

describe("Import chats from a T3 Code home written by the previous stable release", () => {
  it.effect(
    "migrates its copy, brings every thread with its runs, messages and turn items, and leaves the home as it was",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const home = NodePath.join(dir, "home");
        const databasePath = T3Import.t3DatabasePath(home);
        NodeFs.mkdirSync(NodePath.dirname(databasePath), { recursive: true });
        NodeFs.copyFileSync(NodePath.join(FIXTURE_DIR, "statev2.sqlite"), databasePath);
        const cupolaPath = NodePath.join(dir, "cupola.sqlite");
        const input = { t3Home: home, attachmentsDir: NodePath.join(dir, "attachments"), scratchDir: dir };
        const before = NodeFs.readFileSync(databasePath);

        // The home is what VERSION says, and behind this server: the import has migrations to run.
        const recorded = rows(databasePath, "SELECT migration_id FROM effect_sql_migrations").map((row) =>
          Number(row["migration_id"]),
        );
        const version = NodeFs.readFileSync(NodePath.join(FIXTURE_DIR, "VERSION"), "utf8");
        assert.include(version, `${recorded.length} migrations, newest ${Math.max(...recorded)}`);
        assert.isBelow(Math.max(...recorded), Math.max(...migrationManifest.map(([id]) => id)));
        assert.equal(T3Import.sourceSchemaOf(databasePath), "older");

        const threads = rows(
          databasePath,
          "SELECT thread_id, title FROM orchestration_v2_projection_threads ORDER BY title",
        );
        assert.deepEqual(
          threads.map((thread) => thread["title"]),
          THREADS,
        );

        const outcome = yield* Effect.gen(function* () {
          const importer = yield* T3Import.T3Import;
          const offered = yield* importer.preview(input);
          const first = yield* importer.run(input);
          const second = yield* importer.run(input);
          return { offered, first, second };
        }).pipe(Effect.provide(cupolaLayer(cupolaPath)), Effect.scoped);

        assert.equal(outcome.offered.sourceSchema, "older");
        assert.equal(outcome.offered.threadsFound, THREADS.length);
        // The helper thread goes with its chat and is not counted as one.
        assert.equal(outcome.offered.newChats, THREADS.length - 1);
        assert.deepEqual(outcome.offered.notImported, []);

        const { first } = outcome;
        assert.equal(first.sourceSchema, "older");
        assert.equal(first.threadsImported, THREADS.length);
        assert.equal(first.chatsImported, THREADS.length - 1);
        assert.equal(first.projectsFound, 4);
        assert.equal(first.projectsImported, 4);
        assert.equal(first.unknownEvents, 0);
        assert.deepEqual(first.skipped, []);

        // Thread by thread, Cupola's store holds what the previous release's does.
        for (const thread of threads) {
          const id = String(thread["thread_id"]);
          for (const [what, query] of THREAD_TABLES) {
            const theirs = rows(databasePath, query, id);
            assert.deepEqual(rows(cupolaPath, query, id), theirs, `${thread["title"]}: ${what}`);
          }
          assert.isAbove(
            rows(databasePath, THREAD_TABLES[0][1], id).length + rows(databasePath, THREAD_TABLES[2][1], id).length,
            0,
            `${thread["title"]}: the fixture has runs or turn items`,
          );
        }

        // Again: nothing new.
        assert.equal(outcome.second.threadsImported, 0);
        assert.equal(outcome.second.eventsWritten, 0);
        assert.equal(outcome.second.threadsAlreadyImported, THREADS.length);

        // T3 Code's database is the same bytes (the migrations ran on the copy), and no copy is left.
        assert.isTrue(NodeFs.readFileSync(databasePath).equals(before));
        assert.deepEqual(
          NodeFs.readdirSync(dir).filter((name) => name.startsWith("cupola-t3import-")),
          [],
        );
      }),
    120_000,
  );
});
