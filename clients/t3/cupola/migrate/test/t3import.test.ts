/**
 * Settings → Import chats from T3 Code, against a T3 Code home upstream T3 made itself
 * (`support/t3importFixture.ts`: T3's orchestrator and test provider, five recorded sessions).
 *
 * The full test compares every imported thread's projection with the projection T3 Code serves
 * for it, then runs the import again and expects nothing new. Its counts and its thread-by-thread
 * comparison are left in `clients/t3/.check/t3import-acceptance.txt`.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProviderDriverKind,
  type ProviderReplayTranscript,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection as ThreadProjection,
  OrchestrationV2ThreadProjection,
  ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "t3/src/orchestration-v2/EventSink.ts";
import * as EventStore from "t3/src/orchestration-v2/EventStore.ts";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import * as ProviderSessionRuntime from "t3/src/persistence/ProviderSessionRuntime.ts";
import * as Sqlite from "t3/src/persistence/Sqlite.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  ClaudeOrchestratorReplayHarness,
  makeClaudeRestartReplayHarness,
} from "t3/src/orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts";
import * as CodexAdapterV2Testkit from "t3/src/orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import { provideDeterministicTestRuntime } from "t3/src/orchestration-v2/testkit/DeterministicRuntime.ts";
import {
  assertAssistantTextIncludes,
  assertUserMessagesInclude,
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  materializeFixtureInput,
  type MaterializedOrchestratorFixtureInput,
  projectionFor,
  PROVIDER_THREAD_RESUME_FIRST_PROMPT,
  PROVIDER_THREAD_RESUME_SECOND_PROMPT,
} from "t3/src/orchestration-v2/testkit/fixtures/shared.ts";
import {
  type OrchestratorV2ProviderReplayHarness,
  runOrchestratorV2ProviderReplayScenario,
} from "t3/src/orchestration-v2/testkit/ProviderReplayHarness.ts";

// These packages are not dependencies of this one; their source sits beside T3's server.
import * as CodexReplay from "../../../upstream/packages/effect-codex-app-server/src/replay.ts";
import { checkpointWorkspace } from "../../../upstream/packages/provider-testing/src/replayWorkspace.ts";
import {
  materializeReplayTranscriptWorkspace,
  readProviderReplayTranscript,
} from "../../../upstream/packages/provider-testing/src/replayTranscript.ts";

import * as T3Import from "../src/t3import.ts";
import {
  buildT3Home,
  compactT3Home,
  createProject,
  cupolaLayer,
  extendT3Home,
  FIXTURE_ROOT,
  LATER_VARIANT,
  T3_HOME_VARIANTS,
  seedOldImport,
  type T3Home,
  t3StoresLayer,
} from "./support/t3importFixture.ts";

const scratch = (name: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), `cupola-t3import-${name}-`))),
    (dir) => Effect.sync(() => NodeFs.rmSync(dir, { recursive: true, force: true })),
  );

const encodeJson = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadProjection));
/** A projection as the wire carries it (JSON), so two of them compare field by field. */
type EncodedProjection = typeof OrchestrationV2ThreadProjection.Encoded;
const encodeProjection = (projection: ThreadProjection) =>
  encodeJson(projection) as unknown as EncodedProjection;

/** What T3 Code serves for each thread of the home, read with T3's own projection store. */
const readSourceProjections = (home: T3Home) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const out = new Map<string, { projection: EncodedProjection; events: Array<OrchestrationV2DomainEvent> }>();
    for (const thread of home.threads) {
      const projection = yield* projections.getThreadProjection(thread.threadId);
      const stored = yield* Stream.runCollect(eventStore.read({ threadId: thread.threadId }));
      out.set(thread.threadId, {
        projection: encodeProjection(projection),
        events: stored.map((entry) => entry.event),
      });
    }
    return out;
  }).pipe(Effect.provide(t3StoresLayer(home.databasePath)), Effect.scoped);

/** A Cupola Project created as the upgrade's migration creates one. */
const seedCupolaProject = Effect.fn("test.seedCupolaProject")(function* (input: {
  readonly projectId: string;
  readonly title: string;
  readonly workspaceRoot: string;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const projectId = ProjectId.make(input.projectId);
  const commandId = CommandId.make(`test:project:${input.projectId}`);
  const at = "2026-01-01T00:00:00.000Z";
  yield* eventSink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: DateTime.makeUnsafe(at),
    event: {
      eventId: EventId.make(`test:project-created:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      commandId,
      causationEventId: null,
      correlationId: commandId,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: null,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    },
  });
});

/** The old host's store, reduced to the table the import reads (crates/wonder-store 0124 and 0156). */
function writeOldStore(path: string, links: ReadonlyArray<{ conversationId: string; t3ThreadId: string }>) {
  const database = new NodeSqlite.DatabaseSync(path);
  try {
    database.exec(`
      CREATE TABLE t3_code_threads (
        conversation_id TEXT PRIMARY KEY NOT NULL,
        native_session_id TEXT NOT NULL,
        t3_thread_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        agent_driver TEXT NOT NULL DEFAULT ''
      )
    `);
    const insert = database.prepare(
      "INSERT INTO t3_code_threads (conversation_id, native_session_id, t3_thread_id, updated_at) VALUES (?, ?, ?, ?)",
    );
    for (const link of links) {
      insert.run(link.conversationId, `t3:${link.t3ThreadId}`, link.t3ThreadId, "2026-10-21T00:00:00Z");
    }
  } finally {
    database.close();
  }
}

const countRows = Effect.fn("test.countRows")(function* (query: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly count: number }>(query);
  return rows[0]?.count ?? 0;
});

const eventCount = countRows(
  "SELECT COUNT(*) AS count FROM orchestration_events WHERE application_event_version = 2 AND aggregate_kind = 'thread'",
);

/** The projection with what the import moves on purpose (its Project, a linked parent) taken out. */
function comparable(projection: EncodedProjection, options: { readonly ownItemsOnly?: boolean } = {}): unknown {
  const { thread, updatedAt: _updatedAt, visibleTurnItems, ...rest } = projection;
  const { projectId: _projectId, lineage: _lineage, forkedFrom: _forkedFrom, ...threadRest } = thread;
  // A fork of a chat Cupola already had shows its own turns: the turns it inherited are that chat's.
  const visible =
    options.ownItemsOnly === true
      ? visibleTurnItems
          .filter((entry) => entry.sourceThreadId === thread.id)
          .map(({ position: _position, ...entry }) => entry)
      : visibleTurnItems;
  return { thread: threadRest, ...rest, visibleTurnItems: visible };
}

const encodeSummary = Schema.encodeSync(Schema.fromJsonString(T3Import.T3ImportSummary));

/** Run statuses in ordinal order, as one cell of a report: `completed completed failed`. */
const statusesOf = (runs: ReadonlyArray<{ readonly ordinal: number; readonly status: string }>) =>
  runs
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .map((run) => run.status)
    .join(" ");

/** What a thread's events alone say its runs are: T3's own fold over the events the log still has. */
function runsTheLogSays(events: ReadonlyArray<OrchestrationV2DomainEvent>) {
  const created = events.find((event) => event.type === "thread.created");
  if (created === undefined || created.type !== "thread.created") return [];
  return events.reduce(ProjectionStore.applyToProjection, ProjectionStore.emptyProjection(created)).runs;
}

const compactedReportPath = NodePath.resolve(
  import.meta.dirname,
  "../../../.check/t3import-compacted-acceptance.txt",
);
const repairReportPath = NodePath.resolve(import.meta.dirname, "../../../.check/t3import-repair-acceptance.txt");
const encodeRepair = Schema.encodeSync(Schema.fromJsonString(T3Import.T3ImportRepair));

const reportPath = NodePath.resolve(import.meta.dirname, "../../../.check/t3import-acceptance.txt");

describe("Import chats from T3 Code", () => {
  it.effect(
    "brings every Project and thread over as T3 Code serves them; a second run imports nothing",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch("full");
        const home = yield* buildT3Home(dir);
        const source = yield* readSourceProjections(home);
        const variantOf = new Map(home.threads.map((thread) => [thread.threadId, thread.variant]));
        const projectOf = new Map(home.projects.map((project) => [project.projectId, project]));
        const threadIn = (variant: string, root = true) =>
          home.threads.find(
            (thread) =>
              thread.variant === variant &&
              (source.get(thread.threadId)?.projection.thread.lineage.parentThreadId === null) === root,
          );
        // The Kiro chat already is a Cupola chat (the old host linked it); its fork is not.
        const linkedThread = threadIn("kiro_fork_from_turn/kiro");
        const forkThread = threadIn("kiro_fork_from_turn/kiro", false);
        const recipesThread = threadIn("multi_turn/claudeAgent");
        assert.isDefined(linkedThread);
        assert.isDefined(forkThread);
        assert.isDefined(recipesThread);
        const oldStore = NodePath.join(dir, "wonder.sqlite3");
        writeOldStore(oldStore, [{ conversationId: "conv-trails", t3ThreadId: linkedThread.threadId }]);

        const cupolaPath = NodePath.join(dir, "cupola", "statev2.sqlite");
        const input = {
          t3Home: home.home,
          oldDatabasePath: oldStore,
          attachmentsDir: NodePath.join(dir, "cupola", "attachments"),
          scratchDir: dir,
        };
        const sourceBytes = NodeFs.readFileSync(home.databasePath);

        const outcome = yield* Effect.gen(function* () {
          // A Cupola Project on the Recipe box folder, as the upgrade would have moved it.
          yield* seedCupolaProject({
            projectId: "cupola-recipes",
            title: "Recipes",
            workspaceRoot: `${FIXTURE_ROOT}/recipes`,
          });
          const importer = yield* T3Import.T3Import;
          const offered = yield* importer.preview(input);
          const progress: Array<T3Import.T3ImportProgress> = [];
          const first = yield* importer.run(input, (step) => Effect.sync(() => void progress.push(step)));
          const eventsAfterFirst = yield* eventCount;
          const offeredAfter = yield* importer.preview(input);
          const second = yield* importer.run(input);
          const eventsAfterSecond = yield* eventCount;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const imported = new Map<string, EncodedProjection>();
          for (const thread of home.threads) {
            if (thread.threadId === linkedThread.threadId) continue;
            imported.set(
              thread.threadId,
              encodeProjection(yield* projections.getThreadProjection(thread.threadId)),
            );
          }
          const projectStore = yield* ProjectStore.ProjectStoreV2;
          const cupolaProjects = yield* projectStore.list();
          const linkedPresent = yield* countRows(
            `SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads WHERE thread_id = '${linkedThread.threadId.replaceAll("'", "''")}'`,
          );
          return {
            first,
            second,
            offered,
            offeredAfter,
            progress,
            eventsAfterFirst,
            eventsAfterSecond,
            imported,
            cupolaProjects,
            linkedPresent,
          };
        }).pipe(Effect.provide(cupolaLayer(cupolaPath)), Effect.scoped);

        const { first, second } = outcome;
        const importedThreads = home.threads.filter((thread) => thread.threadId !== linkedThread.threadId);
        const expectedEvents = importedThreads.reduce(
          (total, thread) => total + (source.get(thread.threadId)?.events.length ?? 0),
          0,
        );

        // The offer counted the chats the first run then brought: every chat but the linked one,
        // helper threads left out (they go with their chat). Progress went 0 of m to m of m.
        const helpers = importedThreads.filter(
          (thread) => source.get(thread.threadId)?.projection.thread.lineage.relationshipToParent === "subagent",
        );
        const chats = importedThreads.length - helpers.length;
        assert.isAbove(helpers.length, 0);
        assert.deepEqual(outcome.offered, {
          source: "ready",
          t3Home: home.home,
          sourceSchema: "current",
          newChats: chats,
          runningChats: 0,
          threadsFound: home.threads.length,
          alreadyImported: 0,
          updatedChats: 0,
          archivedChats: 0,
          emptyChats: 0,
          notImported: [{ reason: "linked", chats: 1, helpers: 0 }],
        });
        assert.deepEqual(first.notImported, outcome.offered.notImported);
        assert.equal(first.sourceSchema, "current");
        assert.equal(first.chatsImported, chats);
        assert.deepEqual(outcome.progress[0], { done: 0, total: chats });
        assert.deepEqual(outcome.progress.at(-1), { done: chats, total: chats });
        assert.equal(outcome.progress.length, chats + 1);
        assert.equal(outcome.offeredAfter.newChats, 0);

        // Counts: every Project; every thread but the linked one; every event of those threads.
        assert.equal(first.source, "ready");
        assert.equal(first.projectsFound, home.projects.length);
        assert.equal(first.projectsImported, home.projects.length - 1);
        assert.equal(first.projectsJoined, 1);
        assert.equal(first.threadsFound, home.threads.length);
        assert.equal(first.threadsImported, importedThreads.length);
        assert.equal(first.threadsAlreadyImported, 0);
        assert.deepEqual(
          first.skipped.map((entry) => [entry.threadId, entry.reason, entry.detail]),
          [[linkedThread.threadId, "linked", "conv-trails"]],
        );
        assert.equal(first.eventsWritten, expectedEvents);
        assert.equal(outcome.eventsAfterFirst, expectedEvents);
        assert.equal(outcome.linkedPresent, 0);

        // A second run: nothing new, nothing written.
        assert.equal(second.projectsImported, 0);
        assert.equal(second.projectsJoined, 0);
        assert.equal(second.threadsImported, 0);
        assert.equal(second.eventsWritten, 0);
        assert.equal(second.threadsAlreadyImported, importedThreads.length);
        assert.equal(outcome.eventsAfterSecond, outcome.eventsAfterFirst);

        // The image the Garden planner chat was sent came over byte for byte, under the same name.
        assert.equal(first.attachmentsCopied, 1);
        assert.isTrue(
          NodeFs.readFileSync(NodePath.join(input.attachmentsDir, "fixture-garden-sketch.png")).equals(
            NodeFs.readFileSync(NodePath.join(home.attachmentsDir, "fixture-garden-sketch.png")),
          ),
        );

        // T3 Code's database is the same bytes after both runs.
        assert.isTrue(NodeFs.readFileSync(home.databasePath).equals(sourceBytes));

        // Projects: the four new ones keep their T3 id, title and folder; Recipe box joined Cupola's.
        const byId = new Map(outcome.cupolaProjects.map((project) => [project.projectId, project]));
        assert.equal(outcome.cupolaProjects.length, home.projects.length);
        for (const project of home.projects) {
          if (project.workspaceRoot === `${FIXTURE_ROOT}/recipes`) {
            assert.isFalse(byId.has(project.projectId));
            continue;
          }
          const row = byId.get(project.projectId);
          assert.isDefined(row, project.title);
          assert.equal(row.title, project.title);
          assert.equal(row.workspaceRoot, project.workspaceRoot);
        }

        // Threads: each projection equals T3 Code's, apart from the Project and a linked parent.
        const lines: Array<string> = [];
        for (const thread of importedThreads) {
          const want = source.get(thread.threadId);
          const got = outcome.imported.get(thread.threadId);
          assert.isDefined(want);
          assert.isDefined(got);
          const sourceProject = projectOf.get(thread.projectId);
          const expectedProject =
            sourceProject?.workspaceRoot === `${FIXTURE_ROOT}/recipes` ? "cupola-recipes" : thread.projectId;
          assert.equal(got.thread.projectId, expectedProject, `${thread.variant} Project`);
          const ownItemsOnly = thread.threadId === forkThread.threadId;
          assert.deepEqual(
            comparable(got, { ownItemsOnly }),
            comparable(want.projection, { ownItemsOnly }),
            `${thread.variant} ${thread.threadId}`,
          );
          if (thread.threadId === forkThread.threadId) {
            assert.equal(got.thread.lineage.parentThreadId, "conv-trails");
            assert.equal(got.thread.lineage.rootThreadId, "conv-trails");
            assert.equal(got.thread.lineage.relationshipToParent, "fork");
            assert.isNull(got.thread.forkedFrom);
          } else {
            assert.deepEqual(got.thread.lineage, want.projection.thread.lineage);
            assert.deepEqual(got.thread.forkedFrom, want.projection.thread.forkedFrom);
          }
          lines.push(
            `${(variantOf.get(thread.threadId) ?? "").padEnd(28)} ${got.thread.lineage.relationshipToParent ?? "chat"}`.padEnd(38) +
              ` items ${String(want.projection.turnItems.length).padStart(2)} -> ${String(got.turnItems.length).padStart(2)}` +
              `, messages ${String(want.projection.messages.length).padStart(2)} -> ${String(got.messages.length).padStart(2)}` +
              `, runs ${String(want.projection.runs.length).padStart(2)} -> ${String(got.runs.length).padStart(2)}` +
              `, events ${String(want.events.length).padStart(3)}, projection equal${ownItemsOnly ? " (own turns; inherited turns are the linked chat's)" : ""}`,
          );
        }
        assert.equal(outcome.imported.get(recipesThread.threadId)?.thread.projectId, "cupola-recipes");

        NodeFs.mkdirSync(NodePath.dirname(reportPath), { recursive: true });
        NodeFs.writeFileSync(
          reportPath,
          [
            `T3 Code home: ${home.projects.length} Projects, ${home.threads.length} threads (${home.threads.filter((t) => source.get(t.threadId)?.projection.thread.lineage.relationshipToParent !== null).length} helpers or forks)`,
            `first run:  ${encodeSummary({ ...first, t3Home: "<fixture>" })}`,
            `second run: ${encodeSummary({ ...second, t3Home: "<fixture>" })}`,
            `events in Cupola after first run ${outcome.eventsAfterFirst}, after second run ${outcome.eventsAfterSecond} (expected ${expectedEvents})`,
            "thread-by-thread (T3 Code -> Cupola):",
            ...lines,
            `skipped: ${linkedThread.threadId} (linked to conv-trails)`,
            "",
          ].join("\n"),
        );
      }),
    { timeout: 240_000 },
  );

  it.effect(
    "finishes a thread an interrupted import cut short, and leaves running and same-session threads",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch("resume");
        const home = yield* buildT3Home(dir);
        const source = yield* readSourceProjections(home);
        const codex = home.threads.find((thread) => thread.variant === "multi_turn/codex");
        const claude = home.threads.find((thread) => thread.variant === "multi_turn/claudeAgent");
        const grokRoot = home.threads.find(
          (thread) =>
            thread.variant === "grok_subagent_lineage/grok" &&
            source.get(thread.threadId)?.projection.thread.lineage.parentThreadId === null,
        );
        assert.isDefined(codex);
        assert.isDefined(claude);
        assert.isDefined(grokRoot);
        const grokHelpers = home.threads.filter(
          (thread) => source.get(thread.threadId)?.projection.thread.lineage.parentThreadId === grokRoot.threadId,
        );
        assert.isAbove(grokHelpers.length, 0);
        // Grok's chat is still answering in T3 Code.
        const t3 = new NodeSqlite.DatabaseSync(home.databasePath);
        t3.prepare("UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE thread_id = ?").run(
          grokRoot.threadId,
        );
        t3.close();

        const codexEvents = source.get(codex.threadId)?.events ?? [];
        const claudeEvents = source.get(claude.threadId)?.events ?? [];
        const input = { t3Home: home.home, scratchDir: dir };
        const outcome = yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          // An import that stopped after the Codex thread's first events (the cursor says so).
          const importer = yield* T3Import.T3Import;
          const none = yield* importer.run({ t3Home: NodePath.join(dir, "nowhere") });
          assert.equal(none.source, "missing");
          const cut = codexEvents.slice(0, 7);
          yield* eventSink.write({ events: cut });
          yield* sql`
            INSERT INTO cupola_t3import_threads (thread_id, project_id, state, events_written, updated_at)
            VALUES (${codex.threadId}, ${codex.projectId}, 'importing', ${cut.length}, '2026-11-17T00:00:00Z')
          `;
          // A Cupola chat already continues the Claude thread's provider session.
          const cupolaThread = "cupola-chat-on-claude-session" as ThreadId;
          const renamed = claudeEvents
            .filter((event) => event.type === "thread.created" || event.type === "provider-thread.updated")
            .map((event) => {
              const base = { ...event, id: EventId.make(`test:${event.id}`), threadId: cupolaThread };
              if (base.type === "thread.created") {
                return { ...base, payload: { ...base.payload, id: cupolaThread, lineage: { ...base.payload.lineage, rootThreadId: cupolaThread } } };
              }
              if (base.type === "provider-thread.updated") {
                return { ...base, payload: { ...base.payload, id: `${base.payload.id}:cupola`, appThreadId: cupolaThread } };
              }
              return base;
            }) as Array<OrchestrationV2DomainEvent>;
          yield* eventSink.write({ events: renamed });

          const offered = yield* importer.preview(input);
          const run = yield* importer.run(input);
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const codexProjection = encodeProjection(yield* projections.getThreadProjection(codex.threadId));
          const codexEventsInCupola = yield* countRows(
            `SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = '${codex.threadId.replaceAll("'", "''")}'`,
          );
          return { offered, run, codexProjection, codexEventsInCupola };
        }).pipe(Effect.provide(cupolaLayer(NodePath.join(dir, "cupola.sqlite"))), Effect.scoped);

        // The offer leaves out what the run then leaves: the running chat and the same-session one.
        assert.equal(outcome.offered.runningChats, 1);
        assert.equal(outcome.offered.newChats, outcome.run.chatsImported);
        const reasons = new Map(outcome.run.skipped.map((entry) => [entry.threadId, entry.reason]));
        for (const helper of grokHelpers) {
          assert.isTrue(outcome.run.skipped.find((entry) => entry.threadId === helper.threadId)?.helper);
        }
        assert.equal(reasons.get(grokRoot.threadId), "running");
        for (const helper of grokHelpers) assert.equal(reasons.get(helper.threadId), "running");
        assert.equal(reasons.get(claude.threadId), "same-session");
        assert.isFalse(reasons.has(codex.threadId));
        assert.equal(outcome.run.threadsImported, home.threads.length - 2 - grokHelpers.length);
        // The cut-short thread got only the events it lacked, and ends as T3 Code serves it.
        assert.equal(outcome.codexEventsInCupola, codexEvents.length);
        const want = source.get(codex.threadId);
        assert.isDefined(want);
        assert.deepEqual(comparable(outcome.codexProjection), comparable(want.projection));
      }),
    { timeout: 240_000 },
  );

  it.effect(
    "replaces an untouched copy the upgrade moved from the old host, and leaves one the person went on with",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch("moved-copy");
        const variants = T3_HOME_VARIANTS.filter((variant) => variant.fixture === "multi_turn" && variant.label === undefined);
        const home = yield* buildT3Home(dir, { variants });
        const source = yield* readSourceProjections(home);
        const claude = home.threads.find((thread) => thread.variant === "multi_turn/claudeAgent");
        assert.isDefined(claude);
        const claudeEvents = source.get(claude.threadId)?.events ?? [];
        const movedCopy = "old-host-chat-on-claude-session" as ThreadId;
        // The old host linked its chat to the T3 Code thread it ran on (`t3_code_threads`).
        const oldStore = NodePath.join(dir, "wonder.sqlite3");
        writeOldStore(oldStore, [{ conversationId: movedCopy, t3ThreadId: claude.threadId }]);
        const input = { t3Home: home.home, scratchDir: dir, oldDatabasePath: oldStore };

        const outcome = yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const importer = yield* T3Import.T3Import;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          // The chat as the upgrade moved it: its own thread on the same Claude session, on record
          // in the upgrade's cursor (Migration.ts `cupola_migrate_chats`).
          const moved = claudeEvents
            .filter((event) => event.type === "thread.created" || event.type === "provider-thread.updated")
            .map((event) => {
              const base = { ...event, id: EventId.make(`test:${event.id}`), threadId: movedCopy };
              if (base.type === "thread.created") {
                return { ...base, payload: { ...base.payload, id: movedCopy, lineage: { ...base.payload.lineage, rootThreadId: movedCopy } } };
              }
              if (base.type === "provider-thread.updated") {
                return { ...base, payload: { ...base.payload, id: `${base.payload.id}:moved`, appThreadId: movedCopy } };
              }
              return base;
            }) as Array<OrchestrationV2DomainEvent>;
          yield* eventSink.write({ events: moved });
          yield* sql`
            CREATE TABLE cupola_migrate_chats (
              conversation_id TEXT PRIMARY KEY,
              listed INTEGER NOT NULL,
              state TEXT NOT NULL,
              updated_at TEXT NOT NULL
            )
          `;
          yield* sql`
            INSERT INTO cupola_migrate_chats (conversation_id, listed, state, updated_at)
            VALUES (${movedCopy}, 1, 'completed', '2026-11-19T00:00:00Z')
          `;
          // The person sent a message to the moved chat in Cupola: it has a run the upgrade did not write.
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES ('run-made-in-cupola', ${movedCopy}, 1, 'claudeAgent', 'completed', '2026-11-19T01:00:00Z', '{}')
          `;
          const offeredWhileContinued = yield* importer.preview(input);
          const whileContinued = yield* importer.run(input);
          const copyWhileContinued = yield* projections.getThread(movedCopy);

          // Nobody sent to it: every run it has is the upgrade's.
          yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'run-made-in-cupola'`;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES ('migration:cupola:run:old-host-chat:turn-1', ${movedCopy}, 1, 'claudeAgent', 'completed', '2026-10-21T01:00:00Z', '{}')
          `;
          // T3 Code's file is as it was, so the offer is asked of a fresh importer below.
          return { offeredWhileContinued, whileContinued, copyWhileContinued };
        }).pipe(Effect.provide(cupolaLayer(NodePath.join(dir, "cupola.sqlite"))), Effect.scoped);

        const replaced = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const importer = yield* T3Import.T3Import;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const offered = yield* importer.preview(input);
          const run = yield* importer.run(input);
          const copy = yield* projections.getThread(movedCopy);
          const brought = encodeProjection(yield* projections.getThreadProjection(claude.threadId));
          const record = yield* sql<{ readonly by_thread_id: string; readonly archived: number }>`
            SELECT by_thread_id, archived FROM cupola_t3import_superseded WHERE thread_id = ${movedCopy}
          `;
          const again = yield* importer.run(input);
          return { offered, run, copy, brought, record, again };
        }).pipe(Effect.provide(cupolaLayer(NodePath.join(dir, "cupola.sqlite"))), Effect.scoped);

        // Gone on with in Cupola: the chat is the person's own now, and T3 Code's thread stays out.
        const chats = home.threads.length;
        assert.equal(outcome.offeredWhileContinued.newChats, chats - 1);
        assert.deepEqual(outcome.offeredWhileContinued.notImported, [{ reason: "linked", chats: 1, helpers: 0 }]);
        assert.equal(outcome.whileContinued.chatsImported, chats - 1);
        assert.equal(outcome.whileContinued.movedChatsArchived, 0);
        assert.equal(
          outcome.whileContinued.skipped.find((entry) => entry.threadId === claude.threadId)?.reason,
          "linked",
        );
        assert.isNull(outcome.copyWhileContinued.archivedAt);

        // Untouched: T3 Code's thread comes over as itself, whole, and the copy is archived, not deleted.
        assert.equal(replaced.offered.newChats, 1);
        assert.deepEqual(replaced.offered.notImported, []);
        assert.equal(replaced.run.chatsImported, 1);
        assert.equal(replaced.run.movedChatsArchived, 1);
        assert.deepEqual(replaced.run.skipped, []);
        assert.isNotNull(replaced.copy.archivedAt);
        assert.isNull(replaced.copy.deletedAt);
        assert.deepEqual(replaced.record, [{ by_thread_id: claude.threadId, archived: 1 }]);
        const want = source.get(claude.threadId);
        assert.isDefined(want);
        assert.deepEqual(comparable(replaced.brought), comparable(want.projection));
        assert.equal(replaced.again.chatsImported, 0);
        assert.equal(replaced.again.movedChatsArchived, 0);
        assert.equal(replaced.again.eventsWritten, 0);
      }),
    { timeout: 240_000 },
  );

  it.effect("answers on its server method, and says when there is no T3 Code home", () =>
    Effect.gen(function* () {
      const dir = yield* scratch("rpc");
      const home = yield* buildT3Home(dir);
      const results = yield* Effect.gen(function* () {
        const missing = yield* RpcTest.makeClient(T3Import.T3ImportRpcs).pipe(
          Effect.provide(T3Import.rpcLayer({ t3Home: NodePath.join(dir, "no-t3-here"), scratchDir: dir })),
        );
        const present = yield* RpcTest.makeClient(T3Import.T3ImportRpcs).pipe(
          Effect.provide(T3Import.rpcLayer({ t3Home: home.home, scratchDir: dir })),
        );
        const none = yield* missing[T3Import.T3_IMPORT_METHOD]({});
        // Two callers at once (the phone and the extension): one import, then nothing left to do.
        const [a, b] = yield* Effect.all(
          [present[T3Import.T3_IMPORT_METHOD]({}), present[T3Import.T3_IMPORT_METHOD]({})],
          { concurrency: 2 },
        );
        return { none, a, b };
      }).pipe(Effect.provide(cupolaLayer(NodePath.join(dir, "cupola.sqlite"))), Effect.scoped);
      assert.equal(results.none.source, "missing");
      assert.equal(results.none.threadsFound, 0);
      const imported = [results.a.threadsImported, results.b.threadsImported].toSorted();
      assert.deepEqual(imported, [0, home.threads.length]);
      assert.equal(results.a.eventsWritten + results.b.eventsWritten > 0, true);
      // The scratch copies are gone.
      assert.deepEqual(
        NodeFs.readdirSync(dir).filter((entry) => entry.startsWith("cupola-t3import-")),
        [],
      );
    }), { timeout: 240_000 },
  );
  it.effect("offers only the chats started in T3 Code since the last import", () =>
    Effect.gen(function* () {
      const dir = yield* scratch("later");
      const first = T3_HOME_VARIANTS.filter((variant) => variant.fixture === "multi_turn" && variant.label === undefined);
      const home = yield* buildT3Home(dir, { variants: first });
      const input = { t3Home: home.home, scratchDir: dir };
      const cupola = NodePath.join(dir, "cupola.sqlite");
      const inCupola = <A, E>(effect: Effect.Effect<A, E, T3Import.T3Import>) =>
        effect.pipe(Effect.provide(cupolaLayer(cupola)), Effect.scoped);
      const firstImport = yield* inCupola(
        Effect.gen(function* () {
          const importer = yield* T3Import.T3Import;
          const before = yield* importer.preview(input);
          const run = yield* importer.run(input);
          const between = yield* importer.preview(input);
          return { before, run, between };
        }),
      );
      // The person keeps using T3 Code: one more chat, in a new Project. (Outside Cupola's layer:
      // T3's database layers are memoized, and inside it T3 would write to Cupola's file.)
      const later = yield* extendT3Home(home, [LATER_VARIANT], first.length);
      const secondImport = yield* inCupola(
        Effect.gen(function* () {
          const importer = yield* T3Import.T3Import;
          const after = yield* importer.preview(input);
          const again = yield* importer.run(input);
          const end = yield* importer.preview(input);
          return { after, again, end };
        }),
      );
      const outcome = { ...firstImport, later, ...secondImport };
      assert.equal(outcome.before.newChats, first.length);
      assert.equal(outcome.run.chatsImported, first.length);
      assert.equal(outcome.between.newChats, 0);
      assert.lengthOf(outcome.later.threads, 1);
      assert.equal(outcome.after.newChats, 1);
      assert.equal(outcome.again.chatsImported, 1);
      assert.equal(outcome.again.threadsAlreadyImported, first.length);
      assert.equal(outcome.again.projectsImported, 1);
      assert.equal(outcome.end.newChats, 0);
    }), { timeout: 240_000 },
  );
});

describe("Import chats from a T3 Code home whose event log T3 Code pruned", () => {
  it.effect(
    "every imported run ends in the state T3 Code's projections record, and the chat is whole",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch("compacted");
        const home = yield* buildT3Home(dir);
        const whole = yield* readSourceProjections(home);
        const compaction = yield* compactT3Home(home);
        const pruned = yield* readSourceProjections(home);

        // T3 Code deleted events, and serves every thread as before: the projections hold the state.
        assert.equal(compaction.marked.deletedEventCount, 0);
        assert.isAbove(compaction.pruned.deletedEventCount, 0);
        let eventsBefore = 0;
        let eventsLeft = 0;
        let staleThreads = 0;
        for (const thread of home.threads) {
          const before = whole.get(thread.threadId);
          const after = pruned.get(thread.threadId);
          assert.isDefined(before);
          assert.isDefined(after);
          assert.deepEqual(after.projection, before.projection, `${thread.variant} as T3 Code serves it`);
          eventsBefore += before.events.length;
          eventsLeft += after.events.length;
          // The log alone would leave this thread's runs "running" (the old import's reading).
          if (statusesOf(runsTheLogSays(after.events)) !== statusesOf(after.projection.runs)) staleThreads += 1;
        }
        assert.isBelow(eventsLeft, eventsBefore);
        assert.isAbove(staleThreads, 0);

        // A chat started after the pruning: T3 Code still has every one of its events.
        const later = yield* extendT3Home(home, [LATER_VARIANT], T3_HOME_VARIANTS.length);
        const threads = [...home.threads, ...later.threads];
        const source = yield* readSourceProjections({ ...home, threads });
        const variantOf = new Map(threads.map((thread) => [thread.threadId, thread.variant]));
        let laterEvents = 0;
        for (const thread of later.threads) {
          const entry = source.get(thread.threadId);
          assert.isDefined(entry);
          laterEvents += entry.events.length;
          assert.equal(statusesOf(runsTheLogSays(entry.events)), statusesOf(entry.projection.runs));
        }

        const input = {
          t3Home: home.home,
          attachmentsDir: NodePath.join(dir, "cupola", "attachments"),
          scratchDir: dir,
        };
        const sourceBytes = NodeFs.readFileSync(home.databasePath);
        const outcome = yield* Effect.gen(function* () {
          const importer = yield* T3Import.T3Import;
          const first = yield* importer.run(input);
          const eventsAfterFirst = yield* eventCount;
          const second = yield* importer.run(input);
          const eventsAfterSecond = yield* eventCount;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const imported = new Map<string, EncodedProjection>();
          for (const thread of threads) {
            imported.set(thread.threadId, encodeProjection(yield* projections.getThreadProjection(thread.threadId)));
          }
          const runsRunning = yield* countRows(
            "SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE status IN ('preparing', 'queued', 'starting', 'running', 'waiting')",
          );
          const sql = yield* SqlClient.SqlClient;
          const stateEventsOfLater = (yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_events
            WHERE event_id LIKE 't3import:state:%' AND stream_id IN ${sql.in(later.threads.map((thread) => thread.threadId))}
          `)[0]?.count;
          return { first, second, eventsAfterFirst, eventsAfterSecond, imported, runsRunning, stateEventsOfLater };
        }).pipe(Effect.provide(cupolaLayer(NodePath.join(dir, "cupola", "statev2.sqlite"))), Effect.scoped);

        const { first, second } = outcome;
        assert.deepEqual(first.skipped, []);
        assert.equal(first.threadsImported, threads.length);
        assert.equal(first.threadsRepaired, 0);
        assert.equal(first.attachmentsCopied, 1);
        // The events T3 Code kept came over as they are; the rest of each thread came as its state.
        // The chat T3 Code has not pruned came by its events alone, as before.
        assert.isAbove(first.eventsWritten, eventsLeft + laterEvents);
        assert.equal(outcome.stateEventsOfLater, 0);
        assert.equal(outcome.eventsAfterFirst, first.eventsWritten);
        assert.equal(outcome.runsRunning, 0);

        const lines: Array<string> = [];
        for (const thread of threads) {
          const want = source.get(thread.threadId);
          const got = outcome.imported.get(thread.threadId);
          assert.isDefined(want);
          assert.isDefined(got);
          assert.equal(statusesOf(got.runs), statusesOf(want.projection.runs), `${thread.variant} run statuses`);
          assert.deepEqual(
            got.attempts.map((attempt) => [attempt.id, attempt.status]),
            want.projection.attempts.map((attempt) => [attempt.id, attempt.status]),
            `${thread.variant} run attempts`,
          );
          assert.deepEqual(comparable(got), comparable(want.projection), `${thread.variant} ${thread.threadId}`);
          assert.deepEqual(got.thread.lineage, want.projection.thread.lineage);
          lines.push(
            `${(variantOf.get(thread.threadId) ?? "").padEnd(28)} ${got.thread.lineage.relationshipToParent ?? "chat"}`.padEnd(38) +
              ` events left ${String(want.events.length).padStart(2)} | log alone: ${statusesOf(runsTheLogSays(want.events)) || "-"}` +
              ` | T3 Code's projection: ${statusesOf(want.projection.runs) || "-"}` +
              ` | Cupola: ${statusesOf(got.runs) || "-"}` +
              ` | items ${want.projection.turnItems.length} -> ${got.turnItems.length}, messages ${want.projection.messages.length} -> ${got.messages.length}, projection equal`,
          );
        }

        // A second run: nothing new, nothing corrected, nothing written. T3 Code's database is untouched.
        assert.equal(second.threadsImported, 0);
        assert.equal(second.threadsRepaired, 0);
        assert.equal(second.eventsWritten, 0);
        assert.equal(second.threadsAlreadyImported, threads.length);
        assert.equal(outcome.eventsAfterSecond, outcome.eventsAfterFirst);
        assert.isTrue(NodeFs.readFileSync(home.databasePath).equals(sourceBytes));

        NodeFs.mkdirSync(NodePath.dirname(compactedReportPath), { recursive: true });
        NodeFs.writeFileSync(
          compactedReportPath,
          [
            `T3 Code home: ${threads.length} threads (${later.threads.length} started after the pruning, ${laterEvents} events, none pruned); T3 Code's pruneEventStore deleted ${compaction.pruned.deletedEventCount} events (thread events ${eventsBefore} -> ${eventsLeft}); ${staleThreads} threads' runs read differently from the log alone`,
            `first run:  ${encodeSummary({ ...first, t3Home: "<fixture>" })}`,
            `second run: ${encodeSummary({ ...second, t3Home: "<fixture>" })}`,
            `runs still running in Cupola after the import: ${outcome.runsRunning}`,
            "thread-by-thread run statuses:",
            ...lines,
            "",
          ].join("\n"),
        );
      }),
    { timeout: 240_000 },
  );

  it.effect(
    "corrects chats an earlier import brought from the pruned log alone, once, without duplicating anything",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch("repair");
        const home = yield* buildT3Home(dir);
        yield* compactT3Home(home);
        const source = yield* readSourceProjections(home);
        const rootIn = (variant: string) =>
          home.threads.find(
            (thread) =>
              thread.variant === variant &&
              source.get(thread.threadId)?.projection.thread.lineage.parentThreadId === null,
          );
        // One chat went on in Cupola after the old import; one lost its import record.
        const continued = rootIn("multi_turn/codex");
        const unrecorded = rootIn("multi_turn/claudeAgent");
        assert.isDefined(continued);
        assert.isDefined(unrecorded);
        const input = { t3Home: home.home, scratchDir: dir };

        const outcome = yield* Effect.gen(function* () {
          const importer = yield* T3Import.T3Import;
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const read = Effect.fn("test.readCupolaThreads")(function* () {
            const out = new Map<string, EncodedProjection>();
            for (const thread of home.threads) {
              out.set(thread.threadId, encodeProjection(yield* projections.getThreadProjection(thread.threadId)));
            }
            return out;
          });
          const threadCount = countRows("SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads");
          const distinctEvents = countRows("SELECT COUNT(DISTINCT event_id) AS count FROM orchestration_events");
          const allEvents = countRows("SELECT COUNT(*) AS count FROM orchestration_events");

          // Cupola's store as the old import left it: the Projects, each thread's surviving events
          // written as they are, and a completed import record per thread.
          assert.equal((yield* seedOldImport(home)).threads, home.threads.length);
          yield* sql`DELETE FROM cupola_t3import_threads WHERE thread_id = ${unrecorded.threadId}`;
          const lastRun = (yield* projections.getThreadProjection(continued.threadId)).runs.at(-1);
          assert.isDefined(lastRun);
          const ownRunId = `${lastRun.id}:in-cupola`;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("test:run-in-cupola"),
                threadId: continued.threadId,
                occurredAt: DateTime.makeUnsafe("2026-11-16T12:00:00.000Z"),
                type: "run.updated",
                payload: { ...lastRun, id: ownRunId, ordinal: lastRun.ordinal + 1, status: "completed" },
              } as OrchestrationV2DomainEvent,
            ],
          });

          const before = yield* read();
          const threadsBefore = yield* threadCount;
          const repaired = yield* importer.repair(input);
          const afterRepair = yield* read();
          const rerun = yield* importer.run(input);
          const afterRerun = yield* read();
          const eventsAfterRerun = yield* allEvents;
          const repairedAgain = yield* importer.repair(input);
          const rerunAgain = yield* importer.run(input);
          return {
            before,
            repaired,
            afterRepair,
            rerun,
            afterRerun,
            repairedAgain,
            rerunAgain,
            threadsBefore,
            threadsAfter: yield* threadCount,
            eventsAfterRerun,
            eventsAtEnd: yield* allEvents,
            distinctEvents: yield* distinctEvents,
            ownRunId,
          };
        }).pipe(Effect.provide(cupolaLayer(NodePath.join(dir, "cupola.sqlite"))), Effect.scoped);

        const others = home.threads.filter(
          (thread) => thread.threadId !== continued.threadId && thread.threadId !== unrecorded.threadId,
        );
        // The old import's store: runs T3 Code finished are still "running", which is the bug.
        const stale = home.threads.filter(
          (thread) =>
            statusesOf(outcome.before.get(thread.threadId)?.runs ?? []) !==
            statusesOf(source.get(thread.threadId)?.projection.runs ?? []),
        );
        assert.isAbove(stale.length, 2);

        // On start (`repair`): every chat with an import record is corrected; nothing is imported.
        assert.isAtLeast(outcome.repaired.threadsRepaired, others.length);
        assert.isAbove(outcome.repaired.eventsWritten, 0);
        for (const thread of others) {
          const want = source.get(thread.threadId);
          const got = outcome.afterRepair.get(thread.threadId);
          assert.isDefined(want);
          assert.isDefined(got);
          assert.equal(statusesOf(got.runs), statusesOf(want.projection.runs), `${thread.variant} run statuses`);
          assert.deepEqual(comparable(got), comparable(want.projection), `${thread.variant} ${thread.threadId}`);
        }
        // The chat without a record waits for the rerun, which skips it as in-cupola and corrects it.
        assert.deepEqual(outcome.afterRepair.get(unrecorded.threadId), outcome.before.get(unrecorded.threadId));
        assert.deepEqual(
          outcome.rerun.skipped.map((entry) => [entry.threadId, entry.reason]),
          [[unrecorded.threadId, "in-cupola"]],
        );
        assert.equal(outcome.rerun.threadsRepaired, 1);
        assert.equal(outcome.rerun.threadsImported, 0);
        assert.equal(outcome.rerun.projectsImported, 0);
        assert.equal(outcome.rerun.projectsJoined, 0);
        const unrecordedWant = source.get(unrecorded.threadId);
        const unrecordedGot = outcome.afterRerun.get(unrecorded.threadId);
        assert.isDefined(unrecordedWant);
        assert.isDefined(unrecordedGot);
        assert.deepEqual(comparable(unrecordedGot), comparable(unrecordedWant.projection));

        // The chat that went on in Cupola: the runs T3 Code has end as T3 Code records them, with
        // their turns; Cupola's own run and the thread's own record stay as they were.
        const continuedWant = source.get(continued.threadId);
        const continuedBefore = outcome.before.get(continued.threadId);
        const continuedGot = outcome.afterRerun.get(continued.threadId);
        assert.isDefined(continuedWant);
        assert.isDefined(continuedBefore);
        assert.isDefined(continuedGot);
        assert.equal(
          statusesOf(continuedGot.runs.filter((run) => run.id !== outcome.ownRunId)),
          statusesOf(continuedWant.projection.runs),
        );
        assert.deepEqual(
          continuedGot.runs.find((run) => run.id === outcome.ownRunId),
          continuedBefore.runs.find((run) => run.id === outcome.ownRunId),
        );
        assert.deepEqual(continuedGot.thread, continuedBefore.thread);
        assert.deepEqual(
          continuedGot.turnItems.filter((item) => item.runId !== null),
          continuedWant.projection.turnItems.filter((item) => item.runId !== null),
        );

        // No duplicates, and it is done once: later starts and reruns write nothing.
        assert.equal(outcome.threadsAfter, outcome.threadsBefore);
        assert.equal(outcome.threadsAfter, home.threads.length);
        assert.equal(outcome.distinctEvents, outcome.eventsAtEnd);
        assert.deepEqual(outcome.repairedAgain, { threadsRepaired: 0, eventsWritten: 0 });
        assert.equal(outcome.rerunAgain.threadsRepaired, 0);
        assert.equal(outcome.rerunAgain.eventsWritten, 0);
        assert.equal(outcome.rerunAgain.threadsImported, 0);
        assert.equal(outcome.eventsAtEnd, outcome.eventsAfterRerun);

        NodeFs.mkdirSync(NodePath.dirname(repairReportPath), { recursive: true });
        NodeFs.writeFileSync(
          repairReportPath,
          [
            `old import's store: ${outcome.threadsBefore} threads, ${stale.length} with runs that differ from T3 Code's projections`,
            `repair on start: ${encodeRepair(outcome.repaired)}`,
            `rerun of the import: ${encodeSummary({ ...outcome.rerun, t3Home: "<fixture>" })}`,
            `repair again: ${encodeRepair(outcome.repairedAgain)}; rerun again: threadsRepaired ${outcome.rerunAgain.threadsRepaired}, eventsWritten ${outcome.rerunAgain.eventsWritten}`,
            `threads ${outcome.threadsBefore} -> ${outcome.threadsAfter}; events ${outcome.eventsAtEnd}, distinct event ids ${outcome.distinctEvents}`,
            "thread-by-thread run statuses (old import -> after repair and rerun | T3 Code's projection):",
            ...home.threads.map((thread) => {
              const note =
                thread.threadId === continued.threadId
                  ? " (went on in Cupola: its own run kept)"
                  : thread.threadId === unrecorded.threadId
                    ? " (no import record: skipped in-cupola, corrected by the rerun)"
                    : "";
              return (
                `${thread.variant.padEnd(28)} ${statusesOf(outcome.before.get(thread.threadId)?.runs ?? []) || "-"}` +
                ` -> ${statusesOf(outcome.afterRerun.get(thread.threadId)?.runs ?? []) || "-"}` +
                ` | ${statusesOf(source.get(thread.threadId)?.projection.runs ?? []) || "-"}${note}`
              );
            }),
            "",
          ].join("\n"),
        );
      }),
    { timeout: 240_000 },
  );
});

/** Splits a fixture's steps after the first turn settles, as T3's own restart tests do. */
function splitAfterFirstIdle(materialized: MaterializedOrchestratorFixtureInput) {
  const splitIndex = materialized.steps.findIndex((step) => step.type === "await_thread_idle");
  assert.isAtLeast(splitIndex, 0, "the fixture settles after its first turn");
  const phase1Steps = materialized.steps.slice(0, splitIndex + 1);
  const phase2Steps = materialized.steps.slice(splitIndex + 1);
  const commands = (steps: typeof phase1Steps) =>
    steps.flatMap((step) => (step.type === "dispatch" ? [step.command] : []));
  return { phase1Steps, phase2Steps, phase1Commands: commands(phase1Steps), phase2Commands: commands(phase2Steps) };
}

/**
 * The first turn runs in T3 Code (its home's database), the import brings the chat into Cupola's
 * store, and the second turn is sent in Cupola, with the same recorded provider session. The
 * replay matches every frame the provider is sent against the recording, so the second turn passes
 * only if Cupola resumes the session T3 Code started (Codex `thread/resume` with its thread id;
 * Claude `query.open` with `resume: <its session id>`).
 */
interface TwoTurns<T extends ProviderReplayTranscript, E> {
  readonly name: string;
  readonly transcript: T;
  readonly harness: OrchestratorV2ProviderReplayHarness<T, E>;
  readonly driver: ProviderDriverKind;
  readonly modelSelection: typeof CODEX_MODEL_SELECTION | typeof CLAUDE_MODEL_SELECTION;
  readonly prompts: readonly [string, string];
  readonly workspace: string;
}

/**
 * The first turn runs in T3 Code and the import brings the chat into Cupola. `second` then runs
 * the second turn, on whichever database it is given, with the same recorded provider session.
 */
const importAfterFirstTurn = Effect.fn("test.importAfterFirstTurn")(function* <T extends ProviderReplayTranscript, E>(
  input: TwoTurns<T, E>,
  where: string,
) {
  const dir = yield* scratch(`${where}-${input.name}`);
  const home = NodePath.join(dir, "t3-home");
  const t3Database = NodePath.join(home, "userdata", "statev2.sqlite");
  const cupolaDatabase = NodePath.join(dir, "cupola.sqlite");
  NodeFs.mkdirSync(NodePath.dirname(t3Database), { recursive: true });
  const materialized = yield* materializeFixtureInput({
    scenario: input.transcript.scenario,
    fixtureInput: { steps: input.prompts.map((text) => ({ type: "message" as const, text })) },
    driver: input.driver,
    modelSelection: input.modelSelection,
  });
  const { phase1Commands, phase1Steps, phase2Commands, phase2Steps } = splitAfterFirstIdle(materialized);
  const databaseLayer = (path: string) =>
    Sqlite.layerFromPath(path).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const scenario = (phase: string, commands: typeof phase1Commands, steps: typeof phase1Steps) => ({
    name: `${input.name}:${phase}`,
    transcript: input.transcript,
    commands,
    steps,
    projectionThreadIds: materialized.projectionThreadIds,
    runtimePolicyOverride: { cwd: input.workspace },
  });

  // T3 Code: the first turn, and the Project the thread is filed under.
  const inT3 = yield* Effect.scoped(
    runOrchestratorV2ProviderReplayScenario(scenario("in-t3-code", phase1Commands, phase1Steps), input.harness, {
      databaseLayer: databaseLayer(t3Database),
    }),
  );
  const t3Thread = projectionFor(inT3, input.transcript.scenario);
  yield* createProject({
    projectId: t3Thread.thread.projectId,
    title: "Continued",
    workspaceRoot: input.workspace,
    at: 1_000,
  }).pipe(Effect.provide(t3StoresLayer(t3Database)), Effect.scoped);

  // Cupola: the import, then the second turn on Cupola's store with the same recorded provider.
  const summary = yield* T3Import.T3Import.use((importer) => importer.run({ t3Home: home, scratchDir: dir })).pipe(
    Effect.provide(cupolaLayer(cupolaDatabase)),
    Effect.scoped,
  );
  assert.equal(
    summary.chatsImported,
    1,
    `${input.name}: ${summary.skipped.map((entry) => `${entry.reason} ${entry.detail ?? ""}`).join("; ")}`,
  );
  const second = (phase: string, database: string) =>
    Effect.scoped(
      runOrchestratorV2ProviderReplayScenario(scenario(phase, phase2Commands, phase2Steps), input.harness, {
        databaseLayer: databaseLayer(database),
        recoverOnStartup: true,
      }),
    );
  return { dir, home, t3Database, cupolaDatabase, t3Thread, second };
});

const continueInCupola = Effect.fn("test.continueInCupola")(function* <T extends ProviderReplayTranscript, E>(
  input: TwoTurns<T, E>,
) {
  const { t3Thread, cupolaDatabase, second } = yield* importAfterFirstTurn(input, "continue");
  return { t3Thread, inCupola: yield* second("in-cupola", cupolaDatabase) };
});

/**
 * The person keeps using T3 Code after the import: the second turn runs there, on the session the
 * first started, and the next import brings it. A third import finds nothing left.
 */
const continueInT3Code = Effect.fn("test.continueInT3Code")(function* <T extends ProviderReplayTranscript, E>(
  input: TwoTurns<T, E>,
) {
  const { dir, home, t3Database, cupolaDatabase, t3Thread, second } = yield* importAfterFirstTurn(input, "sync");
  const importInput = { t3Home: home, scratchDir: dir };
  const inCupola = <A, R>(effect: Effect.Effect<A, T3Import.T3ImportError | ProjectionStore.ProjectionStoreV2Error, R>) =>
    effect.pipe(Effect.provide(cupolaLayer(cupolaDatabase)), Effect.scoped);
  const idle = yield* inCupola(T3Import.T3Import.use((importer) => importer.preview(importInput)));
  yield* second("in-t3-code-again", t3Database);
  // What T3 Code's database holds once that turn is over (its session stopped), not the live replay's view.
  const t3After = yield* ProjectionStore.ProjectionStoreV2.use((projections) =>
    projections.getThreadProjection(t3Thread.thread.id),
  ).pipe(Effect.provide(t3StoresLayer(t3Database)), Effect.scoped);
  const outcome = yield* inCupola(
    Effect.gen(function* () {
      const importer = yield* T3Import.T3Import;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const offered = yield* importer.preview(importInput);
      const progress: Array<T3Import.T3ImportProgress> = [];
      const run = yield* importer.run(importInput, (step) => Effect.sync(() => void progress.push(step)));
      const cupolaAfter = yield* projections.getThreadProjection(t3Thread.thread.id);
      const offeredAfter = yield* importer.preview(importInput);
      const again = yield* importer.run(importInput);
      const cupolaAgain = yield* projections.getThreadProjection(t3Thread.thread.id);
      return { offered, progress, run, cupolaAfter, offeredAfter, again, cupolaAgain };
    }),
  );
  return { idle, t3Before: t3Thread, t3After, ...outcome };
});

/** T3 Code's later turn is in Cupola once, the chat is what T3 Code has, and a third import is idle. */
const assertBroughtUpToDate = (
  result: Effect.Success<ReturnType<typeof continueInT3Code>>,
  prompts: readonly [string, string],
  finals: readonly [string, string],
) => {
  assert.equal(result.idle.updatedChats, 0, "nothing new right after the first import");
  assert.lengthOf(result.t3Before.runs, 1);
  assert.lengthOf(result.t3After.runs, 2);
  // The offer counts the chat as one with new messages, not as a new chat.
  assert.equal(result.offered.newChats, 0);
  assert.equal(result.offered.alreadyImported, 1);
  assert.equal(result.offered.updatedChats, 1);
  assert.equal(result.run.chatsImported, 0);
  assert.equal(result.run.chatsUpdated, 1);
  assert.equal(result.run.threadsUpdated, 1);
  assert.isAbove(result.run.eventsWritten, 0);
  assert.deepEqual(result.progress, [
    { done: 0, total: 1 },
    { done: 1, total: 1 },
  ]);
  // Cupola's copy is T3 Code's thread: both runs, each message and turn item once.
  const cupola = encodeProjection(result.cupolaAfter);
  assert.deepEqual(comparable(cupola), comparable(encodeProjection(result.t3After)));
  assert.deepEqual(
    result.cupolaAfter.runs.map((run) => run.status),
    ["completed", "completed"],
  );
  const userMessages = result.cupolaAfter.turnItems.filter((item) => item.type === "user_message");
  assert.lengthOf(userMessages, 2, "each prompt once");
  assert.lengthOf(new Set(result.cupolaAfter.turnItems.map((item) => item.id)), result.cupolaAfter.turnItems.length);
  assert.lengthOf(result.cupolaAfter.turnItems, result.t3After.turnItems.length);
  assert.lengthOf(result.cupolaAfter.messages, result.t3After.messages.length);
  assertUserMessagesInclude(result.cupolaAfter, [...prompts]);
  assertAssistantTextIncludes(result.cupolaAfter, finals[0]);
  assertAssistantTextIncludes(result.cupolaAfter, finals[1]);
  assert.deepEqual(
    result.cupolaAfter.providerThreads.map((thread) => thread.nativeThreadRef),
    result.t3After.providerThreads.map((thread) => thread.nativeThreadRef),
    "the session to resume is the one T3 Code used for both turns",
  );
  // Nothing left: the next offer and the next run bring nothing and change nothing.
  assert.equal(result.offeredAfter.updatedChats, 0);
  assert.equal(result.again.chatsUpdated, 0);
  assert.equal(result.again.threadsUpdated, 0);
  assert.equal(result.again.eventsWritten, 0);
  assert.deepEqual(encodeProjection(result.cupolaAgain), cupola);
};

/** One provider thread across both turns: the one T3 Code started, continued. */
const assertContinued = (
  result: { readonly t3Thread: ThreadProjection; readonly inCupola: Parameters<typeof projectionFor>[0] },
  transcript: { readonly scenario: string; readonly provider: string },
  prompts: readonly [string, string],
  finals: readonly [string, string],
) => {
  // Not assertBaseProjection: its sequence check reads the whole store, and Cupola's also holds
  // the imported Project's event, which T3's replay harness never writes.
  const projection = projectionFor(result.inCupola, transcript.scenario);
  assert.equal(projection.thread.providerInstanceId, transcript.provider);
  assert.deepEqual(
    projection.runs.map((run) => run.status),
    ["completed", "completed"],
  );
  assert.isAtLeast(projection.providerTurns.length, 2);
  assert.equal(projection.thread.id, result.t3Thread.thread.id);
  assertUserMessagesInclude(projection, [...prompts]);
  assertAssistantTextIncludes(projection, finals[0]);
  assertAssistantTextIncludes(projection, finals[1]);
  assert.lengthOf(projection.providerThreads, 1);
  assert.deepEqual(
    projection.providerThreads[0]?.nativeThreadRef,
    result.t3Thread.providerThreads[0]?.nativeThreadRef,
    "the second turn ran on the provider session T3 Code started",
  );
};

const replayRuntime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    provideDeterministicTestRuntime,
    Effect.provide(Layer.mergeAll(IdAllocator.layer, NodeServices.layer, NodeCrypto.layer)),
  );

/** Codex's recorded two-turn session (T3's provider_thread_resume fixture), one app server for both turns. */
const codexTwoTurns = Effect.gen(function* () {
  const workspace = yield* checkpointWorkspace("provider_thread_resume");
  const raw = yield* readProviderReplayTranscript(
    new URL(
      "../../../upstream/apps/server/src/orchestration-v2/testkit/fixtures/provider_thread_resume/codex_transcript.ndjson",
      import.meta.url,
    ),
  );
  const transcript = yield* Schema.decodeUnknownEffect(CodexReplay.CodexAppServerReplayTranscript)(
    materializeReplayTranscriptWorkspace(raw, workspace),
  );
  const driver = yield* CodexReplay.makeReplayDriver(transcript);
  const prompts = [PROVIDER_THREAD_RESUME_FIRST_PROMPT, PROVIDER_THREAD_RESUME_SECOND_PROMPT] as const;
  return {
    transcript,
    prompts,
    finals: [
      "provider thread resume fixture first turn complete",
      "provider thread resume fixture second turn complete",
    ] as const,
    turns: {
      name: "codex",
      transcript,
      harness: {
        ...CodexAdapterV2Testkit.CodexOrchestratorReplayHarness,
        // One recorded Codex app server across both runtimes, as T3's restart test shares it.
        makeProviderAdapterRegistryLayer: () => CodexAdapterV2Testkit.layer({ transcript, driver }),
      },
      driver: ProviderDriverKind.make("codex"),
      modelSelection: CODEX_MODEL_SELECTION,
      prompts,
      workspace,
    },
  };
});

/** Claude's recorded two-turn session (T3's multi_turn_restart fixture): the second turn opens with `resume`. */
const claudeTwoTurns = Effect.gen(function* () {
  const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript(
    yield* readProviderReplayTranscript(
      new URL(
        "../../../upstream/apps/server/src/orchestration-v2/testkit/fixtures/multi_turn_restart/claude_transcript.ndjson",
        import.meta.url,
      ),
    ),
  );
  const prompts = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.String, Schema.String]))(
    transcript.metadata?.prompts,
  );
  const workspace = yield* checkpointWorkspace(transcript.scenario);
  // One recorded Claude Agent SDK across both runtimes.
  const { harness, assertComplete } = makeClaudeRestartReplayHarness(transcript);
  return {
    transcript,
    prompts,
    finals: ["first fixture turn complete", "second fixture turn complete"] as const,
    assertComplete,
    turns: {
      name: "claude",
      transcript,
      harness,
      driver: ProviderDriverKind.make("claudeAgent"),
      modelSelection: CLAUDE_MODEL_SELECTION,
      prompts,
      workspace,
    },
  };
});

describe("An imported chat continues in Cupola", () => {
  it.effect(
    "Codex: the next message resumes the Codex thread T3 Code started",
    () =>
      replayRuntime(
        Effect.gen(function* () {
          const codex = yield* codexTwoTurns;
          const result = yield* continueInCupola(codex.turns);
          assertContinued(result, codex.transcript, codex.prompts, codex.finals);
        }),
      ).pipe(Effect.scoped),
    { timeout: 240_000 },
  );

  it.effect(
    "Claude: the next message resumes the Claude session T3 Code started",
    () =>
      replayRuntime(
        Effect.gen(function* () {
          const claude = yield* claudeTwoTurns;
          const result = yield* continueInCupola(claude.turns);
          yield* claude.assertComplete;
          assertContinued(result, claude.transcript, claude.prompts, claude.finals);
        }),
      ).pipe(Effect.scoped),
    { timeout: 240_000 },
  );
});

describe("Importing again brings the turns T3 Code added to a chat it brought before", () => {
  it.effect(
    "Codex: the later turn comes once, and a third import brings nothing",
    () =>
      replayRuntime(
        Effect.gen(function* () {
          const codex = yield* codexTwoTurns;
          assertBroughtUpToDate(yield* continueInT3Code(codex.turns), codex.prompts, codex.finals);
        }),
      ).pipe(Effect.scoped),
    { timeout: 240_000 },
  );

  it.effect(
    "Claude: the later turn comes once, and a third import brings nothing",
    () =>
      replayRuntime(
        Effect.gen(function* () {
          const claude = yield* claudeTwoTurns;
          const result = yield* continueInT3Code(claude.turns);
          yield* claude.assertComplete;
          assertBroughtUpToDate(result, claude.prompts, claude.finals);
        }),
      ).pipe(Effect.scoped),
    { timeout: 240_000 },
  );

  it("decides by run ids: only T3 Code went on, only Cupola went on, or both", { timeout: 10_000 }, () => {
    const runs = (...ids: ReadonlyArray<string>) => new Set(ids);
    const cases: ReadonlyArray<
      readonly [string, boolean, ReadonlySet<string>, ReadonlySet<string>, T3Import.SyncDecision, number]
    > = [
      ["T3 Code wrote nothing since", false, runs("a", "b"), runs("a"), "current", 0],
      ["T3 Code added a run", true, runs("a", "b"), runs("a"), "update", 1],
      ["T3 Code changed the thread's record only", true, runs("a"), runs("a"), "update", 0],
      ["only Cupola went on", true, runs("a"), runs("a", "here"), "current", 0],
      ["both went on", true, runs("a", "b"), runs("a", "here"), "diverged", 1],
      ["an empty chat got its first run in T3 Code", true, runs("a"), runs(), "update", 1],
    ];
    for (const [name, changed, sourceRuns, localRuns, decision, newRuns] of cases) {
      assert.deepEqual(T3Import.syncDecision({ changed, sourceRuns, localRuns }), { decision, newRuns }, name);
    }
  });
});

describe("Thread events that do not carry a thread record", () => {
  // T3 Code v0.1.10 writes `thread.visit-recorded` ({ lastVisitedAt, opens }) each time a chat is
  // opened. The import took every `thread.*` event for a whole thread record and threw on it, so a
  // home with one opened chat imported nothing.
  it("thread.visit-recorded is imported as written", { timeout: 10_000 }, () => {
    const visit = {
      id: EventId.make("event:visit"),
      threadId: "thread:visited" as ThreadId,
      occurredAt: DateTime.makeUnsafe("2026-11-16T12:00:00.000Z"),
      type: "thread.visit-recorded",
      payload: { lastVisitedAt: DateTime.makeUnsafe("2026-11-16T12:00:00.000Z"), opens: undefined },
    } as unknown as OrchestrationV2DomainEvent;
    const remapped = T3Import.remapEvent(visit, { projectId: ProjectId.make("project:cupola"), threads: new Map() });
    assert.strictEqual(remapped, visit);
  });
});
