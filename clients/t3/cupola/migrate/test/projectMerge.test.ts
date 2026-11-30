/**
 * One Project per folder (`src/ProjectMerge.ts`), on a Cupola store with three Projects on one
 * folder, as the upgrade from the old host left them. Their chats are written from a T3 Code home
 * upstream T3 made itself (`support/t3importFixture.ts`).
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, EventId, OrchestrationV2ThreadProjection, ProjectId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "t3/src/orchestration-v2/EventSink.ts";
import * as EventStore from "t3/src/orchestration-v2/EventStore.ts";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";

import { mergeDuplicateProjects } from "../src/ProjectMerge.ts";
import * as T3Import from "../src/t3import.ts";

import { buildT3Home, cupolaLayer, T3_HOME_VARIANTS, t3StoresLayer } from "./support/t3importFixture.ts";

const encodeJson = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadProjection));
/** A projection as the wire carries it (JSON), so two records compare field by field. */
const encodeProjection = (projection: OrchestrationV2ThreadProjection) =>
  encodeJson(projection) as unknown as typeof OrchestrationV2ThreadProjection.Encoded;

/** A Cupola Project created as the upgrade's migration creates one: no check for the folder's owner. */
const seedProject = Effect.fn("test.seedProject")(function* (input: {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly at: string;
  readonly archived?: boolean;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const projectId = ProjectId.make(input.projectId);
  const commit = (kind: "create" | "arrange", event: object) => {
    const commandId = CommandId.make(`test:project:${kind}:${input.projectId}`);
    return eventSink.commitProjectCommand({
      commandId,
      projectId,
      commandType: kind === "create" ? "project.create" : "project.meta.update",
      acceptedAt: DateTime.makeUnsafe(input.at),
      event: {
        eventId: EventId.make(`test:project-${kind}:${input.projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: input.at,
        commandId,
        causationEventId: null,
        correlationId: commandId,
        metadata: {},
        ...event,
      } as Parameters<typeof eventSink.commitProjectCommand>[0]["event"],
    });
  };
  yield* commit("create", {
    type: "project.created",
    payload: {
      projectId,
      title: input.projectId,
      workspaceRoot: input.workspaceRoot,
      defaultModelSelection: null,
      faviconPath: null,
      projectIcon: null,
      scripts: [],
      createdAt: input.at,
      updatedAt: input.at,
    },
  });
  if (input.archived === true) {
    yield* commit("arrange", {
      type: "project.meta-updated",
      payload: { projectId, archivedAt: input.at, updatedAt: input.at },
    });
  }
});

describe("One Project per folder", () => {
  it.effect(
    "moves the chats of a folder's other Projects into one, deletes the emptied ones, and is idle afterwards",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-project-merge-"))),
          (path) => Effect.sync(() => NodeFs.rmSync(path, { recursive: true, force: true })),
        );
        const variants = T3_HOME_VARIANTS.filter((variant) => variant.fixture === "multi_turn");
        const home = yield* buildT3Home(dir, { variants });
        const [first, alsoKept, second] = home.threads;
        assert.isDefined(first);
        assert.isDefined(alsoKept);
        assert.isDefined(second);
        assert.lengthOf(home.threads, 3);
        // The chats' events as T3 wrote them, to file under Cupola's Projects.
        const eventsOf = (threadId: typeof first.threadId) =>
          EventStore.EventStoreV2.use((store) => Stream.runCollect(store.read({ threadId }))).pipe(
            Effect.map((stored) => stored.map((entry) => entry.event)),
            Effect.provide(t3StoresLayer(home.databasePath)),
            Effect.scoped,
          );
        const firstEvents = yield* eventsOf(first.threadId);
        const alsoKeptEvents = yield* eventsOf(alsoKept.threadId);
        const secondEvents = yield* eventsOf(second.threadId);

        const FOLDER = "/tmp/cupola-project-merge/app";
        const kept = ProjectId.make("project-with-more-chats");
        const other = ProjectId.make("second-project-on-the-folder");
        const archivedTwin = ProjectId.make("archived-project-on-the-folder");
        const elsewhere = ProjectId.make("project-on-another-folder");

        const outcome = yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const projects = yield* ProjectStore.ProjectStoreV2;
          // The kept Project is the newer one: it is chosen for its chats, not its age.
          yield* seedProject({ projectId: other, workspaceRoot: FOLDER, at: "2026-01-01T00:00:00.000Z" });
          yield* seedProject({ projectId: kept, workspaceRoot: FOLDER, at: "2026-02-01T00:00:00.000Z" });
          yield* seedProject({
            projectId: archivedTwin,
            workspaceRoot: FOLDER,
            at: "2025-12-01T00:00:00.000Z",
            archived: true,
          });
          yield* seedProject({ projectId: elsewhere, workspaceRoot: `${FOLDER}-two`, at: "2026-01-02T00:00:00.000Z" });
          // Two Projects the old host had with no folder: the upgrade files both under "/".
          yield* seedProject({ projectId: "no-folder-one", workspaceRoot: "/", at: "2026-01-03T00:00:00.000Z" });
          yield* seedProject({ projectId: "no-folder-two", workspaceRoot: "/", at: "2026-01-04T00:00:00.000Z" });
          const file = (events: typeof firstEvents, projectId: ProjectId) =>
            eventSink.write({
              events: events.map((event) => T3Import.remapEvent(event, { projectId, threads: new Map() })),
            });
          // Two chats in the kept Project, one in the other, none in the archived one.
          yield* file(firstEvents, kept);
          yield* file(alsoKeptEvents, kept);
          yield* file(secondEvents, other);
          // The import's record of a T3 Code Project that joined the Project about to go.
          yield* T3Import.T3Import.use((importer) => importer.preview({ t3Home: NodePath.join(dir, "nowhere") }));
          yield* sql`
            INSERT INTO cupola_t3import_projects (source_project_id, project_id, joined, imported_at)
            VALUES ('t3-code-project', ${other}, 1, '2026-11-19T00:00:00Z')
          `;

          const before = encodeProjection(yield* projections.getThreadProjection(second.threadId));
          const untouchedBefore = encodeProjection(yield* projections.getThreadProjection(first.threadId));
          const merged = yield* mergeDuplicateProjects;
          const after = encodeProjection(yield* projections.getThreadProjection(second.threadId));
          const untouchedAfter = encodeProjection(yield* projections.getThreadProjection(first.threadId));
          const listed = yield* projects.list({ includeDeleted: true });
          const shell = yield* projections.getShellSnapshot();
          const record = yield* sql<{ readonly project_id: string }>`
            SELECT project_id FROM cupola_t3import_projects WHERE source_project_id = 't3-code-project'
          `;
          const again = yield* mergeDuplicateProjects;
          return { before, after, untouchedBefore, untouchedAfter, merged, listed, shell, record, again };
        }).pipe(Effect.provide(cupolaLayer(NodePath.join(dir, "cupola.sqlite"))), Effect.scoped);

        assert.deepEqual(outcome.merged, { foldersMerged: 1, projectsRemoved: 2, threadsMoved: 1 });
        // The moved chat is the same chat, in the kept Project.
        assert.equal(outcome.before.thread.projectId, other);
        assert.equal(outcome.after.thread.projectId, kept);
        const withoutProject = (projection: typeof outcome.after) => ({
          ...projection,
          thread: { ...projection.thread, projectId: null },
        });
        assert.deepEqual(withoutProject(outcome.after), withoutProject(outcome.before));
        assert.deepEqual(outcome.untouchedAfter, outcome.untouchedBefore);
        // One Project on the folder; the others are deleted as T3 deletes a Project, not erased.
        const live = (folder: string) =>
          outcome.listed
            .filter((project) => project.workspaceRoot === folder && project.deletedAt === null)
            .map((project) => project.projectId);
        assert.deepEqual(live(FOLDER), [kept]);
        assert.deepEqual(live(`${FOLDER}-two`), [elsewhere]);
        assert.lengthOf(live("/"), 2, "Projects with no folder are not one folder's");
        assert.lengthOf(outcome.listed, 6);
        // The chat list files both chats under the kept Project.
        const filedUnder = new Map(outcome.shell.threads.map((thread) => [thread.id, thread.projectId]));
        assert.equal(filedUnder.get(first.threadId), kept);
        assert.equal(filedUnder.get(second.threadId), kept);
        assert.deepEqual(outcome.record, [{ project_id: kept }]);
        assert.deepEqual(outcome.again, { foldersMerged: 0, projectsRemoved: 0, threadsMoved: 0 });
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    { timeout: 240_000 },
  );
});
