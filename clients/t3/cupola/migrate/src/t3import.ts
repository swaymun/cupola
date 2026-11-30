/**
 * Settings → Import chats from T3 Code: copies the Projects and threads of a T3 Code home
 * (`~/.t3`, or `T3CODE_HOME`) into Cupola's store.
 *
 * - T3 Code's database is never opened for writing. It is copied with SQLite's backup (as T3's own
 *   `initializeV2Database` copies a V1 store) into a scratch folder, and T3's migrations bring an
 *   older copy up to this server's schema; the copy is deleted afterwards. A copy from a newer
 *   T3 Code (migrations this server does not know) is read as it is: nothing is run on it, and
 *   only the tables and columns named here and in T3's stores are read. An event of a type this
 *   server does not know is left out (T3's own `skipUnknownEventTypes`), and that thread is then
 *   brought to the state T3 Code's projections record, as a pruned thread is.
 * - Cupola's store is T3's event store, so each thread's events are written as T3 Code wrote them,
 *   through T3's `EventSinkV2`, and T3's projections rebuild the thread. Event ids are kept, so a
 *   cut-short thread is finished from the events it lacks.
 * - Threads are skipped, not duplicated, when Cupola already has them: linked to a Cupola chat
 *   through the old host's `t3_code_threads` map (that chat moved with the upgrade), already in
 *   Cupola's store, or on a provider session a Cupola thread already continues. A thread still
 *   running in T3 Code waits for the next import. Helper threads go with their parent. The offer
 *   and the result both say how many chats are not imported, reason by reason (`notImported`).
 * - A T3 Project whose folder is already a Cupola Project joins that Project.
 * - `cupola_t3import_threads` and `cupola_t3import_projects` record what came over; running the
 *   import again brings threads it has not brought before, and the turns T3 Code added since to
 *   the ones it has (`source_sequence`: T3 Code's newest event of the thread when it was last
 *   brought). Records are matched by id, so no turn comes twice. A chat that went on in both
 *   (Cupola has runs T3 Code lacks, and T3 Code runs Cupola lacks) is left as it is: `diverged`.
 * - A chat the upgrade moved from the old host that holds the same provider session, and that
 *   nobody has sent to in Cupola since, does not stand in the way: T3 Code's thread comes over as
 *   itself and the moved copy is archived (`cupola_t3import_superseded`).
 * - T3 Code prunes its event log (ProjectionMaintenance `pruneEventStore`): after a day only
 *   `thread.created`, each run's `running` update and the newest event of a thread remain, and
 *   the projections alone hold how the runs ended and what was said. T3 Code records how far it
 *   pruned (`event-log-pruned-through`) and serves a snapshot instead of a replay below that. The
 *   import does the same: a thread that began at or below that mark gets its surviving events and
 *   then the state T3 Code's projection store serves, as events carrying that state
 *   (`stateEvents`). A thread an earlier import brought from the events alone is corrected the
 *   same way, once (`cupola_t3import_reconciled`).
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  CommandId,
  EventId,
  type OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { attachmentRelativePath } from "t3/src/attachmentStore.ts";
import * as EventSink from "t3/src/orchestration-v2/EventSink.ts";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import { migrationManifest } from "t3/src/persistence/Migrations.ts";
import * as OrchestrationEventStore from "t3/src/persistence/OrchestrationEventStore.ts";
import * as ProviderSessionRuntime from "t3/src/persistence/ProviderSessionRuntime.ts";
import * as Sqlite from "t3/src/persistence/Sqlite.ts";

import { ID_PREFIX as MOVED_ID_PREFIX } from "./Mapping.ts";

export class T3ImportError extends Schema.TaggedError<T3ImportError>()("T3ImportError", {
  operation: Schema.String,
  threadId: Schema.optional(Schema.String),
  /** The step read T3 Code's database (the copy); the thread is unreadable, not unwritten. */
  fromSource: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.threadId === undefined
      ? `Importing chats from T3 Code failed (${this.operation}).`
      : `Importing T3 Code thread ${this.threadId} failed (${this.operation}).`;
  }
}

const isT3ImportError = Schema.is(T3ImportError);

export const T3ImportInput = Schema.Struct({
  /** T3 Code's home. Default: `T3CODE_HOME`, else `~/.t3`. */
  t3Home: Schema.optional(Schema.String),
  /** The old host's store (`wonder.sqlite3`), for its `t3_code_threads` map. */
  oldDatabasePath: Schema.optional(Schema.String),
  /** Cupola's attachment folder (`ServerConfig.attachmentsDir`); without it no files are copied. */
  attachmentsDir: Schema.optional(Schema.String),
  /** Where the temporary copy of T3 Code's database goes. Default: the system temp folder. */
  scratchDir: Schema.optional(Schema.String),
});
export type T3ImportInput = typeof T3ImportInput.Type;

/**
 * Why a thread was not brought over:
 * - `linked`: a Cupola chat already is this thread (`t3_code_threads`);
 * - `in-cupola`: Cupola's store already has a thread with this id;
 * - `same-session`: a Cupola thread already continues its provider session;
 * - `running`: still running in T3 Code; the next import brings it;
 * - `diverged`: brought before, and since then it went on both in T3 Code and in Cupola; the two
 *   histories are not merged, and T3 Code's later turns stay in T3 Code;
 * - `deleted`: deleted in T3 Code;
 * - `failed`: it could not be read or written; the next import tries again. `detail` begins
 *   `unreadable: ` when T3 Code's record of it could not be read, `not written: ` otherwise.
 */
export const T3ImportSkipReason = Schema.Literals([
  "linked",
  "in-cupola",
  "same-session",
  "running",
  "diverged",
  "deleted",
  "failed",
]);
export type T3ImportSkipReason = typeof T3ImportSkipReason.Type;

/**
 * T3 Code's database beside this server's schema (T3's migration list): `older` is brought up to
 * date on the copy, `newer` has migrations this server does not know and is read as it is.
 */
export const T3ImportSourceSchema = Schema.Literals(["older", "current", "newer"]);
export type T3ImportSourceSchema = typeof T3ImportSourceSchema.Type;

/**
 * Threads that are not imported, counted by reason. `why` narrows `failed` to the step that
 * failed (`unreadable: read the thread's events`); it never quotes a chat.
 */
export const T3ImportNotImported = Schema.Array(
  Schema.Struct({
    reason: T3ImportSkipReason,
    why: Schema.optional(Schema.String),
    /** Chats a person sees in the list. */
    chats: Schema.Number,
    /** Helper (subagent) threads, which share their chat's outcome. */
    helpers: Schema.Number,
  }),
);
export type T3ImportNotImported = typeof T3ImportNotImported.Type;

export const T3ImportSummary = Schema.Struct({
  /** `missing`: no T3 Code database at the home; `ready`: it was read. */
  source: Schema.Literals(["missing", "ready"]),
  t3Home: Schema.String,
  /** Absent when the home has no database. */
  sourceSchema: Schema.optional(T3ImportSourceSchema),
  projectsFound: Schema.Number,
  projectsImported: Schema.Number,
  /** T3 Projects whose folder already was a Cupola Project; their threads joined it. */
  projectsJoined: Schema.Number,
  threadsFound: Schema.Number,
  /** Threads brought over by this run, helper threads included. */
  threadsImported: Schema.Number,
  /** Chats brought over by this run: threads a person sees in the list (helper threads go with them). */
  chatsImported: Schema.Number,
  /** Threads an earlier import already brought over. */
  threadsAlreadyImported: Schema.Number,
  /** Of those, threads this run brought up to date with T3 Code (helper threads included). */
  threadsUpdated: Schema.Number,
  /** Chats an earlier import brought that got the turns T3 Code added since. */
  chatsUpdated: Schema.Number,
  /** Chats the upgrade moved from the old host that this run archived: T3 Code's own thread replaced them. */
  movedChatsArchived: Schema.Number,
  /**
   * Threads Cupola already had from T3 Code whose runs, turns or messages this run corrected to
   * what T3 Code records (an earlier import read T3 Code's pruned event log alone).
   */
  threadsRepaired: Schema.Number,
  skipped: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      title: Schema.String,
      reason: T3ImportSkipReason,
      detail: Schema.optional(Schema.String),
      /** A helper (subagent) thread: it shares its chat's outcome, so a count of chats leaves it out. */
      helper: Schema.optional(Schema.Boolean),
    }),
  ),
  /** `skipped`, counted by reason. */
  notImported: T3ImportNotImported,
  /**
   * Events of a type this server does not know, in the threads this run brought (a newer T3 Code
   * wrote them). They stay in T3 Code; each such thread got T3 Code's recorded state instead.
   */
  unknownEvents: Schema.Number,
  eventsWritten: Schema.Number,
  attachmentsCopied: Schema.Number,
});
export type T3ImportSummary = typeof T3ImportSummary.Type;

/** What an import would bring now, without bringing anything (the "Import N chats" offer). */
export const T3ImportPreview = Schema.Struct({
  /** `missing`: no T3 Code database at the home; `ready`: it was read. */
  source: Schema.Literals(["missing", "ready"]),
  t3Home: Schema.String,
  /** Absent when the home has no database. */
  sourceSchema: Schema.optional(T3ImportSourceSchema),
  /**
   * Chats a run would bring: threads a person sees in the list that Cupola does not have, not
   * deleted, not linked to a moved chat, not running, and readable. Helper threads are not
   * counted; they go with their chat.
   */
  newChats: Schema.Number,
  /** Chats still running in T3 Code; an import after they finish brings them. */
  runningChats: Schema.Number,
  /** Threads the T3 Code home has, deleted and helper threads included. */
  threadsFound: Schema.Number,
  /** Chats an earlier import already brought over. */
  alreadyImported: Schema.Number,
  /** Of those, chats T3 Code has added turns to since; a run brings the new turns. */
  updatedChats: Schema.Number,
  /** Of `newChats`: archived in T3 Code (they come over archived) and with no run yet (they come over empty). */
  archivedChats: Schema.Number,
  emptyChats: Schema.Number,
  /** Every thread a run would not bring, counted by reason; `running` repeats `runningChats`. */
  notImported: T3ImportNotImported,
});
export type T3ImportPreview = typeof T3ImportPreview.Type;

/** What `repair` corrected in threads an earlier import brought over. */
export const T3ImportRepair = Schema.Struct({
  threadsRepaired: Schema.Number,
  eventsWritten: Schema.Number,
});
export type T3ImportRepair = typeof T3ImportRepair.Type;

/** How far a run is: chats finished (brought over, or failed) of the chats it set out to bring. */
export interface T3ImportProgress {
  readonly done: number;
  readonly total: number;
}

export class T3Import extends Context.Service<
  T3Import,
  {
    readonly run: (
      input: T3ImportInput,
      onProgress?: (progress: T3ImportProgress) => Effect.Effect<void>,
    ) => Effect.Effect<T3ImportSummary, T3ImportError>;
    /** Counts what `run` would bring now. Cached until T3 Code's database changes or a run ends. */
    readonly preview: (input: T3ImportInput) => Effect.Effect<T3ImportPreview, T3ImportError>;
    /**
     * Corrects threads an earlier import brought over to the state T3 Code records, and brings
     * nothing new. T3 Code's database is read only when such a thread has not been checked yet.
     */
    readonly repair: (input: T3ImportInput) => Effect.Effect<T3ImportRepair, T3ImportError>;
  }
>()("@cupola/migrate/t3import") {}

/** T3 Code's home: `T3CODE_HOME`, else `.t3` in the user's home (crates/wonderd/src/t3_code.rs `t3_home`). */
export function defaultT3Home(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env["T3CODE_HOME"];
  return explicit !== undefined && explicit !== "" ? explicit : NodePath.join(NodeOs.homedir(), ".t3");
}

/** T3 Code's store under its home (T3's `ServerConfig.dbPath`). */
export const t3DatabasePath = (home: string) => NodePath.join(home, "userdata", "statev2.sqlite");

export const MIGRATIONS_TABLE = "cupola_t3import_migrations";
const EVENT_BATCH_SIZE = 100;
const ACTIVE_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;

const createTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE cupola_t3import_projects (
      source_project_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      joined INTEGER NOT NULL CHECK (joined IN (0, 1)),
      imported_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE cupola_t3import_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('importing', 'completed')),
      events_written INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;
});

/** Threads brought to the state T3 Code's projections record; each is done once. */
const createReconciledTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE cupola_t3import_reconciled (
      thread_id TEXT PRIMARY KEY,
      events_written INTEGER NOT NULL,
      reconciled_at TEXT NOT NULL
    )
  `;
});

/**
 * `source_sequence`: T3 Code's newest event of the thread when it was last brought (null for a
 * thread an older import brought). `cupola_t3import_superseded`: chats the upgrade moved from the
 * old host that T3 Code's own thread replaced.
 */
const createSourceMark = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE cupola_t3import_threads ADD COLUMN source_sequence INTEGER`;
  yield* sql`
    CREATE TABLE cupola_t3import_superseded (
      thread_id TEXT PRIMARY KEY,
      by_thread_id TEXT NOT NULL,
      archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
      superseded_at TEXT NOT NULL
    )
  `;
});

const runMigrations = Migrator.make({})({
  loader: Migrator.fromRecord({
    "1_T3ImportCursor": createTables,
    "2_T3ImportReconciled": createReconciledTable,
    "3_T3ImportSourceMark": createSourceMark,
  }),
  table: MIGRATIONS_TABLE,
});

/** T3 Code threads a Cupola chat already is, by T3 thread id → the chat's conversation id. */
export function readLinkedThreads(oldDatabasePath: string | undefined): Map<string, string> {
  const linked = new Map<string, string>();
  if (oldDatabasePath === undefined || !NodeFs.existsSync(oldDatabasePath)) return linked;
  const database = new NodeSqlite.DatabaseSync(oldDatabasePath, { readOnly: true });
  try {
    const table = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 't3_code_threads'")
      .get();
    if (table === undefined) return linked;
    const rows = database
      .prepare("SELECT conversation_id, t3_thread_id FROM t3_code_threads ORDER BY updated_at")
      .all() as Array<{ conversation_id: string; t3_thread_id: string }>;
    for (const row of rows) linked.set(row.t3_thread_id, row.conversation_id);
  } finally {
    database.close();
  }
  return linked;
}

/** A consistent copy of T3 Code's database, even while T3 Code is writing it. */
async function snapshot(sourcePath: string, targetPath: string): Promise<void> {
  const database = new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true });
  try {
    await NodeSqlite.backup(database, targetPath);
  } finally {
    database.close();
  }
}

const KNOWN_MIGRATIONS = new Map<number, string>(migrationManifest.map(([id, name]) => [id, name]));
const NEWEST_KNOWN_MIGRATION = Math.max(0, ...KNOWN_MIGRATIONS.keys());

/**
 * Where a T3 Code database stands beside this server's migration list. `newer` when it records a
 * migration this server does not have (T3 Code Nightly runs ahead of the T3 this server is built
 * on); T3's migrator would skip those ids and warn, and must not run anything on such a file.
 */
export function sourceSchemaOf(databasePath: string): T3ImportSourceSchema {
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    const table = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'")
      .get();
    if (table === undefined) return "older";
    const rows = database.prepare("SELECT migration_id FROM effect_sql_migrations").all() as Array<{
      migration_id: number;
    }>;
    const recorded = rows.map((row) => Number(row.migration_id));
    if (recorded.some((id) => !KNOWN_MIGRATIONS.has(id))) return "newer";
    return Math.max(0, ...recorded) < NEWEST_KNOWN_MIGRATION ? "older" : "current";
  } finally {
    database.close();
  }
}

/**
 * T3's stores on the scratch copy. T3's migrations bring an older T3 Code's store up to date; a
 * newer one is opened as it is, with no setup and no migration, and the stores read the tables
 * and columns they name (later T3 migrations add tables, columns and indexes beside them).
 */
const sourceLayer = (
  copyPath: string,
  schema: T3ImportSourceSchema,
  platform: Context.Context<FileSystem.FileSystem | Path.Path>,
) => {
  const database =
    schema === "newer"
      ? NodeSqliteClient.layer({ filename: copyPath })
      : Sqlite.layerFromPath(copyPath).pipe(Layer.provide(Layer.succeedContext(platform)));
  return Layer.mergeAll(
    database,
    OrchestrationEventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database)),
    ProjectStore.layer.pipe(Layer.provideMerge(database)),
    ProviderSessionRuntime.layer.pipe(Layer.provideMerge(database)),
  );
};

interface SourceThread {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly parentThreadId: ThreadId | null;
  readonly relationship: "fork" | "subagent" | null;
  readonly deleted: boolean;
  readonly archived: boolean;
  /** No run, message or turn item: a chat opened in T3 Code and never sent to. */
  readonly empty: boolean;
  /** The sequence of its newest event; with its id, what a readability check is remembered by. */
  readonly lastSequence: number;
  /** When T3 Code last changed the thread (its projection's `updated_at`). */
  readonly updatedAt: string;
  readonly running: boolean;
  /**
   * T3 Code may have pruned this thread's events (it began at or below the pruned-through mark):
   * its events alone no longer say how its runs ended, T3 Code's projections do.
   */
  readonly pruned: boolean;
}

/** A thread a person sees in the list; a helper (subagent) thread is part of its parent's chat. */
const isChat = (thread: SourceThread) => thread.relationship !== "subagent";

/** What a re-import does with a thread an earlier import brought. */
export type SyncDecision = "current" | "update" | "diverged";

/**
 * A thread an earlier import brought, beside T3 Code's now. `changed`: T3 Code wrote the thread
 * since it was last brought. Runs are matched by id:
 * - T3 Code wrote nothing, or only Cupola went on: `current`, nothing to do;
 * - only T3 Code went on (new runs, or a change to the thread's own record): `update`, and T3
 *   Code's state wins;
 * - both went on: `diverged`, and neither history is rewritten.
 */
export function syncDecision(input: {
  readonly changed: boolean;
  readonly sourceRuns: ReadonlySet<string>;
  readonly localRuns: ReadonlySet<string>;
}): { readonly decision: SyncDecision; readonly newRuns: number } {
  if (!input.changed) return { decision: "current", newRuns: 0 };
  let newRuns = 0;
  for (const run of input.sourceRuns) if (!input.localRuns.has(run)) newRuns += 1;
  let continued = false;
  for (const run of input.localRuns) {
    if (input.sourceRuns.has(run)) continue;
    continued = true;
    break;
  }
  if (!continued) return { decision: "update", newRuns };
  return { decision: newRuns > 0 ? "diverged" : "current", newRuns };
}

/** The import's record of a thread it brought. */
interface CursorRow {
  readonly state: string;
  readonly projectId: string;
  /** T3 Code's newest event of the thread when it was last brought; null from an older import. */
  readonly sourceSequence: number | null;
  /** When the import last wrote the thread. */
  readonly updatedAt: string;
}

/**
 * Whether T3 Code wrote the thread since it was last brought. A thread an older import brought
 * has no sequence on record; T3 Code's own clock is compared with the import's instead.
 */
const changedSince = (thread: SourceThread, row: CursorRow) =>
  row.sourceSequence === null ? thread.updatedAt > row.updatedAt : thread.lastSequence > row.sourceSequence;

/** Run ids the upgrade from the old host wrote (Mapping.ts `runIdOf`). */
const MOVED_RUN_IDS = `${MOVED_ID_PREFIX}:run:%`;

const groupBy = (rows: ReadonlyArray<{ readonly thread_id: string; readonly run_id: string }>) => {
  const byThread = new Map<string, Set<string>>();
  for (const row of rows) {
    const runs = byThread.get(row.thread_id) ?? new Set<string>();
    runs.add(row.run_id);
    byThread.set(row.thread_id, runs);
  }
  return byThread;
};
const NO_RUNS: ReadonlySet<string> = new Set();

/**
 * What T3 Code's database looks like on disk now (its file and write-ahead log), so a count is
 * read again only after T3 Code wrote something. `undefined` when there is no database.
 */
function sourceStamp(home: string): string | undefined {
  const parts: Array<string> = [];
  for (const file of [t3DatabasePath(home), `${t3DatabasePath(home)}-wal`]) {
    try {
      const stat = NodeFs.statSync(file);
      parts.push(`${stat.size}:${stat.mtimeMs}`);
    } catch {
      if (parts.length === 0) return undefined;
      parts.push("-");
    }
  }
  return parts.join("/");
}

/** A provider session a thread runs on, as T3's provider-thread projection names it. */
interface NativeSession {
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly nativeId: string;
}

interface ThreadRemap {
  readonly projectId: ProjectId;
  /** Linked T3 threads → the Cupola chat that is them. */
  readonly threads: ReadonlyMap<string, string>;
}

type ThreadRecordEvent = Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>;

/**
 * Whether a `thread.*` event carries the thread's whole record, as most do. Told by the payload,
 * not by a list of names: T3 adds thread events that carry something smaller
 * (`thread.pull-request-link-updated`, and `thread.visit-recorded` since v0.1.10), and an event
 * this code has never seen must be imported as written, not read as a record it is not.
 */
const carriesThreadRecord = (event: OrchestrationV2DomainEvent): event is ThreadRecordEvent =>
  event.type.startsWith("thread.") &&
  typeof event.payload === "object" &&
  event.payload !== null &&
  "projectId" in event.payload &&
  "lineage" in event.payload;

/** The same event with its Project and lineage pointing where they live in Cupola. */
export function remapEvent(
  event: OrchestrationV2DomainEvent,
  remap: ThreadRemap,
): OrchestrationV2DomainEvent {
  if (!carriesThreadRecord(event)) return event;
  const threadEvent = event;
  const thread = threadEvent.payload;
  const mapped = (id: ThreadId | null) =>
    id === null ? null : ThreadId.make(remap.threads.get(id) ?? id);
  const forkedFrom =
    thread.forkedFrom?.type === "run" && remap.threads.has(thread.forkedFrom.threadId)
      ? null // the run it forked from is not in Cupola: the linked chat moved from the old store
      : thread.forkedFrom;
  return {
    ...threadEvent,
    payload: {
      ...thread,
      projectId: remap.projectId,
      lineage: {
        ...thread.lineage,
        parentThreadId: mapped(thread.lineage.parentThreadId),
        rootThreadId: mapped(thread.lineage.rootThreadId) ?? thread.lineage.rootThreadId,
      },
      forkedFrom,
    },
  } as OrchestrationV2DomainEvent;
}

type ThreadProjection = OrchestrationV2ThreadProjection;
/** The record an event of this type carries (several thread events share one member of the union). */
type PayloadOf<Type extends OrchestrationV2DomainEvent["type"]> = OrchestrationV2DomainEvent extends infer Event
  ? Event extends { readonly type: infer Types; readonly payload: infer Payload }
    ? Type extends Types
      ? Payload
      : never
    : never
  : never;

const encodeProjectionJson = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadProjection));
/** A projection as the wire carries it (JSON), so two records compare field by field. */
const encodeProjection = (projection: ThreadProjection) =>
  encodeProjectionJson(projection) as unknown as typeof OrchestrationV2ThreadProjection.Encoded;
const encodePositions = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.Number]))),
);

/**
 * A projection's records, kind by kind, each with the event that carries one whole record. The
 * order is the order they are written in: a turn item's position needs its run.
 */
const STATE_KINDS = [
  ["runs", "run.updated"],
  ["attempts", "run-attempt.updated"],
  ["nodes", "node.updated"],
  ["providerSessions", "provider-session.updated"],
  ["providerThreads", "provider-thread.updated"],
  ["providerTurns", "provider-turn.updated"],
  ["runtimeRequests", "runtime-request.updated"],
  ["subagents", "subagent.updated"],
  ["messages", "message.updated"],
  ["turnItems", "turn-item.updated"],
  ["plans", "plan.updated"],
  ["checkpointScopes", "checkpoint-scope.created"],
  ["checkpoints", "checkpoint.captured"],
  ["contextHandoffs", "context-handoff.updated"],
  ["contextTransfers", "context-transfer.updated"],
] as const satisfies ReadonlyArray<
  readonly [ProjectionStore.ProjectionRecordField, OrchestrationV2DomainEvent["type"]]
>;

export interface StateEvents {
  /** In write order; the thread's own record is last. */
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  /** Cupola has runs of its own in this thread; only runs it shares with T3 Code are touched. */
  readonly continued: boolean;
}

/**
 * The events that take Cupola's copy of a thread (`local`) to what T3 Code records (`source`):
 * one per record Cupola lacks or holds differently, each carrying T3 Code's whole record, as every
 * orchestration event does. Nothing when the two already agree.
 *
 * - The thread keeps its Cupola Project, lineage and fork origin (`remapEvent` set them).
 * - When the chat went on in Cupola (it has runs T3 Code does not), only records of the runs both
 *   have are corrected, and the thread's own record is put back as Cupola had it.
 * - A provider thread that belongs to another thread (a helper's) comes with that thread, as its
 *   events do: writing it here would move that thread's active provider thread.
 */
export function stateEvents(input: {
  readonly source: ThreadProjection;
  readonly local: ThreadProjection;
}): StateEvents {
  const { source, local } = input;
  const threadId = local.thread.id;
  const sourceRuns = new Set<string>(source.runs.map((run) => run.id));
  const localRuns = new Set<string>(local.runs.map((run) => run.id));
  const continued = local.runs.some((run) => !sourceRuns.has(run.id));
  const thread = continued
    ? local.thread
    : {
        ...source.thread,
        projectId: local.thread.projectId,
        lineage: local.thread.lineage,
        forkedFrom: local.thread.forkedFrom,
      };
  const wanted = encodeProjection({ ...source, thread });
  const have = encodeProjection(local);
  const occurredAt = source.thread.updatedAt;
  const events: Array<OrchestrationV2DomainEvent> = [];
  const push = <Type extends OrchestrationV2DomainEvent["type"]>(
    type: Type,
    payload: PayloadOf<Type>,
  ) => {
    events.push({
      id: EventId.make(`t3import:state:${NodeCrypto.randomUUID()}`),
      threadId,
      occurredAt,
      type,
      payload,
    } as OrchestrationV2DomainEvent);
  };

  for (const [kind, type] of STATE_KINDS) {
    const records: ReadonlyArray<{ readonly id: string; readonly runId?: string | null }> = source[kind];
    const held: ReadonlyArray<{ readonly id: string }> = have[kind];
    const haveById = new Map(held.map((record) => [record.id, record]));
    records.forEach((record, index) => {
      if (continued) {
        const runId = kind === "runs" ? record.id : record.runId;
        if (typeof runId !== "string" || !localRuns.has(runId)) return;
      }
      const mine = haveById.get(record.id);
      if (mine !== undefined && NodeUtil.isDeepStrictEqual(mine, wanted[kind][index])) return;
      if (kind === "providerThreads") {
        const owner = source.providerThreads[index]?.appThreadId ?? null;
        if (owner !== null && owner !== threadId) return;
      }
      // Only `attached` binds a session to the thread; `updated` changes one already bound.
      const eventType = kind === "providerSessions" && mine === undefined ? "provider-session.attached" : type;
      push(eventType, source[kind][index] as PayloadOf<typeof eventType>);
    });
  }
  if (!continued) {
    // A session T3 Code detached, whose `detached` event its pruned log no longer has.
    const bound = new Set<string>(source.providerSessions.map((session) => session.id));
    for (const session of local.providerSessions) {
      if (bound.has(session.id)) continue;
      push("provider-session.detached", { providerSessionId: session.id, detachedAt: occurredAt });
    }
  }
  // Every event above moves the thread's `updatedAt`; its own record goes last and settles it.
  if (events.length > 0 || !NodeUtil.isDeepStrictEqual(have.thread, wanted.thread)) {
    push("thread.metadata-updated", thread);
  }
  return { events, continued };
}

const reasonOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "unknown failure";

/** The innermost error's first line, shortened: what actually went wrong under an import step. */
function rootCauseOf(cause: unknown): string | undefined {
  let current: unknown = cause;
  let message: string | undefined;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error && !isT3ImportError(current) && current.message !== "") message = current.message;
    else if (typeof current === "string" && current !== "") message = current;
    current = typeof current === "object" ? (current as { readonly cause?: unknown }).cause : undefined;
  }
  const line = message?.split("\n", 1)[0]?.trim();
  return line === undefined || line === "" ? undefined : line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/**
 * Why a thread failed: `why` names the step (`unreadable: read the thread's events`), safe to
 * count and show; `detail` adds the underlying error for the log and the thread's own entry.
 */
function failureOf(cause: unknown): { readonly why: string; readonly detail: string } {
  if (!isT3ImportError(cause)) {
    const why = "not written";
    return { why, detail: `${why}: ${reasonOf(cause)}` };
  }
  const why = `${cause.fromSource === true ? "unreadable" : "not written"}: ${cause.operation}`;
  const root = rootCauseOf(cause.cause);
  return { why, detail: root === undefined ? why : `${why}: ${root}` };
}

type NotImportedEntry = T3ImportNotImported[number];

/** Counts threads by the reason they are not imported, in the order the reasons first appear. */
function countNotImported(
  entries: Iterable<{ readonly reason: T3ImportSkipReason; readonly why?: string | undefined; readonly helper: boolean }>,
): Array<NotImportedEntry> {
  const counts = new Map<string, { reason: T3ImportSkipReason; why?: string; chats: number; helpers: number }>();
  for (const entry of entries) {
    const key = `${entry.reason}\u0000${entry.why ?? ""}`;
    const count =
      counts.get(key) ??
      { reason: entry.reason, ...(entry.why === undefined ? {} : { why: entry.why }), chats: 0, helpers: 0 };
    if (entry.helper) count.helpers += 1;
    else count.chats += 1;
    counts.set(key, count);
  }
  return [...counts.values()];
}

/** Copies a user message's attachment into Cupola's folder under the same name; true when present. */
function copyAttachment(relative: string, sourceDir: string, targetDir: string): boolean {
  const source = NodePath.join(sourceDir, relative);
  const target = NodePath.join(targetDir, relative);
  try {
    const stat = NodeFs.statSync(source);
    if (!stat.isFile()) return false;
    if (NodeFs.existsSync(target) && NodeFs.statSync(target).size === stat.size) return true;
    NodeFs.mkdirSync(NodePath.dirname(target), { recursive: true });
    const partial = `${target}.cupola-t3import`;
    NodeFs.copyFileSync(source, partial);
    NodeFs.renameSync(partial, target);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  // The phone and the extension can both ask; one import runs at a time and the next sees its work.
  const oneAtATime = yield* Semaphore.make(1);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  /** The Cupola Project a T3 Project's threads go into, creating it the first time. */
  const importProject = Effect.fn("cupola.t3import.project")(function* (
    source: ProjectStore.ProjectRow,
  ) {
    const recorded = yield* sql<{ readonly project_id: string; readonly joined: number }>`
      SELECT project_id, joined FROM cupola_t3import_projects
      WHERE source_project_id = ${source.projectId}
    `;
    const known = recorded[0];
    if (known !== undefined) {
      const still = yield* projects.get(ProjectId.make(known.project_id));
      if (Option.isSome(still)) {
        return { projectId: ProjectId.make(known.project_id), created: false, joined: false };
      }
    }
    // Cupola refuses two active Projects on one folder; T3 Code's threads join the one it has.
    const sameFolder = yield* projects.findActiveByWorkspaceRoot(source.workspaceRoot);
    const sameId = yield* projects.get(source.projectId, { includeDeleted: true });
    const joinWith = Option.isSome(sameFolder)
      ? sameFolder.value.projectId
      : Option.isSome(sameId) && sameId.value.deletedAt === null
        ? sameId.value.projectId
        : null;
    if (joinWith !== null) {
      yield* sql`
        INSERT INTO cupola_t3import_projects (source_project_id, project_id, joined, imported_at)
        VALUES (${source.projectId}, ${joinWith}, 1, ${yield* nowIso})
        ON CONFLICT(source_project_id) DO UPDATE SET project_id = excluded.project_id, joined = 1
      `;
      return { projectId: joinWith, created: false, joined: true };
    }
    // A deleted Cupola Project of the same id keeps its id; the import gets one of its own.
    const projectId = Option.isSome(sameId)
      ? ProjectId.make(`t3import:${source.projectId}`)
      : source.projectId;
    const commit = (
      kind: "create" | "arrange",
      event:
        | {
            readonly type: "project.created";
            readonly payload: {
              readonly projectId: ProjectId;
              readonly title: string;
              readonly workspaceRoot: string;
              readonly defaultModelSelection: ProjectStore.ProjectRow["defaultModelSelection"];
              readonly faviconPath: string | null;
              readonly projectIcon: ProjectStore.ProjectRow["projectIcon"];
              readonly scripts: ProjectStore.ProjectRow["scripts"];
              readonly createdAt: string;
              readonly updatedAt: string;
            };
          }
        | {
            readonly type: "project.meta-updated";
            readonly payload: {
              readonly projectId: ProjectId;
              readonly defaultThreadEnvMode?: ProjectStore.ProjectRow["defaultThreadEnvMode"];
              readonly autoPull?: boolean;
              readonly pinnedAt?: string;
              readonly archivedAt?: string;
              readonly updatedAt: string;
            };
          },
    ) => {
      const commandId = CommandId.make(`t3import:project:${kind}:${source.projectId}`);
      return eventSink.commitProjectCommand({
        commandId,
        projectId,
        commandType: kind === "create" ? "project.create" : "project.meta.update",
        acceptedAt: DateTime.makeUnsafe(source.updatedAt),
        event: {
          eventId: EventId.make(`t3import:project-${kind}:${source.projectId}`),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: kind === "create" ? source.createdAt : source.updatedAt,
          commandId,
          causationEventId: null,
          correlationId: commandId,
          metadata: {},
          ...event,
        },
      });
    };
    if (Option.isNone(yield* projects.get(projectId, { includeDeleted: true }))) {
      yield* commit("create", {
        type: "project.created",
        payload: {
          projectId,
          title: source.title,
          workspaceRoot: source.workspaceRoot,
          defaultModelSelection: source.defaultModelSelection,
          faviconPath: source.faviconPath,
          projectIcon: source.projectIcon,
          scripts: source.scripts,
          createdAt: source.createdAt,
          updatedAt: source.updatedAt,
        },
      });
      const arranged =
        source.pinnedAt !== null ||
        source.archivedAt !== null ||
        source.defaultThreadEnvMode !== null ||
        source.autoPull;
      if (arranged) {
        yield* commit("arrange", {
          type: "project.meta-updated",
          payload: {
            projectId,
            ...(source.defaultThreadEnvMode === null
              ? {}
              : { defaultThreadEnvMode: source.defaultThreadEnvMode }),
            ...(source.autoPull ? { autoPull: true } : {}),
            ...(source.pinnedAt === null ? {} : { pinnedAt: source.pinnedAt }),
            ...(source.archivedAt === null ? {} : { archivedAt: source.archivedAt }),
            updatedAt: source.updatedAt,
          },
        });
      }
    }
    yield* sql`
      INSERT INTO cupola_t3import_projects (source_project_id, project_id, joined, imported_at)
      VALUES (${source.projectId}, ${projectId}, 0, ${yield* nowIso})
      ON CONFLICT(source_project_id) DO UPDATE SET project_id = excluded.project_id, joined = 0
    `;
    return { projectId, created: true, joined: false };
  });

  /** Whether the upgrade from the old host has a record here (a computer that never ran it has none). */
  const hasMovedChats = Effect.map(
    sql<{ readonly found: number }>`
      SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'cupola_migrate_chats'
    `,
    (rows) => rows.length > 0,
  );

  /**
   * A chat the upgrade moved from the old host that nobody has sent to in Cupola since: every run
   * it has is one the upgrade wrote. It is an older copy of what T3 Code has, so it does not keep
   * T3 Code's own thread out; a chat that went on in Cupola does.
   */
  const untouchedMoved = (threadId: string) =>
    Effect.map(
      sql<{ readonly found: number }>`
        SELECT 1 AS found FROM cupola_migrate_chats AS chat
        WHERE chat.conversation_id = ${threadId} AND chat.state = 'completed'
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS run
            WHERE run.thread_id = chat.conversation_id AND run.run_id NOT LIKE ${MOVED_RUN_IDS}
          )
      `,
      (rows) => rows.length > 0,
    );

  /** The linked chats that still stand for their T3 Code thread: every one but an untouched moved copy. */
  const standingLinks = Effect.fn("cupola.t3import.standingLinks")(function* (
    linked: ReadonlyMap<string, string>,
    moved: boolean,
  ) {
    if (!moved) return linked;
    const standing = new Map<string, string>();
    for (const [threadId, conversationId] of linked) {
      if (!(yield* untouchedMoved(conversationId))) standing.set(threadId, conversationId);
    }
    return standing;
  });

  /** Who else in Cupola continues a thread's native sessions. */
  interface SessionOwners {
    /** A Cupola chat of its own on one of the sessions: the thread is not brought. */
    readonly blocking: string | null;
    /** Untouched moved copies on those sessions: T3 Code's thread replaces them. */
    readonly moved: ReadonlyArray<string>;
  }

  /**
   * Cupola threads other than `threadId` that already continue one of these native sessions.
   * A thread this import brought does not count: T3 Code itself has both chats on that session,
   * and skipping the second would drop a chat T3 Code shows.
   */
  const sessionOwnersOf = Effect.fn("cupola.t3import.sessionOwnersOf")(function* (
    threadId: ThreadId,
    sessions: ReadonlyArray<NativeSession>,
    moved: boolean,
  ) {
    const copies = new Set<string>();
    for (const session of sessions) {
      const owners = yield* sql<{ readonly thread_id: string }>`
        SELECT DISTINCT thread_id
        FROM orchestration_v2_projection_provider_threads
        WHERE driver = ${session.driver}
          AND provider_instance_id = ${session.providerInstanceId}
          AND thread_id IS NOT NULL
          AND thread_id IS NOT ${threadId}
          AND thread_id NOT IN (SELECT thread_id FROM cupola_t3import_threads)
          AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ${session.nativeId}
      `;
      for (const owner of owners) {
        if (copies.has(owner.thread_id)) continue;
        if (moved && (yield* untouchedMoved(owner.thread_id))) copies.add(owner.thread_id);
        else return { blocking: owner.thread_id, moved: [] } satisfies SessionOwners;
      }
    }
    return { blocking: null, moved: [...copies] } satisfies SessionOwners;
  });

  /** The native sessions a thread's events name. */
  const sessionsIn = (events: ReadonlyArray<OrchestrationV2DomainEvent>): ReadonlyArray<NativeSession> =>
    events.flatMap((event) =>
      event.type === "provider-thread.updated" &&
      event.payload.nativeThreadRef !== null &&
      event.payload.nativeThreadRef.nativeId !== null
        ? [
            {
              driver: event.payload.driver,
              providerInstanceId: event.payload.providerInstanceId,
              nativeId: event.payload.nativeThreadRef.nativeId,
            },
          ]
        : [],
    );

  /**
   * A scoped read of T3 Code's home: its Projects and threads from a consistent copy of its
   * database, and `fromSource` to read more from that copy. `undefined` when the home has no database.
   */
  const openSource = Effect.fn("cupola.t3import.openSource")(function* (input: T3ImportInput) {
    const t3Home = input.t3Home ?? defaultT3Home();
    const databasePath = t3DatabasePath(t3Home);
    if (!NodeFs.existsSync(databasePath)) return { t3Home, source: undefined };
    const scratch = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          NodeFs.mkdtempSync(NodePath.join(input.scratchDir ?? NodeOs.tmpdir(), "cupola-t3import-")),
        catch: (cause) => new T3ImportError({ operation: "make a scratch folder", cause }),
      }),
      (dir) => Effect.sync(() => NodeFs.rmSync(dir, { recursive: true, force: true })),
    );
    const copyPath = NodePath.join(scratch, "statev2.sqlite");
    yield* Effect.tryPromise({
      try: () => snapshot(databasePath, copyPath),
      catch: (cause) => new T3ImportError({ operation: "copy T3 Code's database", cause }),
    });
    const sourceSchema = yield* Effect.try({
      try: () => sourceSchemaOf(copyPath),
      catch: (cause) =>
        new T3ImportError({ operation: "read T3 Code's migration list", fromSource: true, cause }),
    });
    // A memo map of its own: the shared one would hand back Cupola's stores, built on Cupola's database.
    const source = yield* Layer.buildWithMemoMap(
      sourceLayer(copyPath, sourceSchema, platform),
      yield* Layer.makeMemoMap,
      yield* Scope.Scope,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new T3ImportError({ operation: "open the copy of T3 Code's database", fromSource: true, cause }),
      ),
    );
    const fromSource = <A, E>(
      operation: string,
      effect: Effect.Effect<
        A,
        E,
        | SqlClient.SqlClient
        | OrchestrationEventStore.OrchestrationEventStore
        | ProjectionStore.ProjectionStoreV2
        | ProjectStore.ProjectStoreV2
        | ProviderSessionRuntime.ProviderSessionRuntimeRepository
      >,
      threadId?: string,
    ) =>
      effect.pipe(
        Effect.provide(source),
        Effect.mapError(
          (cause) =>
            new T3ImportError({
              operation,
              ...(threadId === undefined ? {} : { threadId }),
              fromSource: true,
              cause,
            }),
        ),
      );

    const everyProject = yield* fromSource(
      "read T3 Code's Projects",
      Effect.gen(function* () {
        const store = yield* ProjectStore.ProjectStoreV2;
        return yield* store.list({ includeDeleted: true });
      }),
    );
    const sourceProjects = everyProject.filter((project) => project.deletedAt === null);
    /** Projects deleted in T3 Code: their chats are gone from T3 Code's list, whatever the thread's row says. */
    const deletedProjects = new Set<string>(
      everyProject.filter((project) => project.deletedAt !== null).map((project) => project.projectId),
    );
    const threads = yield* fromSource(
      "read T3 Code's threads",
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        const marks = yield* db<{ readonly last_sequence: number }>`
          SELECT last_sequence FROM orchestration_v2_projection_metadata
          WHERE projection_name = ${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}
        `;
        const prunedThrough = marks[0]?.last_sequence ?? 0;
        const rows = yield* db<{
          readonly thread_id: string;
          readonly project_id: string;
          readonly title: string;
          readonly deleted_at: string | null;
          readonly archived_at: string | null;
          readonly updated_at: string;
          readonly parent_thread_id: string | null;
          readonly relationship: string | null;
          readonly first_sequence: number | null;
          readonly last_sequence: number | null;
          readonly running: number;
          readonly has_content: number;
        }>`
          SELECT
            t.thread_id,
            t.project_id,
            t.title,
            t.deleted_at,
            t.archived_at,
            t.updated_at,
            json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
            json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship,
            (
              SELECT MIN(e.sequence) FROM orchestration_events e
              WHERE e.application_event_version = 2 AND e.aggregate_kind = 'thread'
                AND e.stream_id = t.thread_id
            ) AS first_sequence,
            (
              SELECT MAX(e.sequence) FROM orchestration_events e
              WHERE e.application_event_version = 2 AND e.aggregate_kind = 'thread'
                AND e.stream_id = t.thread_id
            ) AS last_sequence,
            EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = t.thread_id AND r.status IN ${db.in(ACTIVE_RUN_STATUSES)}
            ) AS running,
            (
              EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id)
              OR EXISTS (SELECT 1 FROM orchestration_v2_projection_messages m WHERE m.thread_id = t.thread_id)
              OR EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i WHERE i.thread_id = t.thread_id)
            ) AS has_content
          FROM orchestration_v2_projection_threads t
          ORDER BY first_sequence, t.thread_id
        `;
        return rows.map(
          (row): SourceThread => ({
            threadId: ThreadId.make(row.thread_id),
            projectId: ProjectId.make(row.project_id),
            title: row.title,
            deleted: row.deleted_at !== null || deletedProjects.has(row.project_id),
            archived: row.archived_at !== null,
            empty: row.has_content !== 1,
            lastSequence: row.last_sequence ?? 0,
            updatedAt: row.updated_at,
            parentThreadId: row.parent_thread_id === null ? null : ThreadId.make(row.parent_thread_id),
            relationship:
              row.relationship === "fork" || row.relationship === "subagent" ? row.relationship : null,
            running: row.running === 1,
            pruned: row.first_sequence === null || row.first_sequence <= prunedThrough,
          }),
        );
      }),
    );
    const sessions = yield* fromSource(
      "read T3 Code's provider sessions",
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        const rows = yield* db<{
          readonly thread_id: string;
          readonly driver: string | null;
          readonly provider_instance_id: string | null;
          readonly native_id: string | null;
        }>`
          SELECT thread_id, driver, provider_instance_id,
            json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native_id
          FROM orchestration_v2_projection_provider_threads
          WHERE thread_id IS NOT NULL
        `;
        const byThread = new Map<string, Array<NativeSession>>();
        for (const row of rows) {
          if (row.driver === null || row.provider_instance_id === null || row.native_id === null) continue;
          const list = byThread.get(row.thread_id) ?? [];
          list.push({ driver: row.driver, providerInstanceId: row.provider_instance_id, nativeId: row.native_id });
          byThread.set(row.thread_id, list);
        }
        return byThread;
      }),
    );
    const runs = yield* fromSource(
      "read T3 Code's runs",
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return groupBy(
          yield* db<{ readonly thread_id: string; readonly run_id: string }>`
            SELECT thread_id, run_id FROM orchestration_v2_projection_runs
          `,
        );
      }),
    );
    return { t3Home, source: { sourceSchema, sourceProjects, threads, sessions, runs, fromSource } };
  });

  /** The import's record of each thread it brought (`state`: `importing` or `completed`). */
  const readCursor = Effect.map(
    sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly state: string;
      readonly source_sequence: number | null;
      readonly updated_at: string;
    }>`
      SELECT thread_id, project_id, state, source_sequence, updated_at FROM cupola_t3import_threads
    `,
    (rows) =>
      new Map(
        rows.map((row) => [
          row.thread_id,
          {
            state: row.state,
            projectId: row.project_id,
            sourceSequence: row.source_sequence,
            updatedAt: row.updated_at,
          } satisfies CursorRow,
        ]),
      ),
  );

  /** The runs Cupola has in the threads the import brought, by thread. */
  const readLocalRuns = Effect.map(
    sql<{ readonly thread_id: string; readonly run_id: string }>`
      SELECT run.thread_id, run.run_id FROM orchestration_v2_projection_runs AS run
      WHERE run.thread_id IN (SELECT thread_id FROM cupola_t3import_threads WHERE state = 'completed')
    `,
    groupBy,
  );

  const inCupola = (threadId: ThreadId) =>
    Effect.map(
      sql<{ readonly found: number }>`
        SELECT 1 AS found FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `,
      (rows) => rows.length > 0,
    );

  type FromSource = NonNullable<Effect.Success<ReturnType<typeof openSource>>["source"]>["fromSource"];

  /** The id of the event that created a thread, in whichever database `SqlClient` is. */
  const createdEventId = Effect.fn("cupola.t3import.createdEventId")(function* (threadId: ThreadId) {
    const db = yield* SqlClient.SqlClient;
    const rows = yield* db<{ readonly event_id: string }>`
      SELECT event_id FROM orchestration_events
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id = ${threadId} AND event_type = 'thread.created'
      ORDER BY sequence LIMIT 1
    `;
    return rows[0]?.event_id;
  });

  /** A thread Cupola has under T3 Code's id is T3 Code's thread when the same event created both. */
  const cameFromT3 = Effect.fn("cupola.t3import.cameFromT3")(function* (
    threadId: ThreadId,
    fromSource: FromSource,
  ) {
    const here = yield* createdEventId(threadId);
    const there = yield* fromSource("read the thread's first event", createdEventId(threadId), threadId);
    return here !== undefined && here === there;
  });

  /** Threads already brought to the state T3 Code records. */
  const readReconciled = Effect.map(
    sql<{ readonly thread_id: string }>`SELECT thread_id FROM cupola_t3import_reconciled`,
    (rows) => new Set(rows.map((row) => row.thread_id)),
  );

  const markReconciled = Effect.fn("cupola.t3import.markReconciled")(function* (
    threadId: string,
    written: number,
  ) {
    yield* sql`
      INSERT INTO cupola_t3import_reconciled (thread_id, events_written, reconciled_at)
      VALUES (${threadId}, ${written}, ${yield* nowIso})
      ON CONFLICT(thread_id) DO NOTHING
    `;
  });

  /**
   * Gives the turn items about to be written the positions T3 Code gave them. T3's event sink
   * numbers a turn item when it first sees it and keeps that number, so an item that arrived
   * alone (the one event of a pruned log) would otherwise stay ahead of the turns before it.
   */
  const seedPositions = Effect.fn("cupola.t3import.seedPositions")(function* (
    threadId: ThreadId,
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
    replaceHolders: boolean,
  ) {
    const positions = events.flatMap((event) =>
      event.type === "turn-item.updated" ? [[event.payload.id, event.payload.ordinal] as const] : [],
    );
    if (positions.length === 0) return;
    const list = encodePositions(positions);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          DELETE FROM orchestration_v2_turn_item_positions
          WHERE thread_id = ${threadId}
            AND (
              turn_item_id IN (SELECT json_extract(value, '$[0]') FROM json_each(${list}))
              ${
                replaceHolders
                  ? sql`OR ordinal IN (SELECT json_extract(value, '$[1]') FROM json_each(${list}))`
                  : sql``
              }
            )
        `;
        yield* sql`
          INSERT OR IGNORE INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
          SELECT ${threadId}, json_extract(value, '$[0]'), json_extract(value, '$[1]')
          FROM json_each(${list})
        `;
      }),
    );
  });

  /**
   * Brings Cupola's copy of a thread to what T3 Code's projection store serves for it
   * (`stateEvents`), and returns how many events that took: none when the thread's events said
   * it all, as they do until T3 Code prunes them.
   */
  const reconcile = Effect.fn("cupola.t3import.reconcile")(function* (
    threadId: ThreadId,
    fromSource: FromSource,
  ) {
    const source = yield* readRecorded(threadId, fromSource);
    const local = yield* projections.getThreadProjection(threadId);
    const { events, continued } = stateEvents({ source, local });
    yield* seedPositions(threadId, events, !continued);
    for (let start = 0; start < events.length; start += EVENT_BATCH_SIZE) {
      const batch = events.slice(start, start + EVENT_BATCH_SIZE);
      const now = yield* nowIso;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* eventSink.write({ events: batch });
          yield* sql`
            UPDATE cupola_t3import_threads
            SET events_written = events_written + ${batch.length}, updated_at = ${now}
            WHERE thread_id = ${threadId}
          `;
        }),
      );
    }
    return { written: events.length, source };
  });

  type Planned =
    | { readonly kind: "import" }
    | { readonly kind: "imported-before" }
    /** Brought before, and T3 Code wrote it since: `newRuns` runs Cupola lacks (none: its record changed). */
    | { readonly kind: "update"; readonly newRuns: number }
    | { readonly kind: "skip"; readonly reason: T3ImportSkipReason; readonly detail?: string };

  /** What a plan is made from, beside T3 Code's threads. */
  interface PlanInput {
    readonly cursor: ReadonlyMap<string, CursorRow>;
    /** Every T3 Code thread the old host linked to a chat of its own, standing or not. */
    readonly allLinks: ReadonlyMap<string, string>;
    /** Linked chats that still stand for their T3 Code thread (`standingLinks`). */
    readonly linked: ReadonlyMap<string, string>;
    readonly sessions: ReadonlyMap<string, ReadonlyArray<NativeSession>>;
    readonly sourceRuns: ReadonlyMap<string, ReadonlySet<string>>;
    readonly localRuns: ReadonlyMap<string, ReadonlySet<string>>;
    /** Whether the upgrade from the old host has a record here (`hasMovedChats`). */
    readonly moved: boolean;
  }

  /**
   * What a run would do with each thread now, by the run's own rules and in its order, without
   * reading any thread's events (so `same-session` is judged from T3 Code's provider-thread
   * records, and a thread that turns out unreadable is still planned as `import`).
   */
  const planOf = Effect.fn("cupola.t3import.plan")(function* (
    threads: ReadonlyArray<SourceThread>,
    input: PlanInput,
  ) {
    const { cursor, linked, sessions } = input;
    const plan = new Map<string, Planned>();
    const skip = (thread: SourceThread, reason: T3ImportSkipReason, detail?: string | null) =>
      plan.set(thread.threadId, {
        kind: "skip",
        reason,
        ...(detail === undefined || detail === null ? {} : { detail }),
      });
    for (const thread of threads) {
      const row = cursor.get(thread.threadId);
      const state = row?.state;
      if (row !== undefined && state === "completed") {
        // Deleted in T3 Code: it stays as it was brought. Still running there: once it has ended.
        const sync =
          thread.deleted || thread.running
            ? ({ decision: "current", newRuns: 0 } as const)
            : syncDecision({
                changed: changedSince(thread, row),
                sourceRuns: input.sourceRuns.get(thread.threadId) ?? NO_RUNS,
                localRuns: input.localRuns.get(thread.threadId) ?? NO_RUNS,
              });
        if (sync.decision === "update") plan.set(thread.threadId, { kind: "update", newRuns: sync.newRuns });
        else if (sync.decision === "diverged") skip(thread, "diverged");
        else plan.set(thread.threadId, { kind: "imported-before" });
        continue;
      }
      // A helper thread is part of its parent's chat: it goes, or stays, with the parent.
      const parent =
        thread.relationship === "subagent" && thread.parentThreadId !== null
          ? plan.get(thread.parentThreadId)
          : undefined;
      if (thread.deleted) skip(thread, "deleted");
      else if (linked.has(thread.threadId)) skip(thread, "linked", linked.get(thread.threadId));
      else if (parent?.kind === "skip") skip(thread, parent.reason, thread.parentThreadId);
      else if (thread.running) skip(thread, "running");
      else if (state === undefined && (yield* inCupola(thread.threadId))) skip(thread, "in-cupola");
      else {
        const owner =
          state === undefined
            ? (yield* sessionOwnersOf(thread.threadId, sessions.get(thread.threadId) ?? [], input.moved)).blocking
            : null;
        if (owner !== null) skip(thread, "same-session", owner);
        else plan.set(thread.threadId, { kind: "import" });
      }
    }
    return plan;
  });

  /** The chats a plan brings: what the offer counts and a run's progress is measured against. */
  const chatsToImport = (threads: ReadonlyArray<SourceThread>, plan: ReadonlyMap<string, Planned>) =>
    new Set<string>(
      threads
        .filter((thread) => {
          const planned = plan.get(thread.threadId);
          return isChat(thread) && (planned?.kind === "import" || (planned?.kind === "update" && planned.newRuns > 0));
        })
        .map((thread) => thread.threadId),
    );

  /** Everything a plan needs from Cupola's store and the old host's link map. */
  const planInput = Effect.fn("cupola.t3import.planInput")(function* (
    input: T3ImportInput,
    source: { readonly sessions: PlanInput["sessions"]; readonly runs: PlanInput["sourceRuns"] },
  ) {
    const moved = yield* hasMovedChats;
    const allLinks = yield* readLinked(input);
    return {
      cursor: yield* readCursor,
      allLinks,
      linked: yield* standingLinks(allLinks, moved),
      sessions: source.sessions,
      sourceRuns: source.runs,
      localRuns: yield* readLocalRuns,
      moved,
    } satisfies PlanInput;
  });

  /**
   * A thread's events as T3 Code stored them. An event of a type this server does not know (a
   * newer T3 Code wrote it) is left out, as T3's own replay to an older client leaves it out, and
   * counted in `unknown`: the events then no longer say everything, T3 Code's projections do.
   */
  const readEvents = (thread: SourceThread, fromSource: FromSource) =>
    fromSource(
      "read the thread's events",
      Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        const db = yield* SqlClient.SqlClient;
        const stored = yield* Stream.runCollect(
          store.readAgentEvents({ threadId: thread.threadId, skipUnknownEventTypes: true }),
        ).pipe(
          // T3 logs each row it leaves out; the run's summary counts them instead.
          Effect.provideService(References.MinimumLogLevel, "Error"),
        );
        const rows = yield* db<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
            AND stream_id = ${thread.threadId}
        `;
        return { stored, unknown: Math.max(0, (rows[0]?.count ?? 0) - stored.length) };
      }),
      thread.threadId,
    );

  const readRuntime = (thread: SourceThread, fromSource: FromSource) =>
    fromSource(
      "read the thread's provider session",
      Effect.gen(function* () {
        const repo = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
        return yield* repo.getByThreadId({ threadId: thread.threadId });
      }),
      thread.threadId,
    );

  const readRecorded = (threadId: ThreadId, fromSource: FromSource) =>
    fromSource(
      "read the thread as T3 Code records it",
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return yield* store.getThreadProjection(threadId);
      }),
      threadId,
    );

  const missingProject = (thread: SourceThread) =>
    new T3ImportError({
      operation: "find the thread's Project",
      threadId: thread.threadId,
      fromSource: true,
    });

  /** Everything a run reads of a thread in T3 Code's database, read and decoded, and nothing written. */
  const probe = Effect.fn("cupola.t3import.probe")(function* (
    thread: SourceThread,
    projectIds: ReadonlySet<string>,
    fromSource: FromSource,
  ) {
    if (!projectIds.has(thread.projectId)) return yield* missingProject(thread);
    const { unknown } = yield* readEvents(thread, fromSource);
    yield* readRuntime(thread, fromSource);
    if (thread.pruned || unknown > 0) yield* readRecorded(thread.threadId, fromSource);
  });

  /**
   * Readability checks already made, by thread and its newest event's sequence: `null` readable,
   * else the step that failed. T3 Code writes its database all day; only threads it wrote to since
   * are read again for the next offer.
   */
  const probed = new Map<string, { readonly lastSequence: number; readonly why: string | null }>();

  const probeOnce = Effect.fn("cupola.t3import.probeOnce")(function* (
    thread: SourceThread,
    projectIds: ReadonlySet<string>,
    fromSource: FromSource,
  ) {
    const known = probed.get(thread.threadId);
    // A missing Project is not remembered: the Project list changes without the thread's events.
    if (known !== undefined && known.lastSequence === thread.lastSequence && projectIds.has(thread.projectId)) {
      return known.why;
    }
    const why = yield* probe(thread, projectIds, fromSource).pipe(
      Effect.as(null),
      Effect.catch((cause) => Effect.succeed(failureOf(cause).why)),
    );
    if (projectIds.has(thread.projectId)) probed.set(thread.threadId, { lastSequence: thread.lastSequence, why });
    return why;
  });

  const readLinked = (input: T3ImportInput) =>
    Effect.try({
      try: () => readLinkedThreads(input.oldDatabasePath),
      catch: (cause) => new T3ImportError({ operation: "read the old t3_code_threads map", cause }),
    });

  let previewCache: { readonly key: string; readonly value: T3ImportPreview } | undefined;

  const noPreview = (t3Home: string): T3ImportPreview => ({
    source: "missing",
    t3Home,
    newChats: 0,
    runningChats: 0,
    threadsFound: 0,
    alreadyImported: 0,
    updatedChats: 0,
    archivedChats: 0,
    emptyChats: 0,
    notImported: [],
  });

  const previewBase = Effect.fn("cupola.t3import.preview")(function* (input: T3ImportInput) {
    yield* runMigrations;
    const t3Home = input.t3Home ?? defaultT3Home();
    const key = sourceStamp(t3Home);
    if (key === undefined) return noPreview(t3Home);
    if (previewCache !== undefined && previewCache.key === key) return previewCache.value;
    const { source } = yield* openSource(input);
    if (source === undefined) return noPreview(t3Home);
    const { threads, fromSource } = source;
    const planned = yield* planInput(input, source);
    const plan = yield* planOf(threads, planned);
    const projectIds = new Set<string>(source.sourceProjects.map((project) => project.projectId));
    const notImported: Array<{ reason: T3ImportSkipReason; why?: string; helper: boolean }> = [];
    /** Threads the run would fail on, with the step that fails; their helpers fail with them. */
    const unreadable = new Map<string, string>();
    const fresh: Array<SourceThread> = [];
    let alreadyImported = 0;
    let updatedChats = 0;
    const inSource = new Set<string>(threads.map((thread) => thread.threadId));
    for (const threadId of probed.keys()) if (!inSource.has(threadId)) probed.delete(threadId);
    for (const thread of threads) {
      const step = plan.get(thread.threadId);
      const helper = !isChat(thread);
      if (!helper && planned.cursor.get(thread.threadId)?.state === "completed") alreadyImported += 1;
      if (step === undefined || step.kind === "imported-before") continue;
      if (step.kind === "update") {
        if (!helper && step.newRuns > 0) updatedChats += 1;
        continue;
      }
      if (step.kind === "skip") {
        notImported.push({ reason: step.reason, helper });
        continue;
      }
      const parentWhy =
        helper && thread.parentThreadId !== null ? unreadable.get(thread.parentThreadId) : undefined;
      const why = parentWhy ?? (yield* probeOnce(thread, projectIds, fromSource)) ?? undefined;
      if (why !== undefined) {
        unreadable.set(thread.threadId, why);
        notImported.push({ reason: "failed", why, helper });
      } else if (!helper) {
        fresh.push(thread);
      }
    }
    const counted = countNotImported(notImported);
    const value: T3ImportPreview = {
      source: "ready",
      t3Home,
      sourceSchema: source.sourceSchema,
      newChats: fresh.length,
      runningChats: counted.find((entry) => entry.reason === "running")?.chats ?? 0,
      threadsFound: threads.length,
      alreadyImported,
      updatedChats,
      archivedChats: fresh.filter((thread) => thread.archived).length,
      emptyChats: fresh.filter((thread) => thread.empty).length,
      notImported: counted,
    };
    previewCache = { key, value };
    return value;
  });

  const runBase = Effect.fn("cupola.t3import.run")(function* (
    input: T3ImportInput,
    onProgress: (progress: T3ImportProgress) => Effect.Effect<void>,
    /** Only correct threads an earlier import brought; bring no thread and no Project. */
    repairOnly = false,
  ) {
    yield* runMigrations;
    const opened = yield* openSource(input);
    const t3Home = opened.t3Home;
    const summary = {
      source: "ready" as "missing" | "ready",
      t3Home,
      projectsFound: 0,
      projectsImported: 0,
      projectsJoined: 0,
      threadsFound: 0,
      threadsImported: 0,
      chatsImported: 0,
      threadsAlreadyImported: 0,
      threadsUpdated: 0,
      chatsUpdated: 0,
      movedChatsArchived: 0,
      threadsRepaired: 0,
      skipped: [] as Array<T3ImportSummary["skipped"][number]>,
      notImported: [] as Array<NotImportedEntry>,
      unknownEvents: 0,
      eventsWritten: 0,
      attachmentsCopied: 0,
    };
    if (opened.source === undefined) return { ...summary, source: "missing" as const };
    const { sourceSchema, sourceProjects, threads, sessions, fromSource } = opened.source;
    const planned = yield* planInput(input, opened.source);
    const { cursor, linked, allLinks, moved } = planned;
    summary.projectsFound = sourceProjects.length;
    summary.threadsFound = threads.length;

    const reconciled = yield* readReconciled;
    /** Corrects, once, a thread Cupola already had from T3 Code; a failure waits for the next run. */
    const repair = (thread: SourceThread) =>
      Effect.gen(function* () {
        // A deleted thread stays as it was brought: T3 Code no longer shows it. A thread whose
        // events T3 Code still has in full came over whole.
        let written = 0;
        if (!thread.deleted && thread.pruned) {
          written = (yield* reconcile(thread.threadId, fromSource)).written;
          // Once more when something changed: the server corrects before T3 starts
          // (cupola/server/src/t3Import.ts), but a correction that outran its budget goes on
          // beside a running T3, which may write between this thread's read and its correction.
          if (written > 0) written += (yield* reconcile(thread.threadId, fromSource)).written;
        }
        // Marked last: a correction cut short is looked at again, and finds what is left to do.
        yield* markReconciled(thread.threadId, written);
        if (written > 0) summary.threadsRepaired += 1;
        summary.eventsWritten += written;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("A chat imported from T3 Code could not be corrected", {
            threadId: thread.threadId,
            detail: reasonOf(cause),
          }),
        ),
      );
    // "Importing… n of m": m is what the plan brings; a chat is done once it came over or failed.
    const plan = yield* planOf(threads, planned);
    const counted = chatsToImport(threads, plan);
    const progress = { done: 0, total: counted.size };
    yield* onProgress({ ...progress });
    const finished = (thread: SourceThread) =>
      counted.has(thread.threadId)
        ? Effect.suspend(() => {
            progress.done += 1;
            return onProgress({ ...progress });
          })
        : Effect.void;
    const projectFor = new Map<string, ProjectId>();
    const projectRows = new Map(sourceProjects.map((project) => [project.projectId, project]));
    const skippedReason = new Map<string, T3ImportSkipReason>();
    /** The step a failed thread failed at; its helpers are counted under the same one. */
    const skippedWhy = new Map<string, string>();
    const skip = (thread: SourceThread, reason: T3ImportSkipReason, detail?: string, why?: string) => {
      skippedReason.set(thread.threadId, reason);
      if (why !== undefined) skippedWhy.set(thread.threadId, why);
      summary.skipped.push({
        threadId: thread.threadId,
        title: thread.title,
        reason,
        ...(detail === undefined ? {} : { detail }),
        ...(isChat(thread) ? {} : { helper: true }),
      });
    };
    const sourceAttachments = NodePath.join(t3Home, "userdata", "attachments");

    /** Writes the events Cupola lacks of a thread (matched by id), batch by batch with its cursor row. */
    const writeMissing = Effect.fn("cupola.t3import.writeMissing")(function* (
      threadId: ThreadId,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      /** Give new turn items T3 Code's positions first: the thread already has items of its own. */
      seed: boolean,
    ) {
      const existing = new Set(
        (yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
            AND stream_id = ${threadId}
        `).map((row) => row.event_id),
      );
      const lacking = events.filter((event) => !existing.has(event.id));
      if (seed) yield* seedPositions(threadId, lacking, true);
      for (let start = 0; start < lacking.length; start += EVENT_BATCH_SIZE) {
        const batch = lacking.slice(start, start + EVENT_BATCH_SIZE);
        const now = yield* nowIso;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* eventSink.write({ events: batch });
            yield* sql`
              UPDATE cupola_t3import_threads
              SET events_written = events_written + ${batch.length}, updated_at = ${now}
              WHERE thread_id = ${threadId}
            `;
          }),
        );
      }
      return lacking.length;
    });

    type TurnItem = ThreadProjection["turnItems"][number];
    /** Copies the attachments of these items' user messages; how many files are in Cupola's folder now. */
    const copyAttachments = (thread: SourceThread, items: ReadonlyArray<TurnItem>) =>
      input.attachmentsDir === undefined
        ? Effect.succeed(0)
        : Effect.try({
            try: () => {
              const targetDir = input.attachmentsDir ?? "";
              const copied = new Set<string>();
              for (const item of items) {
                if (item.type !== "user_message") continue;
                for (const attachment of item.attachments) {
                  const relative = attachmentRelativePath(attachment);
                  if (relative === null || copied.has(relative)) continue;
                  if (copyAttachment(relative, sourceAttachments, targetDir)) copied.add(relative);
                }
              }
              return copied.size;
            },
            catch: (cause) =>
              new T3ImportError({ operation: "copy attachments", threadId: thread.threadId, cause }),
          });
    const itemsIn = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      events.flatMap((event) => (event.type === "turn-item.updated" ? [event.payload] : []));

    /**
     * Brings a thread an earlier import brought to what T3 Code has now: the events Cupola lacks,
     * then T3 Code's recorded state (`reconcile`), which also covers a log T3 Code has pruned.
     */
    const bringUpToDate = Effect.fn("cupola.t3import.bringUpToDate")(function* (
      thread: SourceThread,
      row: CursorRow,
    ) {
      // Where the thread lives in Cupola now, which may not be where the import first put it.
      const local = yield* projections.findThread(thread.threadId);
      const projectId = local?.projectId ?? ProjectId.make(row.projectId);
      const { stored, unknown } = yield* readEvents(thread, fromSource);
      const events = stored.map((entry) => remapEvent(entry.event, { projectId, threads: linked }));
      let written = yield* writeMissing(thread.threadId, events, true);
      const recorded = yield* reconcile(thread.threadId, fromSource);
      written += recorded.written;
      const attachments = yield* copyAttachments(thread, [...itemsIn(events), ...recorded.source.turnItems]);
      const runtime = yield* readRuntime(thread, fromSource);
      const mine = yield* runtimes.getByThreadId({ threadId: thread.threadId });
      const now = yield* nowIso;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          // T3 Code's newer resume point, unless a session is open on the thread in Cupola now.
          if (Option.isSome(runtime) && (Option.isNone(mine) || mine.value.status === "stopped")) {
            yield* runtimes.upsert({ ...runtime.value, status: "stopped" });
          }
          yield* markReconciled(thread.threadId, written);
          yield* sql`
            UPDATE cupola_t3import_threads
            SET source_sequence = ${thread.lastSequence}, updated_at = ${now}
            WHERE thread_id = ${thread.threadId}
          `;
        }),
      );
      return { written, attachments, unknown };
    });

    /**
     * Sets aside a moved copy of a chat T3 Code's own thread has replaced: archived (not deleted;
     * the owner can bring it back), and recorded. True when this archived a chat a person sees.
     */
    const supersede = Effect.fn("cupola.t3import.supersede")(function* (movedId: string, by: ThreadId) {
      const done = yield* sql<{ readonly found: number }>`
        SELECT 1 AS found FROM cupola_t3import_superseded WHERE thread_id = ${movedId}
      `;
      if (done.length > 0) return false;
      const copy = yield* projections.findThread(ThreadId.make(movedId));
      if (copy === null) return false;
      const archive = copy.archivedAt === null && copy.deletedAt === null;
      const now = yield* DateTime.now;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (archive) {
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`t3import:superseded:${movedId}`),
                  threadId: copy.id,
                  occurredAt: now,
                  type: "thread.archived",
                  payload: { ...copy, archivedAt: now, updatedAt: now },
                } as OrchestrationV2DomainEvent,
              ],
            });
          }
          yield* sql`
            INSERT INTO cupola_t3import_superseded (thread_id, by_thread_id, archived, superseded_at)
            VALUES (${movedId}, ${by}, ${archive ? 1 : 0}, ${DateTime.formatIso(now)})
            ON CONFLICT(thread_id) DO NOTHING
          `;
        }),
      );
      return archive && copy.lineage.relationshipToParent !== "subagent";
    });

    /** Threads an older import brought that T3 Code has not written since: their sequence, for next time. */
    const unmarked: Array<SourceThread> = [];

    for (const thread of threads) {
      const row = cursor.get(thread.threadId);
      const state = row?.state;
      if (row !== undefined && state === "completed") {
        summary.threadsAlreadyImported += 1;
        // Still running in T3 Code: its runs are corrected once they have ended there.
        if (!reconciled.has(thread.threadId) && !thread.running) yield* repair(thread);
        if (repairOnly) continue;
        const step = plan.get(thread.threadId);
        if (step?.kind === "skip") {
          skip(thread, step.reason);
        } else if (step?.kind === "update") {
          const outcome = yield* bringUpToDate(thread, row).pipe(
            // One thread that cannot be brought up to date does not stop the others.
            Effect.catch((cause) =>
              Effect.gen(function* () {
                const { why, detail } = failureOf(cause);
                yield* Effect.logWarning("A chat imported from T3 Code could not be brought up to date", {
                  threadId: thread.threadId,
                  detail,
                });
                return { failed: { why, detail } } as const;
              }),
            ),
          );
          yield* finished(thread);
          if ("failed" in outcome) {
            skip(thread, "failed", outcome.failed.detail, outcome.failed.why);
            continue;
          }
          summary.threadsUpdated += 1;
          if (isChat(thread) && step.newRuns > 0) summary.chatsUpdated += 1;
          summary.eventsWritten += outcome.written;
          summary.unknownEvents += outcome.unknown;
          summary.attachmentsCopied += outcome.attachments;
        } else if (row.sourceSequence === null && !thread.running && !changedSince(thread, row)) {
          unmarked.push(thread);
        }
        continue;
      }
      if (repairOnly) continue;
      // A helper thread is part of its parent's chat: it goes, or stays, with the parent.
      const parentReason =
        thread.relationship === "subagent" && thread.parentThreadId !== null
          ? skippedReason.get(thread.parentThreadId)
          : undefined;
      if (thread.deleted) {
        skip(thread, "deleted");
        continue;
      }
      if (linked.has(thread.threadId)) {
        skip(thread, "linked", linked.get(thread.threadId));
        continue;
      }
      if (parentReason !== undefined) {
        const parentId = thread.parentThreadId ?? undefined;
        skip(thread, parentReason, parentId, parentId === undefined ? undefined : skippedWhy.get(parentId));
        continue;
      }
      if (thread.running) {
        skip(thread, "running");
        continue;
      }
      if (state === undefined && (yield* inCupola(thread.threadId))) {
        skip(thread, "in-cupola");
        if (
          !reconciled.has(thread.threadId) &&
          thread.pruned &&
          (yield* cameFromT3(thread.threadId, fromSource).pipe(Effect.orElseSucceed(() => false)))
        ) {
          yield* repair(thread);
        }
        continue;
      }

      const outcome = yield* Effect.gen(function* () {
        const project = projectRows.get(thread.projectId);
        if (project === undefined) return yield* missingProject(thread);
        let projectId = projectFor.get(project.projectId);
        if (projectId === undefined) {
          const imported = yield* importProject(project);
          projectId = imported.projectId;
          projectFor.set(project.projectId, projectId);
          if (imported.created) summary.projectsImported += 1;
          if (imported.joined) summary.projectsJoined += 1;
        }
        const { stored, unknown } = yield* readEvents(thread, fromSource);
        const remap: ThreadRemap = { projectId, threads: linked };
        const events = stored.map((entry) => remapEvent(entry.event, remap));
        // A pruned log no longer names the session; T3 Code's provider-thread records do.
        const owners = yield* sessionOwnersOf(
          thread.threadId,
          [...sessionsIn(events), ...(sessions.get(thread.threadId) ?? [])],
          moved,
        );
        if (state === undefined && owners.blocking !== null) {
          return { skipped: "same-session" as const, detail: owners.blocking, why: undefined };
        }
        // Untouched moved copies of this chat: on its session, or linked to it by the old host.
        const copies = new Set<string>(owners.blocking === null ? owners.moved : []);
        const link = allLinks.get(thread.threadId);
        if (link !== undefined && !linked.has(thread.threadId)) copies.add(link);
        const runtime = yield* readRuntime(thread, fromSource);
        yield* sql`
          INSERT INTO cupola_t3import_threads (thread_id, project_id, state, updated_at)
          VALUES (${thread.threadId}, ${projectId}, 'importing', ${yield* nowIso})
          ON CONFLICT(thread_id) DO NOTHING
        `;
        let written = yield* writeMissing(thread.threadId, events, false);
        // What T3 Code's log no longer says (it prunes events its projections cover), or says in
        // events this server does not know.
        const recorded =
          thread.pruned || unknown > 0 ? yield* reconcile(thread.threadId, fromSource) : undefined;
        written += recorded?.written ?? 0;
        const attachments = yield* copyAttachments(thread, [
          ...itemsIn(events),
          ...(recorded?.source.turnItems ?? []),
        ]);
        const now = yield* nowIso;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            if (Option.isSome(runtime)) {
              // What T3 Code would resume the provider session from on the next message.
              yield* runtimes.upsert({ ...runtime.value, status: "stopped" }, { onConflict: "ignore" });
            }
            yield* markReconciled(thread.threadId, written);
            yield* sql`
              UPDATE cupola_t3import_threads
              SET state = 'completed', source_sequence = ${thread.lastSequence}, updated_at = ${now}
              WHERE thread_id = ${thread.threadId}
            `;
          }),
        );
        // T3 Code's thread is here whole; the older copies of it step aside. One that cannot be
        // archived stays beside it and is tried again by nothing: it is logged.
        let archived = 0;
        for (const copy of copies) {
          archived += yield* supersede(copy, thread.threadId).pipe(
            Effect.map((did) => (did ? 1 : 0)),
            Effect.catch((cause) =>
              Effect.logWarning("A moved chat that T3 Code's thread replaced could not be archived", {
                threadId: copy,
                detail: reasonOf(cause),
              }).pipe(Effect.as(0)),
            ),
          );
        }
        return { skipped: null, written, attachments, unknown, archived, detail: undefined, why: undefined };
      }).pipe(
        // One thread that cannot come over does not stop the others; the next import retries it.
        Effect.catch((cause) =>
          Effect.gen(function* () {
            const { why, detail } = failureOf(cause);
            yield* Effect.logWarning("A T3 Code thread could not be imported", {
              threadId: thread.threadId,
              detail,
            });
            return { skipped: "failed" as const, detail, why };
          }),
        ),
      );
      yield* finished(thread);
      if (outcome.skipped !== null) {
        skip(thread, outcome.skipped, outcome.detail, outcome.why);
        continue;
      }
      summary.threadsImported += 1;
      if (isChat(thread)) summary.chatsImported += 1;
      summary.eventsWritten += outcome.written;
      summary.unknownEvents += outcome.unknown;
      summary.attachmentsCopied += outcome.attachments;
      summary.movedChatsArchived += outcome.archived;
    }

    if (unmarked.length > 0) {
      yield* sql.withTransaction(
        Effect.forEach(
          unmarked,
          (thread) => sql`
            UPDATE cupola_t3import_threads SET source_sequence = ${thread.lastSequence}
            WHERE thread_id = ${thread.threadId} AND source_sequence IS NULL
          `,
          { discard: true },
        ),
      );
    }

    // A thread T3 Code no longer has at all has nothing left to be corrected against.
    const inSource = new Set<string>(threads.map((thread) => thread.threadId));
    for (const [threadId, row] of cursor) {
      if (row.state === "completed" && !reconciled.has(threadId) && !inSource.has(threadId)) {
        yield* markReconciled(threadId, 0);
      }
    }
    const result = () =>
      ({
        ...summary,
        sourceSchema,
        notImported: countNotImported(
          summary.skipped.map((entry) => ({
            reason: entry.reason,
            why: skippedWhy.get(entry.threadId),
            helper: entry.helper === true,
          })),
        ),
      }) satisfies T3ImportSummary;
    if (repairOnly) return result();

    // Projects with no thread to bring still come over (or join), like an empty Project in T3 Code.
    for (const project of sourceProjects) {
      if (projectFor.has(project.projectId)) continue;
      const imported = yield* importProject(project).pipe(
        Effect.mapError((cause) => new T3ImportError({ operation: "import a Project", cause })),
      );
      projectFor.set(project.projectId, imported.projectId);
      if (imported.created) summary.projectsImported += 1;
      if (imported.joined) summary.projectsJoined += 1;
    }
    return result();
  });

  const repairBase = Effect.fn("cupola.t3import.repair")(function* (input: T3ImportInput) {
    yield* runMigrations;
    // Nothing to check, nothing to read: T3 Code's database is not copied on every start.
    const unchecked = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM cupola_t3import_threads AS thread
      WHERE thread.state = 'completed' AND NOT EXISTS (
        SELECT 1 FROM cupola_t3import_reconciled AS done WHERE done.thread_id = thread.thread_id
      )
      LIMIT 1
    `;
    if (unchecked.length === 0) return { threadsRepaired: 0, eventsWritten: 0 };
    const summary = yield* runBase(input, () => Effect.void, true);
    return { threadsRepaired: summary.threadsRepaired, eventsWritten: summary.eventsWritten };
  });

  const asImportError = (operation: string) => (cause: unknown) =>
    isT3ImportError(cause) ? cause : new T3ImportError({ operation, cause });

  return T3Import.of({
    run: Effect.fn("T3Import.run")(function (input, onProgress) {
      return runBase(input, onProgress ?? (() => Effect.void)).pipe(
        Effect.scoped,
        Effect.provideService(SqlClient.SqlClient, sql),
        // What a run brought (or skipped) changes what the next offer counts.
        Effect.ensuring(Effect.sync(() => void (previewCache = undefined))),
        Semaphore.withPermit(oneAtATime),
        Effect.mapError(asImportError("run")),
      );
    }),
    repair: Effect.fn("T3Import.repair")(function (input) {
      return repairBase(input).pipe(
        Effect.scoped,
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.ensuring(Effect.sync(() => void (previewCache = undefined))),
        Semaphore.withPermit(oneAtATime),
        Effect.mapError(asImportError("correct imported chats")),
      );
    }),
    preview: Effect.fn("T3Import.preview")(function (input) {
      return previewBase(input).pipe(
        Effect.scoped,
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(asImportError("count the chats to import")),
      );
    }),
  });
});

export const layer: Layer.Layer<
  T3Import,
  never,
  | SqlClient.SqlClient
  | EventSink.EventSinkV2
  | ProjectionStore.ProjectionStoreV2
  | ProjectStore.ProjectStoreV2
  | ProviderSessionRuntime.ProviderSessionRuntimeRepository
  | FileSystem.FileSystem
  | Path.Path
> = Layer.effect(T3Import, make);

/**
 * The server method behind Settings → Import chats from T3 Code. The caller names no paths: the
 * server passes its own T3 Code home, old store and attachment folder (`rpcLayer`).
 */
export const T3_IMPORT_METHOD = "cupola.importT3Chats";

export const T3ImportRpcs = RpcGroup.make(
  Rpc.make(T3_IMPORT_METHOD, {
    payload: Schema.Struct({}),
    success: T3ImportSummary,
    error: T3ImportError,
  }),
);

export const rpcLayer = (input: T3ImportInput) =>
  T3ImportRpcs.toLayer(
    Effect.gen(function* () {
      const service = yield* T3Import;
      return T3ImportRpcs.of({ [T3_IMPORT_METHOD]: () => service.run(input) });
    }),
  );
