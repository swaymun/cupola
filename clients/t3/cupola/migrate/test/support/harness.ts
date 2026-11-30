/**
 * A throwaway T3 database with the migration on it, and readers for what a run wrote.
 */
import type { OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as EventSink from "t3/src/orchestration-v2/EventSink.ts";
import * as EventStore from "t3/src/orchestration-v2/EventStore.ts";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import * as ProjectionReplay from "t3/src/orchestration-v2/testkit/ProjectionReplay.ts";
import * as ProviderSessionRuntime from "t3/src/persistence/ProviderSessionRuntime.ts";
import * as Sqlite from "t3/src/persistence/Sqlite.ts";

import * as Migration from "../../src/Migration.ts";
import * as ProviderHistory from "../../src/ProviderHistory.ts";
import type { ExpectedItem, OldStoreFixture } from "./oldStoreFixture.ts";

const here = import.meta.dirname;
export const runtimeScript = `${here}/../fixtures/runtime.mjs`;

/** The test runtimes for a fixture: `node runtime.mjs` per provider, as the host would start a bridge. */
export const launchesFor = (
  fixture: OldStoreFixture,
  calls?: string,
): ProviderHistory.RuntimeLaunches => {
  const launch = (family: "codex" | "claude") => ({
    command: process.execPath,
    args: [
      runtimeScript,
      "--family",
      family,
      "--data",
      fixture.runtimeData[family],
      ...(calls === undefined ? [] : ["--calls", calls]),
    ],
    providerStore: `${family}:fixture`,
  });
  return { codex: launch("codex"), claude: launch("claude") };
};

/** T3's stores, event sink and projection replay on one database file. */
export const layerStores = (databasePath: string) => {
  const database = Sqlite.layerFromPath(databasePath).pipe(Layer.provide(NodeServices.layer));
  const stores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database)),
    ProjectStore.layer.pipe(Layer.provideMerge(database)),
    ProviderSessionRuntime.layer.pipe(Layer.provideMerge(database)),
  );
  const sink = EventSink.layer.pipe(Layer.provide(stores));
  const replay = ProjectionReplay.layer.pipe(Layer.provide(stores));
  return Layer.mergeAll(stores, sink, replay);
};

/** T3's stores on one database file, the provider runtimes and the migration. */
export const layerT3 = (databasePath: string, launches: ProviderHistory.RuntimeLaunches) => {
  const stores = layerStores(databasePath);
  const migration = Migration.layer.pipe(
    Layer.provide(Layer.mergeAll(stores, ProviderHistory.layer(launches))),
  );
  return Layer.mergeAll(stores, migration);
};

/** The readable content of a migrated turn item: the counterpart of the fixture's `sourceText`. */
export function migratedText(item: OrchestrationV2TurnItem): string {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "command_execution":
      return `${item.input}\u0000${item.output ?? ""}`;
    case "file_change":
      return `${item.fileName}\u0000${item.diffStr ?? ""}`;
    case "dynamic_tool":
      return item.viewedImagePath ?? JSON.stringify(item.input);
    case "subagent":
      return item.prompt;
    case "approval_request":
      return decodeURIComponent(item.requestId.split(":").at(-1) ?? "");
    case "error":
      return item.failure.message;
    default:
      return "";
  }
}

export interface MigratedItem {
  readonly id: string;
  readonly type: string;
  readonly text: string;
  readonly attachments: number;
  readonly ordinal: number;
}

/** A thread's items as T3 serves them, in position order. */
export const readMigratedItems = Effect.fn("test.readMigratedItems")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projection = yield* projections.getThreadProjection(threadId);
  const items = projection.turnItems.toSorted((a, b) => a.ordinal - b.ordinal);
  return {
    projection,
    items: items.map(
      (item): MigratedItem => ({
        id: item.id,
        type: item.type,
        text: migratedText(item),
        attachments: item.type === "user_message" ? item.attachments.length : 0,
        ordinal: item.ordinal,
      }),
    ),
  };
});

/** One line per item that differs; empty when the chat came over whole and in order. */
export function compareItems(
  conversationId: string,
  expected: ReadonlyArray<ExpectedItem>,
  migrated: ReadonlyArray<MigratedItem>,
): Array<string> {
  const differences: Array<string> = [];
  const length = Math.max(expected.length, migrated.length);
  for (let index = 0; index < length; index += 1) {
    const source = expected[index];
    const target = migrated[index];
    if (source === undefined || target === undefined) {
      differences.push(`#${index}: ${source === undefined ? "extra" : "missing"} item`);
      continue;
    }
    const id = `migration:cupola:turn-item:${[conversationId, source.turnId, source.itemId].map(encodeURIComponent).join(":")}`;
    if (target.id !== id) differences.push(`#${index}: id ${target.id} is not ${id}`);
    if (target.type !== source.type) differences.push(`#${index}: type ${target.type} is not ${source.type}`);
    if (target.text !== source.text) {
      differences.push(`#${index}: text differs (${target.text.length} vs ${source.text.length} chars)`);
    }
    if (target.attachments !== source.attachments) {
      differences.push(`#${index}: ${target.attachments} attachments, not ${source.attachments}`);
    }
  }
  return differences;
}
