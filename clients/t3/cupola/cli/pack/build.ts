// @effect-diagnostics nodeBuiltinImport:off -- a release build script: files, downloads and child processes.
// @effect-diagnostics globalDate:off -- the build stamps its own record.
/**
 * Builds Cupola's Linux release from this checkout (run by scripts/release-t3-linux.sh; PACKAGING.md).
 *
 *   node clients/t3/cupola/cli/pack/build.ts --version V --arch x64|arm64 [--arch ...] --out DIR
 *
 * One archive per architecture, `cupola-<V>-linux-<arch>.tar.gz`, holding:
 *
 *   bin/cupola           the command (a shell launcher for the Node below)
 *   node/                Node at the version T3 pins (toolchain.json), its SHA-256 checked
 *   lib/*.mjs            `vp pack` of the CLI, Cupola's server and T3's server (cupola/cli/vite.config.ts)
 *   lib/node_modules/    the packages T3 keeps on disk (native addons, Playwright, Cursor's SDK), this
 *                        architecture's binaries only, each one's integrity the same as in pnpm-lock.yaml
 *   install.sh, uninstall.sh, licenses/, SHA256SUMS, release.json
 *
 * Nothing is published or signed. The JavaScript is built once; the per-architecture parts are Node and
 * the staged packages. No package install script runs: every native addon used here ships prebuilt.
 */
import * as NodeChild from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { selectCliRuntimeExternalDependencies } from "../../../upstream/scripts/lib/cli-external-packages.ts";
import { resolveCatalogDependencies } from "../../../upstream/scripts/lib/resolve-catalog.ts";
import { unresolvedRequires } from "./bundleChecks.ts";
import { checkElfFiles, type ElfReport, MINIMUM_GLIBC } from "./elf.ts";
import { closureVersions, compareWithLockfile, type Lockfile, parseLockfile } from "./lockfile.ts";

const T3 = NodePath.resolve(import.meta.dirname, "../../..");
const REPO = NodePath.resolve(T3, "../..");
const CLI = NodePath.resolve(import.meta.dirname, "..");
const SERVER_PACKAGE = NodePath.join(T3, "upstream/apps/server/package.json");
// `yaml` is a dependency of T3's server; the build reads the workspace files with it.
const Yaml = NodeModule.createRequire(SERVER_PACKAGE)("yaml") as {
  parse(text: string): unknown;
  stringify(value: unknown): string;
};

export type Arch = "x64" | "arm64";
const ELF_MACHINE: Record<Arch, string> = { x64: "Advanced Micro Devices X86-64", arm64: "AArch64" };

/**
 * ffi-rs ships, though T3's own code calls it only on macOS (`clonefile`) and Windows (the registry):
 * fff (`@ff-labs/fff-node`, the workspace file search) loads it when the server starts, on Linux too.
 * The known trap (run decisions, 2026-11-17) is a worker thread that loaded it crashing at exit; the
 * server loads it on its main thread, and PACKAGING.md's smoke check asserts the host stops cleanly.
 */

interface Options {
  readonly version: string;
  readonly arches: ReadonlyArray<Arch>;
  readonly out: string;
  readonly work: string;
}

function parseArgs(argv: ReadonlyArray<string>): Options {
  let version: string | undefined;
  let out: string | undefined;
  const arches: Array<Arch> = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--version") version = value;
    else if (flag === "--out") out = value;
    else if (flag === "--arch" && (value === "x64" || value === "arm64")) arches.push(value);
    else throw new Error(`unknown argument ${flag} ${value} (--version V --arch x64|arm64 --out DIR)`);
    index += 1;
  }
  if (version === undefined || !/^[0-9][A-Za-z0-9.+-]{0,63}$/.test(version)) throw new Error("--version must look like 1.2.3");
  if (out === undefined) throw new Error("--out is required");
  if (arches.length === 0) throw new Error("--arch x64 or --arch arm64 is required");
  const resolved = NodePath.resolve(out);
  return { version, arches: [...new Set(arches)], out: resolved, work: NodePath.join(resolved, "work") };
}

function run(program: string, args: ReadonlyArray<string>, options: NodeChild.SpawnSyncOptions = {}): string {
  const result = NodeChild.spawnSync(program, [...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...options });
  if (result.error !== undefined) throw new Error(`${program}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${program} ${args.join(" ")} exited ${result.status}\n${String(result.stdout ?? "")}${String(result.stderr ?? "")}`);
  }
  return String(result.stdout ?? "");
}

const sha256File = (path: string): string => NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

function readJson<T>(path: string): T {
  return JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;
}

// ------------------------------------------------------------------------------------ JavaScript

/** `vp pack` with cupola/cli/vite.config.ts into `dir`. */
function bundle(dir: string, version: string): void {
  const vp = NodePath.join(CLI, "node_modules/.bin/vp");
  run(vp, ["pack", "--logLevel", "warn"], {
    cwd: CLI,
    stdio: "inherit",
    env: { ...process.env, CUPOLA_PACK_OUT: dir, CUPOLA_RELEASE_VERSION: version },
  });
  for (const entry of ["cli.mjs", "server.mjs", "bin.mjs", "claude-history-worker.mjs"]) {
    if (!NodeFS.existsSync(NodePath.join(dir, entry))) throw new Error(`vp pack wrote no ${entry}`);
  }
  for (const problem of nonAsciiChunks(dir)) throw new Error(problem);
  const unresolved = unresolvedRequires(dir);
  if (unresolved.length > 0) throw new Error(unresolved.join("\n"));
}

/**
 * Chunks allowed to hold characters outside ASCII, by name without the hash, each with the reason.
 * Empty: every chunk of this release is ASCII, so the host holds its source at one byte a character
 * (asciiChunks.ts says what the other way costs).
 */
const NON_ASCII_CHUNKS: Readonly<Record<string, string>> = {};

/** One message per chunk in `dir` that is not ASCII and not in `NON_ASCII_CHUNKS`; each names the fix. */
export function nonAsciiChunks(dir: string, allowed: Readonly<Record<string, string>> = NON_ASCII_CHUNKS): Array<string> {
  const problems: Array<string> = [];
  for (const file of NodeFS.readdirSync(dir).toSorted()) {
    if (!file.endsWith(".mjs") || Object.hasOwn(allowed, file.replace(/(-[\w-]{8})?\.mjs$/, ""))) continue;
    const text = NodeFS.readFileSync(NodePath.join(dir, file), "utf8");
    const at = text.search(/[^\x00-\x7f]/);
    if (at === -1) continue;
    problems.push(
      `${file}:${text.slice(0, at).split("\n").length} holds a character outside ASCII (U+${text.codePointAt(at)!.toString(16).toUpperCase().padStart(4, "0")}), ` +
        "so the host would keep that whole chunk's source at two bytes a character. The build's warning above says why " +
        "pack/asciiChunks.ts could not escape it: usually a tagged template (String.raw) with the character in it. Write " +
        "the character there as the escape its reader understands (in a pattern for RegExp, \\uXXXX), or name the chunk in " +
        "NON_ASCII_CHUNKS (pack/build.ts) with the reason.",
    );
  }
  return problems;
}

// ------------------------------------------------------------------------------------ Node

interface Toolchain {
  readonly node: { readonly version: string; readonly sha256: Record<string, string> };
}

/** `url` into `cache/<name>` once, its SHA-256 checked against `want` every time. */
function verifiedDownload(url: string, want: string, cache: string): string {
  const path = NodePath.join(cache, NodePath.basename(new URL(url).pathname));
  NodeFS.mkdirSync(cache, { recursive: true });
  if (!NodeFS.existsSync(path) || sha256File(path) !== want) {
    const partial = `${path}.partial`;
    run("curl", ["-fsSL", "--retry", "3", "-o", partial, url]);
    const got = sha256File(partial);
    if (got !== want) {
      NodeFS.rmSync(partial, { force: true });
      throw new Error(`${url} has SHA-256 ${got}, expected ${want}`);
    }
    NodeFS.renameSync(partial, path);
  }
  return path;
}

/** Node at T3's pinned version for `arch`, downloaded once into `cache` and checked against toolchain.json. */
function pinnedNode(arch: Arch, cache: string): { readonly dir: string; readonly version: string; readonly sha256: string } {
  const toolchain = readJson<Toolchain>(NodePath.join(T3, "toolchain.json"));
  const version = toolchain.node.version;
  const want = toolchain.node.sha256[`linux-${arch}`];
  if (want === undefined) throw new Error(`toolchain.json has no Node checksum for linux-${arch}`);
  const archive = verifiedDownload(`https://nodejs.org/dist/v${version}/node-v${version}-linux-${arch}.tar.xz`, want, cache);
  const dir = NodePath.join(cache, `node-v${version}-linux-${arch}`);
  NodeFS.rmSync(dir, { recursive: true, force: true });
  NodeFS.mkdirSync(dir);
  run("tar", ["-xJf", archive, "-C", dir, "--strip-components=1"]);
  return { dir, version, sha256: want };
}

interface NativeLibrary {
  readonly why: string;
  readonly package: string;
  readonly member: string;
  readonly license: string;
  readonly x64: { readonly url: string; readonly sha256: string; readonly triplet: string };
  readonly arm64: { readonly url: string; readonly sha256: string; readonly triplet: string };
}

/**
 * The system libraries Node needs that a minimal Ubuntu 22.04 lacks (native-libraries.json), from
 * Ubuntu 22.04's own packages, into `<root>/node/lib/`; the release's Node finds them there through its
 * RUNPATH (`$ORIGIN/../lib`), so nothing changes for any other program. Returns what release.json records.
 */
function shipLibraries(arch: Arch, root: string, cache: string): Record<string, { package: string; deb: string; sha256: string }> {
  const libraries = readJson<Record<string, NativeLibrary | string>>(NodePath.join(import.meta.dirname, "native-libraries.json"));
  const shipped: Record<string, { package: string; deb: string; sha256: string }> = {};
  const libDir = NodePath.join(root, "node/lib");
  NodeFS.mkdirSync(libDir, { recursive: true });
  for (const [soname, library] of Object.entries(libraries)) {
    if (typeof library === "string") continue;
    const source = library[arch];
    const deb = verifiedDownload(source.url, source.sha256, cache);
    const unpacked = NodePath.join(cache, `${NodePath.basename(deb, ".deb")}`);
    NodeFS.rmSync(unpacked, { recursive: true, force: true });
    NodeFS.mkdirSync(unpacked);
    run("dpkg-deb", ["-x", deb, unpacked]);
    const member = NodePath.join(unpacked, library.member.replace("{triplet}", source.triplet));
    NodeFS.copyFileSync(NodeFS.realpathSync(member), NodePath.join(libDir, soname));
    NodeFS.writeFileSync(
      NodePath.join(root, "licenses", `${soname}.txt`),
      `${soname}: Ubuntu 22.04's ${library.package} (${NodePath.basename(source.url)}, SHA-256 ${source.sha256}).\nLicense: ${library.license}.\n`,
    );
    shipped[soname] = { package: library.package, deb: NodePath.basename(deb), sha256: source.sha256 };
  }
  const node = NodePath.join(root, "node/bin/node");
  run("patchelf", ["--set-rpath", "$ORIGIN/../lib", node]);
  const runpath = /\(RUNPATH\)\s+Library runpath: \[([^\]]*)\]/.exec(run("readelf", ["-d", node]))?.[1];
  if (runpath !== "$ORIGIN/../lib") throw new Error(`node's RUNPATH is ${runpath ?? "unset"} after patchelf`);
  return shipped;
}

// ------------------------------------------------------------------------------------ packages on disk

interface Workspace {
  readonly catalog?: Record<string, string>;
  readonly overrides?: Record<string, string>;
  readonly patchedDependencies?: Record<string, string>;
}

const packageName = (key: string): string => key.slice(0, key.lastIndexOf("@") > 0 ? key.lastIndexOf("@") : key.length);

/**
 * The packages T3's server loads from disk (T3's `selectCliRuntimeExternalDependencies` plus fff's
 * binaries, as T3's build-cli-archive.ts stages them), installed for `arch` with pnpm's hoisted layout.
 * Every version is pinned to this checkout's lockfile and every installed package must have the
 * lockfile's integrity, so the release has exactly what the tests ran against.
 */
function stageExternals(arch: Arch, stage: string, lockfile: Lockfile): { readonly packages: number } {
  const workspace = Yaml.parse(NodeFS.readFileSync(NodePath.join(T3, "pnpm-workspace.yaml"), "utf8")) as Workspace;
  const server = readJson<{ dependencies: Record<string, string> }>(SERVER_PACKAGE);
  const serverDependencies = resolveCatalogDependencies(server.dependencies, workspace.catalog ?? {}, "apps/server");
  const external = selectCliRuntimeExternalDependencies(serverDependencies);
  const fff = serverDependencies["@ff-labs/fff-node"];
  if (fff === undefined) throw new Error("apps/server has no @ff-labs/fff-node; the stage needs its version");
  const roots: Record<string, string> = {};
  for (const name of Object.keys(external)) {
    const locked = lockfile.importerVersion("upstream/apps/server", name);
    if (locked === undefined) throw new Error(`pnpm-lock.yaml has no ${name} for upstream/apps/server`);
    roots[name] = locked;
  }
  // T3 stages fff's gnu and musl binaries; install.sh requires glibc, so only gnu ships.
  roots[`@ff-labs/fff-bin-linux-${arch}-gnu`] = fff;

  const pins = closureVersions(lockfile, roots);
  const overrides: Record<string, string> = {
    ...resolveCatalogDependencies(workspace.overrides ?? {}, workspace.catalog ?? {}, "apps/server"),
  };
  for (const [name, versions] of pins) if (versions.size === 1) overrides[name] = [...versions][0]!;
  const patched = Object.fromEntries(
    Object.entries(workspace.patchedDependencies ?? {}).filter(([key]) => Object.hasOwn(roots, packageName(key)) || pins.has(packageName(key))),
  );

  NodeFS.rmSync(stage, { recursive: true, force: true });
  NodeFS.mkdirSync(stage, { recursive: true });
  for (const patch of Object.values(patched)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(stage, patch)), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(T3, patch), NodePath.join(stage, patch));
  }
  NodeFS.writeFileSync(
    NodePath.join(stage, "package.json"),
    `${JSON.stringify({ name: "cupola-runtime", private: true, dependencies: Object.fromEntries(Object.entries(roots).map(([n, v]) => [n, v])) }, null, 2)}\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(stage, "pnpm-workspace.yaml"),
    Yaml.stringify({
      // T3's createStageWorkspaceConfig for Linux: this architecture's glibc binaries only.
      supportedArchitectures: { os: ["linux"], cpu: [arch], libc: ["glibc"] },
      overrides,
      ...(Object.keys(patched).length > 0 ? { patchedDependencies: patched } : {}),
      nodeLinker: "hoisted",
      // No install script runs: node-pty and fff ship prebuilt binaries for both architectures.
      ignoreScripts: true,
    }),
  );
  run("pnpm", ["install", "--prod", "--ignore-scripts", "--config.confirmModulesPurge=false"], { cwd: stage, stdio: ["ignore", "inherit", "inherit"] });

  const staged = parseLockfile(NodeFS.readFileSync(NodePath.join(stage, "pnpm-lock.yaml"), "utf8"));
  const problems = compareWithLockfile(staged, lockfile);
  if (problems.length > 0) throw new Error(`staged packages differ from pnpm-lock.yaml:\n  ${problems.join("\n  ")}`);

  const modules = NodePath.join(stage, "node_modules");
  // T3's build-cli-archive.ts: the installer's own records, links and other platforms' node-pty builds go.
  for (const entry of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "upstream", "node_modules/.pnpm", "node_modules/.modules.yaml", "node_modules/.pnpm-workspace-state-v1.json"]) {
    NodeFS.rmSync(NodePath.join(stage, entry), { recursive: true, force: true });
  }
  const prebuilds = NodePath.join(modules, "node-pty/prebuilds");
  for (const entry of NodeFS.existsSync(prebuilds) ? NodeFS.readdirSync(prebuilds) : []) {
    if (entry !== `linux-${arch}`) NodeFS.rmSync(NodePath.join(prebuilds, entry), { recursive: true, force: true });
  }
  if (!NodeFS.existsSync(NodePath.join(prebuilds, `linux-${arch}/pty.node`))) throw new Error(`node-pty has no linux-${arch} prebuild`);
  removeBinDirectories(modules);
  return { packages: Object.keys(staged.packages).length };
}

function removeBinDirectories(root: string): void {
  for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
    const path = NodePath.join(root, entry.name);
    if (entry.name === ".bin") NodeFS.rmSync(path, { recursive: true, force: true });
    else if (entry.isDirectory()) removeBinDirectories(path);
  }
}

// ------------------------------------------------------------------------------------ assembly

const LAUNCHER = `#!/bin/sh
# \`cupola\`: Cupola's host command. Runs this release's own Node; nothing else on PATH is used.
self=$(readlink -f "$0") || exit 1
here=$(dirname "$self")
exec "$here/../node/bin/node" "$here/../lib/cli.mjs" "$@"
`;

interface Sources {
  readonly commit: string;
  readonly dirty: boolean;
  readonly t3: { readonly tag: string; readonly commit: string };
}

function sources(): Sources {
  const commit = run("git", ["-C", REPO, "rev-parse", "HEAD"]).trim();
  const dirty = run("git", ["-C", REPO, "status", "--porcelain"]).trim() !== "";
  const upstream = readJson<{ tag: string; commit: string }>(NodePath.join(T3, "upstream.json"));
  return { commit, dirty, t3: { tag: upstream.tag, commit: upstream.commit } };
}

/** Every regular file under `root`, sorted; a link or anything else fails (an archive of files and folders only). */
function files(root: string, base = root): Array<string> {
  const out: Array<string> = [];
  for (const entry of NodeFS.readdirSync(root, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = NodePath.join(root, entry.name);
    if (entry.isDirectory()) out.push(...files(path, base));
    else if (entry.isFile()) out.push(NodePath.relative(base, path));
    else throw new Error(`${NodePath.relative(base, path)} is not a file or folder; a release holds neither links nor devices`);
  }
  return out;
}

function assemble(
  options: Options,
  arch: Arch,
  lib: string,
  externals: string,
  node: { readonly dir: string; readonly version: string; readonly sha256: string },
  source: Sources,
  stagedPackages: number,
): { readonly archive: string; readonly report: ElfReport } {
  const name = `cupola-${options.version}-linux-${arch}`;
  const root = NodePath.join(options.work, name);
  NodeFS.rmSync(root, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.join(root, "bin"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, "node/bin"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, "licenses"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "bin/cupola"), LAUNCHER, { mode: 0o755 });
  NodeFS.cpSync(lib, NodePath.join(root, "lib"), { recursive: true });
  NodeFS.cpSync(NodePath.join(externals, "node_modules"), NodePath.join(root, "lib/node_modules"), { recursive: true, verbatimSymlinks: true });
  NodeFS.copyFileSync(NodePath.join(node.dir, "bin/node"), NodePath.join(root, "node/bin/node"));
  NodeFS.chmodSync(NodePath.join(root, "node/bin/node"), 0o755);
  NodeFS.copyFileSync(NodePath.join(node.dir, "LICENSE"), NodePath.join(root, "licenses/node-LICENSE"));
  NodeFS.copyFileSync(NodePath.join(T3, "upstream/LICENSE"), NodePath.join(root, "licenses/t3code-LICENSE"));
  NodeFS.copyFileSync(NodePath.join(REPO, "LICENSE"), NodePath.join(root, "LICENSE"));
  NodeFS.copyFileSync(NodePath.join(REPO, "THIRD_PARTY_NOTICES.md"), NodePath.join(root, "THIRD_PARTY_NOTICES.md"));
  NodeFS.copyFileSync(NodePath.join(import.meta.dirname, "install.sh"), NodePath.join(root, "install.sh"));
  NodeFS.chmodSync(NodePath.join(root, "install.sh"), 0o755);
  // The Rust release's uninstaller reads the same receipt (`wonder-cli-v1`) and works unchanged.
  NodeFS.copyFileSync(NodePath.join(REPO, "uninstall.sh"), NodePath.join(root, "uninstall.sh"));
  NodeFS.chmodSync(NodePath.join(root, "uninstall.sh"), 0o755);

  const libraries = shipLibraries(arch, root, NodePath.join(options.work, "downloads"));
  const report = checkElfFiles(root, ELF_MACHINE[arch]);
  const release = {
    schemaVersion: 1,
    name: "cupola",
    host: "t3",
    version: options.version,
    platform: "linux",
    arch,
    minimumGlibc: MINIMUM_GLIBC,
    requiredGlibc: report.requiredGlibc,
    // `sha256` is the archive Node publishes; the binary here differs only in its RUNPATH (`patched`).
    node: { version: node.version, sha256: node.sha256, patched: { runpath: "$ORIGIN/../lib", sha256: sha256File(NodePath.join(root, "node/bin/node")) } },
    libraries,
    t3: source.t3,
    source: { commit: source.commit, dirty: source.dirty },
    stagedPackages,
  };
  NodeFS.writeFileSync(NodePath.join(root, "release.json"), `${JSON.stringify(release, null, 2)}\n`);
  const sums = files(root)
    .filter((path) => path !== "SHA256SUMS")
    .map((path) => `${sha256File(NodePath.join(root, path))}  ${path}\n`)
    .join("");
  NodeFS.writeFileSync(NodePath.join(root, "SHA256SUMS"), sums);

  const archive = NodePath.join(options.out, `${name}.tar.gz`);
  NodeFS.rmSync(archive, { force: true });
  const epoch = run("git", ["-C", REPO, "log", "-1", "--format=%ct"]).trim();
  run("tar", ["--sort=name", `--mtime=@${epoch}`, "--owner=0", "--group=0", "--numeric-owner", "-C", options.work, "-cf", `${archive}.tar`, name]);
  run("gzip", ["-n", "-9", "-f", `${archive}.tar`]);
  NodeFS.renameSync(`${archive}.tar.gz`, archive);
  NodeFS.writeFileSync(`${archive}.sha256`, `${sha256File(archive)}  ${NodePath.basename(archive)}\n`);
  NodeFS.writeFileSync(NodePath.join(options.out, `${name}.elf.json`), `${JSON.stringify(report, null, 2)}\n`);
  return { archive, report };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  NodeFS.mkdirSync(options.work, { recursive: true });
  const source = sources();
  const lockfile = parseLockfile(NodeFS.readFileSync(NodePath.join(T3, "pnpm-lock.yaml"), "utf8"));
  const lib = NodePath.join(options.work, "lib");
  const started = Date.now();
  bundle(lib, options.version);
  process.stdout.write(`bundled lib/ in ${Date.now() - started} ms\n`);
  for (const arch of options.arches) {
    const node = pinnedNode(arch, NodePath.join(options.work, "downloads"));
    const externals = NodePath.join(options.work, `externals-${arch}`);
    const staged = stageExternals(arch, externals, lockfile);
    const { archive, report } = assemble(options, arch, lib, externals, node, source, staged.packages);
    const bytes = NodeFS.statSync(archive).size;
    process.stdout.write(
      `packaged ${archive} (${(bytes / 1048576).toFixed(1)} MiB; ${report.elfFiles.length} ELF files, glibc ${report.requiredGlibc} needed, ${MINIMUM_GLIBC} baseline; ${staged.packages} lockfile entries staged, each matching pnpm-lock.yaml)\n`,
    );
  }
  process.stdout.write("Nothing published.\n");
}

if (import.meta.main) await main();
