#!/usr/bin/env node
/**
 * Copies T3 Code into upstream/ and checks that upstream/ is exactly that copy.
 *
 *   node scripts/import-upstream.ts import <t3code checkout> [--ref <tag-or-commit>] [--summary <file>]
 *       Replace upstream/ with the selected files of the checkout (which must be clean and at the
 *       commit to import), write upstream.manifest, upstream.json and UPSTREAM.md, then re-apply patches/.
 *   node scripts/import-upstream.ts doc
 *       Rewrite UPSTREAM.md from upstream.json and upstream.manifest (after editing a reason).
 *   node scripts/import-upstream.ts verify
 *       The integrity check check.sh runs. No network and no checkout: every file under upstream/
 *       must hash to its upstream.manifest blob once patches/ are reversed, with no file missing
 *       or extra. Each offending file is named.
 *   node scripts/import-upstream.ts verify --against <t3code checkout>
 *       Also prove upstream.manifest itself equals the checkout's tree at upstream.json's commit.
 *
 * The selection rules are data: upstream.json (`exclude`, `include`). upstream.manifest is one line
 * per imported file, `<git blob id> <mode> <path>`, taken from `git ls-tree` at the commit.
 * Patches are `git diff` files in patches/, applied in name order with paths relative to upstream/.
 */
import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

const root = Path.resolve(import.meta.dirname, "..");
const upstreamDir = Path.join(root, "upstream");
const patchesDir = Path.join(root, "patches");
const manifestFile = Path.join(root, "upstream.manifest");
const configFile = Path.join(root, "upstream.json");
const docFile = Path.join(root, "UPSTREAM.md");

interface Entry {
  readonly blob: string;
  readonly mode: string;
  readonly path: string;
}
interface Config {
  repository: string;
  tag: string;
  commit: string;
  commitDate: string;
  exclude: Array<{ pattern: string; why: string }>;
  include: Array<{ path: string; why: string }>;
  stats?: { tracked: number; imported: number; excludedBy: Record<string, number> };
  [key: string]: unknown;
}

function git(cwd: string, args: ReadonlyArray<string>, input?: string): string {
  return ChildProcess.execFileSync("git", args, {
    cwd,
    input,
    maxBuffer: 1 << 30,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/**
 * `git apply` as a plain patch tool on the files in `cwd`. Inside a repository it reads a patch's
 * paths from the top of the work tree and silently skips the ones outside the current directory;
 * the ceiling stops it from finding the repository, so paths are relative to `cwd`.
 */
function applyPatch(cwd: string, args: ReadonlyArray<string>): string {
  return ChildProcess.execFileSync("git", ["apply", ...args], {
    cwd,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: Path.dirname(cwd) },
    maxBuffer: 1 << 30,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function readConfig(): Config {
  return JSON.parse(FS.readFileSync(configFile, "utf8"));
}

function matcher(pattern: string): (path: string) => boolean {
  if (pattern.endsWith("/")) return (path) => path.startsWith(pattern);
  if (!pattern.includes("*")) return (path) => path === pattern;
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  const expression = new RegExp(`^${source}$`);
  return (path) => expression.test(path);
}

function selects(config: Config): (path: string) => boolean {
  const excluded = config.exclude.map((rule) => matcher(rule.pattern));
  const included = new Set(config.include.map((rule) => rule.path));
  return (path) => included.has(path) || !excluded.some((matches) => matches(path));
}

function treeAt(checkout: string, commit: string): Array<Entry> {
  return git(checkout, ["ls-tree", "-r", "-z", commit])
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split("\t") as [string, string];
      const [mode, , blob] = meta.split(" ") as [string, string, string];
      return { blob, mode, path };
    });
}

function readManifest(): Array<Entry> {
  return FS.readFileSync(manifestFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [blob, mode, ...rest] = line.split(" ");
      return { blob: blob!, mode: mode!, path: rest.join(" ") };
    });
}

function patchFiles(): Array<string> {
  if (!FS.existsSync(patchesDir)) return [];
  return FS.readdirSync(patchesDir)
    .filter((name) => name.endsWith(".patch"))
    .sort()
    .map((name) => Path.join(patchesDir, name));
}

/** Paths (relative to upstream/) a patch touches, including files it creates or deletes. */
function patchedPaths(patch: string): Array<string> {
  return applyPatch(upstreamDir, ["--numstat", "-z", patch])
    .split("\0")
    .filter(Boolean)
    .map((line) => line.split("\t").slice(2).join("\t"));
}

/** Every file present under `dir`, minus what the repository ignores (node_modules, build output). */
function presentFiles(dir: string): Array<string> {
  try {
    return git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "."])
      .split("\0")
      .filter((path) => path && FS.existsSync(Path.join(dir, path)));
  } catch {
    // Not inside a git checkout: walk the directory, skipping installed dependencies.
    const found: Array<string> = [];
    const walk = (relative: string) => {
      for (const entry of FS.readdirSync(Path.join(dir, relative), { withFileTypes: true })) {
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules") walk(path);
        } else found.push(path);
      }
    };
    walk("");
    return found;
  }
}

/**
 * Git blob ids of files under `dir`, as the attributes in force there store them (upstream's own
 * .gitattributes is imported, so text files are normalized to LF exactly as upstream's blobs are).
 * `git hash-object --stdin-paths` reads paths relative to the top of the work tree, not the
 * current directory, so they are given from the top.
 */
function blobIds(dir: string, paths: ReadonlyArray<string>): Map<string, string> {
  const ids = new Map<string, string>();
  if (paths.length === 0) return ids;
  let output: string;
  try {
    const top = git(dir, ["rev-parse", "--show-toplevel"]).trim();
    const prefix = git(dir, ["rev-parse", "--show-prefix"]).trim();
    output = git(top, ["hash-object", "--stdin-paths"], paths.map((path) => `${prefix}${path}\n`).join(""));
  } catch {
    // Not inside a git checkout: hash the bytes as they are.
    output = git(dir, ["hash-object", "--no-filters", "--stdin-paths"], `${paths.join("\n")}\n`);
  }
  const lines = output.split("\n").filter(Boolean);
  paths.forEach((path, index) => ids.set(path, lines[index]!));
  return ids;
}

/** Blob id of a patch-reversed scratch file, hashed under the attributes of its upstream/ path. */
function restoredBlobId(path: string, file: string): string {
  try {
    const top = git(upstreamDir, ["rev-parse", "--show-toplevel"]).trim();
    const prefix = git(upstreamDir, ["rev-parse", "--show-prefix"]).trim();
    return git(top, ["hash-object", `--path=${prefix}${path}`, file]).trim();
  } catch {
    return git(Path.dirname(file), ["hash-object", "--no-filters", file]).trim();
  }
}

function isExecutable(file: string): boolean {
  return (FS.statSync(file).mode & 0o100) !== 0;
}

function topOf(path: string): string {
  const parts = path.split("/");
  if (parts.length === 1) return "(root files)";
  return parts[0] === "apps" || parts[0] === "packages" ? parts.slice(0, 2).join("/") : parts[0]!;
}

const count = (value: number) => value.toLocaleString("en-US");

/** UPSTREAM.md, written from upstream.json and the manifest so it cannot drift from what is imported. */
function upstreamDoc(config: Config, manifest: ReadonlyArray<Entry>): string {
  const byTop = new Map<string, number>();
  for (const entry of manifest) byTop.set(topOf(entry.path), (byTop.get(topOf(entry.path)) ?? 0) + 1);
  const packages = [...byTop].filter(([top]) => top.startsWith("packages/"));
  const rows: Array<[string, number]> = [
    ...[...byTop].filter(([top]) => top.startsWith("apps/")),
    [`\`packages/*\` (${packages.length} packages)`, packages.reduce((sum, [, files]) => sum + files, 0)],
    ...[...byTop].filter(([top]) => !top.startsWith("apps/") && !top.startsWith("packages/")),
  ].map(([top, files]) => [top.startsWith("`") || top.startsWith("(") ? top : `\`${top}\``, files]);
  const patches = patchFiles().map((file) => Path.basename(file));
  const excluded = config.stats?.excludedBy ?? {};
  return `<!-- GENERATED by clients/t3/scripts/import-upstream.ts from upstream.json and upstream.manifest. Edit upstream.json (rules, reasons) and rerun; do not edit this file. -->
# Upstream: T3 Code

\`upstream/\` is a copy of T3 Code. Every file in it is byte-identical to upstream at the commit below,
except where a patch in \`patches/\` says otherwise (${patches.length === 0 ? "there are none" : `${patches.length}: ${patches.map((name) => `\`${name}\``).join(", ")}`}).
Nothing of ours lives in \`upstream/\`: Cupola's code is beside it, in \`cupola/\`.

| | |
| --- | --- |
| Repository | ${config.repository} |
| Tag | \`${config.tag}\` |
| Commit | \`${config.commit}\` |
| Commit date | ${config.commitDate} |
| License | ${String(config.license)} ([LICENSE](upstream/LICENSE)) |
| Imported with | \`scripts/t3-pull ${config.tag}\` (\`clients/t3/scripts/import-upstream.ts\`) |

Upstream's relative paths are kept: \`upstream/apps/server\` is upstream's \`apps/server\`.

## What was imported (${count(manifest.length)} of ${count(config.stats?.tracked ?? manifest.length)} tracked files)

The rule: ${String(config.rule)}

| Path | Files |
| --- | --- |
${rows.map(([top, files]) => `| ${top} | ${count(files)} |`).join("\n")}

\`upstream.manifest\` lists every imported file with upstream's git blob id and mode.

## What was left out, and why

| Left out | Files | Why |
| --- | --- | --- |
${config.exclude.map((rule) => `| \`${rule.pattern}\` | ${count(excluded[rule.pattern] ?? 0)} | ${rule.why} |`).join("\n")}

Taken from inside a left-out directory:

| Kept | Why |
| --- | --- |
${config.include.map((rule) => `| \`${rule.path}\` | ${rule.why} |`).join("\n")}

## How the copy is kept honest

\`clients/t3/check.sh\` (step \`integrity\`) runs \`node scripts/import-upstream.ts verify\`: with the patches
reversed, every file under \`upstream/\` must hash to its blob in \`upstream.manifest\`, with no file missing
and none extra. A changed, added or deleted file fails the check and is named. \`verify --against <checkout>\`
also proves the manifest equals upstream's tree at the commit.

## Changing an upstream file

Do not edit a file under \`upstream/\`. Put Cupola's behavior in \`cupola/\` and compose upstream's exports
(\`cupola/server/src/server.ts\` starts the whole server that way, with no patch). When an edit cannot be
avoided:

1. Make the smallest change in place, then save it: \`git diff --relative=clients/t3/upstream -- clients/t3/upstream > clients/t3/patches/NNN-name.patch\` (paths relative to \`upstream/\`).
2. Write \`edits/NNN-name.md\`: what the patch changes, why composition could not do it, and how to tell when it can be dropped.
3. Run \`bash clients/t3/check.sh --only integrity\`.

\`scripts/t3-pull\` re-applies the patches in name order after every import and reports the ones that no longer apply.

## Pulling a newer upstream

\`scripts/t3-pull <tag-or-commit>\` clones to a scratch directory outside the repository, re-imports with these
rules, re-applies \`patches/\`, regenerates the root files (\`package.json\`, \`pnpm-workspace.yaml\`,
\`pnpm-lock.yaml\`, \`toolchain.json\`), runs \`clients/t3/check.sh\` and prints a summary. \`--dry-run\` does all
of that in a scratch copy and leaves the repository untouched.

## Generated root files

| File | From |
| --- | --- |
| \`package.json\` | upstream's \`packageManager\`, \`engines.node\` and root \`devDependencies\` |
| \`pnpm-workspace.yaml\` | upstream's file: catalog, overrides and settings verbatim; our member list; dependency patches for packages nothing here installs dropped |
| \`pnpm-lock.yaml\` | upstream's lockfile with our members; \`check.sh\` fails if it holds a version upstream's lockfile does not |
| \`toolchain.json\` | the Node and pnpm versions upstream names, with their publishers' checksums |
| \`UPSTREAM.md\`, \`upstream.manifest\` | \`upstream.json\` and upstream's tree |

\`scripts/regenerate.sh\` rewrites the first three (and \`toolchain.json\` with \`--toolchain\`).
`;
}

function verify(against: string | undefined): number {
  const config = readConfig();
  const manifest = readManifest();
  const problems: Array<string> = [];
  const expected = new Map(manifest.map((entry) => [entry.path, entry]));

  // Reverse the patches in a scratch copy of only the files they touch, so the result can be
  // compared with upstream's blobs. A patch that no longer reverses cleanly is itself a failure.
  const patches = patchFiles();
  const restored = new Map<string, string | null>(); // path -> scratch file, or null when a patch added it
  let scratch: string | undefined;
  if (patches.length > 0) {
    scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "t3-verify-"));
    const touched = new Set(patches.flatMap(patchedPaths));
    for (const path of touched) {
      const source = Path.join(upstreamDir, path);
      if (!FS.existsSync(source)) continue;
      FS.mkdirSync(Path.dirname(Path.join(scratch, path)), { recursive: true });
      FS.copyFileSync(source, Path.join(scratch, path));
    }
    for (const patch of [...patches].reverse()) {
      try {
        applyPatch(scratch, ["-R", "--whitespace=nowarn", patch]);
      } catch (error) {
        problems.push(
          `patch      patches/${Path.basename(patch)} does not reverse against upstream/ (a patched file was edited outside its patch): ${String((error as { stderr?: string }).stderr ?? error).trim().split("\n")[0]}`,
        );
      }
    }
    for (const path of touched) {
      restored.set(path, FS.existsSync(Path.join(scratch, path)) ? Path.join(scratch, path) : null);
    }
  }

  const present = presentFiles(upstreamDir);
  const presentSet = new Set(present);
  const direct = present.filter((path) => !restored.has(path));
  const ids = blobIds(upstreamDir, direct);
  if (scratch) {
    const restoredPaths = [...restored].filter(([, file]) => file !== null).map(([path]) => path);
    for (const path of restoredPaths) {
      ids.set(path, restoredBlobId(path, Path.join(scratch, path)));
    }
  }

  for (const entry of manifest) {
    const where = `upstream/${entry.path}`;
    if (restored.get(entry.path) === null) {
      problems.push(`missing    ${where} (upstream has it; reversing patches/ removes it)`);
      continue;
    }
    if (!presentSet.has(entry.path) && !restored.has(entry.path)) {
      problems.push(`missing    ${where}`);
      continue;
    }
    const id = ids.get(entry.path);
    if (id === undefined) {
      problems.push(`missing    ${where}`);
    } else if (id !== entry.blob) {
      problems.push(
        `modified   ${where} (differs from ${config.tag} and no patch in patches/ produces it)`,
      );
    } else if (
      presentSet.has(entry.path) &&
      isExecutable(Path.join(upstreamDir, entry.path)) !== (entry.mode === "100755")
    ) {
      problems.push(`mode       ${where} (upstream mode ${entry.mode})`);
    }
  }
  for (const path of present) {
    if (expected.has(path)) continue;
    if (restored.has(path) && restored.get(path) === null) continue; // created by a patch
    problems.push(`extra      upstream/${path} (not in ${config.tag}; ours belongs beside upstream/, or in a patch)`);
  }
  if (scratch) FS.rmSync(scratch, { recursive: true, force: true });

  if (!FS.existsSync(docFile) || FS.readFileSync(docFile, "utf8") !== upstreamDoc(config, manifest)) {
    problems.push(
      "stale      UPSTREAM.md is not what import-upstream.ts writes from upstream.json; run: node clients/t3/scripts/import-upstream.ts doc",
    );
  }

  if (against !== undefined) {
    const select = selects(config);
    const tree = treeAt(against, config.commit).filter((entry) => select(entry.path));
    const theirs = new Map(tree.map((entry) => [entry.path, entry]));
    for (const entry of tree) {
      const ours = expected.get(entry.path);
      if (!ours) problems.push(`manifest   ${entry.path} is in ${config.commit} but not in upstream.manifest`);
      else if (ours.blob !== entry.blob || ours.mode !== entry.mode) {
        problems.push(`manifest   ${entry.path} differs from ${config.commit}`);
      }
    }
    for (const entry of manifest) {
      if (!theirs.has(entry.path)) problems.push(`manifest   ${entry.path} is not in ${config.commit}`);
    }
  }

  for (const problem of problems) console.error(problem);
  console.log(
    `upstream integrity: ${manifest.length} files at ${config.tag} (${config.commit.slice(0, 12)}), ` +
      `${patches.length} patch${patches.length === 1 ? "" : "es"}, ${problems.length} problem${problems.length === 1 ? "" : "s"}`,
  );
  return problems.length === 0 ? 0 : 1;
}

function importFrom(checkout: string, ref: string | undefined, commitDate: string | undefined): number {
  const config = readConfig();
  const head = git(checkout, ["rev-parse", "HEAD"]).trim();
  if (git(checkout, ["status", "--porcelain", "--untracked-files=no"]).trim() !== "") {
    console.error(`${checkout} has local changes; import needs a clean checkout`);
    return 2;
  }
  const previous = FS.existsSync(manifestFile) ? readManifest() : [];
  const select = selects(config);
  const tree = treeAt(checkout, head);
  const selected = tree.filter((entry) => select(entry.path));
  const unsupported = selected.filter((entry) => entry.mode !== "100644" && entry.mode !== "100755");
  if (unsupported.length > 0) {
    for (const entry of unsupported) console.error(`unsupported mode ${entry.mode}: ${entry.path}`);
    console.error("Symlinks and submodules are not imported; exclude them in upstream.json with a reason.");
    return 2;
  }

  FS.rmSync(upstreamDir, { recursive: true, force: true });
  for (const entry of selected) {
    const target = Path.join(upstreamDir, entry.path);
    FS.mkdirSync(Path.dirname(target), { recursive: true });
    FS.copyFileSync(Path.join(checkout, entry.path), target);
    FS.chmodSync(target, entry.mode === "100755" ? 0o755 : 0o644);
  }
  FS.writeFileSync(
    manifestFile,
    selected.map((entry) => `${entry.blob} ${entry.mode} ${entry.path}\n`).join(""),
  );

  const excludedBy: Record<string, number> = {};
  for (const rule of config.exclude) {
    const matches = matcher(rule.pattern);
    const included = new Set(config.include.map((entry) => entry.path));
    excludedBy[rule.pattern] = tree.filter((entry) => matches(entry.path) && !included.has(entry.path)).length;
  }
  config.stats = { tracked: tree.length, imported: selected.length, excludedBy };
  config.commit = head;
  config.tag = ref ?? git(checkout, ["describe", "--tags", "--always", head]).trim();
  config.commitDate = commitDate ?? git(checkout, ["show", "-s", "--format=%cI", head]).trim();
  FS.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  FS.writeFileSync(docFile, upstreamDoc(config, selected));

  // Re-apply our patches; a patch that does not apply is reported and left for a person.
  const conflicts: Array<string> = [];
  for (const patch of patchFiles()) {
    try {
      applyPatch(upstreamDir, ["--whitespace=nowarn", patch]);
    } catch (error) {
      conflicts.push(Path.basename(patch));
      console.error(`patch conflict: patches/${Path.basename(patch)}`);
      console.error(String((error as { stderr?: string }).stderr ?? error).trim());
    }
  }

  const before = new Map(previous.map((entry) => [entry.path, entry.blob]));
  const after = new Map(selected.map((entry) => [entry.path, entry.blob]));
  let added = 0;
  let changed = 0;
  let removed = 0;
  for (const [path, blob] of after) {
    if (!before.has(path)) added += 1;
    else if (before.get(path) !== blob) changed += 1;
  }
  for (const path of before.keys()) if (!after.has(path)) removed += 1;
  const byTop = new Map<string, number>();
  for (const entry of selected) byTop.set(topOf(entry.path), (byTop.get(topOf(entry.path)) ?? 0) + 1);
  // Where the upstream changes are, and directories never seen before (check them against the rules).
  const touchedByTop = new Map<string, number>();
  const touch = (path: string) => touchedByTop.set(topOf(path), (touchedByTop.get(topOf(path)) ?? 0) + 1);
  for (const [path, blob] of after) if (before.get(path) !== blob) touch(path);
  for (const path of before.keys()) if (!after.has(path)) touch(path);
  const knownTops = new Set(previous.map((entry) => topOf(entry.path)));
  const newTops = previous.length === 0 ? [] : [...byTop.keys()].filter((top) => !knownTops.has(top)).sort();
  const summary = {
    ref: config.tag,
    commit: head,
    commitDate: config.commitDate,
    upstreamTracked: tree.length,
    imported: selected.length,
    excluded: tree.length - selected.length,
    added,
    changed,
    removed,
    patches: patchFiles().length,
    patchConflicts: conflicts,
    touchedByTop: Object.fromEntries([...touchedByTop].sort((a, b) => b[1] - a[1])),
    newTopLevelPaths: newTops,
    excludedBy,
  };
  const summaryPath = option("--summary");
  if (summaryPath) FS.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
  return conflicts.length === 0 ? 0 : 3;
}

const [command, ...rest] = process.argv.slice(2);
function option(name: string): string | undefined {
  const index = rest.indexOf(name);
  return index === -1 ? undefined : rest[index + 1];
}
if (command === "verify") {
  const against = option("--against");
  process.exit(verify(against === undefined ? undefined : Path.resolve(against)));
} else if (command === "doc") {
  FS.writeFileSync(docFile, upstreamDoc(readConfig(), readManifest()));
} else if (command === "import" && rest[0] && !rest[0].startsWith("--")) {
  process.exit(importFrom(Path.resolve(rest[0]), option("--ref"), option("--commit-date")));
} else {
  console.error(
    "usage: import-upstream.ts import <t3code checkout> [--ref <name>] [--summary <file>] | verify [--against <t3code checkout>] | doc",
  );
  process.exit(2);
}
