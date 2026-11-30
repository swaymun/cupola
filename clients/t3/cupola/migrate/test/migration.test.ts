// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import * as ProjectionReplay from "t3/src/orchestration-v2/testkit/ProjectionReplay.ts";
import * as ProviderSessionRuntime from "t3/src/persistence/ProviderSessionRuntime.ts";

import { HistoryMigration, type HistoryMigrationProgress } from "../src/Migration.ts";
import { childEnv } from "./runnerFixture.ts";
import { compareItems, launchesFor, layerT3, readMigratedItems } from "./support/harness.ts";
import {
  buildOldStore,
  type ExpectedChat,
  type OldStoreFixture,
  oldStoreDigest,
} from "./support/oldStoreFixture.ts";

const scratch = (name: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), `cupola-migrate-${name}-`))),
    (dir) => Effect.sync(() => NodeFs.rmSync(dir, { recursive: true, force: true })),
  );

const inputFor = (fixture: OldStoreFixture, dir: string) => ({
  oldDatabasePath: fixture.databasePath,
  oldMediaDir: fixture.mediaDir,
  attachmentsDir: NodePath.join(dir, "t3-attachments"),
});

const count = Effect.fn("test.count")(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly count: number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return rows[0]?.count ?? 0;
});

/** Where the full run leaves its counts and its item-by-item table (gitignored, beside check.sh's logs). */
const reportPath = NodePath.resolve(import.meta.dirname, "../../../.check/migrate-acceptance.txt");

/** Starts the migration in its own process and kills it (SIGKILL) once `killAfterItems` items moved. */
const runAndKill = (argument: object) =>
  NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(import.meta.dirname, "support/migrate-cli.ts"), JSON.stringify(argument)],
    { encoding: "utf8", timeout: 100_000, env: childEnv() },
  );

/** Every chat of the fixture against what T3 now serves; returns one report line per chat. */
const checkChats = Effect.fn("test.checkChats")(function* (fixture: OldStoreFixture, dir: string) {
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const lines: Array<string> = [];
  for (const chat of fixture.chats) {
    const threadId = ThreadId.make(chat.conversationId);
    const { projection, items } = yield* readMigratedItems(threadId);
    const differences = compareItems(chat.conversationId, chat.items, items);
    lines.push(
      `${chat.listed ? "chat  " : "helper"} ${chat.conversationId} ${chat.provider.padEnd(8)} source ${String(chat.items.length).padStart(3)} items, migrated ${String(items.length).padStart(3)}, ${differences.length === 0 ? "all equal in order" : `DIFFERENT: ${differences.join("; ")}`}`,
    );
    assert.deepEqual(differences, [], `${chat.title} (${chat.conversationId})`);
    assertThread(chat, projection.thread, fixture);
    assert.deepEqual(
      projection.runs.toSorted((a, b) => a.ordinal - b.ordinal).map((run) => run.status),
      chat.runs,
      `${chat.title}: runs`,
    );
    const runtime = yield* runtimes.getByThreadId({ threadId });
    assert.equal(Option.isSome(runtime), chat.resumable, `${chat.title}: resumable`);
    assert.equal(projection.thread.activeProviderThreadId !== null, chat.resumable);
    for (const item of projection.turnItems) {
      if (item.type !== "user_message") continue;
      for (const attachment of item.attachments) {
        const stored = NodeFs.readdirSync(NodePath.join(dir, "t3-attachments")).filter((name) =>
          name.startsWith(attachment.id),
        );
        assert.lengthOf(stored, 1, `${chat.title}: the bytes of ${attachment.name}`);
      }
    }
  }
  return lines;
});

function assertThread(
  chat: ExpectedChat,
  thread: Effect.Success<ReturnType<typeof readMigratedItems>>["projection"]["thread"],
  fixture: OldStoreFixture,
) {
  assert.equal(thread.title, chat.title);
  assert.equal(thread.projectId, ProjectId.make(chat.projectId));
  assert.equal(thread.pinnedAt != null, chat.pinned, `${chat.title}: pinned`);
  assert.equal(thread.lastVisitedAt === null, chat.unread, `${chat.title}: unread`);
  assert.equal(thread.archivedAt !== null, chat.archived, `${chat.title}: archived`);
  assert.equal(thread.settledAt !== null, chat.settled, `${chat.title}: settled`);
  assert.equal(thread.interactionMode, chat.planMode ? "plan" : "default");
  assert.equal(thread.runtimeMode, chat.runtimeMode, `${chat.title}: permission mode`);
  assert.equal(thread.worktreePath, chat.worktree);
  assert.equal(thread.lineage.parentThreadId, chat.parent);
  assert.equal(thread.lineage.relationshipToParent, chat.parent === null ? null : "subagent");
  if (chat.parent !== null) {
    const parent = fixture.chats.find((candidate) => candidate.conversationId === chat.parent);
    assert.equal(thread.lineage.rootThreadId, parent?.parent ?? chat.parent);
  }
}

it.effect("moves every Project, chat and item, and a second run moves nothing", () =>
  Effect.gen(function* () {
    const dir = yield* scratch("full");
    const fixture = buildOldStore(NodePath.join(dir, "old"));
    const calls = NodePath.join(dir, "runtime-calls.log");
    const before = oldStoreDigest(fixture.databasePath);
    const listed = fixture.chats.filter((chat) => chat.listed);
    const helpers = fixture.chats.filter((chat) => !chat.listed);
    const itemTotal = fixture.chats.reduce((total, chat) => total + chat.items.length, 0);
    assert.lengthOf(listed, 24);
    assert.isAbove(helpers.length, 3);

    yield* Effect.gen(function* () {
      const migration = yield* HistoryMigration;
      const seen: Array<HistoryMigrationProgress> = [];
      const watcher = yield* migration.changes.pipe(
        Stream.takeUntil((progress) => progress.phase === "completed"),
        Stream.runForEach((progress) => Effect.sync(() => seen.push(progress))),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const summary = yield* migration.run(inputFor(fixture, dir));
      yield* Fiber.join(watcher);

      assert.deepEqual(
        { ...summary, eventsWritten: 0 },
        {
          ran: true,
          complete: true,
          projectsMoved: fixture.projects.length,
          chatsMoved: listed.length,
          helperChatsMoved: helpers.length,
          itemsMoved: itemTotal,
          eventsWritten: 0,
          waiting: [],
          // The fixture runtime does not say which copy it read: its chats count as `<family>:provider`.
          sources: Object.fromEntries(
            Object.entries(
              Object.groupBy(fixture.chats, (chat) =>
                chat.historySource === "store" ? "store" : `${chat.provider}:provider`,
              ),
            ).map(([source, chats]) => [source, chats?.length ?? 0]),
          ),
        },
      );

      // "Moving your chats… n of m": m is known from the start and n only grows, to m.
      const chatsPhase = seen.filter((progress) => progress.phase === "chats");
      assert.isAbove(chatsPhase.length, listed.length);
      assert.isTrue(chatsPhase.every((progress) => progress.chatsTotal === listed.length));
      assert.deepEqual(
        chatsPhase.map((progress) => progress.chatsMoved),
        chatsPhase.map((progress) => progress.chatsMoved).toSorted((a, b) => a - b),
      );
      assert.deepInclude(seen.at(-1), {
        phase: "completed",
        chatsMoved: listed.length,
        chatsTotal: listed.length,
        itemsMoved: itemTotal,
      });

      // Projects: the same ids, names and folders; pinned ones pinned, hidden ones archived.
      const projects = yield* (yield* ProjectStore.ProjectStoreV2).list();
      assert.deepEqual(
        projects
          .map((project) => ({
            id: project.projectId,
            name: project.title,
            root: project.workspaceRoot,
            pinned: project.pinnedAt != null,
            archived: project.archivedAt != null,
          }))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
        [...fixture.projects].toSorted((a, b) => a.name.localeCompare(b.name)),
      );

      assert.equal(yield* count("orchestration_v2_projection_threads"), fixture.chats.length);
      assert.equal(yield* count("orchestration_v2_projection_turn_items"), itemTotal);
      const lines = yield* checkChats(fixture, dir);

      // The chat list T3 serves: every listed chat, the archived one under Archive.
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const active = new Set((yield* projectionStore.getShellSnapshot()).threads.map((shell) => String(shell.id)));
      const archive = yield* projectionStore.getShellSnapshot({ location: "archive" });
      const archived = new Set(archive.archivedThreads.map((shell) => String(shell.id)));
      for (const chat of listed) {
        assert.isTrue(
          (chat.archived ? archived : active).has(chat.conversationId),
          `${chat.title} is in the ${chat.archived ? "archive" : "chat list"}`,
        );
      }

      // T3's own oracle: the projections equal a replay of the event log.
      const replay = yield* (yield* ProjectionReplay.ProjectionReplay).verify;
      assert.deepInclude(replay, { valid: true, unreadableThreadIds: [], missingThreadIds: [] });

      yield* Effect.sync(() => {
        NodeFs.mkdirSync(NodePath.dirname(reportPath), { recursive: true });
        NodeFs.writeFileSync(
          reportPath,
          [
            `Projects: source ${fixture.projects.length}, migrated ${projects.length}`,
            `Chats: source ${listed.length} listed + ${helpers.length} helper, migrated ${summary.chatsMoved} + ${summary.helperChatsMoved}`,
            `Items: source ${itemTotal}, migrated ${summary.itemsMoved}`,
            "20 chats, item by item (id, type, text, attachments, order):",
            ...lines.filter((line) => line.startsWith("chat")).slice(0, 20),
            "Helper chats:",
            ...lines.filter((line) => line.startsWith("helper")),
            "",
          ].join("\n"),
        );
      });

      // The second run: nothing read from a provider, nothing written.
      const events = yield* count("orchestration_events");
      const providerCalls = NodeFs.readFileSync(calls, "utf8");
      const second = yield* migration.run(inputFor(fixture, dir));
      assert.deepEqual(second, {
        ran: false,
        complete: true,
        projectsMoved: 0,
        chatsMoved: 0,
        helperChatsMoved: 0,
        itemsMoved: 0,
        eventsWritten: 0,
        waiting: [],
        sources: {},
      });
      assert.equal(yield* count("orchestration_events"), events);
      assert.equal(NodeFs.readFileSync(calls, "utf8"), providerCalls);
    }).pipe(Effect.provide(layerT3(NodePath.join(dir, "t3.sqlite"), launchesFor(fixture, calls))));

    assert.equal(oldStoreDigest(fixture.databasePath), before, "the old database is unchanged");
  }),
);

it.effect("a run killed halfway resumes and ends where an unbroken run ends", () =>
  Effect.gen(function* () {
    const dir = yield* scratch("resume");
    const fixture = buildOldStore(NodePath.join(dir, "old"));
    const itemTotal = fixture.chats.reduce((total, chat) => total + chat.items.length, 0);
    const t3DatabasePath = NodePath.join(dir, "t3.sqlite");
    const launches = launchesFor(fixture);

    // A real process, killed with SIGKILL in the middle of the chats: no cleanup runs.
    const killed = runAndKill({
      ...inputFor(fixture, dir),
      t3DatabasePath,
      launches,
      killAfterItems: Math.floor(itemTotal / 2),
    });
    assert.equal(killed.signal, "SIGKILL", killed.stderr);
    assert.notInclude(killed.stdout, "SUMMARY");

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cursor = () =>
        sql<{ readonly state: string; readonly chats: number }>`
          SELECT state, COUNT(*) AS chats FROM cupola_migrate_chats GROUP BY state
        `.pipe(Effect.map((rows) => Object.fromEntries(rows.map((row) => [row.state, row.chats]))));
      const partway = yield* cursor();
      assert.isAbove(partway["completed"] ?? 0, 0);
      assert.isBelow(partway["completed"] ?? 0, fixture.chats.length);
      const eventsBefore = yield* count("orchestration_events");

      const summary = yield* (yield* HistoryMigration).run(inputFor(fixture, dir));
      assert.deepInclude(summary, { ran: true, complete: true, waiting: [] });
      // Only what was missing was written: finished chats were not moved again.
      assert.equal(summary.chatsMoved + summary.helperChatsMoved, fixture.chats.length - (partway["completed"] ?? 0));
      assert.equal(yield* count("orchestration_events"), eventsBefore + summary.eventsWritten);
      assert.deepEqual(yield* cursor(), { completed: fixture.chats.length });

      const duplicates = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM orchestration_events GROUP BY event_id HAVING COUNT(*) > 1
      `;
      assert.deepEqual(duplicates, []);
      assert.equal(yield* count("orchestration_v2_projection_turn_items"), itemTotal);
      yield* checkChats(fixture, dir);
      const replay = yield* (yield* ProjectionReplay.ProjectionReplay).verify;
      assert.isTrue(replay.valid);
    }).pipe(Effect.provide(layerT3(t3DatabasePath, launches)));
  }),
);

it.effect("a chat whose provider cannot be read waits, then moves from the old database", () =>
  Effect.gen(function* () {
    const dir = yield* scratch("provider-failure");
    const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 4, failing: [2] });
    const failing = fixture.chats.filter((chat) => chat.listed)[2]!;

    yield* Effect.gen(function* () {
      const migration = yield* HistoryMigration;
      const sql = yield* SqlClient.SqlClient;
      const first = yield* migration.run(inputFor(fixture, dir));
      assert.isFalse(first.complete);
      assert.deepEqual(first.waiting, [
        { conversationId: failing.conversationId, reason: "Runtime history is unavailable" },
      ]);
      assert.equal(first.chatsMoved, 3);
      assert.equal(yield* count("orchestration_v2_projection_threads"), fixture.chats.length - 1);

      const second = yield* migration.run(inputFor(fixture, dir));
      assert.deepInclude(second, { ran: true, complete: false, chatsMoved: 0 });

      // The third failed read is the last: the chat moves with what the old database has of it.
      const third = yield* migration.run(inputFor(fixture, dir));
      assert.deepInclude(third, { ran: true, complete: true, chatsMoved: 1, waiting: [] });
      const row = yield* sql<{
        readonly history_source: string;
        readonly items_moved: number;
        readonly last_error: string;
      }>`
        SELECT history_source, items_moved, last_error FROM cupola_migrate_chats
        WHERE conversation_id = ${failing.conversationId}
      `;
      const { items } = yield* readMigratedItems(ThreadId.make(failing.conversationId));
      assert.deepEqual(row, [
        {
          history_source: "store",
          items_moved: items.length,
          last_error: "Runtime history is unavailable",
        },
      ]);
      assert.isAbove(items.length, 0);
      assert.isBelow(items.length, failing.items.length);
      assert.deepInclude(yield* migration.run(inputFor(fixture, dir)), { ran: false });
    }).pipe(Effect.provide(layerT3(NodePath.join(dir, "t3.sqlite"), launchesFor(fixture))));
  }),
);

it.effect("keeps a chat's own times: created, last activity, and items in the order they happened", () =>
  Effect.gen(function* () {
    const dir = yield* scratch("times");
    const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 2 });
    yield* Effect.gen(function* () {
      yield* (yield* HistoryMigration).run(inputFor(fixture, dir));
      const chat = fixture.chats[0]!;
      const { projection } = yield* readMigratedItems(ThreadId.make(chat.conversationId));
      assert.equal(DateTime.formatIso(projection.thread.createdAt), "2026-06-01T09:00:00.000Z");
      assert.equal(DateTime.formatIso(projection.thread.updatedAt), "2026-06-01T15:00:00.000Z");
      const started = projection.turnItems
        .toSorted((a, b) => a.ordinal - b.ordinal)
        .map((item) => (item.startedAt === null ? 0 : DateTime.toEpochMillis(item.startedAt)));
      assert.deepEqual(started, started.toSorted((a, b) => a - b));
      assert.isTrue(projection.turnItems.every((item) => item.status !== "running" && item.status !== "pending"));
    }).pipe(Effect.provide(layerT3(NodePath.join(dir, "t3.sqlite"), launchesFor(fixture))));
  }),
);

it.effect("moves a store from an older Cupola, before its newest tables and columns", () =>
  Effect.gen(function* () {
    const dir = yield* scratch("older-schema");
    const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 3 });
    // What migrations 0124 to 0157 added that the reader uses, taken away again.
    const old = new NodeSqlite.DatabaseSync(fixture.databasePath);
    old.exec(`
      DROP TABLE t3_code_threads;
      DROP TABLE project_conversation_forks;
      DROP TABLE thread_delegations;
      DROP INDEX project_conversation_settled;
      ALTER TABLE project_conversations DROP COLUMN settled_at;
      ALTER TABLE project_runtime_history DROP COLUMN history_import_before_ms;
    `);
    old.close();
    yield* Effect.gen(function* () {
      const summary = yield* (yield* HistoryMigration).run(inputFor(fixture, dir));
      assert.deepInclude(summary, { complete: true, chatsMoved: 3, waiting: [] });
      yield* checkChats(fixture, dir);
    }).pipe(Effect.provide(layerT3(NodePath.join(dir, "t3.sqlite"), launchesFor(fixture))));
  }),
);
