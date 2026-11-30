// Bundles Cupola's host for the Mac app: the CLI, Cupola's server entry (T3's server inside), T3's two
// sidecar entries and the upgrade runner, as ES modules in one flat folder.
//
//   node distribution/macos/app/bundle.mjs OUT_DIR
//
// Run it with the pinned Node from clients/t3/toolchain.json after `pnpm install --frozen-lockfile` in
// clients/t3 (scripts/package-t3-mac.sh does both). The bundler is the rolldown already in that install.
// Packages that load files from beside themselves (native add-ons, Playwright, Cursor's SDK) stay
// external, exactly as T3's own CLI build keeps them (upstream/scripts/lib/cli-external-packages.ts);
// stage-externals.mjs copies them next to the bundle. A package whose default entry cannot be bundled goes
// to the entry that can (BUNDLE_ALIASES), and the build fails on a chunk that would still require a file
// that is not shipped (unresolvedRequires): clients/t3/cupola/cli/pack/bundleChecks.ts.
//
// The folder is flat on purpose: T3's server finds `bin.mjs` and `claude-history-worker.mjs` beside
// the chunk that asks (provider/DocumentText.ts, orchestration-v2/Adapters/ClaudeAdapterV2.ts), and the
// CLI finds `cli.mjs` and `server.mjs` the same way (clients/t3/cupola/cli/src/layout.ts).
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const repo = NodePath.resolve(here, "../../..");
const t3 = NodePath.join(repo, "clients/t3");
const out = process.argv[2];
if (out === undefined) {
  process.stderr.write("usage: node distribution/macos/app/bundle.mjs OUT_DIR\n");
  process.exit(2);
}

const require = NodeModule.createRequire(NodePath.join(t3, "package.json"));
let rolldownEntry;
try {
  rolldownEntry = NodeModule.createRequire(NodePath.join(t3, "node_modules/.pnpm/node_modules/rolldown/package.json")).resolve("rolldown");
} catch {
  rolldownEntry = require.resolve("rolldown");
}
const { build } = await import(pathToFileURL(rolldownEntry).href);
const { isExternalCliDependency } = await import(
  pathToFileURL(NodePath.join(t3, "upstream/scripts/lib/cli-external-packages.ts")).href
);
const { BUNDLE_ALIASES, unresolvedRequires } = await import(pathToFileURL(NodePath.join(t3, "cupola/cli/pack/bundleChecks.ts")).href);

const entries = {
  cli: NodePath.join(t3, "cupola/cli/src/main.ts"),
  server: NodePath.join(t3, "cupola/server/src/main.ts"),
  bin: NodePath.join(t3, "upstream/apps/server/src/bin.ts"),
  "claude-history-worker": NodePath.join(t3, "upstream/apps/server/src/claude-history-worker.ts"),
  upgrade: NodePath.join(here, "upgrade.ts"),
};

/** The bare package name of an import, or undefined for a relative or absolute one. */
function packageName(id) {
  if (id.startsWith(".") || NodePath.isAbsolute(id) || id.startsWith("\0")) return undefined;
  const parts = id.split("/");
  return id.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

// The release's version, the same one in Info.plist: rpc-core's state.ts reads it as
// `__CUPOLA_RELEASE_VERSION__` (scripts/package-t3-mac.sh exports WONDER_RELEASE_VERSION), and it is what the
// host, the CLI and the update check call this Cupola. A bundle without it would call itself a source checkout.
const releaseVersion = process.env["WONDER_RELEASE_VERSION"];
if (releaseVersion === undefined || !/^[0-9]+([.][0-9]+)*$/.test(releaseVersion)) {
  process.stderr.write("bundle.mjs: set WONDER_RELEASE_VERSION to the build's numeric version\n");
  process.exit(2);
}

// Files Cupola's modules read from the repository at run time, shipped beside the bundle. Each rewrite
// must match exactly, so a moved line fails the build instead of a start.
const ASSETS = [
  {
    module: "/cupola/modules/simulators/src/simulators.ts",
    from: 'new URL("../../../../../../apps/ios/control/rig/", import.meta.url)',
    to: 'new URL("./rig/", import.meta.url)',
    copy: [["apps/ios/control/rig/main.m", "rig/main.m"], ["apps/ios/control/rig/rig.entitlements", "rig/rig.entitlements"]],
  },
];
const assetsApplied = new Set();
const assetsPlugin = {
  name: "cupola-assets",
  transform(code, id) {
    const asset = ASSETS.find((each) => id.endsWith(each.module));
    if (asset === undefined) return null;
    if (!code.includes(asset.from)) throw new Error(`${asset.module} no longer has ${asset.from}; update bundle.mjs ASSETS`);
    assetsApplied.add(asset.module);
    return code.replace(asset.from, asset.to);
  },
};

const externals = new Set();
NodeFS.rmSync(out, { recursive: true, force: true });
const started = Date.now();
await build({
  input: entries,
  platform: "node",
  cwd: t3,
  plugins: [assetsPlugin],
  // Our own entry (upgrade.ts) sits outside clients/t3; its bare imports resolve from the migrate package.
  resolve: {
    modules: ["node_modules", NodePath.join(t3, "cupola/migrate/node_modules"), NodePath.join(t3, "node_modules")],
    alias: { ...BUNDLE_ALIASES },
  },
  external: (id) => {
    if (id.startsWith("node:") || NodeModule.isBuiltin(id)) return true;
    const name = packageName(id);
    if (name !== undefined && isExternalCliDependency(id)) {
      externals.add(name);
      return true;
    }
    return false;
  },
  transform: {
    // T3's build constants: no hosted relay, sign-in or traces in this build (standing orders).
    define: {
      // The CLI's release layout (clients/t3/cupola/cli/src/layout.ts): entries are sibling `.mjs` files.
      __CUPOLA_PACKAGED__: "true",
      __CUPOLA_RELEASE_VERSION__: JSON.stringify(releaseVersion),
      __T3CODE_BUILD_CHANNEL__: JSON.stringify("latest"),
      __T3CODE_TELEMETRY_CHANNEL__: JSON.stringify("dev"),
      __T3CODE_BUILD_RELAY_URL__: JSON.stringify(""),
      __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: JSON.stringify(""),
      __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: JSON.stringify(""),
      __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: JSON.stringify(""),
      __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: JSON.stringify(""),
      __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: JSON.stringify(""),
    },
  },
  logLevel: "warn",
  output: {
    dir: out,
    format: "esm",
    entryFileNames: "[name].mjs",
    chunkFileNames: "[name]-[hash].mjs",
    sourcemap: false,
    minify: false,
  },
});
const unresolved = unresolvedRequires(out);
if (unresolved.length > 0) {
  process.stderr.write(`${unresolved.join("\n")}\n`);
  process.exit(1);
}
for (const asset of ASSETS) {
  if (!assetsApplied.has(asset.module)) throw new Error(`${asset.module} was not bundled; update bundle.mjs ASSETS`);
  for (const [from, to = from] of asset.copy) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(out, to)), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(repo, from), NodePath.join(out, to));
  }
}
NodeFS.writeFileSync(
  NodePath.join(out, "externals.json"),
  `${JSON.stringify([...externals].toSorted(), null, 2)}\n`,
);
process.stdout.write(`Bundled ${Object.keys(entries).join(", ")} into ${out} in ${Date.now() - started} ms; externals: ${[...externals].toSorted().join(", ")}\n`);
