import * as Path from "node:path";

export const extensionDir = Path.resolve(import.meta.dirname, "..");
export const chromeDir = Path.resolve(extensionDir, "..");
/** Cupola's fork of T3 Code (clients/t3): the one upstream copy, installed with pnpm. */
export const t3Dir = Path.resolve(chromeDir, "../t3");
/** T3's web app, byte-identical to upstream except clients/t3/patches. The extension's pages are built from it. */
export const webDir = Path.join(t3Dir, "upstream/apps/web");
export const outDir = Path.join(chromeDir, "dist/extension");
/** The unpacked extension, zipped. */
export const zipPath = Path.join(chromeDir, "dist/cupola-chrome.zip");
export const pagesDir = Path.join(extensionDir, "src/pages");
export const appDir = Path.join(extensionDir, "src/app");
/** Cupola's icons and web manifest, copied over upstream's public files. */
export const brandDir = Path.join(extensionDir, "brand");
/** Cupola's own pages, at the top of the extension: source under src/pages, built name. */
export const OWN_PAGES: ReadonlyArray<{ readonly source: string; readonly page: string }> = [
  { source: "pair/pair.html", page: "pair.html" },
  { source: "newtab/newtab.html", page: "newtab.html" },
  { source: "updated/updated.html", page: "updated.html" },
];
/** The extension page that hosts the app. Routes live in its hash: `index.html#/...`. */
export const APP_PAGE = "index.html";
/** Upstream's inline boot script, moved to a file because an extension page may not run inline script. */
export const BOOT_SCRIPT = "boot-theme.js";
/** The manifest `sandbox` page a page from the computer runs in, and its script (extension/sandbox/). */
export const RENDER_FRAME_PAGE = "render-frame.html";
export const SANDBOX_FILES: ReadonlyArray<string> = [RENDER_FRAME_PAGE, "render-frame.js"];
