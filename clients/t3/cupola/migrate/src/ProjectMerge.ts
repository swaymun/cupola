/**
 * One Project per folder.
 *
 * The old host let a person keep several Projects on one folder, and the upgrade moved each as its
 * own (Migration.ts `moveProject`). T3 has one Project per folder: its own commands refuse a
 * second (`ProjectWorkspaceConflictError`), `findActiveByWorkspaceRoot` answers the oldest, and a
 * chat is listed and filtered under its Project. So one folder showed as two Projects, each with
 * part of its chats.
 *
 * `mergeDuplicateProjects` leaves one Project per folder:
 *
 * - It keeps the Project that is not archived, then the one with the most chats, then a pinned
 *   one, then the oldest.
 * - Every thread of the others moves to it: a `thread.metadata-updated` event carrying the thread's
 *   own record with the kept Project's id, as the import files a thread under a Project it joins
 *   (t3import.ts `remapEvent`). Nothing else of the thread changes, its place in the list included.
 * - The emptied Projects are deleted the way T3 deletes a Project (`project.deleted`: the row
 *   stays, marked), with T3's own planner.
 * - The import's record of which Project a T3 Code Project joined follows.
 *
 * Projects with no folder (the upgrade files them under `/`) are separate Projects and stay so.
 * While the upgrade is still moving chats nothing is merged: its chats name their Project by its
 * old id. It is safe to call on every start: with one Project per folder it is one query.
 */
import { CommandId, EventId, type OrchestrationV2DomainEvent, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "t3/src/orchestration-v2/EventSink.ts";
import { planProjectCommand } from "t3/src/orchestration-v2/ProjectCommands.ts";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";

export class ProjectMergeError extends Schema.TaggedError<ProjectMergeError>()("ProjectMergeError", {
  operation: Schema.String,
  projectId: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Merging the Projects of one folder failed (${this.operation}).`;
  }
}

export interface ProjectMergeSummary {
  /** Folders that had more than one Project. */
  readonly foldersMerged: number;
  /** Projects deleted after their threads moved. */
  readonly projectsRemoved: number;
  readonly threadsMoved: number;
}

/** The folder the upgrade gives a Project that had none; such Projects are not one folder's. */
const NO_FOLDER = "/";
const THREAD_BATCH_SIZE = 100;
const NOTHING: ProjectMergeSummary = { foldersMerged: 0, projectsRemoved: 0, threadsMoved: 0 };

export const mergeDuplicateProjects: Effect.Effect<
  ProjectMergeSummary,
  ProjectMergeError,
  SqlClient.SqlClient | EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2 | ProjectStore.ProjectStoreV2
> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const failed = (operation: string, projectId?: string) => (cause: unknown) =>
    new ProjectMergeError({ operation, ...(projectId === undefined ? {} : { projectId }), cause });
  const hasTable = (name: string) =>
    Effect.map(
      sql<{ readonly found: number }>`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ${name}`,
      (rows) => rows.length > 0,
    );

  // Kept first within each folder.
  const rows = yield* sql<{ readonly project_id: string; readonly workspace_root: string }>`
    SELECT project.project_id, project.workspace_root
    FROM projection_projects AS project
    WHERE project.deleted_at IS NULL
      AND project.workspace_root <> ${NO_FOLDER}
      AND project.workspace_root IN (
        SELECT workspace_root FROM projection_projects
        WHERE deleted_at IS NULL GROUP BY workspace_root HAVING COUNT(*) > 1
      )
    ORDER BY
      project.workspace_root,
      (project.archived_at IS NOT NULL),
      (
        SELECT COUNT(*) FROM orchestration_v2_projection_threads AS thread
        WHERE thread.project_id = project.project_id AND thread.deleted_at IS NULL
      ) DESC,
      (project.pinned_at IS NULL),
      project.created_at,
      project.project_id
  `.pipe(Effect.mapError(failed("find folders with more than one Project")));
  if (rows.length === 0) return NOTHING;
  if (yield* hasTable("cupola_migrate_chats").pipe(Effect.mapError(failed("read the upgrade's record")))) {
    const moving = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM cupola_migrate_chats WHERE state <> 'completed' LIMIT 1
    `.pipe(Effect.mapError(failed("read the upgrade's record")));
    if (moving.length > 0) return NOTHING;
  }
  const importRecord = yield* hasTable("cupola_t3import_projects").pipe(
    Effect.mapError(failed("read the import's record")),
  );

  const byFolder = new Map<string, Array<ProjectId>>();
  for (const row of rows) {
    const folder = byFolder.get(row.workspace_root) ?? [];
    folder.push(ProjectId.make(row.project_id));
    byFolder.set(row.workspace_root, folder);
  }

  let projectsRemoved = 0;
  let threadsMoved = 0;
  for (const [kept, ...others] of byFolder.values()) {
    if (kept === undefined) continue;
    for (const other of others) {
      const threads = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE project_id = ${other} AND deleted_at IS NULL
        ORDER BY created_at, thread_id
      `.pipe(Effect.mapError(failed("list a Project's threads", other)));
      for (let start = 0; start < threads.length; start += THREAD_BATCH_SIZE) {
        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const row of threads.slice(start, start + THREAD_BATCH_SIZE)) {
          const thread = yield* projections
            .findThread(ThreadId.make(row.thread_id))
            .pipe(Effect.mapError(failed("read a thread", other)));
          if (thread === null) continue;
          events.push({
            id: EventId.make(`cupola:project-merge:${other}:${thread.id}`),
            threadId: thread.id,
            // The thread's own time: its place in the list does not change.
            occurredAt: thread.updatedAt,
            type: "thread.metadata-updated",
            payload: { ...thread, projectId: kept },
          } as OrchestrationV2DomainEvent);
        }
        yield* eventSink.write({ events }).pipe(Effect.mapError(failed("move a Project's threads", other)));
        threadsMoved += events.length;
      }

      const project = Option.getOrUndefined(
        yield* projects.get(other).pipe(Effect.mapError(failed("read a Project", other))),
      );
      const commandId = CommandId.make(`cupola:project-merge:delete:${other}`);
      const now = yield* DateTime.now;
      const planned = planProjectCommand({
        command: { type: "project.delete", commandId, projectId: other },
        state: { project, workspaceOwner: undefined },
        eventId: EventId.make(`cupola:project-merge:deleted:${other}`),
        now,
      });
      if (Result.isFailure(planned)) return yield* failed("delete an emptied Project", other)(planned.failure);
      yield* eventSink
        .commitProjectCommand({
          commandId,
          projectId: other,
          commandType: "project.delete",
          acceptedAt: now,
          event: planned.success,
        })
        .pipe(Effect.mapError(failed("delete an emptied Project", other)));
      if (importRecord) {
        yield* sql`
          UPDATE cupola_t3import_projects SET project_id = ${kept}, joined = 1 WHERE project_id = ${other}
        `.pipe(Effect.mapError(failed("update the import's record", other)));
      }
      projectsRemoved += 1;
    }
  }
  return { foldersMerged: byFolder.size, projectsRemoved, threadsMoved };
}).pipe(Effect.withSpan("cupola.projects.mergeDuplicates"));
