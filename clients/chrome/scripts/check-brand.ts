#!/usr/bin/env bun
/**
 * Fails when upstream's product name can reach a person outside the licenses page.
 *
 *   bun scripts/check-brand.ts
 *
 * The extension's pages are T3 Code's web app, built from clients/t3/upstream/apps/web without
 * changing its files: the build replaces T3's name and mark (extension/build/plugins.ts
 * `cupolaModules`, `cupolaWording`). This check reads, line by line, for "T3 Code" and for "T3" as
 * a word:
 *   - Cupola's own visible sources: the manifest, the stand-ins for upstream's name and mark, the
 *     pairing and first-run pages, the Computer panel, the upgrade screens and the brand files;
 *   - when a build is there (dist/extension), every built page, script and manifest. The licenses
 *     list (third-party-licenses.json) is the one allowed place: it credits T3 Code under MIT.
 *
 * Limits: this reads files, not the running app; text inside images is not seen. In built scripts
 * only "T3 Code" counts (minified code has many unrelated `T3` tokens). The browser test
 * tests/browser/t3-host.spec.ts checks the rendered title.
 */
import * as FS from "node:fs";
import * as Path from "node:path";

const root = Path.resolve(import.meta.dirname, "..");

const VISIBLE_SOURCES = [
  "extension/manifest.json",
  "extension/brand/manifest.webmanifest",
  "extension/src/app/branding.ts",
  "extension/src/app/Wordmark.tsx",
  "extension/src/app/computerSurface.tsx",
  "extension/src/pages/pair/PairPage.tsx",
  "extension/src/pages/pair/FirstRun.tsx",
  "extension/src/pages/newtab/NewTabPage.tsx",
  "extension/src/pages/newtab/TopLinks.tsx",
  "extension/src/pages/movingChats.tsx",
  "extension/src/app/t3ImportSection.tsx",
  "extension/src/app/t3Import.tsx",
  "extension/src/app/NoProjectsHero.tsx",
  "extension/src/app/AboutVersionTitle.tsx",
  "extension/src/app/cupolaUpdateSection.tsx",
  "extension/src/worker/host/upgrade.ts",
];

const builtDir = "dist/extension";
const builtFiles = (): Array<string> => {
  const dir = Path.join(root, builtDir);
  if (!FS.existsSync(dir)) return [];
  return (FS.readdirSync(dir, { recursive: true }) as Array<string>)
    .filter((name) => /\.(html|json|webmanifest|js)$/.test(name))
    // The licenses page's list (build/licenses.ts) credits T3 Code by name, as that page does.
    .filter((name) => name !== "third-party-licenses.json")
    .map((name) => `${builtDir}/${name}`);
};
const BUILT = builtFiles();

/**
 * The one feature that must name T3 Code: Import chats from T3 Code (owner,
 * plans/desktop-client/CUTOVER.md section 1; offered on first run since EXT-FIRST-RUN), which
 * brings in the chats T3 Code keeps on the computer. Only these exact sentences may say it, in the import's own files and the built code.
 */
const IMPORT_SENTENCES = [
  "Import chats from T3 Code",
  "Brings in the chats T3 Code keeps on this computer.",
  "Checking this computer for T3 Code chats…",
  "Every T3 Code chat on this computer is already in Cupola.",
  "Importing from T3 Code is not available on this computer yet.",
  "This computer has no T3 Code chats to import.",
  "T3 Code has no chats on this computer.",
  // The first-run offer (owner, EXT-FIRST-RUN 2026-11-17): "Import N chats from T3 Code" on the
  // welcome page, the empty chat list and the banner (extension/src/app/t3Import.tsx).
  " from T3 Code",
  "Import your T3 Code chats",
  "From T3 Code on this computer",
  "T3 Code has chats on this computer. Import them to keep working on them here.",
  "Importing your T3 Code chats…",
];
const withoutImportSentences = (line: string): string =>
  IMPORT_SENTENCES.reduce((rest, sentence) => rest.replaceAll(sentence, ""), line);

const PRODUCT_NAME = /T3 Code/;
// "T3" as a word, so identifiers such as T3Wordmark and package names such as @t3tools pass.
const UPSTREAM_WORD = /\bT3\b/;

const failures: Array<string> = [];
for (const file of [...VISIBLE_SOURCES, ...BUILT]) {
  const path = Path.join(root, file);
  if (!FS.existsSync(path)) {
    failures.push(`${file}: listed for the brand check but missing; update scripts/check-brand.ts`);
    continue;
  }
  const pattern = file.endsWith(".js") ? PRODUCT_NAME : UPSTREAM_WORD;
  FS.readFileSync(path, "utf8")
    .split("\n")
    .forEach((line, index) => {
      // A source's comments are for people reading the code, not the app's.
      if (!BUILT.includes(file) && /^\s*(\*|\/\/|\/\*)/.test(line)) return;
      const found = pattern.exec(withoutImportSentences(line));
      if (found === null) return;
      const around = withoutImportSentences(line).slice(Math.max(0, found.index - 60), found.index + 60).trim();
      failures.push(`${file}:${index + 1}: upstream's name is user-visible: …${around}…`);
    });
}

/**
 * Upstream text the build must leave out (stand-ins in extension/src/app/standIns.ts), which the
 * name check above cannot see once "T3 Code" reads "Cupola": the toast that stars T3 Code's
 * repository, and T3 Code's privacy policy where Cupola's belongs.
 */
const LEFT_OUT: ReadonlyArray<{ readonly text: string; readonly fix: string }> = [
  { text: "Enjoying Cupola?", fix: "the stand-in for components/GitHubStarPrompt.tsx (hidden/GitHubStarPrompt.tsx)" },
  { text: "t3.codes/privacy-policy", fix: "the stand-in for legalLinks.ts" },
  { text: "the anonymous usage data Cupola collects", fix: "the usage-data swaps in extension/vite.config.ts (cupolaWording)" },
  { text: "Cupola collects anonymous usage data", fix: "the usage-data swaps in extension/vite.config.ts (cupolaWording)" },
];
for (const file of BUILT.filter((name) => name.endsWith(".js"))) {
  const text = FS.readFileSync(Path.join(root, file), "utf8");
  for (const entry of LEFT_OUT) {
    if (text.includes(entry.text)) failures.push(`${file}: the build carries ${JSON.stringify(entry.text)}; restore ${entry.fix}`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  console.error(
    `check-brand: ${failures.length} problem(s). Only "Cupola" may be user-visible; T3 Code is credited only on the licenses page. Swap the text in extension/build/plugins.ts (cupolaWording) or the stand-in modules.`,
  );
  process.exit(1);
}
console.log(
  `check-brand: ${VISIBLE_SOURCES.length} source files and ${BUILT.length} built files show no upstream name.`,
);
