// @effect-diagnostics nodeBuiltinImport:off -- an acceptance tool: reads the app's Info.plist and prints what the update did.
// @effect-diagnostics globalConsole:off -- it prints the update's own lines.
/**
 * `cupola update` on an installed Cupola.app, for a build that is signed but not notarized
 * (distribution/macos/app/accept-update.sh --unnotarized runs it after the installed `cupola update`
 * refused the app at Gatekeeper's assessment):
 *
 *   node macUpdate.ts --app PREFIX/Cupola.app
 *
 * It runs the CLI's own `update` (src/update.ts) as `cupola update --yes` runs it: the feed
 * (`CUPOLA_UPDATE_URL`), the verified download, the unpack, the version the new app says, the pause
 * and stop of the running host (`realHost`), the swap, the new app's own `cupola start`, the restart
 * check and the way back. One thing differs from the installed command: the new app is checked with
 * `verifyMacAppSignature` (Cupola's identifier, team signature and version) without Gatekeeper's
 * assessment, which only a notarized app passes. Prints the update's lines and its output as JSON.
 */
import * as NodeChild from "node:child_process";
import * as NodePath from "node:path";

import { resolvePaths } from "../../src/paths.ts";
import { keptAppPath, realHost, update, updateText, verifyMacAppSignature } from "../../src/update.ts";

const at = process.argv.indexOf("--app");
const app = at < 0 ? undefined : process.argv[at + 1];
if (app === undefined) {
  console.error("usage: node macUpdate.ts --app PREFIX/Cupola.app");
  process.exit(2);
}
const plist = NodePath.join(app, "Contents", "Info.plist");
const read = (key: string): string => NodeChild.spawnSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" }).stdout.trim();
const env = process.env;
const paths = resolvePaths(env);
const args = { check: false, yes: true, rollback: false };
try {
  const output = await update(args, {
    installation: { kind: "app", app: NodePath.resolve(app), bundleId: read("CFBundleIdentifier"), keep: keptAppPath(paths) },
    current: read("CFBundleVersion"),
    env,
    host: realHost(paths, env),
    print: (line) => console.log(line),
    json: false,
    verifyApp: verifyMacAppSignature,
  });
  for (const line of updateText(args, output)) console.log(line);
  console.log(`UPDATE ${JSON.stringify(output)}`);
  process.exit(output.installed && output.restarted ? 0 : 1);
} catch (error) {
  console.error(`cupola: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
