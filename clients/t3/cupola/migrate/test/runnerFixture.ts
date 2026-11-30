// @effect-diagnostics nodeBuiltinImport:off -- fixtures are files: the Rust store, the key files, hashes.
/**
 * An old Rust host's data directory for the upgrade tests. The schema is the Rust store's own:
 * every file in tests/fixtures/rust-host/store-migrations applied in order (as sqlx did): the Rust
 * store's last schema. Rows are Rust-shaped, one or more per
 * copied table; test/runner-repair.e2e.ts covers a store written by a running Rust host.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { TABLES } from "../src/tables.ts";

const MIGRATIONS = NodePath.resolve(import.meta.dirname, "../../../../../tests/fixtures/rust-host/store-migrations");

/** A value no JavaScript number holds exactly (2^53 + 1): it must arrive as written. */
export const BEYOND_DOUBLE = 9007199254740993n;

/** The host key a phone pinned (32 bytes) and the installation id it signs with. */
export const HOST_KEY = Buffer.from("8f1c2b7a4d3e6f5081926a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f", "hex");
export const INSTALLATION_ID = "99d36a42-7b0e-40d3-bd9d-2546dcc52f2a\n";

type Value = null | bigint | number | string;
const at = "2026-11-01T00:00:00Z";
const jwk = (x: string) => `{"kty":"EC","crv":"P-256","x":"${x}","y":"${x}"}`;

/**
 * Rows in the Rust tables, by table. A column the store does not have yet (an older schema) is
 * left out of the insert. `project_settings` already has the row Rust's migrations made; it is
 * changed (`update`).
 */
const ROWS: ReadonlyArray<{ readonly table: string; readonly rows: ReadonlyArray<Record<string, Value>>; readonly update?: true }> = [
  {
    table: "devices",
    rows: [
      { id: "dev-phone", label: "Phone", role: "owner", public_key_jwk: jwk("AAAA"), created_at: at, last_seen_at: "2026-11-02T00:00:00Z", revoked_at: null, session_expires_at_ms: 1893456000000, is_local: 0, forgotten: 0, model: "iPhone" },
      { id: "dev-chrome", label: "Chrome", role: "owner", public_key_jwk: jwk("CCCC"), created_at: "2026-11-01T00:00:01Z", last_seen_at: null, revoked_at: null, session_expires_at_ms: null, is_local: 0, forgotten: 0, model: "Chrome" },
      { id: "dev-gone", label: "Old phone", role: "owner", public_key_jwk: jwk("EEEE"), created_at: "2026-10-01T00:00:00Z", last_seen_at: null, revoked_at: "2026-10-02T00:00:00Z", session_expires_at_ms: null, is_local: 0, forgotten: 1, model: null },
      { id: "dev-local", label: "This Mac", role: "owner", public_key_jwk: jwk("GGGG"), created_at: "2026-10-01T00:00:00Z", last_seen_at: null, revoked_at: null, session_expires_at_ms: null, is_local: 1, forgotten: 0, model: null },
    ],
  },
  {
    table: "sessions",
    rows: [
      { token_hash: "hash-phone", device_id: "dev-phone", csrf_hash: "csrf-phone", expires_at_ms: BEYOND_DOUBLE, created_at: at },
      { token_hash: "hash-chrome", device_id: "dev-chrome", csrf_hash: "csrf-chrome", expires_at_ms: 1893456000000, created_at: at },
    ],
  },
  { table: "action_nonces", rows: [{ nonce: "nonce-1", used_at: at }, { nonce: "nonce-2", used_at: "2026-11-01T00:00:01Z" }] },
  {
    table: "push_registrations",
    rows: [
      { id: "reg-old", device_id: "dev-phone", endpoint: "https://push.invalid/old", sender_secret: "secret-old", revoked: 1, revoke_attempts: 2, next_revoke: 1700000000, preview_key: null },
      { id: "reg-phone", device_id: "dev-phone", endpoint: "https://push.invalid/phone", sender_secret: "secret-phone", revoked: 0, revoke_attempts: 0, next_revoke: 0, preview_key: "preview-key" },
    ],
  },
  { table: "push_routes", rows: [{ id: "route-1", device_id: "dev-phone", conversation_id: "conv-1", created_at: 1700000000 }] },
  { table: "push_presence", rows: [{ device_id: "dev-phone", issued_at_ms: 1, foreground_until_ms: 2, conversation_id: "" }] },
  { table: "voice_settings", rows: [{ id: 1, session_limit_minutes: 30, daily_minutes: 60, daily_cents: null, keep_transcripts: 1, updated_at: at }] },
  { table: "voice_words", rows: [{ word: "Cupola", added_at_ms: 1700000000000 }, { word: "Tailscale", added_at_ms: 1700000000001 }] },
  { table: "voice_panels", rows: [{ id: "panel-1", device_id: "dev-phone", opened_at_ms: 1, ends_at_ms: 2, ended_at_ms: 3, mints: 1, connected_seconds: 42 }] },
  { table: "voice_usage_events", rows: [{ panel_id: "panel-1", source: "response", event_id: "ev-1", cost_microdollars: 1234 }] },
  { table: "voice_transcript_entries", rows: [{ panel_id: "panel-1", item_id: "item-1", speaker: "owner", text: "héllo 😀", at_ms: 5 }] },
  { table: "voice_transcript_threads", rows: [{ panel_id: "panel-1", thread_id: "thread-1" }] },
  { table: "host_name", rows: [{ id: 1, name: "Studio", updated_at: at }] },
  { table: "agent_family_settings", rows: [{ agent_family: "claude", thread_tools: 0, chat_detail: "conversation", instruction_enabled: 1, instruction: "Be brief", updated_at: at }] },
  { table: "agent_default_preferences", rows: [{ agent_family: "codex", model: "gpt-fixture", effort: "high", service_tier: null, updated_at: at }] },
  { table: "new_chat_defaults", rows: [{ id: 1, starts_in_t3_code: 1 }] },
  { table: "hidden_models", rows: [{ agent_family: "claude", model_id: "old-model" }] },
  { table: "provider_runtime_config", rows: [{ agent_family: "codex", config: '{"sandbox":"workspace-write"}', updated_at: at }] },
  { table: "wonder_skill_settings", rows: [{ skill: "voice", enabled: 1, updated_at: at }] },
  { table: "provider_settings", rows: [{ agent_family: "claude", setting: "file_checkpointing", enabled: 1, updated_at: at }] },
  { table: "computer_use_settings", rows: [{ id: 1, cua_driver_enabled: 1, updated_at: at }] },
  {
    table: "project_settings",
    update: true,
    // Each "keep working" choice differs from T3's default, so the settings half's copy shows (t3Settings.ts).
    rows: [{ id: 1, include_worktrees: 0, auto_archive_days: 3, auto_archive_on_merge: 0, auto_archive_since: "2025-01-01T00:00:00.000Z", resume_after_limit: 1, continue_after_restart: 0 }],
  },
];

/** The Rust migration files, in order; `upTo` keeps those whose version is at most its number. */
export const rustMigrations = (upTo?: number): ReadonlyArray<string> =>
  NodeFS.readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql"))
    .filter((name) => upTo === undefined || Number(name.slice(0, 4)) <= upTo)
    .sort()
    .map((name) => NodePath.join(MIGRATIONS, name));

/** Writes `<dir>/wonder.sqlite3` with the Rust schema (through `upTo`) and, unless `empty`, the rows. */
export function writeRustStore(dir: string, options: { readonly upTo?: number; readonly empty?: boolean } = {}): string {
  NodeFS.mkdirSync(dir, { recursive: true });
  const path = NodePath.join(dir, "wonder.sqlite3");
  const db = new NodeSqlite.DatabaseSync(path);
  // No fsync while a throwaway fixture is written (its bytes are the same): with one per statement,
  // the Rust migrations alone took seconds on a loaded box.
  db.exec("PRAGMA synchronous = OFF; PRAGMA foreign_keys = ON");
  for (const file of rustMigrations(options.upTo)) db.exec(NodeFS.readFileSync(file, "utf8"));
  if (options.empty !== true) {
    for (const { table, rows, update } of ROWS) {
      const present = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((row) => String(row.name)));
      for (const row of rows) {
        const columns = Object.keys(row).filter((name) => present.has(name));
        if (columns.length === 0) continue;
        const values = columns.map((name) => row[name] ?? null);
        const statement = update
          ? `UPDATE "${table}" SET ${columns.filter((name) => name !== "id").map((name) => `"${name}" = ?`).join(", ")} WHERE id = ?`
          : `INSERT INTO "${table}" (${columns.map((name) => `"${name}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
        db.prepare(statement).run(...(update ? [...values.slice(1), values[0] ?? null] : values));
      }
    }
  }
  db.close();
  return path;
}

/** A whole old data directory: the store, the host key (0600) and the installation id. */
export function writeOldDataDir(dir: string, options: { readonly upTo?: number } = {}): string {
  writeRustStore(dir, options);
  NodeFS.writeFileSync(NodePath.join(dir, "host-key"), HOST_KEY, { mode: 0o600 });
  NodeFS.writeFileSync(NodePath.join(dir, "host-installation-id"), INSTALLATION_ID);
  return dir;
}

/** A child start's environment: Node's compile cache (keyed by source hash) saves recompiling T3 each start. */
export const childEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  NODE_COMPILE_CACHE: NodePath.join(NodeOS.tmpdir(), "node-compile-cache"),
});

const scratchDirs: Array<string> = [];

/** A throwaway directory, removed by `removeScratch` (each file's `afterAll`). */
export const scratch = (): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-migrate-"));
  scratchDirs.push(dir);
  return dir;
};

/** Removes every scratch directory; without it each suite run left ~50 MB of stores in the temp directory. */
export function removeScratch(): void {
  for (const dir of scratchDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
}

/** Every file under `dir` (not following links) with its sha256 and mode. */
export function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of NodeFS.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = NodePath.join(entry.parentPath, entry.name);
    const stat = NodeFS.statSync(path);
    out[NodePath.relative(dir, path)] =
      `${NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex")} ${(stat.mode & 0o777).toString(8)}`;
  }
  return out;
}

type Cell = null | bigint | number | string | Uint8Array;

/** The rows of one table on the columns both sides have, in a stable order, as exact values. */
export function rowsOf(dbPath: string, table: string, columns: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<Cell>> {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, readBigInts: true });
  try {
    const list = columns.map((name) => `"${name}"`).join(", ");
    return db
      .prepare(`SELECT ${list} FROM "${table}" ORDER BY ${columns.map((_, index) => index + 1).join(", ")}`)
      .all()
      .map((row) => columns.map((name) => row[name] as Cell));
  } finally {
    db.close();
  }
}

export function columnsOf(dbPath: string, table: string): ReadonlyArray<string> {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`PRAGMA table_info("${table}")`).all().map((row) => String(row.name));
  } finally {
    db.close();
  }
}

/**
 * For every copied table present in the old store: the old rows and Cupola's rows, on the columns
 * both have. The upgrade is complete when each pair is equal.
 */
export function copiedPairs(oldPath: string, newPath: string) {
  return TABLES.filter((table) => columnsOf(oldPath, table.from).length > 0).map((table) => {
    const target = new Set(columnsOf(newPath, table.to));
    const columns = columnsOf(oldPath, table.from).filter((name) => target.has(name));
    return { table: table.from, old: rowsOf(oldPath, table.from, columns), copied: rowsOf(newPath, table.to, columns) };
  });
}
