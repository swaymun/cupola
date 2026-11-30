// @effect-diagnostics nodeBuiltinImport:off -- a test helper process: files, a SQLite fixture and stdout.
/**
 * Puts chats into a Rust host's data folder for test/upgrade-start.e2e.ts:
 *
 *   node test/upgradeFixture.ts OLD_DATA_DIR FIXTURE_DIR
 *
 * OLD_DATA_DIR is a copy of a real Rust host's data folder (a device paired to it, its own host key
 * and sessions). FIXTURE_DIR gets @cupola/migrate's synthetic old store (`buildOldStore`: Projects,
 * chats, helper chats, provider histories; never the owner's data), and its rows are added to
 * OLD_DATA_DIR/wonder.sqlite3 beside the Rust host's own, column by column, keeping every row the
 * Rust host wrote (`INSERT OR IGNORE`, and its sync state, devices and sessions). Its chat files go to
 * OLD_DATA_DIR/project-media. Prints one line of JSON: the chats the owner sees, every chat, and
 * the provider history files for `runtime.mjs`.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { buildOldStore } from "../../migrate/test/support/oldStoreFixture.ts";

const [oldDataDir, fixtureDir] = process.argv.slice(2);
if (oldDataDir === undefined || fixtureDir === undefined) {
  process.stderr.write("usage: upgradeFixture.ts OLD_DATA_DIR FIXTURE_DIR\n");
  process.exit(2);
}

const fixture = buildOldStore(fixtureDir);
// The Rust host's own sync state, and its devices only: the fixture's placeholder phone has no real key.
const kept = new Set(["sync_state", "sqlite_sequence", "devices", "sessions"]);
const target = new NodeSqlite.DatabaseSync(NodePath.join(oldDataDir, "wonder.sqlite3"));
try {
  target.exec("PRAGMA foreign_keys = OFF");
  target.exec(`ATTACH DATABASE '${fixture.databasePath.replaceAll("'", "''")}' AS fixture`);
  const all = target
    .prepare("SELECT name, sql FROM fixture.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => ({ name: String(row.name), virtual: /^CREATE VIRTUAL/i.test(String(row.sql)) }));
  // Full-text indexes and their shadow tables are filled by the store's own triggers.
  const virtual = all.filter((table) => table.virtual).map((table) => table.name);
  const tables = all
    .map((table) => table.name)
    .filter((name) => !kept.has(name) && !virtual.some((index) => name === index || name.startsWith(`${index}_`)));
  const columns = (schema: string, table: string) =>
    target
      .prepare(`SELECT name FROM pragma_table_info(?, ?)`)
      .all(table, schema)
      .map((row) => String(row.name));
  let rows = 0;
  target.exec("BEGIN");
  for (const table of tables) {
    const present = new Set(columns("main", table));
    if (present.size === 0) throw new Error(`the Rust host's store has no table ${table}: rebuild wonderd`);
    const shared = columns("fixture", table).filter((name) => present.has(name));
    const list = shared.map((name) => `"${name}"`).join(", ");
    rows += Number(
      target.prepare(`INSERT OR IGNORE INTO main."${table}" (${list}) SELECT ${list} FROM fixture."${table}"`).run()
        .changes,
    );
  }
  target.exec("COMMIT");
  target.exec("DETACH DATABASE fixture");
  NodeFS.cpSync(fixture.mediaDir, NodePath.join(oldDataDir, "project-media"), { recursive: true });
  process.stdout.write(
    `${JSON.stringify({
      rows,
      listed: fixture.chats.filter((chat) => chat.listed).map((chat) => chat.conversationId),
      archived: fixture.chats.filter((chat) => chat.archived).map((chat) => chat.conversationId),
      chats: fixture.chats.map((chat) => chat.conversationId),
      projects: fixture.projects.map((project) => project.id),
      runtimeData: fixture.runtimeData,
    })}\n`,
  );
} finally {
  target.close();
}
