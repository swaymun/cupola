import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { isExternalCliDependency, shouldBundleCliDependency } from "../../upstream/scripts/lib/cli-external-packages.ts";
import { asciiChunks } from "./pack/asciiChunks.ts";
import { BUNDLE_ALIASES } from "./pack/bundleChecks.ts";
import { repoFiles } from "./pack/repoFiles.ts";

/**
 * `vp pack` (run by scripts/release-t3-linux.sh through pack/build.ts): the release's JavaScript, the
 * way T3 packs its own server (upstream/apps/server/vite.config.ts `pack`), with the same rule for what
 * stays a package on disk (T3's `cli-external-packages.ts`: native addons, Playwright, Cursor's SDK).
 *
 * T3's entries keep their names because T3 finds them beside its own chunks: `bin.mjs` runs
 * `__document-text`, and `claude-history-worker.mjs` is the Claude fork worker. Ours are `cli.mjs`
 * (`cupola`), `server.mjs` (what the supervisor starts) and `install.mjs` (install.sh's installer).
 * `__CUPOLA_PACKAGED__` tells the CLI it is in that layout (src/layout.ts). T3's build-time cloud
 * and telemetry constants are left undefined, so the hosted relay, sign-in and telemetry stay off,
 * as when it runs from source. Files our modules read from the repository at run time go to
 * `lib/share/` (pack/repoFiles.ts). A package whose default entry cannot be bundled goes to the entry
 * that can (pack/bundleChecks.ts `BUNDLE_ALIASES`, T3's own `alias`).
 *
 * The host keeps every loaded chunk's source text in memory for as long as it runs, so the chunks are
 * written small: in ASCII (pack/asciiChunks.ts says why that halves it) and without documentation
 * comments. License comments stay.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    hookTimeout: 60_000,
    testTimeout: 60_000,
    retry: 0,
  },
  pack: {
    entry: {
      cli: "src/main.ts",
      install: "src/installMain.ts",
      server: "../server/src/main.ts",
      bin: "../../upstream/apps/server/src/bin.ts",
      "claude-history-worker": "../../upstream/apps/server/src/claude-history-worker.ts",
    },
    outDir: process.env["CUPOLA_PACK_OUT"] ?? "dist",
    clean: true,
    sourcemap: false,
    alias: { ...BUNDLE_ALIASES },
    deps: {
      alwaysBundle: shouldBundleCliDependency,
      neverBundle: isExternalCliDependency,
      onlyBundle: false,
    },
    plugins: [repoFiles(), asciiChunks()],
    outputOptions: { comments: { legal: true, annotation: false, jsdoc: false } },
    define: {
      __CUPOLA_PACKAGED__: "true",
      __CUPOLA_RELEASE_VERSION__: JSON.stringify(process.env["CUPOLA_RELEASE_VERSION"] ?? ""),
    },
  },
});
