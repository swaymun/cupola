// Copies the packages the bundle leaves external (bundle.mjs) into OUT_DIR/node_modules, with their
// dependencies, from clients/t3's own install: the one `pnpm install --frozen-lockfile` checked against
// the lockfile's integrity hashes. Nothing is downloaded here.
//
//   node distribution/macos/app/stage-externals.mjs OUT_DIR
//
// The list is T3's own (upstream/scripts/lib/cli-external-packages.ts `selectCliRuntimeExternalDependencies`
// over the server's dependencies, as upstream/scripts/build-cli-archive.ts stages them) plus anything the
// bundler reported in OUT_DIR/externals.json. Packages are laid out hoisted, as T3's archive does
// (`nodeLinker: hoisted`); a second version of a package goes under the package that needs it.
// node-pty keeps only this Mac's prebuilds.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const t3 = NodePath.resolve(here, "../../../clients/t3");
const server = NodePath.join(t3, "upstream/apps/server");
const out = process.argv[2];
if (out === undefined) {
  process.stderr.write("usage: node distribution/macos/app/stage-externals.mjs OUT_DIR\n");
  process.exit(2);
}

const { selectCliRuntimeExternalDependencies } = await import(
  pathToFileURL(NodePath.join(t3, "upstream/scripts/lib/cli-external-packages.ts")).href
);
const serverPackage = JSON.parse(NodeFS.readFileSync(NodePath.join(server, "package.json"), "utf8"));
const roots = new Set(Object.keys(selectCliRuntimeExternalDependencies(serverPackage.dependencies)));
const reported = NodePath.join(out, "externals.json");
if (NodeFS.existsSync(reported)) for (const name of JSON.parse(NodeFS.readFileSync(reported, "utf8"))) roots.add(name);

/** The installed folder of `name` as Node would find it from `fromDir`, real path, or undefined. */
function find(name, fromDir) {
  for (let dir = fromDir; ; dir = NodePath.dirname(dir)) {
    const candidate = NodePath.join(dir, "node_modules", name);
    if (NodeFS.existsSync(NodePath.join(candidate, "package.json"))) return NodeFS.realpathSync(candidate);
    if (NodePath.dirname(dir) === dir) return undefined;
  }
}

const readPackage = (dir) => JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "package.json"), "utf8"));
const modules = NodePath.join(out, "node_modules");
/** Staged path -> version, so a second version of one name nests. */
const staged = new Map();
const missing = [];
let files = 0;

function copy(source, target) {
  NodeFS.cpSync(source, target, {
    recursive: true,
    dereference: false,
    // pnpm's own folders and nested shims are not part of a package.
    filter: (path) => !/[/\\]node_modules([/\\]|$)/.test(NodePath.relative(source, path)) && !path.endsWith(".bin"),
  });
  files += 1;
}

/** Stages `name` (resolved from `fromDir`) for a requirer staged at `requirerTarget`, then its dependencies. */
function stage(name, fromDir, requirerTarget, optional) {
  // A peer installed for another package (bufferutil and utf-8-validate for ws) is in pnpm's hidden hoist.
  const source = find(name, fromDir) ?? find(name, NodePath.join(t3, "node_modules/.pnpm"));
  if (source === undefined) {
    if (!optional) missing.push(`${name} (needed from ${NodePath.relative(t3, fromDir)})`);
    return;
  }
  const version = readPackage(source).version;
  let target = NodePath.join(modules, name);
  if (staged.has(target) && staged.get(target) !== version) {
    if (requirerTarget === undefined) throw new Error(`two root versions of ${name}`);
    target = NodePath.join(requirerTarget, "node_modules", name);
  }
  if (staged.get(target) === version) return;
  staged.set(target, version);
  copy(source, target);
  const pkg = readPackage(source);
  for (const [dependency, optionalFlag] of [
    ...Object.keys(pkg.dependencies ?? {}).map((each) => [each, false]),
    ...Object.keys(pkg.optionalDependencies ?? {}).map((each) => [each, true]),
  ]) {
    stage(dependency, source, target, optionalFlag);
  }
}

NodeFS.rmSync(modules, { recursive: true, force: true });
for (const name of [...roots].toSorted()) stage(name, server, undefined, false);
if (missing.length > 0) {
  process.stderr.write(`Not installed in clients/t3 (run pnpm install --frozen-lockfile there):\n  ${missing.join("\n  ")}\n`);
  process.exit(1);
}

// node-pty: this Mac's prebuilds only (build-cli-archive.ts keeps one platform key too).
const prebuilds = NodePath.join(modules, "node-pty", "prebuilds");
const platformKey = `${process.platform}-${process.arch}`;
if (NodeFS.existsSync(prebuilds)) {
  for (const entry of NodeFS.readdirSync(prebuilds)) {
    if (entry !== platformKey) NodeFS.rmSync(NodePath.join(prebuilds, entry), { recursive: true, force: true });
  }
}
NodeFS.writeFileSync(
  NodePath.join(out, "externals.json"),
  `${JSON.stringify(Object.fromEntries([...staged].map(([path, version]) => [NodePath.relative(modules, path), version]).toSorted()), null, 2)}\n`,
);
process.stdout.write(`Staged ${staged.size} packages (${files} copies) for ${[...roots].toSorted().join(", ")}\n`);
