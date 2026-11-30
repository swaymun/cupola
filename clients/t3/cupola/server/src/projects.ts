/**
 * One Project per folder (cupola/migrate/src/ProjectMerge.ts). The old host let a person keep
 * several Projects on one folder and the upgrade moved each; T3 has one, so the folder showed as
 * two Projects, each with part of its chats.
 *
 * Checked on every start (`layer`, one query when there is nothing to merge) and once the upgrade
 * has moved the previous host's chats (upgrade.ts). A failure is logged and the host keeps
 * serving: the next start tries again.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "t3/src/orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "t3/src/persistence/Sqlite.ts";

import { mergeDuplicateProjects } from "../../migrate/src/ProjectMerge.ts";

export const mergeProjects = mergeDuplicateProjects.pipe(
  Effect.tap((merged) =>
    merged.projectsRemoved > 0
      ? Effect.logInfo("Merged the Projects that shared a folder into one Project per folder", merged)
      : Effect.void,
  ),
  Effect.catch((error) =>
    Effect.logWarning("Could not merge the Projects that share a folder", {
      reason: error.message,
      projectId: error.projectId,
    }),
  ),
  Effect.asVoid,
);

/** T3's own stores, the very Layers its server uses (memoized by reference, as t3Import.ts shares them). */
export const layerStores = Layer.mergeAll(RuntimeLayer.layerEventSink, ProjectionStore.layer, ProjectStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerConfig),
);

export const layer = Layer.effectDiscard(mergeProjects).pipe(Layer.provide(layerStores));
