// @effect-diagnostics nodeBuiltinImport:off -- fixture paths.
/**
 * The table half against a store with the Rust host's own schema (tests/fixtures/rust-host/store-migrations).
 */
import * as NodePath from "node:path";

import { layerFile } from "@cupola/store/testing";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runUpgrade } from "../src/runner.ts";
import { NOT_COPIED, TABLES } from "../src/tables.ts";
import { BEYOND_DOUBLE, columnsOf, copiedPairs, rowsOf, removeScratch, scratch, writeOldDataDir, writeRustStore } from "./runnerFixture.ts";

const upgrade = (oldDataDir: string, dbPath: string) =>
  runUpgrade({ oldDataDir, dataDir: oldDataDir, now: () => "2026-11-17T00:00:00.000Z" }).pipe(Effect.provide(layerFile(dbPath)));

afterAll(removeScratch);

describe("tables", () => {
  it.effect("every Cupola table is copied or left out with a reason, and every copied one exists in Rust", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const cupola = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'cupola_%' AND name != 'cupola_migrations'`;
      }).pipe(Effect.provide(layerFile(dbPath)));
      const decided = [...TABLES.map((table) => table.to), ...NOT_COPIED.map((entry) => `cupola_${entry.table}`)].sort();
      assert.deepStrictEqual(cupola.map((row) => row.name).sort(), decided);
      const rust = writeRustStore(NodePath.join(dir, "rust"), { empty: true });
      for (const table of TABLES) {
        assert.isAbove(columnsOf(rust, table.from).length, 0, `${table.from} is a table of the Rust store`);
        assert.strictEqual(table.to, `cupola_${table.from}`);
      }
    }),
  );

  it.effect("copies every row of every table exactly, and reports columns Cupola does not have", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const old = writeOldDataDir(NodePath.join(dir, "old"));
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const report = yield* upgrade(old, dbPath);
      assert.strictEqual(report.state, "history-pending");
      assert.deepStrictEqual(report.ran, ["tables"]);
      for (const pair of copiedPairs(NodePath.join(old, "wonder.sqlite3"), dbPath)) {
        assert.isAbove(pair.old.length, 0, `the fixture has rows in ${pair.table}`);
        assert.deepStrictEqual(pair.copied, pair.old, pair.table);
      }
      const byTable = new Map(report.tables.map((table) => [table.from, table]));
      assert.strictEqual(byTable.get("devices")?.written, 4);
      assert.strictEqual(byTable.get("sessions")?.written, 2);
      assert.deepStrictEqual(byTable.get("devices")?.droppedColumns, []);
      // A u64 above 2^53 arrives as written, not rounded through a double.
      assert.deepStrictEqual(rowsOf(dbPath, "cupola_sessions", ["token_hash", "expires_at_ms"])[1], ["hash-phone", BEYOND_DOUBLE]);
    }),
  );

  it.effect("the owner's settings rows replace the defaults Cupola's own migrations seeded", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const old = writeOldDataDir(NodePath.join(dir, "old"));
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      yield* upgrade(old, dbPath);
      assert.deepStrictEqual(
        rowsOf(dbPath, "cupola_project_settings", ["include_worktrees", "auto_archive_days", "auto_archive_since", "continue_after_restart"]),
        [[0n, 3n, "2025-01-01T00:00:00.000Z", 0n]],
      );
      // The retired Cua Driver and skill switches stay behind, though the old store has the owner's rows.
      assert.isAbove(rowsOf(NodePath.join(old, "wonder.sqlite3"), "computer_use_settings", ["id"]).length, 0);
      assert.deepStrictEqual(rowsOf(dbPath, "cupola_computer_use_settings", ["id"]), []);
      assert.isAbove(rowsOf(NodePath.join(old, "wonder.sqlite3"), "wonder_skill_settings", ["skill"]).length, 0);
      assert.deepStrictEqual(rowsOf(dbPath, "cupola_wonder_skill_settings", ["skill"]), []);
    }),
  );

  it.effect("an older Rust store: a table it never had is reported absent, a column it lacks takes Cupola's default", () =>
    Effect.gen(function* () {
      const dir = scratch();
      // Before 0118 (device model) and 0127 (voice): no `model` column and no voice tables.
      const old = writeOldDataDir(NodePath.join(dir, "old"), { upTo: 117 });
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const report = yield* upgrade(old, dbPath);
      const byTable = new Map(report.tables.map((table) => [table.from, table]));
      assert.strictEqual(byTable.get("voice_settings")?.present, false);
      assert.strictEqual(byTable.get("devices")?.written, 4);
      assert.deepStrictEqual(rowsOf(dbPath, "cupola_devices", ["id", "model"])[0], ["dev-chrome", null]);
    }),
  );

  it.effect("rows Cupola already holds under the same key are kept and counted", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const old = writeOldDataDir(NodePath.join(dir, "old"));
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO cupola_voice_words(word, added_at_ms) VALUES ('cupola', 1)`;
      }).pipe(Effect.provide(layerFile(dbPath)));
      const report = yield* upgrade(old, dbPath);
      const words = report.tables.find((table) => table.from === "voice_words");
      assert.deepStrictEqual([words?.read, words?.written, words?.kept], [2, 1, 1]);
      assert.deepStrictEqual(rowsOf(dbPath, "cupola_voice_words", ["word", "added_at_ms"]), [
        ["cupola", 1n],
        ["Tailscale", 1700000000001n],
      ]);
    }),
  );
});
