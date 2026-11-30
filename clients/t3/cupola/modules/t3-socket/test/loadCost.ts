// @effect-diagnostics nodeBuiltinImport:off -- a launcher for plain Node processes.
// @effect-diagnostics globalConsole:off -- a command-line measurement prints.
/**
 * Says what each part of T3's server costs to load: time, and heap that stays. Not a test. profile.ts
 * says where a start's time and memory go by chunk; this says which of T3's packages put them there,
 * so a change that loads one later (or not at all) can be sized before it is made.
 *
 *   node clients/t3/cupola/modules/t3-socket/test/loadCost.ts [--runs 3]
 *
 * Each part is imported after the ones above it, in one process, so code two parts share counts for
 * the first. From source: Node strips the types at import, so the times are above a release's (about
 * double); the proportions are what to read. Nothing is started: importing T3's layers runs none.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

/** Where T3's server resolves its packages from. */
const SERVER = NodePath.resolve(import.meta.dirname, "../../../../upstream/apps/server");

const PARTS: ReadonlyArray<readonly [name: string, modules: ReadonlyArray<string>]> = [
  ["Effect and the Node platform layer", ["effect/Effect", "effect/Schema", "effect/Layer", "effect/Stream", "@effect/platform-node/NodeServices", "@effect/platform-node/NodeHttpServer"]],
  ["T3's contracts (every schema of its wire protocol)", ["@t3tools/contracts", "@t3tools/contracts/settings", "@t3tools/contracts/relay"]],
  ["Codex app-server protocol (generated schemas)", ["effect-codex-app-server/client"]],
  ["ACP protocol (generated schemas, both versions)", ["effect-acp/client", "effect-acp/agent"]],
  [
    "ACP providers: registry, Grok, Kiro, Fx, Muse",
    ["@t3tools/provider-acp-registry/server", "@t3tools/provider-grok/server", "@t3tools/provider-kiro/server", "@t3tools/provider-fx/server", "@t3tools/provider-muse/server"],
  ],
  ["Claude agent SDK", ["@anthropic-ai/claude-agent-sdk"]],
  ["OpenCode provider with its SDK and schemas", ["@t3tools/provider-opencode/server"]],
  ["Cursor and Pi providers", ["@t3tools/provider-cursor/server", "@t3tools/provider-pi/server"]],
  [
    "Source control: GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, GitCafe, Cursor",
    ["github", "gitlab", "bitbucket", "azure-devops", "forgejo", "gitcafe", "cursor-origin"].map((name) => `@t3tools/source-control-${name}/server/driver`),
  ],
  ["Everything else in T3's server (src/server.ts)", ["./src/server.ts"]],
];

/** Runs in a Node of its own, in T3's server folder, so every name resolves as the server resolves it. */
const CHILD = `
const parts = JSON.parse(process.argv[1]);
const heap = () => { globalThis.gc(); globalThis.gc(); return process.memoryUsage().heapUsed; };
const rows = [];
let before = heap();
for (const [, modules] of parts) {
  const started = performance.now();
  for (const name of modules) await import(name.startsWith("./") ? new URL(name, "file://" + process.cwd() + "/").href : name);
  const ms = performance.now() - started;
  const after = heap();
  rows.push({ ms, bytes: after - before });
  before = after;
}
console.log(JSON.stringify(rows));
`;

const runsAt = process.argv.indexOf("--runs");
const RUNS = runsAt === -1 ? 3 : Number(process.argv[runsAt + 1]);

const runs: Array<ReadonlyArray<{ readonly ms: number; readonly bytes: number }>> = [];
for (let run = 0; run < RUNS; run += 1) {
  const child = NodeChildProcess.spawnSync(process.execPath, ["--expose-gc", "--no-warnings", "--input-type=module", "-e", CHILD, JSON.stringify(PARTS)], {
    cwd: SERVER,
    encoding: "utf8",
    // Nothing of the caller's reaches T3's modules: they read their switches while they load.
    env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", T3CODE_TELEMETRY_ENABLED: "false", T3CODE_OTEL_SDK_DISABLED: "true" },
    timeout: 120_000,
  });
  if (child.status !== 0) {
    console.error(child.stderr.slice(-3000));
    process.exit(1);
  }
  runs.push(JSON.parse(child.stdout.trim().split("\n").at(-1)!));
}

const middle = (values: ReadonlyArray<number>): number => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
const rows = PARTS.map(([name], at) => ({ name, ms: Math.min(...runs.map((run) => run[at]!.ms)), mb: middle(runs.map((run) => run[at]!.bytes)) / 1048576 }));
const totalMs = rows.reduce((sum, row) => sum + row.ms, 0);
const totalMb = rows.reduce((sum, row) => sum + row.mb, 0);
console.log(`Load cost of T3's server by part, from source, Node ${process.version}: fastest of ${RUNS} runs, and the heap that stays after a full collection (middle run)`);
for (const row of rows) {
  console.log(`  ${row.ms.toFixed(0).padStart(6)} ms ${((100 * row.ms) / totalMs).toFixed(0).padStart(3)}%  ${row.mb.toFixed(1).padStart(6)} MB ${((100 * row.mb) / totalMb).toFixed(0).padStart(3)}%  ${row.name}`);
}
console.log(`  ${totalMs.toFixed(0).padStart(6)} ms       ${totalMb.toFixed(1).padStart(6)} MB       all of it`);
