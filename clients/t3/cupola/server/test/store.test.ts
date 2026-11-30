// @effect-diagnostics nodeBuiltinImport:off -- reads the server's database file from outside, read-only.
import * as NodeSqlite from "node:sqlite";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { type StartedServer, startServer } from "./harness.ts";

let server: StartedServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

interface Snapshot {
  readonly cupolaTables: ReadonlyArray<string>;
  readonly cupolaMigrations: ReadonlyArray<unknown>;
  readonly t3Migrations: ReadonlyArray<unknown>;
}

/** What a stopped server left in its database, read without changing it. */
function snapshot(baseDir: string): Snapshot {
  const db = new NodeSqlite.DatabaseSync(`${baseDir}/userdata/statev2.sqlite`, { readOnly: true });
  try {
    return {
      cupolaTables: db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cupola_%' ORDER BY name")
        .all()
        .map((row) => String(row.name)),
      cupolaMigrations: db
        .prepare("SELECT migration_id, name, created_at FROM cupola_migrations ORDER BY migration_id")
        .all()
        .map((row) => ({ ...row })),
      t3Migrations: db
        .prepare("SELECT migration_id, name, created_at FROM effect_sql_migrations ORDER BY migration_id")
        .all()
        .map((row) => ({ ...row })),
    };
  } finally {
    db.close();
  }
}

describe("Cupola's tables in the server's database", () => {
  it("a fresh base dir gets the tables on first start; a second start migrates nothing", async () => {
    server = await startServer();
    const { scratch, baseDir } = server;
    expect(server.output()).toContain("Cupola migrations ran");
    expect(await server.terminate()).toBe(130);

    const first = snapshot(baseDir);
    // One table per ported wonder-store table, plus Cupola's own migration history.
    expect(first.cupolaTables).toEqual(
      expect.arrayContaining([
        "cupola_action_nonces",
        "cupola_computer_sessions",
        "cupola_devices",
        "cupola_events",
        "cupola_host_name",
        "cupola_migrations",
        "cupola_push_intents",
        "cupola_push_outbox",
        "cupola_push_presence",
        "cupola_push_registrations",
        "cupola_push_routes",
        "cupola_push_suppressed",
        "cupola_sessions",
        "cupola_sync_journal",
        "cupola_sync_state",
        "cupola_voice_settings",
        "cupola_voice_words",
      ]),
    );
    expect(first.cupolaMigrations.length).toBeGreaterThanOrEqual(7);
    // T3's migration history holds T3's migrations only.
    expect(JSON.stringify(first.t3Migrations)).not.toContain("cupola");

    server = await startServer({ scratch });
    expect(server.output()).not.toContain("Cupola migrations ran");
    expect(await server.terminate()).toBe(130);
    // Same rows with the same timestamps: nothing was created or recorded again.
    expect(snapshot(baseDir)).toEqual(first);
  });
});
