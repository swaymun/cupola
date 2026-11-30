// @effect-diagnostics nodeBuiltinImport:off -- a build check: reads the chunks a bundler just wrote.
/**
 * What every bundle of the host shares (the Mac app's distribution/macos/app/bundle.mjs, the Linux
 * release's vite.config.ts `pack`), so one package's packaging mistake is fixed once.
 *
 * The mistake this exists for (2026-11-20, Cupola.app 2.0.4): T3 v0.1.10's Cursor provider imports
 * `jsonc-parser`, whose `main` is a UMD file. A bundler set for Node takes `main`, wraps the file as
 * CommonJS, and leaves the wrapper's own `require("./impl/format")` to run time, where no such file is
 * beside the chunk: the host stopped on every start with "Cannot find module './impl/format'".
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Packages whose default entry cannot be bundled, each sent to the entry that can. Keep T3's own list in
 * step (`alias` in upstream/apps/server/vite.config.ts `pack`); `unresolvedRequires` below fails the
 * build when a package is missing here.
 */
export const BUNDLE_ALIASES: Readonly<Record<string, string>> = {
  // Its UMD `main` requires its own files at run time; the ES build is plain imports.
  "jsonc-parser": "jsonc-parser/lib/esm/main.js",
};

/**
 * Chunks allowed a relative `require` that names no file beside the bundle, as `<chunk without its
 * hash>: <path>`, each with the reason. Empty: no chunk of a release has one.
 */
const ALLOWED_REQUIRES: Readonly<Record<string, string>> = {};

const RELATIVE_REQUIRE = /(?<![.\w$])(?:__)?require\(\s*(["'])(\.{1,2}\/[^"'\n]*)\1\s*\)/g;
const SUFFIXES = ["", ".js", ".cjs", ".mjs", ".json", ".node", "/index.js", "/index.cjs", "/index.json"];

/**
 * One message per chunk of `dir` and bundled file that calls `require("./…")` for a file that is not beside
 * the chunk: what a bundled CommonJS or UMD package leaves behind when it loads its own files at run time.
 * Node resolves such a path from the chunk, so the host stops with "Cannot find module" as soon as that
 * line runs. Each message names the fix.
 */
export function unresolvedRequires(dir: string, allowed: Readonly<Record<string, string>> = ALLOWED_REQUIRES): Array<string> {
  const problems: Array<string> = [];
  for (const file of NodeFS.readdirSync(dir).toSorted()) {
    if (!/\.[cm]?js$/.test(file)) continue;
    const text = NodeFS.readFileSync(NodePath.join(dir, file), "utf8");
    // Rolldown marks each bundled module with `//#region <path>` (newer releases: a bare `// <path>`). The
    // nearest one above is the package's own file, or the file that imports it when the wrapper has none.
    const regions = [...text.matchAll(/^\/\/(?:#region)?[ \t]+(\S+\/\S+\.[cm]?[jt]sx?)[ \t]*$/gm)];
    const found = new Map<string, { readonly line: number; readonly paths: Set<string> }>();
    for (const match of text.matchAll(RELATIVE_REQUIRE)) {
      const path = match[2]!;
      if (SUFFIXES.some((suffix) => NodeFS.statSync(NodePath.join(dir, `${path}${suffix}`), { throwIfNoEntry: false })?.isFile() === true)) continue;
      if (Object.hasOwn(allowed, `${file.replace(/(-[\w-]{8})?\.[cm]?js$/, "")}: ${path}`)) continue;
      const from = regions.findLast((region) => region.index < match.index)?.[1] ?? "";
      const entry = found.get(from) ?? { line: text.slice(0, match.index).split("\n").length, paths: new Set<string>() };
      entry.paths.add(path);
      found.set(from, entry);
    }
    for (const [from, { line, paths }] of found) {
      problems.push(
        `${file}:${line} calls ${[...paths].map((path) => `require(${JSON.stringify(path)})`).join(", ")}, and no such file is beside the bundle` +
          `${from === "" ? "" : ` (in the bundle's part for ${from})`}: the host would stop there with "Cannot find module". ` +
          "A package's CommonJS or UMD entry was bundled and loads its own files at run time. Send the package to its ES " +
          "build in BUNDLE_ALIASES (clients/t3/cupola/cli/pack/bundleChecks.ts), as T3 does in upstream/apps/server/vite.config.ts " +
          "`alias`, or keep it a package on disk (upstream/scripts/lib/cli-external-packages.ts decides that for T3).",
      );
    }
  }
  return problems;
}
