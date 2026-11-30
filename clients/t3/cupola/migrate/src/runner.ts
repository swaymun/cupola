// @effect-diagnostics nodeBuiltinImport:off -- the host key and installation id are files in the data directory.
/**
 * The upgrade runner: on the new host's first start it finds the Rust host's store and moves it
 * over by itself (plans/desktop-client/CUTOVER.md, section 1). Nothing user-facing starts it.
 *
 * In order, each step safe to repeat:
 *
 * 1. **Detect.** The old store is `<old data dir>/wonder.sqlite3`. Without one there is nothing to
 *    do (a new install) and nothing is recorded.
 * 2. **Identity files.** The host key (`host-key`, which paired phones pin) and the installation id
 *    (`host-installation-id`, inside every signed action) must be the old host's. The TypeScript host
 *    reads both from its data directory, which is the Rust host's own (`WONDER_DATA_DIR`), so
 *    normally there is nothing to move. When the directories differ, each file is copied without
 *    replacing anything; a different file already in place stops the upgrade (`IdentityConflictError`)
 *    rather than leave phones paired to a key the host no longer holds.
 * 3. **Tables** (tables.ts): one write transaction copies every table and records the half as
 *    finished in `cupola_upgrade`. A killed run leaves neither, and the next start copies again.
 * 4. **T3's settings** (t3Settings.ts): the owner's "keep working" choices from the old
 *    `project_settings` row, written once through T3's `ServerSettingsService.updateSettings` and
 *    then recorded as the half `t3-settings`, so a later start never writes them again. Without the
 *    service in the context, the half stays pending (`report.settings`) and runs on the first start
 *    that has one. A failure to write them is logged; the half stays pending and the next start
 *    tries again, and the start goes on.
 * 5. **History**: the chats and Projects (Migration.ts), behind `UpgradeHistory`; Upgrade.ts
 *    provides it. It is resumable by itself (a killed run continues where it stopped). The runner
 *    records it as finished only after it returns. Without an `UpgradeHistory` in the context, the
 *    half stays pending and runs on the first start that has one.
 *
 * The old database is only ever opened read-only, and its files are never changed, moved or
 * removed: it stays on disk as the backup, and reinstalling the old host restores it (section 7).
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Migrations } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerSettingsService } from "t3/src/serverSettings.ts";

import { oldKeepWorkingPatch } from "./t3Settings.ts";
import { copyTables, oldStore, OldStoreError, TableCopyError, TableReport } from "./tables.ts";

/** The Rust host's database in its data directory (crates/wonderd/src/main.rs). */
export const OLD_STORE_FILE = "wonder.sqlite3";
/** The files that make the host the one phones paired with (crates/wonderd/src/lan.rs, main.rs). */
export const IDENTITY_FILES = ["host-key", "host-installation-id"] as const;
/** The runner's own record of finished halves, in T3's database beside Cupola's tables. */
export const UPGRADE_TABLE = "cupola_upgrade";

export const HALVES = ["tables", "t3-settings", "history"] as const;
export type Half = (typeof HALVES)[number];
/** The halves that report progress; the settings half is one write. */
export type ProgressHalf = Exclude<Half, "t3-settings">;

export interface UpgradeOptions {
  /** The Rust host's data directory (`~/.cupola`, or its `WONDER_DATA_DIR`). */
  readonly oldDataDir: string;
  /** The TypeScript host's `WONDER_DATA_DIR`; normally the same directory. */
  readonly dataDir: string;
  /** When a half finished, as stored (ISO 8601). */
  readonly now?: () => string;
  /** Called as each half moves: the tables after each table, the history as its module reports. */
  readonly progress?: (half: ProgressHalf, done: number, total: number) => Effect.Effect<void>;
  /**
   * Stop after the tables, as if no `UpgradeHistory` were provided, without the warning: the server
   * runs the tables before its listeners and the chats in the background with a second call.
   */
  readonly deferHistory?: boolean;
}

/**
 * The chat half (Upgrade.ts provides it). `run` must be safe to call again after a crash or a failure, continuing
 * where it stopped, and must not write the old store. What it returns is kept as its report.
 */
export class UpgradeHistory extends Context.Service<
  UpgradeHistory,
  {
    readonly run: (input: {
      readonly oldStorePath: string;
      readonly oldDataDir: string;
      readonly progress: (done: number, total: number) => Effect.Effect<void>;
    }) => Effect.Effect<unknown, UpgradeHistoryError>;
  }
>()("@cupola/migrate/runner/UpgradeHistory") {}

export class UpgradeHistoryError extends Schema.TaggedError<UpgradeHistoryError>()("UpgradeHistoryError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Moving the chats failed: ${this.reason}`;
  }
}

export class IdentityConflictError extends Schema.TaggedError<IdentityConflictError>()("IdentityConflictError", {
  file: Schema.String,
  oldPath: Schema.String,
  newPath: Schema.String,
}) {
  override get message(): string {
    return `${this.newPath} differs from the previous host's ${this.oldPath}. Paired phones and Chrome know the previous ${this.file}; move one of the two files away, then start Cupola again.`;
  }
}

export class UpgradeFileError extends Schema.TaggedError<UpgradeFileError>()("UpgradeFileError", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `${this.path}: ${this.reason}`;
  }
}

export class UpgradeStateError extends Schema.TaggedError<UpgradeStateError>()("UpgradeStateError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The upgrade record could not be ${this.operation}: ${String(this.cause)}`;
  }
}

/** Another process is upgrading the same data folder (two hosts started on one `WONDER_DATA_DIR`). */
export class UpgradeBusyError extends Schema.TaggedError<UpgradeBusyError>()("UpgradeBusyError", {
  dataDir: Schema.String,
  pid: Schema.Number,
}) {
  override get message(): string {
    return `Another Cupola (process ${this.pid}) is already moving the previous host's data into ${this.dataDir}. Only one Cupola can use a data folder: stop the other one, or wait for it to finish, then start Cupola again.`;
  }
}

export type UpgradeError =
  | UpgradeBusyError
  | OldStoreError
  | TableCopyError
  | IdentityConflictError
  | UpgradeFileError
  | UpgradeStateError
  | UpgradeHistoryError;

/**
 * What the settings half did. `copied`: the old row's choices were written into T3's settings now.
 * `absent`: the old store has no row to copy (recorded, so nothing is ever written). `finished-before`:
 * an earlier start recorded it. `pending`: not run yet (no `ServerSettingsService` in the context, or
 * the write failed); the next call that has the service runs it.
 */
export type SettingsOutcome = "copied" | "absent" | "finished-before" | "pending";

/** What one identity file did. */
export type IdentityFileOutcome = "same-directory" | "copied" | "already-present" | "absent";

export interface UpgradeReport {
  /**
   * `none`: no old store, nothing to do. `done`: both halves are finished (now or before).
   * `history-pending`: the tables are finished and no `UpgradeHistory` was provided (or `deferHistory`).
   */
  readonly state: "none" | "done" | "history-pending";
  readonly oldStorePath: string;
  readonly identity: Readonly<Record<(typeof IDENTITY_FILES)[number], IdentityFileOutcome>>;
  /** The halves this call ran (empty on a rerun after both finished). */
  readonly ran: ReadonlyArray<Half>;
  /** This call's table report, or the stored one from the run that finished the half. */
  readonly tables: ReadonlyArray<TableReport>;
  /** The settings half (t3Settings.ts); `pending` when the old store is absent too (`state: "none"`). */
  readonly settings: SettingsOutcome;
}

const StoredTables = Schema.fromJsonString(Schema.Array(TableReport));
const StoredHistory = Schema.fromJsonString(Schema.Unknown);
const FinishedRow = Schema.Struct({ half: Schema.Literals(HALVES), report_json: Schema.String });

const stateError = (operation: string) => (cause: unknown) => new UpgradeStateError({ operation, cause });

const stateTableSql = (name: string) =>
  `CREATE TABLE IF NOT EXISTS ${name} (
    half TEXT PRIMARY KEY NOT NULL CHECK (half IN (${HALVES.map((half) => `'${half}'`).join(", ")})),
    source TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    report_json TEXT NOT NULL
  )`;

/**
 * Creates the runner's record table (idempotent). A table made before the `t3-settings` half
 * existed only allows `tables` and `history`: it is rebuilt with its rows, in one transaction.
 */
const ensureStateTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(stateTableSql(UPGRADE_TABLE)).raw;
  const [current] = yield* sql.unsafe<{ readonly sql: string }>(
    `SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?`,
    [UPGRADE_TABLE],
  );
  if (current === undefined || current.sql.includes("'t3-settings'")) return;
  const previous = `${UPGRADE_TABLE}_previous`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(`ALTER TABLE ${UPGRADE_TABLE} RENAME TO ${previous}`).raw;
      yield* sql.unsafe(stateTableSql(UPGRADE_TABLE)).raw;
      yield* sql.unsafe(
        `INSERT INTO ${UPGRADE_TABLE} (half, source, finished_at, report_json)
         SELECT half, source, finished_at, report_json FROM ${previous}`,
      ).raw;
      yield* sql.unsafe(`DROP TABLE ${previous}`).raw;
    }),
  );
}).pipe(Effect.mapError(stateError("created")));

/** The finished halves and their stored reports. */
export const finishedHalves = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureStateTable;
  const rows = yield* sql
    .unsafe(`SELECT half, report_json FROM ${UPGRADE_TABLE}`)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(FinishedRow))), Effect.mapError(stateError("read")));
  return new Map(rows.map((row) => [row.half, row.report_json] as const));
});

const recordFinished = Effect.fn("cupola.migrate.recordFinished")(function* (
  half: Half,
  source: string,
  finishedAt: string,
  report: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql
    .unsafe(`INSERT INTO ${UPGRADE_TABLE} (half, source, finished_at, report_json) VALUES (?, ?, ?, ?)`, [
      half,
      source,
      finishedAt,
      report,
    ])
    .raw.pipe(Effect.mapError(stateError("written")));
});

const sameFile = (a: string, b: string): boolean => {
  try {
    const left = NodeFS.statSync(a);
    const right = NodeFS.statSync(b);
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return NodePath.resolve(a) === NodePath.resolve(b);
  }
};

const readIfPresent = (path: string): Buffer | undefined => {
  try {
    return NodeFS.readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

/**
 * Makes `<dataDir>/<file>` the old host's: written owner-only beside it, then hard-linked into place,
 * so a reader never sees half a key and an existing file is never replaced.
 */
export const carryIdentityFile = (
  file: (typeof IDENTITY_FILES)[number],
  options: Pick<UpgradeOptions, "oldDataDir" | "dataDir">,
): Effect.Effect<IdentityFileOutcome, IdentityConflictError | UpgradeFileError> => {
  const oldPath = NodePath.join(options.oldDataDir, file);
  const newPath = NodePath.join(options.dataDir, file);
  return Effect.suspend(() => {
    if (sameFile(options.oldDataDir, options.dataDir)) return Effect.succeed("same-directory" as const);
    return Effect.try({
      try: (): IdentityFileOutcome => {
        const old = readIfPresent(oldPath);
        if (old === undefined) return "absent";
        const present = readIfPresent(newPath);
        if (present !== undefined) {
          if (!present.equals(old)) throw new IdentityConflictError({ file, oldPath, newPath });
          return "already-present";
        }
        NodeFS.mkdirSync(options.dataDir, { recursive: true });
        const temporary = `${newPath}.upgrade-${process.pid}.tmp`;
        NodeFS.rmSync(temporary, { force: true });
        NodeFS.writeFileSync(temporary, old, { mode: 0o600, flag: "wx" });
        try {
          NodeFS.linkSync(temporary, newPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          // Someone else put it there first: it must be the same.
          if (!NodeFS.readFileSync(newPath).equals(old)) throw new IdentityConflictError({ file, oldPath, newPath });
          return "already-present";
        } finally {
          NodeFS.rmSync(temporary, { force: true });
        }
        return "copied";
      },
      catch: (cause) =>
        Schema.is(IdentityConflictError)(cause)
          ? cause
          : new UpgradeFileError({ path: newPath, reason: cause instanceof Error ? cause.message : String(cause) }),
    });
  });
};

/** The runner's lock in the new data directory, held while a call runs (`holdUpgradeLock`). */
export const LOCK_FILE = "cupola-upgrade.lock";

/** Upgrades this process is running, by data directory: a second call in the same process waits for none. */
const heldHere = new Set<string>();

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const beforeBoot = (path: string, nowMs: number): boolean => {
  try {
    return NodeFS.statSync(path).mtimeMs < nowMs - NodeOS.uptime() * 1000;
  } catch {
    return false;
  }
};

/** The process id a lock names; `undefined` when there is no lock or it names none. */
const lockHolder = (lock: Buffer | undefined): number | undefined => {
  const pid = Number.parseInt(lock?.toString("utf8").split("\n")[0] ?? "", 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
};

/**
 * One upgrade per data folder: `<dataDir>/cupola-upgrade.lock`, created exclusively with this
 * process's id and removed when the call ends. A lock whose process is gone (a killed start, or
 * one from before the computer restarted) is taken over; a live one is `UpgradeBusyError`, so the second host stops with the reason instead of
 * writing the same tables and chats at the same time.
 */
export const holdUpgradeLock = (dataDir: string): Effect.Effect<void, UpgradeBusyError | UpgradeFileError, Scope.Scope> => {
  const key = NodePath.resolve(dataDir);
  const path = NodePath.join(key, LOCK_FILE);
  const token = `${process.pid}\n${NodeCrypto.randomUUID()}\n`;
  const take = (nowMs: number) => Effect.try({
    try: (): number | undefined => {
      if (heldHere.has(key)) return process.pid;
      NodeFS.mkdirSync(key, { recursive: true });
      // Written beside it and hard-linked into place: a lock is never seen half written.
      const temporary = `${path}.${process.pid}.tmp`;
      NodeFS.writeFileSync(temporary, token, { mode: 0o600 });
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            NodeFS.linkSync(temporary, path);
            heldHere.add(key);
            return undefined;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
          const seen = readIfPresent(path);
          if (seen === undefined) continue;
          const holder = lockHolder(seen);
          if (holder !== undefined && holder !== process.pid && processAlive(holder) && !beforeBoot(path, nowMs)) return holder;
          // Left by a process that is gone, by one before the computer restarted (its id may be another
          // program's now), or unreadable: take it over, unless another start just did.
          if (readIfPresent(path)?.equals(seen) === true) NodeFS.rmSync(path, { force: true });
        }
        return lockHolder(readIfPresent(path)) ?? process.pid;
      } finally {
        NodeFS.rmSync(temporary, { force: true });
      }
    },
    catch: (cause) => new UpgradeFileError({ path, reason: cause instanceof Error ? cause.message : String(cause) }),
  });
  const release = Effect.sync(() => {
    heldHere.delete(key);
    if (readIfPresent(path)?.toString("utf8") === token) NodeFS.rmSync(path, { force: true });
  });
  return Effect.acquireRelease(
    Clock.currentTimeMillis.pipe(
      Effect.flatMap(take),
      Effect.flatMap((holder) =>
        holder === undefined ? Effect.void : Effect.fail(new UpgradeBusyError({ dataDir: key, pid: holder })),
      ),
    ),
    () => release,
  ).pipe(Effect.asVoid);
};

const StoredSettings = Schema.fromJsonString(Schema.Unknown);

/**
 * The settings half (t3Settings.ts), when T3's `ServerSettingsService` is in the context: the old
 * row's choices through `updateSettings`, then the record. The write and the record are not one
 * transaction (T3 keeps its settings in a file): a start killed between them writes the same old
 * values again on the next start, before the owner could have changed them.
 */
const copySettings = Effect.fn("cupola.migrate.copySettings")(function* (oldStorePath: string, now: Effect.Effect<string>) {
  const service = yield* Effect.serviceOption(ServerSettingsService);
  if (Option.isNone(service)) return "pending" as const;
  const patch = yield* Effect.scoped(Effect.map(oldStore(oldStorePath), oldKeepWorkingPatch));
  if (patch !== undefined) {
    const written = yield* service.value.updateSettings(patch).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning("The previous host's keep-working settings could not be written into T3's settings; the next start tries again").pipe(
          Effect.annotateLogs({ reason: cause.message }),
          Effect.as(false),
        ),
      ),
    );
    if (!written) return "pending" as const;
  }
  const report = yield* Schema.encodeEffect(StoredSettings)({ copied: patch ?? null }).pipe(
    Effect.mapError(stateError("encoded")),
  );
  yield* recordFinished("t3-settings", oldStorePath, yield* now, report);
  if (patch !== undefined) {
    yield* Effect.log("Cupola moved the previous host's keep-working settings into T3's settings").pipe(
      Effect.annotateLogs({ keys: Object.keys(patch).join(",") }),
    );
  }
  return patch === undefined ? ("absent" as const) : ("copied" as const);
});

/**
 * Runs whatever is left of the upgrade. Needs T3's `SqlClient` (Cupola's migrations are run first
 * if they have not been). Safe to call on every start: once both halves are finished it reads one
 * table and returns.
 */
export const runUpgrade = Effect.fn("cupola.migrate.runUpgrade")(function* (options: UpgradeOptions) {
  const oldStorePath = NodePath.join(options.oldDataDir, OLD_STORE_FILE);
  const now = options.now === undefined ? DateTime.now.pipe(Effect.map(DateTime.formatIso)) : Effect.sync(options.now);
  const progress = options.progress ?? (() => Effect.void);
  const identity = { "host-key": "absent", "host-installation-id": "absent" } as Record<
    (typeof IDENTITY_FILES)[number],
    IdentityFileOutcome
  >;
  if (!NodeFS.existsSync(oldStorePath)) {
    return { state: "none", oldStorePath, identity, ran: [], tables: [], settings: "pending" } satisfies UpgradeReport as UpgradeReport;
  }
  yield* holdUpgradeLock(options.dataDir);
  const sql = yield* SqlClient.SqlClient;
  yield* Migrations.runMigrations().pipe(Effect.mapError(stateError("prepared (Cupola's migrations)")));

  for (const file of IDENTITY_FILES) identity[file] = yield* carryIdentityFile(file, options);

  const finished = yield* finishedHalves;
  const ran: Array<Half> = [];
  let tables: ReadonlyArray<TableReport>;
  const stored = finished.get("tables");
  if (stored !== undefined) {
    tables = yield* Schema.decodeEffect(StoredTables)(stored).pipe(Effect.mapError(stateError("read")));
  } else {
    tables = yield* Effect.scoped(
      Effect.gen(function* () {
        const old = yield* oldStore(oldStorePath);
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const reports = yield* copyTables(old, (done, total) => progress("tables", done, total));
            const report = yield* Schema.encodeEffect(StoredTables)(reports).pipe(Effect.mapError(stateError("encoded")));
            yield* recordFinished("tables", oldStorePath, yield* now, report);
            return reports;
          }),
        );
      }),
    ).pipe(Effect.catchTag("SqlError", stateError("committed")));
    ran.push("tables");
    yield* Effect.log("Cupola moved the previous host's devices and settings").pipe(
      Effect.annotateLogs({ tables: tables.filter((table) => table.present).map((table) => `${table.from}:${table.written}`) }),
    );
  }

  const settings = finished.has("t3-settings") ? ("finished-before" as const) : yield* copySettings(oldStorePath, now);
  if (settings === "copied" || settings === "absent") ran.push("t3-settings");

  if (finished.has("history")) return { state: "done", oldStorePath, identity, ran, tables, settings } satisfies UpgradeReport as UpgradeReport;
  if (options.deferHistory === true) {
    return { state: "history-pending", oldStorePath, identity, ran, tables, settings } satisfies UpgradeReport as UpgradeReport;
  }
  const history = yield* Effect.serviceOption(UpgradeHistory);
  if (Option.isNone(history)) {
    yield* Effect.logWarning("The previous host's chats wait for the history upgrade; they move on a later start");
    return { state: "history-pending", oldStorePath, identity, ran, tables, settings } satisfies UpgradeReport as UpgradeReport;
  }
  const historyReport = yield* history.value.run({
    oldStorePath,
    oldDataDir: options.oldDataDir,
    progress: (done, total) => progress("history", done, total),
  });
  const historyJson = yield* Schema.encodeEffect(StoredHistory)(historyReport ?? null).pipe(
    Effect.mapError(stateError("encoded")),
  );
  yield* recordFinished("history", oldStorePath, yield* now, historyJson);
  ran.push("history");
  return { state: "done", oldStorePath, identity, ran, tables, settings } satisfies UpgradeReport as UpgradeReport;
}, Effect.scoped);

/**
 * The runner as a Layer for the server: build it after Cupola's store (on T3's connection) and
 * before any module, so no route answers from tables the upgrade has not filled. A failure stops
 * the start with the error's own words.
 */
export const layer = (options: UpgradeOptions) => Layer.effectDiscard(runUpgrade(options));
