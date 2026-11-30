#!/usr/bin/env node
/**
 * Builds Cupola's Windows package (unsigned): one zip that runs without a Node, npm or compiler on
 * the computer it is installed on.
 *
 *   node scripts/windows/t3-package.ts --version 0.9.0 --out .local/release/t3-windows-0.9.0
 *       [--node-zip node-v26.12.1-win-x64.zip] [--computer-helper EXE --computer-helper-build DIR]
 *   node scripts/windows/t3-package.ts --version 0.9.0 --out DIR --platform linux-x64
 *
 * `--platform linux-x64` is for verification on a Linux Boat box, never for release: the same bundle
 * (byte-identical app/*.mjs) with Linux externals and this pinned Node, left unzipped as
 * DIR/cupola-<version>-linux-x64/ with bin/cupola, so the oracle driver can start and pair the packaged
 * host (scripts/windows/package-check).
 *
 * Runs on Linux (a Boat box) or Windows with the pinned Node (clients/t3/toolchain.json) and the
 * clients/t3 workspace installed (`pnpm install --frozen-lockfile`). scripts/release-t3-windows.ps1
 * does both and then runs this. Nothing is published or signed.
 *
 * Layout of cupola-<version>-win-x64.zip:
 *
 *   install.ps1                 scripts/windows/install-host.ps1 (it installs from the folder it is in)
 *   README.md                   scripts/windows/PACKAGE.md: install, upgrade, SmartScreen
 *   uninstall.ps1               the public installer's (receipt install.json; keeps the data folder)
 *   cupola-package.json         version, source commit, Node version, and the SHA-256 of every file
 *   bin/cupola.cmd              runs node\node.exe app\cli.mjs
 *   node/node.exe, LICENSE      Node for win-x64 at the pinned version, checked against nodejs.org's SHASUMS256.txt
 *                               and the digest pinned here
 *   app/*.mjs                   one bundle of T3's server (bin.mjs, claude-history-worker.mjs, as upstream builds
 *                               it), Cupola's server entry (server.mjs) and CLI (cli.mjs), sharing chunks
 *   app/node_modules/           the packages upstream keeps outside its bundle (node-pty with its win32-x64 ConPTY
 *                               prebuild, fff, …), installed for win32-x64 at the versions in
 *                               clients/t3/pnpm-lock.yaml, each checked against that lockfile's integrity
 *   share/wonder/               the computer helper: computer-windows/ (Python
 *                               backend), computer-backends.json, and wonder-computer-helper.exe when a verified
 *                               native build is given (scripts/stage-computer-helper.py stage_computer_helper)
 */
import * as NodeChild from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const ROOT = NodePath.resolve(import.meta.dirname, "../..");
const T3 = NodePath.join(ROOT, "clients/t3");
const SERVER = NodePath.join(T3, "upstream/apps/server");
interface Target {
  readonly platform: "win32" | "linux";
  readonly arch: "x64";
  readonly node: "win-x64" | "linux-x64";
  /** The suffix of per-platform binary packages: fff and ffi-rs name the C library on Linux. */
  readonly binary: string;
  /** node-pty's prebuild folder and the file that proves it is there. */
  readonly pty: readonly [string, string];
}
const TARGETS: Readonly<Record<string, Target>> = {
  "win-x64": { platform: "win32", arch: "x64", node: "win-x64", binary: "win32-x64", pty: ["win32-x64", "conpty.node"] },
  "linux-x64": { platform: "linux", arch: "x64", node: "linux-x64", binary: "linux-x64-gnu", pty: ["linux-x64", "pty.node"] },
};
let TARGET: Target = TARGETS["win-x64"]!;
/** nodejs.org's SHA-256 of node-v<version>-win-x64.zip; SHASUMS256.txt must agree. */
const NODE_WIN_X64_ZIP_SHA256: Readonly<Record<string, string>> = {
  "26.12.1": "b3efd5c70cba3308ed46e7e699a9b8aac075bbc6b027fcb39c84c31acc25e2b4",
  "26.13.1": "e2edda75bfb089654705cf65a13b58933bfd5f57148e8ebda916f58a2474f1f7",
};

const requireFromServer = NodeModule.createRequire(NodePath.join(SERVER, "package.json"));
const YAML = requireFromServer("yaml") as {
  parse(text: string): unknown;
  parseAllDocuments(text: string): Array<{ toJS(): unknown }>;
};

function fail(message: string): never {
  process.stderr.write(`t3-package: ${message}\n`);
  process.exit(1);
}

function args(argv: ReadonlyArray<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (key === undefined || !key.startsWith("--") || value === undefined) fail(`expected --name value pairs, got ${argv.join(" ")}`);
    out[key.slice(2)] = value;
  }
  return out;
}

function run(program: string, argv: ReadonlyArray<string>, options: NodeChild.SpawnSyncOptions = {}): string {
  const result = NodeChild.spawnSync(program, [...argv], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options });
  if (result.error !== undefined) fail(`${program}: ${result.error.message}`);
  if (result.status !== 0) fail(`${program} ${argv.join(" ")} exited ${result.status}`);
  return String(result.stdout ?? "");
}

const sha256 = (path: string): string => NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

function filesUnder(root: string): Array<string> {
  const out: Array<string> = [];
  const walk = (dir: string): void => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isSymbolicLink()) fail(`a link in the package would not survive the zip: ${NodePath.relative(root, path)}`);
      if (entry.isDirectory()) walk(path);
      else out.push(path);
    }
  };
  walk(root);
  return out.sort();
}

interface Lockfile {
  readonly importers: Record<string, { dependencies?: Record<string, { version: string }> }>;
  readonly packages: Record<string, { resolution?: { integrity?: string } }>;
}

const lockKey = (name: string, version: string): string => `${name}@${version}`;

/** A pnpm lockfile: pnpm 12 writes its own environment as a first document, then the workspace's. */
function readLock(path: string): Lockfile {
  const merged: { importers: Lockfile["importers"]; packages: Lockfile["packages"] } = { importers: {}, packages: {} };
  for (const document of YAML.parseAllDocuments(NodeFS.readFileSync(path, "utf8"))) {
    const value = (document.toJS() ?? {}) as Partial<Lockfile>;
    Object.assign(merged.importers, value.importers ?? {});
    Object.assign(merged.packages, value.packages ?? {});
  }
  return merged;
}

/** The packages upstream keeps outside its bundle, at the exact versions our lockfile resolved. */
async function runtimeExternals(lock: Lockfile): Promise<Record<string, string>> {
  const external = (await import(NodeURL.pathToFileURL(NodePath.join(T3, "upstream/scripts/lib/cli-external-packages.ts")).href)) as {
    selectCliRuntimeExternalDependencies(dependencies: Readonly<Record<string, string>>): Record<string, string>;
  };
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(SERVER, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  const locked = lock.importers["upstream/apps/server"]?.dependencies ?? {};
  const wanted = external.selectCliRuntimeExternalDependencies(manifest.dependencies);
  const out: Record<string, string> = {};
  for (const name of Object.keys(wanted)) {
    const version = locked[name]?.version.split("(")[0];
    if (version === undefined) fail(`${name} is a runtime external of T3's server but not in clients/t3/pnpm-lock.yaml`);
    out[name] = version;
  }
  // fff's binary is an optional dependency per platform; upstream's archives name it explicitly.
  const fff = out["@ff-labs/fff-node"];
  if (fff === undefined) fail("@ff-labs/fff-node is not a runtime external of T3's server any more; update this script");
  out[`@ff-labs/fff-bin-${TARGET.binary}`] = fff;
  return out;
}

/** pnpm, for win32-x64 into a flat node_modules with no install scripts; then every package checked. */
function stageExternals(app: string, lock: Lockfile, dependencies: Record<string, string>, workspace: Record<string, unknown>): Array<string> {
  const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-win-externals-"));
  try {
    const patched: Record<string, string> = {};
    const allPatches = (workspace["patchedDependencies"] ?? {}) as Record<string, string>;
    for (const [key, patch] of Object.entries(allPatches)) {
      const name = key.slice(0, key.lastIndexOf("@"));
      if (dependencies[name] === undefined) continue;
      const file = NodePath.join("patches", NodePath.basename(patch));
      NodeFS.mkdirSync(NodePath.join(stage, "patches"), { recursive: true });
      NodeFS.copyFileSync(NodePath.join(T3, patch), NodePath.join(stage, file));
      patched[key] = file;
    }
    NodeFS.writeFileSync(
      NodePath.join(stage, "package.json"),
      `${JSON.stringify({ name: "cupola-windows-runtime", private: true, dependencies }, null, 2)}\n`,
    );
    const install = (overrides: Record<string, string>): Lockfile => {
      const config = [
        "supportedArchitectures:",
        `  os: [${TARGET.platform}]`,
        `  cpu: [${TARGET.arch}]`,
        ...(TARGET.platform === "linux" ? ["  libc: [glibc]"] : []),
        "nodeLinker: hoisted",
        // node-pty's win32-x64 prebuild (with ConPTY) is in its tarball; nothing is compiled.
        "ignoreScripts: true",
        ...(Object.keys(patched).length > 0
          ? ["patchedDependencies:", ...Object.entries(patched).map(([key, file]) => `  ${JSON.stringify(key)}: ${file}`)]
          : []),
        ...(Object.keys(overrides).length > 0
          ? ["overrides:", ...Object.entries(overrides).map(([name, version]) => `  ${JSON.stringify(name)}: ${JSON.stringify(version)}`)]
          : []),
        "",
      ].join("\n");
      NodeFS.writeFileSync(NodePath.join(stage, "pnpm-workspace.yaml"), config);
      run("pnpm", ["install", "--prod", "--config.confirmModulesPurge=false"], { cwd: stage, stdio: ["ignore", "inherit", "inherit"] });
      return readLock(NodePath.join(stage, "pnpm-lock.yaml"));
    };
    const nameOf = (key: string): string => key.slice(0, key.lastIndexOf("@"));
    const lockedVersions = new Map<string, Array<string>>();
    for (const key of Object.keys(lock.packages)) {
      const name = nameOf(key);
      lockedVersions.set(name, [...(lockedVersions.get(name) ?? []), key.slice(name.length + 1)]);
    }
    // A transitive dependency resolved past our lockfile is pinned back to the one version it locks.
    let staged = install({});
    const drift: Record<string, string> = {};
    for (const key of Object.keys(staged.packages)) {
      if (lock.packages[key] !== undefined) continue;
      const versions = lockedVersions.get(nameOf(key)) ?? [];
      if (versions.length !== 1) fail(`${key} is not in clients/t3/pnpm-lock.yaml, which locks ${versions.join(", ") || "no version"} of it`);
      drift[nameOf(key)] = versions[0]!;
    }
    if (Object.keys(drift).length > 0) {
      process.stdout.write(`pinning to clients/t3/pnpm-lock.yaml: ${JSON.stringify(drift)}\n`);
      NodeFS.rmSync(NodePath.join(stage, "node_modules"), { recursive: true, force: true });
      NodeFS.rmSync(NodePath.join(stage, "pnpm-lock.yaml"), { force: true });
      staged = install(drift);
    }

    // Every package pnpm installed is in clients/t3/pnpm-lock.yaml with the same integrity.
    const notes: Array<string> = [];
    let checked = 0;
    for (const [key, entry] of Object.entries(staged.packages)) {
      const ours = lock.packages[key]?.resolution?.integrity;
      const theirs = entry.resolution?.integrity;
      if (ours === undefined) fail(`${key} is not in clients/t3/pnpm-lock.yaml`);
      if (ours !== theirs) fail(`${key}: integrity ${theirs ?? "missing"} differs from clients/t3/pnpm-lock.yaml (${ours})`);
      checked += 1;
    }
    for (const [name, version] of Object.entries(dependencies)) {
      const installed = JSON.parse(NodeFS.readFileSync(NodePath.join(stage, "node_modules", name, "package.json"), "utf8")) as { version: string };
      if (installed.version !== version) fail(`${name} installed at ${installed.version}, locked at ${version}`);
    }
    const applied = NodeFS.readFileSync(NodePath.join(stage, "pnpm-lock.yaml"), "utf8");
    for (const key of Object.keys(patched)) {
      if (!applied.includes(`${key.includes("@", 1) && key.startsWith("@") ? `'${key}'` : key}: `)) fail(`pnpm did not record the patch for ${key}`);
    }
    notes.push(`patched as upstream: ${Object.keys(patched).join(", ") || "none"}`);
    if (Object.keys(drift).length > 0) notes.push(`transitives pinned to the lockfile: ${JSON.stringify(drift)}`);
    notes.unshift(`${checked} packages, each in clients/t3/pnpm-lock.yaml with the same integrity`);

    // Only what Windows x64 loads: no other platform's prebuilds, no pnpm state, no .bin links.
    const ptyPrebuilds = NodePath.join(stage, "node_modules/node-pty/prebuilds");
    const [ptyFolder, ptyFile] = TARGET.pty;
    if (!NodeFS.existsSync(NodePath.join(ptyPrebuilds, ptyFolder, ptyFile))) {
      fail(`node-pty has no ${ptyFolder} prebuild (prebuilds/${ptyFolder}/${ptyFile})`);
    }
    for (const entry of NodeFS.readdirSync(ptyPrebuilds)) {
      if (entry !== ptyFolder) NodeFS.rmSync(NodePath.join(ptyPrebuilds, entry), { recursive: true, force: true });
    }
    const drop = (dir: string): void => {
      for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
        const path = NodePath.join(dir, entry.name);
        if (entry.name === ".bin" || entry.name === ".pnpm" || entry.name.startsWith(".modules") || entry.name.startsWith(".pnpm-")) {
          NodeFS.rmSync(path, { recursive: true, force: true });
        } else if (entry.isDirectory() && !entry.isSymbolicLink()) drop(path);
      }
    };
    drop(NodePath.join(stage, "node_modules"));
    NodeFS.cpSync(NodePath.join(stage, "node_modules"), NodePath.join(app, "node_modules"), { recursive: true, verbatimSymlinks: true });
    return notes;
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}

/** T3's server, Cupola's server and CLI in one bundle (upstream's own pack settings, our entries beside its). */
async function bundle(app: string, version: string): Promise<void> {
  const { build } = (await import(NodeURL.pathToFileURL(NodePath.join(SERVER, "node_modules/vite-plus/dist/pack.js")).href)) as {
    build(options: Record<string, unknown>): Promise<unknown>;
  };
  const external = (await import(NodeURL.pathToFileURL(NodePath.join(T3, "upstream/scripts/lib/cli-external-packages.ts")).href)) as {
    isExternalCliDependency(id: string): boolean;
    shouldBundleCliDependency(id: string): boolean;
  };
  // A package whose default entry cannot be bundled goes to the entry that can (jsonc-parser's UMD `main`
  // to its ES build), and a chunk that would still require a file that is not shipped fails the package:
  // the list and the check are the Mac app's and the Linux release's (clients/t3/cupola/cli/pack/bundleChecks.ts).
  const checks = (await import(NodeURL.pathToFileURL(NodePath.join(T3, "cupola/cli/pack/bundleChecks.ts")).href)) as {
    BUNDLE_ALIASES: Readonly<Record<string, string>>;
    unresolvedRequires(dir: string): Array<string>;
  };
  const empty = JSON.stringify("");
  await build({
    config: false,
    cwd: SERVER,
    alias: { ...checks.BUNDLE_ALIASES },
    entry: {
      bin: NodePath.join(SERVER, "src/bin.ts"),
      "claude-history-worker": NodePath.join(SERVER, "src/claude-history-worker.ts"),
      // The CLI's release layout (clients/t3/cupola/cli/src/layout.ts): cli.mjs and server.mjs side by side.
      server: NodePath.join(T3, "cupola/server/src/main.ts"),
      cli: NodePath.join(T3, "cupola/cli/src/main.ts"),
    },
    outDir: app,
    format: "esm",
    platform: "node",
    sourcemap: false,
    clean: true,
    dts: false,
    report: false,
    logLevel: "warn",
    failOnWarn: false,
    deps: { alwaysBundle: external.shouldBundleCliDependency, neverBundle: external.isExternalCliDependency, onlyBundle: false },
    // No hosted relay, cloud sign-in or telemetry endpoints are built in (standing orders).
    define: {
      // As PACK-LINUX (cupola/cli/vite.config.ts) and the Mac app: layout.ts finds the sibling entries,
      // and `cupola version` and the supervisor's log report this package's version.
      __CUPOLA_PACKAGED__: "true",
      __CUPOLA_RELEASE_VERSION__: JSON.stringify(version),
      __T3CODE_BUILD_CHANNEL__: JSON.stringify("latest"),
      __T3CODE_TELEMETRY_CHANNEL__: JSON.stringify("dev"),
      __T3CODE_BUILD_RELAY_URL__: empty,
      __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: empty,
      __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: empty,
      __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: empty,
      __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: empty,
      __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: empty,
    },
  });
  const unresolved = checks.unresolvedRequires(app);
  if (unresolved.length > 0) fail(unresolved.join("\n"));
}

/** node.exe and its license from nodejs.org's win-x64 zip, checked against SHASUMS256.txt and the pin above. */
async function stageNode(target: string, version: string, given: string | undefined): Promise<string> {
  const name = `node-v${version}-${TARGET.node}`;
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-node-win-"));
  try {
    let zip = given;
    const sums = await fetch(`https://nodejs.org/dist/v${version}/SHASUMS256.txt`);
    if (!sums.ok) fail(`SHASUMS256.txt for Node ${version}: HTTP ${sums.status}`);
    const listed = (await sums.text()).split("\n").find((line) => line.endsWith(`  ${name}.zip`))?.split(/\s+/)[0];
    if (listed === undefined) fail(`nodejs.org lists no ${name}.zip`);
    if (zip === undefined) {
      zip = NodePath.join(scratch, `${name}.zip`);
      const response = await fetch(`https://nodejs.org/dist/v${version}/${name}.zip`);
      if (!response.ok) fail(`${name}.zip: HTTP ${response.status}`);
      NodeFS.writeFileSync(zip, new Uint8Array(await response.arrayBuffer()));
    }
    const digest = sha256(zip);
    if (digest !== listed) fail(`${name}.zip is ${digest}; nodejs.org lists ${listed}`);
    const pinned = NODE_WIN_X64_ZIP_SHA256[version];
    if (pinned !== digest) fail(`${name}.zip is ${digest}; this script pins ${pinned ?? "nothing"} for Node ${version}`);
    const out = NodePath.join(scratch, "x");
    NodeFS.mkdirSync(out);
    if (process.platform === "win32") run("tar.exe", ["-xf", zip, "-C", out, `${name}/node.exe`, `${name}/LICENSE`]);
    else run("unzip", ["-q", zip, `${name}/node.exe`, `${name}/LICENSE`, "-d", out]);
    NodeFS.mkdirSync(target, { recursive: true });
    for (const file of ["node.exe", "LICENSE"]) NodeFS.copyFileSync(NodePath.join(out, name, file), NodePath.join(target, file));
    return digest;
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Linux verification: this pinned Node (clients/t3/scripts/toolchain.sh checked it against toolchain.json). */
function stageLinuxNode(target: string): string {
  NodeFS.mkdirSync(NodePath.join(target, "bin"), { recursive: true });
  NodeFS.copyFileSync(process.execPath, NodePath.join(target, "bin", "node"));
  NodeFS.chmodSync(NodePath.join(target, "bin", "node"), 0o755);
  return sha256(process.execPath);
}

const LINUX_LAUNCHER = '#!/bin/sh\n# Verification launcher: this folder\'s Node runs the packaged CLI.\nroot=$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)\nexec "$root/node/bin/node" "$root/app/cli.mjs" "$@"\n';

/** The computer helper: the Python backend always, the native executable when a verified build is given. */
function stageComputerHelper(share: string, helper: string | undefined, build: string | undefined): boolean {
  const destination = NodePath.join(share, "computer-windows");
  NodeFS.mkdirSync(destination, { recursive: true });
  const source = NodePath.join(ROOT, "native/computer-use-windows");
  for (const file of NodeFS.readdirSync(source)) {
    if ((file.endsWith(".py") && !file.startsWith("test")) || file === "requirements.txt") {
      NodeFS.copyFileSync(NodePath.join(source, file), NodePath.join(destination, file));
    }
  }
  let native = false;
  if (helper !== undefined || build !== undefined) {
    if (helper === undefined || build === undefined) fail("give both --computer-helper and --computer-helper-build, or neither");
    // Fail closed: only a verified H264/VP8 source build with its notices is staged.
    const python = process.platform === "win32" ? "py" : "python3";
    run(python, [
      ...(process.platform === "win32" ? ["-3"] : []),
      "-I",
      "-c",
      "import runpy,sys;from pathlib import Path;m=runpy.run_path(sys.argv[1]);m['stage_computer_helper'](Path(sys.argv[2]),Path(sys.argv[3]),Path(sys.argv[4]),'windows-x86_64')",
      NodePath.join(ROOT, "scripts/stage-computer-helper.py"),
      share,
      helper,
      build,
    ]);
    native = true;
  }
  const backends = {
    schemaVersion: 1,
    target: "windows-x86_64",
    defaultBackend: native ? "native" : "python",
    native: { included: native, reason: native ? null : "sdk-unavailable" },
  };
  NodeFS.writeFileSync(NodePath.join(share, "computer-backends.json"), `${JSON.stringify(backends, null, 2)}\n`);
  NodeFS.copyFileSync(NodePath.join(ROOT, "compatibility-manifest.json"), NodePath.join(share, "compatibility-manifest.json"));
  return native;
}

const LAUNCHER = [
  "@echo off",
  "rem Cupola's host command: this package's Node runs the CLI (app\\cli.mjs).",
  'setlocal',
  'set "CUPOLA_ROOT=%~dp0.."',
  '"%CUPOLA_ROOT%\\node\\node.exe" "%CUPOLA_ROOT%\\app\\cli.mjs" %*',
  "exit /b %ERRORLEVEL%",
  "",
].join("\r\n");

function zipFolder(stage: string, artifact: string): void {
  const python = process.platform === "win32" ? "py" : "python3";
  run(python, [
    ...(process.platform === "win32" ? ["-3"] : []),
    "-I",
    "-c",
    [
      "import sys,zipfile,pathlib",
      "root=pathlib.Path(sys.argv[1])",
      "with zipfile.ZipFile(sys.argv[2],'w',compression=zipfile.ZIP_DEFLATED,compresslevel=9) as z:",
      " [z.write(p,(root.name+'/'+p.relative_to(root).as_posix())) for p in sorted(root.rglob('*')) if p.is_file()]",
    ].join("\n"),
    stage,
    artifact,
  ]);
}

async function main(): Promise<void> {
  const options = args(process.argv.slice(2));
  const version = options["version"] ?? fail("--version is required");
  if (!/^[0-9][A-Za-z0-9.+-]{0,63}$/.test(version)) fail("invalid --version");
  const out = NodePath.resolve(options["out"] ?? fail("--out is required"));
  const toolchain = JSON.parse(NodeFS.readFileSync(NodePath.join(T3, "toolchain.json"), "utf8")) as { node: { version: string } };
  if (process.versions.node !== toolchain.node.version) {
    fail(`run with the pinned Node ${toolchain.node.version} (clients/t3/scripts/toolchain.sh), not ${process.versions.node}`);
  }
  if (!NodeFS.existsSync(NodePath.join(SERVER, "node_modules/vite-plus"))) fail("install clients/t3 first: pnpm install --frozen-lockfile");
  TARGET = TARGETS[options["platform"] ?? "win-x64"] ?? fail(`--platform is ${Object.keys(TARGETS).join(" or ")}`);
  const windows = TARGET.platform === "win32";
  const stem = `cupola-${version}-${TARGET.node}`;
  const artifact = NodePath.join(out, `${stem}.zip`);
  if (NodeFS.existsSync(artifact) || NodeFS.existsSync(NodePath.join(out, stem))) fail(`refusing to overwrite ${artifact}`);
  NodeFS.mkdirSync(out, { recursive: true });
  const started = Date.now();
  const timings: Record<string, number> = {};
  const step = async <T>(name: string, work: () => Promise<T> | T): Promise<T> => {
    const begin = Date.now();
    process.stdout.write(`== ${name}\n`);
    const result = await work();
    timings[name] = Date.now() - begin;
    return result;
  };

  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-win-package-"));
  const stage = NodePath.join(scratch, stem);
  try {
    const lock = readLock(NodePath.join(T3, "pnpm-lock.yaml"));
    const workspace = YAML.parse(NodeFS.readFileSync(NodePath.join(T3, "pnpm-workspace.yaml"), "utf8")) as Record<string, unknown>;
    const app = NodePath.join(stage, "app");
    await step("bundle", () => bundle(app, version));
    const dependencies = await runtimeExternals(lock);
    const notes = await step("externals", () => stageExternals(app, lock, dependencies, workspace));
    const nodeZip = await step("node", () =>
      windows ? stageNode(NodePath.join(stage, "node"), toolchain.node.version, options["node-zip"]) : stageLinuxNode(NodePath.join(stage, "node")),
    );
    const share = NodePath.join(stage, "share/wonder");
    const native = await step("computer helper", () => stageComputerHelper(share, options["computer-helper"], options["computer-helper-build"]));
    NodeFS.mkdirSync(NodePath.join(stage, "bin"));
    if (windows) NodeFS.writeFileSync(NodePath.join(stage, "bin", "cupola.cmd"), LAUNCHER);
    else NodeFS.writeFileSync(NodePath.join(stage, "bin", "cupola"), LINUX_LAUNCHER, { mode: 0o755 });
    NodeFS.copyFileSync(NodePath.join(ROOT, "scripts/windows/install-host.ps1"), NodePath.join(stage, "install.ps1"));
    NodeFS.copyFileSync(NodePath.join(ROOT, "scripts/windows/PACKAGE.md"), NodePath.join(stage, "README.md"));
    NodeFS.copyFileSync(NodePath.join(ROOT, "LICENSE"), NodePath.join(stage, "LICENSE"));
    // The public installer's uninstaller: it reads install.json and `cupola status --json`, which this layout keeps.
    NodeFS.copyFileSync(NodePath.join(ROOT, "uninstall.ps1"), NodePath.join(stage, "uninstall.ps1"));
    NodeFS.copyFileSync(NodePath.join(T3, "upstream/LICENSE"), NodePath.join(stage, "LICENSE-T3-CODE"));

    const commit = run("git", ["-C", ROOT, "rev-parse", "HEAD"]).trim();
    const files: Record<string, string> = {};
    for (const file of filesUnder(stage)) files[NodePath.relative(stage, file).split(NodePath.sep).join("/")] = sha256(file);
    const manifest = {
      schemaVersion: 1,
      name: "cupola",
      version,
      target: windows ? "windows-x86_64" : "linux-x86_64-verify",
      sourceCommit: commit,
      node: { version: toolchain.node.version, zipSha256: nodeZip },
      t3: JSON.parse(NodeFS.readFileSync(NodePath.join(T3, "upstream.json"), "utf8")) as unknown,
      nativeComputerHelper: native,
      externals: dependencies,
      signed: false,
      files,
    };
    NodeFS.writeFileSync(NodePath.join(stage, "cupola-package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    if (!windows) {
      // Verification only: left unzipped beside the report, never zipped or offered as a release.
      NodeFS.cpSync(stage, NodePath.join(out, stem), { recursive: true, verbatimSymlinks: true });
      process.stdout.write(`Staged ${NodePath.join(out, stem)} for verification on Linux; not a release.\n`);
      return;
    }
    await step("zip", () => zipFolder(stage, artifact));

    const digest = sha256(artifact);
    NodeFS.writeFileSync(`${artifact}.sha256`, `${digest}  ${NodePath.basename(artifact)}\n`);
    const unpacked = Object.keys(files).reduce((sum, file) => sum + NodeFS.statSync(NodePath.join(stage, file)).size, 0);
    const report = {
      artifact: NodePath.basename(artifact),
      sha256: digest,
      zipBytes: NodeFS.statSync(artifact).size,
      unpackedBytes: unpacked,
      files: Object.keys(files).length,
      sourceCommit: commit,
      buildMs: Date.now() - started,
      stepMs: timings,
      externals: notes,
    };
    NodeFS.writeFileSync(NodePath.join(out, "package-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\nPackaged ${artifact}; SHA256 ${digest}. Unsigned; nothing published.\n`);
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
