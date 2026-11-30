// @effect-diagnostics nodeBuiltinImport:off -- a test process: arguments, stdout and its own kill.
/**
 * Runs the whole upgrade (the tables, then the chats) in a process of its own, on T3's own database
 * setup (`SqlitePersistence`: T3's pragmas and migrations, then Cupola's) and T3's own event sink, as
 * the server will on its first start. For the tests:
 *
 *   node test/runnerChild.ts OLD_DATA_DIR DATA_DIR [--kill-after-tables N] [--kill-after-chats N] [--launches JSON]
 *
 * The database is `<DATA_DIR>/t3/userdata/statev2.sqlite`, where `bin/ts-host` points T3
 * (`--base-dir $WONDER_DATA_DIR/t3`), and attachments go to `<DATA_DIR>/t3/userdata/attachments`.
 * Prints `CUPOLA_UPGRADE_PROGRESS half done total` as it moves and the report as one line,
 * `CUPOLA_UPGRADE_REPORT {json}`. With `--kill-after-tables N` the process SIGKILLs itself once N
 * tables are copied, inside the open write transaction; with `--kill-after-chats N`, once N chats
 * have moved: a crash, not a clean failure. `--launches` is the provider runtimes
 * (`ProviderHistory.RuntimeLaunches`); without it every chat moves from the old database alone.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { applyCupolaEnvironment } from "../../server/src/environment.ts";
import type { RuntimeLaunches } from "../src/ProviderHistory.ts";
import { runUpgrade } from "../src/runner.ts";
import { layerHistoryT3 } from "../src/Upgrade.ts";
import { PROGRESS_PREFIX, REPORT_PREFIX } from "./runnerReport.ts";

const [oldDataDir, dataDir, ...flags] = process.argv.slice(2);
if (oldDataDir === undefined || dataDir === undefined || flags.length % 2 !== 0) {
  process.stderr.write(
    "usage: runnerChild.ts OLD_DATA_DIR DATA_DIR [--kill-after-tables N] [--kill-after-chats N] [--launches JSON]\n",
  );
  process.exit(2);
}
const flag = (name: string): string | undefined => {
  const index = flags.indexOf(name);
  return index === -1 ? undefined : flags[index + 1];
};
const numberOf = (value: string | undefined) => (value === undefined ? undefined : Number(value));
const killAfter = { tables: numberOf(flag("--kill-after-tables")), history: numberOf(flag("--kill-after-chats")) };
const launches = JSON.parse(flag("--launches") ?? "{}") as RuntimeLaunches;

applyCupolaEnvironment(process.env);
const SqlitePersistence = await import("t3/src/persistence/Sqlite.ts");
const EventSink = await import("t3/src/orchestration-v2/EventSink.ts");
const EventStore = await import("t3/src/orchestration-v2/EventStore.ts");
const ProjectionStore = await import("t3/src/orchestration-v2/ProjectionStore.ts");
const ProjectStore = await import("t3/src/orchestration-v2/ProjectStore.ts");
const ProviderSessionRuntime = await import("t3/src/persistence/ProviderSessionRuntime.ts");

const stateDir = NodePath.join(dataDir, "t3", "userdata");
const database = SqlitePersistence.layerFromPath(NodePath.join(stateDir, "statev2.sqlite")).pipe(
  Layer.provide(NodeServices.layer),
);
const stores = Layer.mergeAll(
  database,
  EventStore.layer.pipe(Layer.provideMerge(database)),
  ProjectionStore.layer.pipe(Layer.provideMerge(database)),
  ProjectStore.layer.pipe(Layer.provideMerge(database)),
  ProviderSessionRuntime.layer.pipe(Layer.provideMerge(database)),
);
const sink = EventSink.layer.pipe(Layer.provide(stores));
const history = layerHistoryT3({ launches, attachmentsDir: NodePath.join(stateDir, "attachments") }).pipe(
  Layer.provide(Layer.mergeAll(stores, sink)),
);

const report = await Effect.runPromise(
  runUpgrade({
    oldDataDir,
    dataDir,
    progress: (half, done, total) =>
      Effect.sync(() => {
        // Synchronous, so the line is in the pipe before a kill.
        NodeFS.writeSync(1, `${PROGRESS_PREFIX}${half} ${done} ${total}\n`);
        const limit = killAfter[half];
        if (limit !== undefined && done >= limit) process.kill(process.pid, "SIGKILL");
      }),
  }).pipe(Effect.provide(Layer.mergeAll(database, history)), Effect.scoped),
);
process.stdout.write(`${REPORT_PREFIX}${JSON.stringify(report)}\n`);
