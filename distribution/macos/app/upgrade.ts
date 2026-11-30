/**
 * The Mac app's upgrade step: moves an installed Rust Cupola's store into the TypeScript host before
 * the host starts (clients/t3/cupola/migrate/runner.md). The app's launcher runs it before every
 * `start --foreground`; it returns at once when there is no old store, and a finished upgrade is a
 * no-op. The old database is only read.
 *
 *   node upgrade.mjs DATA_DIR
 *
 * DATA_DIR is the host's `WONDER_DATA_DIR`; the old store is `DATA_DIR/wonder.sqlite3` and the new
 * database is `DATA_DIR/t3/userdata/statev2.sqlite` (or `CUPOLA_T3_HOME/userdata/statev2.sqlite`), where
 * the CLI points T3 (`cupola/cli/src/supervisor.ts` `t3BaseDir`). Prints one line,
 * `CUPOLA_UPGRADE_REPORT {json}`, and exits 1 with the error's own words when the upgrade fails.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { applyCupolaEnvironment } from "../../../clients/t3/cupola/server/src/environment.ts";
import { OLD_STORE_FILE, runUpgrade } from "../../../clients/t3/cupola/migrate/src/runner.ts";

const REPORT_PREFIX = "CUPOLA_UPGRADE_REPORT ";

const dataDir = process.argv[2];
if (dataDir === undefined || dataDir === "") {
  process.stderr.write("usage: upgrade.mjs DATA_DIR\n");
  process.exit(2);
}

if (!NodeFS.existsSync(NodePath.join(dataDir, OLD_STORE_FILE))) {
  process.stdout.write(`${REPORT_PREFIX}${JSON.stringify({ state: "none" })}\n`);
} else {
  applyCupolaEnvironment(process.env);
  const SqlitePersistence = await import("../../../clients/t3/upstream/apps/server/src/persistence/Sqlite.ts");
  const chosen = process.env["CUPOLA_T3_HOME"]?.trim();
  const t3Home = chosen !== undefined && chosen !== "" ? NodePath.resolve(chosen) : NodePath.join(dataDir, "t3");
  const userdata = NodePath.join(t3Home, "userdata");
  NodeFS.mkdirSync(userdata, { recursive: true, mode: 0o700 });
  const layer = SqlitePersistence.layerFromPath(NodePath.join(userdata, "statev2.sqlite")).pipe(Layer.provide(NodeServices.layer));
  const exit = await Effect.runPromiseExit(
    runUpgrade({
      oldDataDir: dataDir,
      dataDir,
      progress: (half, done, total) =>
        Effect.sync(() => process.stderr.write(`Moving ${half === "tables" ? "devices and settings" : "chats"}: ${done} of ${total}\n`)),
    }).pipe(Effect.provide(layer)),
  );
  if (exit._tag === "Failure") {
    const error = Cause.squash(exit.cause);
    process.stderr.write(`Cupola could not move the previous host's data: ${error instanceof Error ? error.message : Cause.pretty(exit.cause)}\n`);
    process.exit(1);
  }
  process.stdout.write(`${REPORT_PREFIX}${JSON.stringify(exit.value)}\n`);
}
