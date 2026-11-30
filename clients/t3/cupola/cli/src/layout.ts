// @effect-diagnostics nodeBuiltinImport:off -- file paths of this install, read once at load.
/**
 * Where this CLI and Cupola's server are on disk, from source or from a release.
 *
 * From source (`node src/main.ts`, tests): the CLI is `src/main.ts` and the server is
 * `clients/t3/cupola/server/src/main.ts`.
 *
 * In a release (scripts/release-t3-linux.sh, PACKAGING.md), `vp pack` writes one folder of chunks,
 * `lib/`, with `cli.mjs` and `server.mjs` beside each other; the build defines `__CUPOLA_PACKAGED__`
 * and `__CUPOLA_RELEASE_VERSION__` (rpc-core's state.ts reads it). Every chunk is in that folder, so
 * `import.meta.dirname` is it.
 *
 * The Mac app's bundle (distribution/macos/app/bundle.mjs) uses the same flat layout and defines
 * both; it also carries the upgrade step, `upgrade.mjs`.
 */
import * as NodePath from "node:path";

import { State } from "@cupola/module-rpc-core";

declare const __CUPOLA_PACKAGED__: boolean | undefined;

/** True in a release's `lib/` folder. */
export const PACKAGED = typeof __CUPOLA_PACKAGED__ !== "undefined" && __CUPOLA_PACKAGED__;

/** This CLI's entry file: what a service runs with this Node. */
export const CLI_MAIN = NodePath.resolve(import.meta.dirname, PACKAGED ? "cli.mjs" : "main.ts");

/** Cupola's server entry, which the supervisor starts with this Node. */
export const SERVER_MAIN = PACKAGED
  ? NodePath.resolve(import.meta.dirname, "server.mjs")
  : NodePath.resolve(import.meta.dirname, "../../server/src/main.ts");

/** The Mac app's upgrade step (distribution/macos/app/upgrade.ts); only a packaged build has it. */
export const UPGRADE_MAIN = PACKAGED ? NodePath.resolve(import.meta.dirname, "upgrade.mjs") : undefined;

/** The release's version (`cupola version`); the one definition is rpc-core's (state.ts `RELEASE_VERSION`). */
export const RELEASE_VERSION: string = State.RELEASE_VERSION;
