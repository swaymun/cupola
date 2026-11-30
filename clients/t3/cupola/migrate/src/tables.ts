// @effect-diagnostics nodeBuiltinImport:off -- the old store is opened read-only with node:sqlite, apart from T3's connection.
/**
 * The non-chat half of the upgrade: the Rust host's own tables (`crates/wonder-store`) copied into
 * Cupola's (`cupola/store`, `cupola_*` in T3's database), so paired phones and Chrome keep their
 * device keys, sessions, push registrations and the owner's settings.
 *
 * The old database is opened read-only (`node:sqlite`, `readOnly`) and read inside one read
 * transaction, so the copy is one consistent snapshot and nothing is ever written to it. Every row
 * is written inside one write transaction on T3's connection, together with the runner's record that
 * the half finished (runner.ts): a killed copy leaves no rows and no record, and the next start
 * copies again from the start.
 *
 * Columns are matched by name: Cupola's tables are the Rust tables' final shape with a `cupola_`
 * prefix (cupola/store/src/Migrations). A column the old table lacks (an older Rust store) takes
 * the new table's default; a column only the old table has is reported in `droppedColumns`.
 */
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** How a row whose key is already in Cupola's table is treated. */
export type OnConflict =
  /** Keep the row Cupola has (a keyed row: a device, a registration). */
  | "keep"
  /** The old row wins: a one-row settings table Cupola's own migration seeded with defaults. */
  | "replace";

export interface TableCopy {
  /** The Rust store's table. */
  readonly from: string;
  /** Cupola's table. */
  readonly to: string;
  readonly onConflict: OnConflict;
  /** The primary key columns, for `replace` (`ON CONFLICT(...) DO UPDATE`). */
  readonly key?: ReadonlyArray<string>;
}

const keep = (from: string): TableCopy => ({ from, to: `cupola_${from}`, onConflict: "keep" });
const replace = (from: string, key: ReadonlyArray<string>): TableCopy => ({
  from,
  to: `cupola_${from}`,
  onConflict: "replace",
  key,
});

/**
 * What is copied, in an order that satisfies the foreign keys (devices before what names them).
 * Every other Cupola table is in `NOT_COPIED`; chats, Projects, messages, approvals and history are
 * MIGRATE-HISTORY's half. Live Activity tokens had a table until Rust migration 0155 dropped it;
 * their state lives in the push tables.
 */
export const TABLES: ReadonlyArray<TableCopy> = [
  keep("devices"),
  keep("sessions"),
  keep("action_nonces"),
  keep("push_registrations"),
  keep("push_routes"),
  keep("push_presence"),
  replace("voice_settings", ["id"]),
  keep("voice_words"),
  keep("voice_panels"),
  keep("voice_usage_events"),
  keep("voice_transcript_entries"),
  keep("voice_transcript_threads"),
  replace("host_name", ["id"]),
  keep("agent_family_settings"),
  keep("agent_default_preferences"),
  replace("new_chat_defaults", ["id"]),
  keep("hidden_models"),
  keep("provider_runtime_config"),
  keep("provider_settings"),
  // Cupola's migration 007 seeds row 1 with the time the new store was made; the owner's row,
  // with the auto-archive clock the old host started, replaces it.
  replace("project_settings", ["id"]),
];

/** Cupola's tables the upgrade leaves empty, each with the reason. */
export const NOT_COPIED: ReadonlyArray<{ readonly table: string; readonly reason: string }> = [
  ...["sync_state", "sync_journal", "events", "replay_retention", "replay_usage"].map((table) => ({
    table,
    reason: "the new host starts a new host epoch; a client holding the old epoch's cursor resyncs",
  })),
  ...["push_intents", "push_outbox", "push_suppressed"].map((table) => ({
    table,
    reason: "deliveries pending at the upgrade name the old conversations; at most one notification per chat is lost",
  })),
  ...["computer_sessions", "computer_control_leases"].map((table) => ({
    table,
    reason: "live screen sessions and control leases end with the old host",
  })),
  {
    table: "chat_detail_overrides",
    reason:
      "not a Rust table: the old host kept a chat's own detail on project_conversations.detail_override, and the chat half of the upgrade does not carry it yet; such a chat follows its provider's detail until the owner chooses again",
  },
  {
    table: "computer_use_settings",
    reason: "the Cua Driver switch is retired: Cupola no longer chooses agents' computer use (2026-11-17)",
  },
  {
    table: "wonder_skill_settings",
    reason: "Cupola's skills are retired: T3 turns get T3's own tools and no Cupola skill (2026-11-17)",
  },
];

/** What happened to one table. */
export const TableReport = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  /** False when the old store has no such table (a store older than the table). */
  present: Schema.Boolean,
  /** Rows in the old table. */
  read: Schema.Number,
  /** Rows written into Cupola's table. */
  written: Schema.Number,
  /** Rows Cupola already had under the same key (`keep`), left as they were. */
  kept: Schema.Number,
  /** Old columns Cupola's table does not have. */
  droppedColumns: Schema.Array(Schema.String),
});
export type TableReport = typeof TableReport.Type;

export class OldStoreError extends Schema.TaggedError<OldStoreError>()("OldStoreError", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `The previous Cupola database (${this.path}) could not be read: ${this.reason}`;
  }
}

export class TableCopyError extends Schema.TaggedError<TableCopyError>()("TableCopyError", {
  table: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Copying ${this.table} into Cupola's tables failed: ${String(this.cause)}`;
  }
}

/** A cell as node:sqlite returns it with big integers on: every integer is a `bigint`. */
type Cell = null | bigint | number | string | Uint8Array;
type Row = Record<string, Cell>;

/**
 * The old store, open read-only for one snapshot. `close` ends the read transaction and the
 * connection; nothing else touches the file.
 */
export interface OldStore {
  readonly path: string;
  readonly tables: ReadonlySet<string>;
  readonly columns: (table: string) => ReadonlyArray<string>;
  readonly rows: (table: string) => ReadonlyArray<Row>;
  readonly close: () => void;
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Opens the old store read-only and begins the read transaction every later read shares. */
export const openOldStore = (path: string): Effect.Effect<OldStore, OldStoreError> =>
  Effect.try({
    try: (): OldStore => {
      if (!NodeFS.existsSync(path)) throw new Error("it does not exist");
      const db = new NodeSqlite.DatabaseSync(path, { readOnly: true, readBigInts: true });
      try {
        db.exec("BEGIN");
        const names = db
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
          .all()
          .map((row) => String(row.name));
        return {
          path,
          tables: new Set(names),
          columns: (table) =>
            db
              .prepare(`PRAGMA table_info(${quote(table)})`)
              .all()
              .map((row) => String(row.name)),
          rows: (table) => db.prepare(`SELECT * FROM ${quote(table)} ORDER BY rowid`).all() as Array<Row>,
          close: () => {
            if (db.isTransaction) db.exec("COMMIT");
            db.close();
          },
        };
      } catch (error) {
        db.close();
        throw error;
      }
    },
    catch: (cause) =>
      new OldStoreError({ path, reason: cause instanceof Error ? cause.message : String(cause) }),
  });

/** `acquireRelease` around `openOldStore`. */
export const oldStore = (path: string) =>
  Effect.acquireRelease(openOldStore(path), (store) => Effect.sync(() => store.close()));

const ColumnInfo = Schema.Struct({ name: Schema.String });
const RunResult = Schema.Struct({ changes: Schema.Union([Schema.Number, Schema.BigInt]) });

/**
 * Copies one table. Runs on the caller's transaction; the caller owns atomicity.
 */
export const copyTable = Effect.fn("cupola.migrate.copyTable")(function* (old: OldStore, table: TableCopy) {
  const sql = yield* SqlClient.SqlClient;
  const failed = (cause: unknown) => new TableCopyError({ table: table.from, cause });
  if (!old.tables.has(table.from)) {
    return { from: table.from, to: table.to, present: false, read: 0, written: 0, kept: 0, droppedColumns: [] } satisfies TableReport;
  }
  const target = yield* sql.unsafe(`PRAGMA table_info(${quote(table.to)})`).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ColumnInfo))),
    Effect.mapError(failed),
  );
  if (target.length === 0) return yield* failed(`Cupola has no table ${table.to}`);
  const targetColumns = new Set(target.map((column) => column.name));
  const sourceColumns = old.columns(table.from);
  const columns = sourceColumns.filter((name) => targetColumns.has(name));
  const droppedColumns = sourceColumns.filter((name) => !targetColumns.has(name));
  const rows = yield* Effect.try({ try: () => old.rows(table.from), catch: failed });
  const list = columns.map(quote).join(", ");
  const placeholders = columns.map(() => "?").join(", ");
  const conflict =
    table.onConflict === "keep"
      ? "ON CONFLICT DO NOTHING"
      : `ON CONFLICT(${(table.key ?? []).map(quote).join(", ")}) DO UPDATE SET ${
          columns.filter((name) => !(table.key ?? []).includes(name)).map((name) => `${quote(name)} = excluded.${quote(name)}`).join(", ") ||
          `${quote(columns[0]!)} = excluded.${quote(columns[0]!)}`
        }`;
  // `WHERE true` keeps SQLite from reading ON CONFLICT as part of a join (the upsert parsing rule).
  const insert = `INSERT INTO ${quote(table.to)} (${list}) SELECT ${placeholders} WHERE true ${conflict}`;
  let written = 0;
  for (const row of rows) {
    // The driver's run result, as cupola/store's `affected` reads it (sqlx `rows_affected`).
    const result = yield* sql.unsafe(insert, columns.map((name) => row[name] ?? null)).raw.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(RunResult)),
      Effect.mapError(failed),
    );
    written += Number(result.changes);
  }
  return {
    from: table.from,
    to: table.to,
    present: true,
    read: rows.length,
    written,
    kept: rows.length - written,
    droppedColumns,
  } satisfies TableReport;
});

/**
 * Copies every table in `TABLES`, in order, calling `progress(done, total)` after each. Runs on the
 * caller's transaction.
 */
export const copyTables = Effect.fn("cupola.migrate.copyTables")(function* (
  old: OldStore,
  progress: (done: number, total: number) => Effect.Effect<void> = () => Effect.void,
) {
  const reports: Array<TableReport> = [];
  for (const table of TABLES) {
    reports.push(yield* copyTable(old, table));
    yield* progress(reports.length, TABLES.length);
  }
  return reports;
});
