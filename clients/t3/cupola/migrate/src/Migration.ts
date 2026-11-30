/**
 * Moves the old Cupola store's Projects and chats into T3's event store.
 *
 * Automatic and not user-facing: the upgrade runner calls `run` once it has found the old
 * database. It can be stopped at any point and called again.
 *
 * - The old database is opened read only and never written (`OldStore.ts`).
 * - Each chat is read from its provider's runtime as well, like the Rust host's history refresh,
 *   because turns made on the computer are only in the provider's session files.
 * - Events go through T3's own `EventSinkV2`, so T3's projections, positions and live streams see
 *   them as they see any event. Event ids are derived from the old ids.
 * - `cupola_migrate_chats` is the cursor: a chat is `completed` only in the transaction that wrote
 *   its last event, and a chat cut short is finished from the events it lacks.
 * - `changes` reports "Moving your chats… n of m".
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type ThreadId,
} from "@t3tools/contracts";
import { deriveProviderThread } from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import {
  attachmentRelativePath,
  createDeterministicAttachmentId,
} from "t3/src/attachmentStore.ts";
import * as EventSink from "t3/src/orchestration-v2/EventSink.ts";
import * as ProviderSessionRuntime from "t3/src/persistence/ProviderSessionRuntime.ts";

import {
  type AttachmentSource,
  eventIdOf,
  ID_PREFIX,
  mapThread,
  mapTimeline,
  projectIdOf,
  threadIdOf,
} from "./Mapping.ts";
import {
  childConversationId,
  helperChat,
  type OldChat,
  type OldProject,
  type OldStore,
  openOldStore,
} from "./OldStore.ts";
import {
  type DiskSpaceOptions,
  estimateNeed,
  NotEnoughSpaceError,
  providerHomes,
  statfsFreeBytes,
} from "./DiskSpace.ts";
import * as ProviderHistory from "./ProviderHistory.ts";
import { buildTimeline, parseMs, type SourceTimeline } from "./Timeline.ts";

export class HistoryMigrationError extends Schema.TaggedError<HistoryMigrationError>()(
  "HistoryMigrationError",
  {
    operation: Schema.String,
    conversationId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.conversationId === undefined
      ? `Moving the old chats failed (${this.operation}).`
      : `Moving chat ${this.conversationId} failed (${this.operation}).`;
  }
}

const isMigrationError = Schema.is(HistoryMigrationError);
const isNotEnoughSpace = Schema.is(NotEnoughSpaceError);

export interface HistoryMigrationInput {
  /** `<old data dir>/wonder.sqlite3`. */
  readonly oldDatabasePath: string;
  /** `<old data dir>/project-media`: where the old host kept chat files. Without it, attachments are named but have no bytes. */
  readonly oldMediaDir?: string;
  /** T3's attachment folder (`ServerConfig.attachmentsDir`). */
  readonly attachmentsDir?: string;
  /**
   * How many runs may fail to read a chat from its provider before the chat moves from the old
   * database alone. Until then the chat waits for the next run. Default 3.
   */
  readonly providerAttempts?: number;
  /**
   * The free-space check before any chat moves (src/DiskSpace.ts). Without it: `statfs`, and the
   * provider homes of this process's environment.
   */
  readonly diskSpace?: DiskSpaceOptions;
}

export interface HistoryMigrationProgress {
  readonly phase: "idle" | "reading" | "projects" | "chats" | "completed";
  /** Chats the owner sees in a list; helper chats move with their parent and are not counted. */
  readonly chatsTotal: number;
  readonly chatsMoved: number;
  readonly projectsTotal: number;
  readonly projectsMoved: number;
  readonly itemsMoved: number;
}

export interface HistoryMigrationSummary {
  /** False when an earlier run had already finished: nothing was read or written. */
  readonly ran: boolean;
  readonly complete: boolean;
  readonly projectsMoved: number;
  readonly chatsMoved: number;
  readonly helperChatsMoved: number;
  readonly itemsMoved: number;
  readonly eventsWritten: number;
  /** Chats that wait for another run: their provider could not be read, or their write failed. */
  readonly waiting: ReadonlyArray<{ readonly conversationId: string; readonly reason: string }>;
  /**
   * Chats this run moved, by where their history came from: `store` (the old database alone) or
   * `<agent family>:<source>`, e.g. `codex:provider`, `claude:session`, `claude:journal`.
   */
  readonly sources: Readonly<Record<string, number>>;
}

export class HistoryMigration extends Context.Service<
  HistoryMigration,
  {
    /** Fails with `NotEnoughSpaceError`, writing nothing, when the disk cannot take the chats still to move. */
    readonly run: (
      input: HistoryMigrationInput,
    ) => Effect.Effect<HistoryMigrationSummary, HistoryMigrationError | NotEnoughSpaceError>;
    readonly progress: Effect.Effect<HistoryMigrationProgress>;
    /** Every change from now on; read `progress` for where it stands. */
    readonly changes: Stream.Stream<HistoryMigrationProgress>;
  }
>()("@cupola/migrate/Migration/HistoryMigration") {}

export const MIGRATIONS_TABLE = "cupola_migrate_migrations";
const EVENT_BATCH_SIZE = 100;
const CLAUDE_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const createTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE cupola_migrate_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      source_path TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE cupola_migrate_projects (
      project_id TEXT PRIMARY KEY,
      moved_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE cupola_migrate_chats (
      conversation_id TEXT PRIMARY KEY,
      listed INTEGER NOT NULL CHECK (listed IN (0, 1)),
      parent_conversation_id TEXT,
      runtime_thread_id TEXT,
      title TEXT,
      state TEXT NOT NULL CHECK (state IN ('pending', 'moving', 'completed')),
      history_source TEXT CHECK (history_source IN ('provider', 'store')),
      provider_attempts INTEGER NOT NULL DEFAULT 0,
      items_total INTEGER NOT NULL DEFAULT 0,
      items_moved INTEGER NOT NULL DEFAULT 0,
      events_written INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX cupola_migrate_chats_state_idx ON cupola_migrate_chats(state, listed)`;
});

const runMigrations = Migrator.make({})({
  loader: Migrator.fromRecord({ "1_HistoryCursor": createTables }),
  table: MIGRATIONS_TABLE,
});

const IDLE: HistoryMigrationProgress = {
  phase: "idle",
  chatsTotal: 0,
  chatsMoved: 0,
  projectsTotal: 0,
  projectsMoved: 0,
  itemsMoved: 0,
};

const reasonOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "unknown failure";

/** Copies an attachment's bytes into T3's folder under the name T3 serves it by. */
function copyAttachment(
  source: AttachmentSource,
  chat: { readonly mediaDir: string | null; readonly attachmentsDir: string },
): boolean {
  const relative = attachmentRelativePath(source.attachment);
  if (relative === null) return false;
  const candidates: Array<string> = [];
  if (source.path !== null) candidates.push(source.path);
  if (source.file?.relativePath != null && chat.mediaDir !== null) {
    candidates.push(NodePath.join(chat.mediaDir, source.file.relativePath));
  }
  if (source.file?.sourcePath != null) candidates.push(source.file.sourcePath);
  const target = NodePath.join(chat.attachmentsDir, relative);
  for (const candidate of candidates) {
    try {
      const stat = NodeFs.statSync(candidate);
      if (!stat.isFile()) continue;
      if (NodeFs.existsSync(target) && NodeFs.statSync(target).size === stat.size) return true;
      NodeFs.mkdirSync(NodePath.dirname(target), { recursive: true });
      const partial = `${target}.cupola-migrate`;
      NodeFs.copyFileSync(candidate, partial);
      NodeFs.renameSync(partial, target);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * crates/wonderd/src/history.rs keep_before: an item of a session the chat left is placed by its
 * own time; one with no time, or a time after the switch, goes just before the switch.
 */
export function keepBefore(
  entry: ProviderHistory.ProviderItem,
  beforeMs: number,
): ProviderHistory.ProviderItem {
  const at = entry.startedAtMs ?? parseMs(entry.item["createdAt"]);
  if (at !== null && at < beforeMs) return entry;
  return {
    ...entry,
    startedAtMs: beforeMs - 1,
    completedAtMs: entry.completedAtMs === null ? null : Math.min(entry.completedAtMs, beforeMs - 1),
  };
}

/** Helper threads a chat's items say it started (Codex `spawnAgent`, Claude `subAgentActivity`). */
function spawnedHelpers(timeline: SourceTimeline): Array<{
  readonly threadId: string;
  readonly nickname: string | null;
  readonly role: string | null;
}> {
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
  const found = new Map<string, { threadId: string; nickname: string | null; role: string | null }>();
  for (const turn of timeline.turns) {
    for (const { item } of turn.items) {
      const receivers = Array.isArray(item["receiverThreadIds"]) ? item["receiverThreadIds"] : [];
      const threadId =
        item["type"] === "subAgentActivity"
          ? text(item["agentThreadId"])
          : item["type"] === "collabAgentToolCall" && item["tool"] === "spawnAgent"
            ? text(receivers[0])
            : null;
      if (threadId === null || found.has(threadId)) continue;
      found.set(threadId, {
        threadId,
        nickname: text(item["agentNickname"]),
        role: text(item["agentRole"]),
      });
    }
  }
  return [...found.values()];
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const providerHistory = yield* ProviderHistory.ProviderHistory;
  const progressRef = yield* SubscriptionRef.make(IDLE);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const refreshProgress = Effect.fn("cupola.migrate.refreshProgress")(function* (
    phase: HistoryMigrationProgress["phase"],
  ) {
      const chats = yield* sql<{
        readonly total: number;
        readonly moved: number | null;
        readonly items: number | null;
      }>`
        SELECT
          SUM(listed) AS total,
          SUM(CASE WHEN listed = 1 AND state = 'completed' THEN 1 ELSE 0 END) AS moved,
          SUM(items_moved) AS items
        FROM cupola_migrate_chats
      `;
      const projects = yield* sql<{ readonly total: number; readonly moved: number | null }>`
        SELECT COUNT(*) AS total, SUM(CASE WHEN moved_at IS NULL THEN 0 ELSE 1 END) AS moved
        FROM cupola_migrate_projects
      `;
      yield* SubscriptionRef.set(progressRef, {
        phase,
        chatsTotal: chats[0]?.total ?? 0,
        chatsMoved: chats[0]?.moved ?? 0,
        projectsTotal: projects[0]?.total ?? 0,
        projectsMoved: projects[0]?.moved ?? 0,
        itemsMoved: chats[0]?.items ?? 0,
      });
  });

  const moveProject = Effect.fn("cupola.migrate.moveProject")(function* (project: OldProject) {
    const projectId = projectIdOf(project.id);
    const createdMs = parseMs(project.createdAt) ?? 0;
    const updatedMs = Math.max(createdMs, parseMs(project.updatedAt) ?? 0);
    const createdAt = DateTime.formatIso(DateTime.makeUnsafe(createdMs));
    const updatedAt = DateTime.formatIso(DateTime.makeUnsafe(updatedMs));
    const commit = (
      kind: "create" | "arrange",
      event:
        | {
            readonly type: "project.created";
            readonly payload: {
              readonly projectId: typeof projectId;
              readonly title: string;
              readonly workspaceRoot: string;
              readonly defaultModelSelection: null;
              readonly faviconPath: null;
              readonly projectIcon: null;
              readonly scripts: ReadonlyArray<never>;
              readonly createdAt: string;
              readonly updatedAt: string;
            };
          }
        | {
            readonly type: "project.meta-updated";
            readonly payload: {
              readonly projectId: typeof projectId;
              readonly pinnedAt?: string;
              readonly archivedAt?: string;
              readonly updatedAt: string;
            };
          },
    ) => {
      const commandId = CommandId.make(`${ID_PREFIX}:project:${kind}:${project.id}`);
      return eventSink.commitProjectCommand({
        commandId,
        projectId,
        commandType: kind === "create" ? "project.create" : "project.meta.update",
        acceptedAt: DateTime.makeUnsafe(updatedMs),
        event: {
          eventId: eventIdOf(`project-${kind}`, project.id),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: kind === "create" ? createdAt : updatedAt,
          commandId,
          causationEventId: null,
          correlationId: commandId,
          metadata: {},
          ...event,
        },
      });
    };
    yield* commit("create", {
      type: "project.created",
      payload: {
        projectId,
        title: project.name.trim() === "" ? "Untitled project" : project.name.trim(),
        workspaceRoot: project.roots[0]?.trim() || "/",
        defaultModelSelection: null,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        createdAt,
        updatedAt,
      },
    });
    // Pinned Projects lead T3's pickers; one the owner left out of the list is archived, not lost.
    if (project.pinOrder !== null || !project.isIncluded) {
      yield* commit("arrange", {
        type: "project.meta-updated",
        payload: {
          projectId,
          ...(project.pinOrder === null ? {} : { pinnedAt: updatedAt }),
          ...(project.isIncluded ? {} : { archivedAt: updatedAt }),
          updatedAt,
        },
      });
    }
    yield* sql`
      UPDATE cupola_migrate_projects SET moved_at = ${yield* nowIso}
      WHERE project_id = ${project.id}
    `;
  });

  interface ChatOutcome {
    readonly moved: boolean;
    readonly items: number;
    readonly events: number;
    readonly waiting: string | null;
    /** Where a moved chat's history came from (`store`, or `<family>:<source>`). */
    readonly source?: string;
  }

  const moveChat = Effect.fn("cupola.migrate.moveChat")(function* (input: {
    readonly store: OldStore;
    readonly chat: OldChat;
    readonly byConversation: Map<string, OldChat>;
    readonly childThreadIds: Map<string, ThreadId>;
    /** Helper histories read while looking for helpers; each is used once, by the helper's own move. */
    readonly helperHistories: Map<string, ProviderHistory.ProviderThreadHistory>;
    readonly queue: Array<OldChat>;
    readonly projectRoots: ReadonlyMap<string, string>;
    readonly options: HistoryMigrationInput;
    readonly attempts: number;
  }) {
    const { store, chat, options } = input;
    const conversationId = chat.conversationId;
    const threadId = threadIdOf(conversationId);

    // crates/wonderd/src/history.rs refresh_runtime_history: the provider's own items.
    const known =
      chat.runtimeThreadId === null ? undefined : input.helperHistories.get(chat.runtimeThreadId);
    if (chat.runtimeThreadId !== null) input.helperHistories.delete(chat.runtimeThreadId);
    const provider =
      chat.runtimeThreadId === null
        ? null
        : known !== undefined
          ? ({ _tag: "Success", success: known } as const)
          : yield* providerHistory
            .read({
              agentFamily: chat.agentFamily,
              providerStore: chat.providerStore,
              threadId: chat.runtimeThreadId,
            })
            .pipe(Effect.result);
    let history: ProviderHistory.ProviderThreadHistory | null = null;
    let providerFailure: string | null = null;
    if (provider !== null) {
      if (provider._tag === "Success") history = provider.success;
      else providerFailure = provider.failure.reason;
    }
    if (providerFailure !== null) {
      const attempts = input.attempts + 1;
      yield* sql`
        UPDATE cupola_migrate_chats
        SET provider_attempts = ${attempts}, last_error = ${providerFailure},
            updated_at = ${yield* nowIso}
        WHERE conversation_id = ${conversationId}
      `;
      if (attempts < (options.providerAttempts ?? 3)) {
        return { moved: false, items: 0, events: 0, waiting: providerFailure };
      }
    }

    // crates/wonderd/src/history.rs import_left_history: sessions the chat left for another
    // provider whose history the old host still owed a read (at most four, as there). A session
    // that cannot be read does not hold the chat up; the store's copy of it stands.
    if (history !== null) {
      const owed = chat.leftSessions
        .filter((left) => left.importBeforeMs !== null && left.runtimeThreadId !== null)
        .slice(0, 4);
      for (const left of owed.toReversed()) {
        if (left.runtimeThreadId === null || left.importBeforeMs === null) continue;
        const read = yield* providerHistory
          .read({
            agentFamily: left.agentFamily,
            providerStore: left.providerStore,
            threadId: left.runtimeThreadId,
          })
          .pipe(Effect.result);
        if (read._tag !== "Success" || read.success === null) continue;
        const before = left.importBeforeMs;
        history = {
          ...history,
          turns: [...read.success.turns, ...history.turns],
          items: [...read.success.items.map((entry) => keepBefore(entry, before)), ...history.items],
        };
      }
    }

    // The Project thread at the top of a helper's chain owns the media folder and the lineage.
    let root = chat;
    for (let depth = 0; depth < 64 && root.parentConversationId !== null; depth += 1) {
      const parent = input.byConversation.get(root.parentConversationId);
      if (parent === undefined) break;
      root = parent;
    }
    const timeline = buildTimeline(store.entries(conversationId), history);

    // Helpers the old database never recorded: the Rust host read them from the provider when the
    // owner opened one (project_subagents.rs). Each one the provider still has becomes a chat.
    if (history !== null) {
      for (const helper of spawnedHelpers(timeline)) {
        if (input.childThreadIds.has(helper.threadId)) continue;
        const read = yield* providerHistory
          .read({
            agentFamily: chat.agentFamily,
            providerStore: chat.providerStore,
            threadId: helper.threadId,
          })
          .pipe(Effect.result);
        if (read._tag !== "Success" || read.success === null || read.success.items.length === 0) {
          continue;
        }
        const child = helperChat(chat, {
          conversationId: childConversationId(conversationId, helper.threadId),
          runtimeThreadId: helper.threadId,
          nickname: helper.nickname,
          role: helper.role,
          status: "active",
        });
        yield* sql`
          INSERT INTO cupola_migrate_chats (
            conversation_id, listed, parent_conversation_id, runtime_thread_id, title, state, updated_at
          )
          VALUES (
            ${child.conversationId}, 0, ${conversationId}, ${helper.threadId}, ${child.title},
            'pending', ${yield* nowIso}
          )
          ON CONFLICT(conversation_id) DO NOTHING
        `;
        input.helperHistories.set(helper.threadId, read.success);
        input.childThreadIds.set(helper.threadId, threadIdOf(child.conversationId));
        input.byConversation.set(child.conversationId, child);
        input.queue.push(child);
      }
    }

    const nativeThreadId =
      chat.kind === "subagent"
        ? null
        : chat.agentFamily === "codex"
          ? (chat.nativeSessionId ?? chat.runtimeThreadId)
          : chat.agentFamily === "claude" &&
              chat.nativeSessionId !== null &&
              CLAUDE_SESSION_ID.test(chat.nativeSessionId)
            ? chat.nativeSessionId
            : null;
    const planFor = (resumable: boolean) => {
      const draft = mapThread({
        chat,
        projectId: projectIdOf(chat.projectId),
        parentThreadId:
          chat.parentConversationId === null ? null : threadIdOf(chat.parentConversationId),
        rootThreadId: root === chat ? null : threadIdOf(root.conversationId),
        projectRoot: input.projectRoots.get(chat.projectId) ?? null,
        activeProviderThreadId: null,
      });
      if (!resumable || nativeThreadId === null) return { ...draft, providerThread: null };
      const providerThreadId = deriveProviderThread({
        driver: draft.driver,
        providerInstanceId: draft.thread.providerInstanceId,
        nativeThreadId,
      });
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver: draft.driver,
        providerInstanceId: draft.thread.providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver: draft.driver, nativeId: nativeThreadId, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: draft.thread.createdAt,
        updatedAt: draft.thread.updatedAt,
      };
      return {
        driver: draft.driver,
        thread: { ...draft.thread, activeProviderThreadId: providerThreadId },
        providerThread,
      };
    };

    const existingRows = yield* sql<{ readonly event_id: string }>`
      SELECT event_id
      FROM orchestration_events
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND stream_id = ${threadId}
        AND event_id LIKE ${`${ID_PREFIX}:%`}
    `;
    const existing = new Set(existingRows.map((row) => row.event_id));
    const createdId = eventIdOf("thread-created", conversationId);
    const providerThreadEventId = eventIdOf("provider-thread", conversationId);

    // The thread itself, resumable on its provider session unless another T3 thread owns that
    // session already (one the owner imported into T3 Code before the upgrade).
    let plan = planFor(existing.has(providerThreadEventId) || !existing.has(createdId));
    let written = 0;
    if (!existing.has(createdId)) {
      const created = (thread: typeof plan.thread): OrchestrationV2DomainEvent => ({
        id: createdId,
        type: "thread.created",
        threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: thread.createdAt,
        payload: thread,
      });
      let committed = 0;
      if (plan.providerThread !== null) {
        committed = (yield* eventSink.write({
          unlessNativeThreadOwned: plan.providerThread,
          events: [
            created(plan.thread),
            {
              id: providerThreadEventId,
              type: "provider-thread.updated",
              threadId,
              driver: plan.driver,
              providerInstanceId: plan.thread.providerInstanceId,
              occurredAt: plan.thread.createdAt,
              payload: plan.providerThread,
            },
          ],
        })).length;
      }
      if (committed === 0) {
        plan = planFor(false);
        committed = (yield* eventSink.write({ events: [created(plan.thread)] })).length;
      }
      written += committed;
    }

    const segment = (stableKey: string) => createDeterministicAttachmentId(threadId, stableKey);
    const mapped = mapTimeline(
      {
        chat,
        driver: plan.driver,
        thread: plan.thread,
        childThreadIds: input.childThreadIds,
        files: store.files(conversationId),
        attachmentId: segment,
      },
      timeline,
    );

    if (options.attachmentsDir !== undefined) {
      const attachmentsDir = options.attachmentsDir;
      const mediaDir =
        options.oldMediaDir === undefined
          ? null
          : NodePath.join(options.oldMediaDir, root.conversationId);
      yield* Effect.sync(() => {
        for (const attachment of mapped.attachments) {
          copyAttachment(attachment, { mediaDir, attachmentsDir });
        }
      });
    }

    const historySource = history === null ? "store" : "provider";
    // Which copy each chat came from, in counts: the store, or its provider (and for Claude, the
    // session file or the bridge's journal without it).
    const source = history === null ? "store" : `${chat.agentFamily}:${history.source ?? "provider"}`;
    yield* Effect.log("A chat's history was read").pipe(
      Effect.annotateLogs({
        conversationId,
        source,
        items: mapped.itemCount,
        providerItems: timeline.providerItemCount,
        storeOnlyItems: timeline.storeOnlyItemCount,
        ...(providerFailure === null ? {} : { providerFailure }),
      }),
    );
    yield* sql`
      UPDATE cupola_migrate_chats
      SET state = 'moving', history_source = ${historySource},
          items_total = ${mapped.itemCount}, updated_at = ${yield* nowIso}
      WHERE conversation_id = ${conversationId}
    `;

    // The closing event repeats the thread so its shell ends on the chat's real last activity.
    const closing: OrchestrationV2DomainEvent = {
      id: eventIdOf("thread-moved", conversationId),
      type: "thread.metadata-updated",
      threadId,
      providerInstanceId: plan.thread.providerInstanceId,
      occurredAt: plan.thread.updatedAt,
      payload: plan.thread,
    };
    const all = [...mapped.events, closing];
    let itemsSeen = 0;
    for (let start = 0; start < all.length; start += EVENT_BATCH_SIZE) {
      const batch = all.slice(start, start + EVENT_BATCH_SIZE);
      itemsSeen += batch.filter((event) => event.type === "turn-item.updated").length;
      const missing = batch.filter((event) => !existing.has(event.id));
      const last = start + EVENT_BATCH_SIZE >= all.length;
      if (missing.length === 0 && !last) continue;
      const itemsMoved = itemsSeen;
      const now = yield* nowIso;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (missing.length > 0) yield* eventSink.write({ events: missing });
          if (last && plan.providerThread !== null && nativeThreadId !== null) {
            // What T3's own session import records, so the next message resumes this session.
            yield* runtimes.upsert(
              {
                threadId,
                providerName: plan.driver,
                providerInstanceId: plan.thread.providerInstanceId,
                adapterKey: plan.driver,
                runtimeMode: plan.thread.runtimeMode,
                status: "stopped",
                lastSeenAt: DateTime.formatIso(plan.thread.updatedAt),
                resumeCursor:
                  chat.agentFamily === "claude"
                    ? { threadId, resume: nativeThreadId }
                    : { threadId: nativeThreadId },
                runtimePayload: { cwd: chat.cwd },
              },
              { onConflict: "ignore" },
            );
          }
          yield* sql`
            UPDATE cupola_migrate_chats
            SET items_moved = ${itemsMoved},
                events_written = events_written + ${missing.length},
                state = ${last ? "completed" : "moving"},
                last_error = ${last ? providerFailure : null},
                updated_at = ${now}
            WHERE conversation_id = ${conversationId}
          `;
        }),
      );
      written += missing.length;
      yield* refreshProgress("chats");
      yield* Effect.yieldNow;
    }
    return { moved: true, items: mapped.itemCount, events: written, waiting: null, source };
  });

  /** Refuses the move, before anything is written, when the new store's disk cannot take it. */
  const checkSpace = Effect.fn("cupola.migrate.checkSpace")(function* (
    input: HistoryMigrationInput,
    chats: ReadonlyArray<OldChat>,
  ) {
    // The new store's own file; an in-memory database has no disk to fill.
    const files = yield* sql<{ readonly name: string; readonly file: string }>`PRAGMA database_list`;
    const file = files.find((row) => row.name === "main")?.file ?? "";
    if (file === "") return;
    const done = new Set(
      (yield* sql<{ readonly conversation_id: string }>`
        SELECT conversation_id FROM cupola_migrate_chats WHERE state = 'completed'
      `).map((row) => row.conversation_id),
    );
    const pending = chats.filter((chat) => !done.has(chat.conversationId));
    if (pending.length === 0) return;
    const directory = NodePath.dirname(file);
    const homes = input.diskSpace?.homes ?? providerHomes({}, NodePath.dirname(input.oldDatabasePath));
    const estimate = estimateNeed({ pending, total: chats.length, oldStorePath: input.oldDatabasePath, homes });
    const freeBytes = yield* Effect.try({
      try: () => (input.diskSpace?.freeBytes ?? statfsFreeBytes)(directory),
      catch: (cause) => new HistoryMigrationError({ operation: "read the disk's free space", cause }),
    }).pipe(
      Effect.tapError((cause) => Effect.logWarning("The disk's free space could not be read; the chats move without the check", cause)),
      Effect.option,
    );
    if (freeBytes._tag === "None") return;
    yield* Effect.log("Free space for the chats").pipe(
      Effect.annotateLogs({
        chats: pending.length,
        providerBytes: estimate.providerBytes,
        oldStoreBytes: estimate.oldStoreBytes,
        neededBytes: estimate.neededBytes,
        freeBytes: freeBytes.value,
      }),
    );
    if (freeBytes.value < estimate.neededBytes) {
      return yield* new NotEnoughSpaceError({ neededBytes: estimate.neededBytes, freeBytes: freeBytes.value, directory });
    }
  });

  const runBase = Effect.fn("cupola.migrate.run")(function* (input: HistoryMigrationInput) {
    yield* runMigrations;
    const state = yield* sql<{ readonly completed_at: string | null }>`
      SELECT completed_at FROM cupola_migrate_state WHERE singleton = 1
    `;
    if (state[0] !== undefined && state[0].completed_at !== null) {
      yield* refreshProgress("completed");
      return {
        ran: false,
        complete: true,
        projectsMoved: 0,
        chatsMoved: 0,
        helperChatsMoved: 0,
        itemsMoved: 0,
        eventsWritten: 0,
        waiting: [],
        sources: {},
      } satisfies HistoryMigrationSummary;
    }
    yield* SubscriptionRef.update(progressRef, (current) => ({
      ...current,
      phase: "reading" as const,
    }));
    const store = yield* Effect.acquireRelease(
      Effect.try({
        try: () => openOldStore(input.oldDatabasePath),
        catch: (cause) => new HistoryMigrationError({ operation: "open the old database", cause }),
      }),
      (opened) => Effect.sync(() => opened.close()),
    );
    const readOld = <A>(operation: string, read: () => A) =>
      Effect.try({
        try: read,
        catch: (cause) => new HistoryMigrationError({ operation, cause }),
      });
    const projects = yield* readOld("read the old Projects", () => store.projects());
    const chats = yield* readOld("read the old chats", () => store.chats());
    yield* checkSpace(input, chats);
    const now = yield* nowIso;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO cupola_migrate_state (singleton, source_path, started_at)
          VALUES (1, ${input.oldDatabasePath}, ${now})
          ON CONFLICT(singleton) DO NOTHING
        `;
        for (const project of projects) {
          yield* sql`
            INSERT INTO cupola_migrate_projects (project_id) VALUES (${project.id})
            ON CONFLICT(project_id) DO NOTHING
          `;
        }
        for (const chat of chats) {
          yield* sql`
            INSERT INTO cupola_migrate_chats (conversation_id, listed, state, updated_at)
            VALUES (${chat.conversationId}, ${chat.kind === "subagent" ? 0 : 1}, 'pending', ${now})
            ON CONFLICT(conversation_id) DO NOTHING
          `;
        }
      }),
    );

    yield* refreshProgress("projects");
    const movedProjects = new Set(
      (yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM cupola_migrate_projects WHERE moved_at IS NOT NULL
      `).map((row) => row.project_id),
    );
    let projectsMoved = 0;
    for (const project of projects) {
      if (movedProjects.has(project.id)) continue;
      yield* moveProject(project);
      projectsMoved += 1;
      yield* refreshProgress("projects");
    }

    const cursor = new Map(
      (yield* sql<{
        readonly conversation_id: string;
        readonly state: string;
        readonly provider_attempts: number;
      }>`
        SELECT conversation_id, state, provider_attempts FROM cupola_migrate_chats
      `).map((row) => [row.conversation_id, row]),
    );
    const byConversation = new Map(chats.map((chat) => [chat.conversationId, chat]));
    const queue = [...chats];
    // Helpers an earlier run found through a provider: they are in the cursor, not the old database.
    const found = yield* sql<{
      readonly conversation_id: string;
      readonly parent_conversation_id: string;
      readonly runtime_thread_id: string;
      readonly title: string | null;
    }>`
      SELECT conversation_id, parent_conversation_id, runtime_thread_id, title
      FROM cupola_migrate_chats
      WHERE parent_conversation_id IS NOT NULL AND runtime_thread_id IS NOT NULL
      ORDER BY rowid
    `;
    for (const row of found) {
      const parent = byConversation.get(row.parent_conversation_id);
      if (parent === undefined || byConversation.has(row.conversation_id)) continue;
      const child = helperChat(parent, {
        conversationId: row.conversation_id,
        runtimeThreadId: row.runtime_thread_id,
        nickname: row.title,
        role: null,
        status: "active",
      });
      byConversation.set(child.conversationId, child);
      queue.push(child);
    }
    const helperHistories = new Map<string, ProviderHistory.ProviderThreadHistory>();
    const childThreadIds = new Map<string, ThreadId>();
    for (const chat of queue) {
      if (chat.kind === "subagent" && chat.runtimeThreadId !== null) {
        childThreadIds.set(chat.runtimeThreadId, threadIdOf(chat.conversationId));
      }
    }
    const projectRoots = new Map(
      projects.flatMap((project) =>
        project.roots[0] === undefined ? [] : [[project.id, project.roots[0].trim()] as const],
      ),
    );

    yield* refreshProgress("chats");
    const waiting: Array<{ conversationId: string; reason: string }> = [];
    let chatsMoved = 0;
    let helperChatsMoved = 0;
    let itemsMoved = 0;
    let eventsWritten = 0;
    const sources: Record<string, number> = {};
    // The queue grows while it is walked: a chat can turn up helpers of its own.
    for (let next = 0; next < queue.length; next += 1) {
      const chat = queue[next];
      if (chat === undefined) continue;
      const row = cursor.get(chat.conversationId);
      if (row?.state === "completed") continue;
      const outcome = yield* moveChat({
        store,
        chat,
        byConversation,
        childThreadIds,
        helperHistories,
        queue,
        projectRoots,
        options: input,
        attempts: row?.provider_attempts ?? 0,
      }).pipe(
        // One chat that cannot move must not keep the others; it stays for the next run.
        Effect.catch((cause) =>
          Effect.gen(function* () {
            const reason = reasonOf(cause);
            yield* Effect.logWarning("A chat could not be moved; it stays for the next run", {
              conversationId: chat.conversationId,
              reason,
            });
            yield* sql`
              UPDATE cupola_migrate_chats SET last_error = ${reason}, updated_at = ${yield* nowIso}
              WHERE conversation_id = ${chat.conversationId}
            `.pipe(Effect.ignore);
            return { moved: false, items: 0, events: 0, waiting: reason } satisfies ChatOutcome;
          }),
        ),
      );
      if (outcome.waiting !== null) {
        waiting.push({ conversationId: chat.conversationId, reason: outcome.waiting });
        continue;
      }
      if (chat.kind === "subagent") helperChatsMoved += 1;
      else chatsMoved += 1;
      itemsMoved += outcome.items;
      eventsWritten += outcome.events;
      if (outcome.source !== undefined) sources[outcome.source] = (sources[outcome.source] ?? 0) + 1;
    }
    if (Object.keys(sources).length > 0) {
      yield* Effect.log("Chats moved, by where their history came from").pipe(Effect.annotateLogs(sources));
    }

    const complete = waiting.length === 0;
    if (complete) {
      yield* sql`
        UPDATE cupola_migrate_state SET completed_at = ${yield* nowIso} WHERE singleton = 1
      `;
    }
    yield* refreshProgress(complete ? "completed" : "chats");
    return {
      ran: true,
      complete,
      projectsMoved,
      chatsMoved,
      helperChatsMoved,
      itemsMoved,
      eventsWritten,
      waiting,
      sources,
    } satisfies HistoryMigrationSummary;
  });

  return HistoryMigration.of({
    run: Effect.fn("HistoryMigration.run")(function (input) {
      return runBase(input).pipe(
        Effect.scoped,
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError((cause) =>
          isMigrationError(cause) || isNotEnoughSpace(cause)
            ? cause
            : new HistoryMigrationError({ operation: "run", cause }),
        ),
      );
    }),
    progress: SubscriptionRef.get(progressRef),
    changes: SubscriptionRef.changes(progressRef),
  });
});

export const layer: Layer.Layer<
  HistoryMigration,
  never,
  | SqlClient.SqlClient
  | EventSink.EventSinkV2
  | ProviderSessionRuntime.ProviderSessionRuntimeRepository
  | ProviderHistory.ProviderHistory
> = Layer.effect(HistoryMigration, make);
