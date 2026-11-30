// @effect-diagnostics nodeBuiltinImport:off -- a launcher for a real host process, plain files and signals.
// @effect-diagnostics globalDate:off globalConsole:off globalTimers:off -- a command-line measurement prints and waits.
/**
 * Says where the host's start time and idle memory go: bench.ts gives the numbers, this gives the
 * reasons. Not a test. It starts Cupola's server (the same way bench.ts does: a throwaway home and
 * data directory, no device, no model) three times and prints, and writes to `<out-dir>`:
 *
 *   start.cpuprofile        the main thread from process start to the ready line (open it in a browser's
 *                           developer tools), summarized: time by phase, by chunk and by function, and a timeline
 *   report.json             Node's diagnostic report at idle: V8's heap, space by space
 *   memory by mapping       /proc/<pid>/smaps at idle, grouped (Linux only)
 *   idle.heapsnapshot       summarized (by kind, by constructor, the largest strings), then deleted
 *                           unless --keep-snapshot: it is about 150 MB
 *   summary.txt             everything printed
 *
 *   node clients/t3/cupola/modules/t3-socket/test/profile.ts <out-dir> [--release DIR] [--bare] [--restart]
 *        [--top 25] [--keep-snapshot]
 *
 * `--release DIR` profiles a built release (bench.ts says which folder); `--bare` leaves out the launch
 * settings (server/src/launch.ts). `--restart` profiles the second start in one data directory, the one
 * a release's compiled-code cache serves (server/src/compileCache.ts), not the first.
 */
import * as NodeFs from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import type { StartedServer } from "../../../server/test/harness.ts";
import { startLaunchedServer } from "../../../server/test/launched.ts";

const args = process.argv.slice(2);
const outDir = args[0];
if (outDir === undefined || outDir.startsWith("--")) {
  console.error("usage: node profile.ts <out-dir> [--release DIR] [--bare] [--restart] [--top 25] [--keep-snapshot]");
  process.exit(2);
}
const flag = (name: string): boolean => args.includes(`--${name}`);
const value = (name: string): string | undefined => (flag(name) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const RELEASE = value("release") === undefined ? undefined : NodePath.resolve(value("release")!);
const BARE = flag("bare");
const RESTART = flag("restart");
const TOP = Number(value("top") ?? 25);
const OUT = NodePath.resolve(outDir);
NodeFs.mkdirSync(OUT, { recursive: true });

const lines: Array<string> = [];
const say = (text = ""): void => {
  lines.push(text);
  console.log(text);
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const mb = (bytes: number): string => `${(bytes / 1048576).toFixed(1).padStart(8)} MB`;
const ms = (micros: number): string => `${(micros / 1000).toFixed(1).padStart(8)} ms`;
const add = (into: Map<string, number>, key: string, amount: number): void => void into.set(key, (into.get(key) ?? 0) + amount);
const largest = (from: Map<string, number>, count: number): Array<[string, number]> => [...from].toSorted((a, b) => b[1] - a[1]).slice(0, count);

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/** One start in `scratch` (a new one when undefined), as bench.ts starts it. */
async function start(scratch: string | undefined, nodeArgs: ReadonlyArray<string>): Promise<StartedServer> {
  const directory = scratch ?? NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-t3-profile-"));
  const port = await freePort();
  return startLaunchedServer({
    scratch: directory,
    nodeArgs,
    launchSettings: !BARE,
    ...(RELEASE === undefined ? {} : { release: RELEASE }),
    env: {
      CUPOLA_T3_SOCKET: "1",
      T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_OTEL_SDK_DISABLED: "true",
      WONDER_LOOPBACK_CAPABILITY: "0123456789abcdef0123456789abcdef0123456789abcdef",
      WONDER_DATA_DIR: NodePath.join(directory, "cupola-data"),
      WONDER_LISTEN_ADDR: `127.0.0.1:${port}`,
      WONDER_PUBLIC_ORIGIN: "https://wonder.example.ts.net",
    },
  });
}

/** A data directory a release has started in once already, when `--restart` asks for the second start. */
async function scratchFor(): Promise<string | undefined> {
  if (!RESTART) return undefined;
  const first = await start(undefined, []);
  await sleep(1000);
  await first.terminate();
  return first.scratch;
}

async function waitForFile(directory: string, suffix: string, what: string): Promise<string> {
  const deadline = Date.now() + 120_000;
  let size = -1;
  for (;;) {
    const found = NodeFs.existsSync(directory) ? NodeFs.readdirSync(directory).find((name) => name.endsWith(suffix)) : undefined;
    if (found !== undefined) {
      // Written in pieces: done when its size stops changing.
      const now = NodeFs.statSync(NodePath.join(directory, found)).size;
      if (now > 0 && now === size) return NodePath.join(directory, found);
      size = now;
    }
    if (Date.now() > deadline) throw new Error(`no ${what} in ${directory} after 120000 ms`);
    await sleep(500);
  }
}

// ------------------------------------------------------------------------------------ the start's CPU profile

interface ProfileNode {
  readonly id: number;
  readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number };
  readonly children?: ReadonlyArray<number>;
}
interface CpuProfile {
  readonly nodes: ReadonlyArray<ProfileNode>;
  readonly samples: ReadonlyArray<number>;
  readonly timeDeltas: ReadonlyArray<number>;
  readonly startTime: number;
  readonly endTime: number;
}

function summarizeCpuProfile(path: string, readyAfterMs: number): void {
  const profile = JSON.parse(NodeFs.readFileSync(path, "utf8")) as CpuProfile;
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const file = (node: ProfileNode): string => NodePath.basename(node.callFrame.url) || `(${node.callFrame.functionName || "native"})`;
  const label = (node: ProfileNode): string => `${node.callFrame.functionName || "(anonymous)"} ${NodePath.basename(node.callFrame.url) || "(native)"}:${node.callFrame.lineNumber + 1}`;
  // What a sample was doing for the timeline: the nearest frame in a chunk of ours or in Node's loader.
  const doing = (id: number): string => {
    for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
      const node = nodes.get(at)!;
      const name = node.callFrame.functionName;
      if (name === "(idle)" || name === "(garbage collector)" || name === "(program)") return name;
      const base = NodePath.basename(node.callFrame.url);
      if (name === "compileSourceTextModule" || name === "spawnSync") return name;
      if (/\.(mjs|ts|js)$/.test(base) && !/^(Effect|Stream|Schema)[-.]/.test(base) && !node.callFrame.url.startsWith("node:")) return `${name || "(module)"} ${base}:${node.callFrame.lineNumber + 1}`;
    }
    return label(nodes.get(id)!);
  };
  // Which part of a start a sample belongs to, from its whole stack.
  const phase = (id: number): string => {
    let evaluating = false;
    for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
      const { functionName: name, url, lineNumber } = nodes.get(at)!.callFrame;
      if (at === id && (name === "(idle)" || name === "(garbage collector)" || name === "(program)")) return name === "(idle)" ? "idle (waiting for a file, a child process or a thread)" : name === "(program)" ? "Node itself" : "garbage collection";
      if (name === "compileSourceTextModule" || name === "ModuleWrap" || name === "compileForInternalLoader") return "compiling the chunks, or reading their compiled-code cache";
      // A module's top level is an unnamed function at the first line of its file.
      if (name === "" && lineNumber === 0 && url.startsWith("file:")) evaluating = true;
    }
    return evaluating ? "evaluating modules (their top-level code: schemas, layers, tables)" : "running (T3's and Cupola's services starting)";
  };
  const byPhase = new Map<string, number>();
  const byFile = new Map<string, number>();
  const byFunction = new Map<string, number>();
  const buckets = new Map<number, Map<string, number>>();
  const BUCKET_MS = 100;
  // The profile also covers the shutdown; only the time to the ready line is the start.
  const until = readyAfterMs * 1000;
  let elapsed = 0;
  let total = 0;
  for (let index = 0; index < profile.samples.length; index += 1) {
    const delta = profile.timeDeltas[index] ?? 0;
    elapsed += delta;
    if (elapsed > until) break;
    const node = nodes.get(profile.samples[index]!)!;
    total += delta;
    add(byPhase, phase(node.id), delta);
    add(byFile, file(node), delta);
    add(byFunction, label(node), delta);
    const bucket = Math.floor(elapsed / 1000 / BUCKET_MS);
    if (!buckets.has(bucket)) buckets.set(bucket, new Map());
    add(buckets.get(bucket)!, doing(node.id), delta);
  }
  say(`Start CPU profile, main thread, process start to the ready line (${readyAfterMs.toFixed(0)} ms with the profiler on; it slows the start): ${NodePath.relative(process.cwd(), path)}`);
  say(`\n  by phase`);
  for (const [name, micros] of largest(byPhase, 8)) say(`  ${ms(micros)} ${((100 * micros) / total).toFixed(1).padStart(5)}%  ${name}`);
  say(`\n  self time by file`);
  for (const [name, micros] of largest(byFile, TOP)) say(`  ${ms(micros)} ${((100 * micros) / total).toFixed(1).padStart(5)}%  ${name}`);
  say(`\n  self time by function`);
  for (const [name, micros] of largest(byFunction, TOP)) say(`  ${ms(micros)} ${((100 * micros) / total).toFixed(1).padStart(5)}%  ${name}`);
  say(`\n  timeline, ${BUCKET_MS} ms steps: idle share, then what the thread was in (ms)`);
  for (const [bucket, doingNow] of [...buckets].toSorted((a, b) => a[0] - b[0])) {
    const all = [...doingNow.values()].reduce((sum, micros) => sum + micros, 0);
    const idle = doingNow.get("(idle)") ?? 0;
    doingNow.delete("(idle)");
    const top = largest(doingNow, 3).map(([name, micros]) => `${name} ${(micros / 1000).toFixed(0)}`);
    say(`  ${String(bucket * BUCKET_MS).padStart(6)} ms  idle ${((100 * idle) / all).toFixed(0).padStart(3)}%  ${top.join(", ")}`);
  }
}

// ------------------------------------------------------------------------------------ memory at idle

function summarizeMappings(pid: number): void {
  if (process.platform !== "linux") {
    say("Memory by mapping: only on Linux (/proc/<pid>/smaps).");
    return;
  }
  const groups = new Map<string, number>();
  let group = "";
  for (const line of NodeFs.readFileSync(`/proc/${pid}/smaps`, "utf8").split("\n")) {
    const header = /^[0-9a-f]+-[0-9a-f]+ (\S+) \S+ \S+ \S+\s*(.*)$/.exec(line);
    if (header !== null) {
      const [, permissions, path] = header;
      group = path === "" ? `anonymous ${permissions} (V8's heaps, thread stacks, large allocations)` : path!.startsWith("[") ? (path === "[heap]" ? "[heap] (malloc)" : path!) : `file ${permissions!.includes("x") ? "code " : "data "}${NodePath.basename(path!)}`;
    } else if (line.startsWith("Rss:")) add(groups, group, Number(line.split(/\s+/)[1]) * 1024);
  }
  const total = [...groups.values()].reduce((sum, bytes) => sum + bytes, 0);
  const file = [...groups].filter(([name]) => name.startsWith("file ")).reduce((sum, [, bytes]) => sum + bytes, 0);
  say(`Resident memory at idle by mapping: ${mb(total).trim()} (${mb(file).trim()} of it file-backed: the Node binary and libraries)`);
  for (const [name, bytes] of largest(groups, 8)) say(`  ${mb(bytes)}  ${name}`);
}

interface HeapSpaces {
  readonly totalCommittedMemory: number;
  readonly usedMemory: number;
  readonly externalMemory?: number;
  readonly heapSpaces: Record<string, { readonly memorySize: number; readonly used: number }>;
}

function summarizeReport(path: string): void {
  const report = JSON.parse(NodeFs.readFileSync(path, "utf8")) as { readonly javascriptHeap: HeapSpaces; readonly workers?: ReadonlyArray<{ readonly javascriptHeap: HeapSpaces }> };
  const heap = report.javascriptHeap;
  say(`V8's heap at idle, main thread: ${mb(heap.totalCommittedMemory).trim()} held, ${mb(heap.usedMemory).trim()} in use, ${mb(heap.externalMemory ?? 0).trim()} outside it (buffers)`);
  for (const [name, space] of Object.entries(heap.heapSpaces)) {
    if (space.memorySize >= 1048576) say(`  ${mb(space.memorySize)} held ${mb(space.used)} in use  ${name}`);
  }
  const workers = report.workers ?? [];
  const held = workers.reduce((sum, worker) => sum + worker.javascriptHeap.totalCommittedMemory, 0);
  say(`  ${workers.length} worker threads (T3's SQLite readers and its checkpointer) hold ${mb(held).trim()} of V8 heap more`);
}

function summarizeHeapSnapshot(path: string): void {
  const snapshot = JSON.parse(NodeFs.readFileSync(path, "utf8")) as {
    readonly snapshot: { readonly meta: { readonly node_fields: ReadonlyArray<string>; readonly node_types: ReadonlyArray<ReadonlyArray<string> | string> } };
    readonly nodes: ReadonlyArray<number>;
    readonly strings: ReadonlyArray<string>;
  };
  const fields = snapshot.snapshot.meta.node_fields;
  const types = snapshot.snapshot.meta.node_types[0] as ReadonlyArray<string>;
  const [typeAt, nameAt, sizeAt] = [fields.indexOf("type"), fields.indexOf("name"), fields.indexOf("self_size")];
  const byKind = new Map<string, number>();
  const byName = new Map<string, number>();
  const strings: Array<[number, string]> = [];
  let total = 0;
  for (let at = 0; at < snapshot.nodes.length; at += fields.length) {
    const kind = types[snapshot.nodes[at + typeAt]!]!;
    const name = snapshot.strings[snapshot.nodes[at + nameAt]!]!;
    const size = snapshot.nodes[at + sizeAt]!;
    total += size;
    add(byKind, kind, size);
    if (kind === "string" || kind === "concatenated string" || kind === "sliced string") {
      if (size >= 100_000) strings.push([size, name.slice(0, 72).replaceAll(/\s+/g, " ")]);
    } else add(byName, `${kind}: ${name.slice(0, 60) || "(no name)"}`, size);
  }
  say(`Heap snapshot at idle, by self size: ${mb(total).trim()} in ${snapshot.nodes.length / fields.length} objects`);
  say(`\n  by kind`);
  for (const [kind, bytes] of largest(byKind, 10)) say(`  ${mb(bytes)}  ${kind}`);
  say(`\n  by kind and constructor (strings apart)`);
  for (const [name, bytes] of largest(byName, TOP)) say(`  ${mb(bytes)}  ${name}`);
  const big = strings.toSorted((a, b) => b[0] - a[0]);
  say(`\n  strings of 100 kB or more: ${big.length}, ${mb(big.reduce((sum, [size]) => sum + size, 0)).trim()} (a loaded chunk's source text is one string)`);
  for (const [size, text] of big.slice(0, Math.min(TOP, 14))) say(`  ${mb(size)}  ${JSON.stringify(text)}`);
}

// ------------------------------------------------------------------------------------ the three starts

const scratches: Array<string> = [];
let live: StartedServer | undefined;
let failed = false;
try {
  say(`Host profile, ${new Date().toISOString()}`);
  say(`  server: ${RELEASE === undefined ? "source (cupola/server/src/main.ts)" : `release ${RELEASE}`}; launch settings ${BARE ? "off (--bare)" : "on"}; ${RESTART ? "second start in a data directory" : "first start, empty data directory"}`);
  say(`  machine: ${NodeOs.cpus()[0]?.model ?? "unknown"}, ${NodeOs.cpus().length} cores, ${Math.round(NodeOs.totalmem() / 2 ** 30)} GB; Node ${process.version} runs this tool\n`);

  // 1. The start, profiled. Node writes the profile when the process ends.
  const profiles = NodePath.join(OUT, "cpu");
  NodeFs.rmSync(profiles, { recursive: true, force: true });
  let scratch = await scratchFor();
  let began = performance.now();
  live = await start(scratch, ["--cpu-prof", `--cpu-prof-dir=${profiles}`, "--cpu-prof-interval=200"]);
  const readyAfterMs = performance.now() - began;
  scratches.push(live.scratch);
  await live.terminate();
  // The main thread's is the first written name; workers follow with their own thread ids.
  await waitForFile(profiles, ".cpuprofile", "CPU profile");
  const mainProfile = NodeFs.readdirSync(profiles).filter((name) => /\.0\.\d+\.cpuprofile$/.test(name))[0];
  if (mainProfile === undefined) throw new Error(`no main-thread profile in ${profiles}`);
  NodeFs.renameSync(NodePath.join(profiles, mainProfile), NodePath.join(OUT, "start.cpuprofile"));
  NodeFs.rmSync(profiles, { recursive: true, force: true });
  summarizeCpuProfile(NodePath.join(OUT, "start.cpuprofile"), readyAfterMs);

  // 2. Idle: where the resident memory is, and V8's own account of its heap.
  const reports = NodePath.join(OUT, "report");
  NodeFs.rmSync(reports, { recursive: true, force: true });
  NodeFs.mkdirSync(reports, { recursive: true });
  scratch = await scratchFor();
  began = performance.now();
  live = await start(scratch, ["--report-on-signal", "--report-signal=SIGUSR2", `--report-directory=${reports}`, "--report-compact"]);
  scratches.push(live.scratch);
  say(`\nIdle memory, 5 s after a start that took ${(performance.now() - began).toFixed(0)} ms`);
  await sleep(5000);
  summarizeMappings(live.child.pid!);
  process.kill(live.child.pid!, "SIGUSR2");
  const report = await waitForFile(reports, ".json", "diagnostic report");
  NodeFs.renameSync(report, NodePath.join(OUT, "report.json"));
  NodeFs.rmSync(reports, { recursive: true, force: true });
  summarizeReport(NodePath.join(OUT, "report.json"));
  await live.terminate();

  // 3. Idle: what is in the heap.
  const snapshots = NodePath.join(OUT, "heap");
  NodeFs.rmSync(snapshots, { recursive: true, force: true });
  NodeFs.mkdirSync(snapshots, { recursive: true });
  scratch = await scratchFor();
  live = await start(scratch, ["--heapsnapshot-signal=SIGUSR2", `--diagnostic-dir=${snapshots}`]);
  scratches.push(live.scratch);
  await sleep(5000);
  process.kill(live.child.pid!, "SIGUSR2");
  const snapshot = await waitForFile(snapshots, ".heapsnapshot", "heap snapshot");
  await live.terminate();
  say("");
  summarizeHeapSnapshot(snapshot);
  if (flag("keep-snapshot")) NodeFs.renameSync(snapshot, NodePath.join(OUT, "idle.heapsnapshot"));
  NodeFs.rmSync(snapshots, { recursive: true, force: true });
} catch (error) {
  failed = true;
  console.error(error);
  lines.push(String(error));
  if (live !== undefined) lines.push(live.output().slice(-3000));
} finally {
  await live?.terminate();
  for (const scratch of new Set(scratches)) NodeFs.rmSync(scratch, { recursive: true, force: true });
  NodeFs.writeFileSync(NodePath.join(OUT, "summary.txt"), `${lines.join("\n")}\n`);
  console.log(`\nwrote ${NodePath.join(OUT, "summary.txt")}`);
}
process.exit(failed ? 1 : 0);
