// Cupola's own pages: pairing, the new tab and "Cupola updated". Built after the app page into the same folder,
// styled with upstream's tokens and components (src/pages/page.css).
import * as FS from "node:fs";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { extensionDir, outDir, pagesDir, webDir } from "./build/paths.ts";
import { cupolaWording, resolveFromWebApp } from "./build/plugins.ts";

/**
 * Upstream modules the new tab's composer reaches that would bring the app's connection, stores or
 * router with them (about 2 MB). Each is replaced by a small stand-in under src/pages/newtab/shims/
 * that says what it gives the composer instead. Keys are paths under upstream/apps/web/src, matched
 * after resolution, so `../../state/server` and `~/state/server` both land here.
 */
const PAGE_SHIMS: Readonly<Record<string, string>> = {
  "lib/utils.ts": "upstreamUtils.ts",
  "state/server.ts": "newtab/shims/server.ts",
  "state/use-atom-command.ts": "newtab/shims/useAtomCommand.ts",
  "hooks/useSettings.ts": "newtab/shims/useSettings.ts",
  "commandPaletteBus.ts": "newtab/shims/commandPaletteBus.ts",
  "components/chat/composerProviderState.tsx": "newtab/shims/composerProviderState.ts",
  "components/SidebarStageBackdrop.tsx": "newtab/shims/stageBackdrop.tsx",
  "composerDraftStore.ts": "newtab/shims/composerDraftStore.ts",
  "state/assets.ts": "newtab/shims/assets.ts",
  "state/managedPolicy.ts": "newtab/shims/managedPolicy.ts",
  "state/runtimeModeLimits.ts": "newtab/shims/runtimeModeLimits.ts",
};
const PACKAGE_SHIMS: Readonly<Record<string, string>> = {
  "@tanstack/react-router": "newtab/shims/router.ts",
};

function pageShims(): Plugin {
  const upstream = `${webDir}/src/`;
  const rendered = new Set<string>();
  return {
    name: "cupola-page-shims",
    enforce: "pre",
    // Tailwind generates classes only for files a stylesheet names with @source: every upstream
    // component a page renders must be named in page.css or newtab.css, or it shows unstyled.
    moduleParsed(info) {
      if (info.id.startsWith(upstream) && info.id.endsWith(".tsx")) rendered.add(info.id.slice(upstream.length));
    },
    buildEnd(error) {
      if (error !== undefined) return;
      const sources = ["page.css", "newtab/newtab.css"].map((name) => FS.readFileSync(`${pagesDir}/${name}`, "utf8")).join("\n");
      const missing = [...rendered].filter((file) => !sources.includes(`/apps/web/src/${file}"`)).sort();
      if (missing.length > 0) {
        this.error(
          `These upstream components render on Cupola's pages but no stylesheet names them, so their classes are missing. Add an @source line for each to src/pages/newtab/newtab.css (or page.css): ${missing.join(", ")}`,
        );
      }
    },
    async resolveId(source, importer, options) {
      const shim = PACKAGE_SHIMS[source];
      if (shim !== undefined) return `${pagesDir}/${shim}`;
      if (importer === undefined || !(source.startsWith(".") || source.startsWith(upstream))) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved === null || !resolved.id.startsWith(upstream)) return resolved;
      const replacement = PAGE_SHIMS[resolved.id.slice(upstream.length)];
      return replacement === undefined ? resolved : `${pagesDir}/${replacement}`;
    },
  };
}

export default defineConfig({
  root: pagesDir,
  base: "/",
  publicDir: false,
  plugins: [
    pageShims(),
    resolveFromWebApp(webDir, extensionDir),
    cupolaWording({ webDir, keep: [], exact: [] }),
    react(),
    tailwindcss(),
  ],
  resolve: {
    // Upstream's components import each other as `~/…`. Their `cn` comes from a copy that does
    // not bring the whole app with it (src/pages/upstreamUtils.ts).
    alias: [
      { find: /^~\/lib\/utils$/, replacement: `${pagesDir}/upstreamUtils.ts` },
      { find: /^~\//, replacement: `${webDir}/src/` },
    ],
    dedupe: ["react", "react-dom"],
  },
  build: {
    outDir,
    emptyOutDir: false,
    sourcemap: false,
    rolldownOptions: {
      // Upstream's contracts are schema definitions with no effects of their own; without this the
      // barrel `@t3tools/contracts` brings every schema (about 450 KB) into a page that uses three.
      treeshake: { moduleSideEffects: (id: string) => !id.includes("/t3/upstream/packages/contracts/src/") },
      input: {
        pair: `${pagesDir}/pair/pair.html`,
        newtab: `${pagesDir}/newtab/newtab.html`,
        updated: `${pagesDir}/updated/updated.html`,
      },
      output: {
        entryFileNames: "assets/page-[name]-[hash].js",
        chunkFileNames: "assets/page-[name]-[hash].js",
        assetFileNames: "assets/page-[name]-[hash][extname]",
      },
    },
  },
});
