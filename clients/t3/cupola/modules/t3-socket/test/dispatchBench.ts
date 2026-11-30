// @effect-diagnostics nodeBuiltinImport:off -- a launcher for a real host process, plain files and child processes.
// @effect-diagnostics globalDate:off globalConsole:off globalTimers:off globalFetch:off -- a command-line measurement prints and waits.
/**
 * Measures how long a send takes to be accepted (T3's `orchestration.dispatchCommand` with a
 * `message.dispatch`), from a paired phone on the sealed channel through `t3.socket`, on a throwaway
 * host that holds many chats and one long chat. Not a test: it prints numbers and writes JSON.
 * No model is called unless `--provider` names one (T3's free replay agent plays the turns).
 *
 *   node dispatchBench.ts seed <work> [--chats 320] [--turns 200]
 *       starts a host in <work> and fills it with seedHost.ts; writes <work>/seed.json. Copy <work>
 *       somewhere as the template once it ends.
 *   node dispatchBench.ts run <work> <out.json> --template <dir> [--sends 10] [--load 0] [--label idle]
 *       [--cpu-prof <dir>] [--overlap] [--provider devReplay --model multi-turn] [--new-chat]
 *       [--passes 1] [--then-new-chat] [--pause-ms 0] [--providers-path DIRS] [--as-phone] [--project-root DIR] [--sample N] [--host-env NAME=VALUE] [--plain-t3 CHECKOUT] [--probe]
 *       `--plain-t3 CHECKOUT` runs T3's own `serve` from a checkout of T3 Code on the same data, with
 *       none of Cupola's code, and sends on T3's own socket: what is T3's and what is Cupola's.
 *       `--probe` adds a second device that only reads (`server.getConfig` every 100 ms): `probeMs`
 *       is how long the host's other clients wait meanwhile.
 *       `--sample N` (macOS) records the host's thread stacks for N seconds from the first send.
 *       `--project-root DIR` makes a Project on DIR; new chats (`--new-chat`) are then made there.
 *       `--as-phone` builds the command as the phone app does (no model named, `deliveryIntent: auto`).
 *   node dispatchBench.ts run <work> <out.json> --live-seed 320,200 [the same options]
 *       starts on an empty <work> and makes the chats in the host process that is then measured.
 *       replaces <work> with the template (the chats' folders are recorded by path, so the host always
 *       runs in <work>), starts the host, pairs a phone, opens the shell and the long chat as the
 *       phone does, and sends. `--load N` runs N busy processes (`yes > /dev/null`) meanwhile;
 *       `--io-load N` runs N processes that rewrite a 32 MB file and flush it to the drive
 *       (`--io-kind fullfsync`, the default), `fsync` it, or just write it (`none`).
 *       `--overlap` sends without waiting for the previous run to end. `--passes N` repeats the
 *       phone's part N times on the one host, each on a new sealed connection (a launch of the app);
 *       `--then-new-chat` adds a send in a new chat to each pass; `--new-chat` sends only there.
 *
 *   node dispatchBench.ts table <folder of out.json files>
 *       the runs as Markdown tables, a row per `--label`.
 *   node dispatchBench.ts trace <server.trace.ndjson or a host's userdata/logs> [--over 500]
 *       every message.dispatch in any T3 trace, and what ran during the slow ones.
 *
 * Per send it records, on one clock (this computer's):
 *   clientMs    the phone's `t3.send` of the Request until T3's `Exit` reached the phone
 *   ackMs       until the host answered `t3.send` (the frame was handed to T3's socket)
 *   spanMs      T3's own span `ws.rpc.orchestration.dispatchCommand` (from T3's trace file)
 *   inboundMs   the phone's send until that span began: the sealed channel, the host's frame path,
 *               the loopback socket and T3's decoding
 *   outboundMs  that span's end until the `Exit` reached the phone
 * and, for the slowest sends, the spans that ran meanwhile, from the trace.
 */
import * as ChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { HostKeyFile } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";

import { publicJwk, signChallenge } from "../../../api/test/helpers.ts";
import { challengeOf, phoneCode } from "../../pairing/test/routeHelpers.ts";
import { HERMETIC_PATH, startServer, type StartedServer } from "../../../server/test/harness.ts";
import { connectSealed, openT3, type T3Socket } from "./sealedClient.ts";

const ORIGIN = "https://wonder.example.ts.net";
const AUTHORITY = ORIGIN.slice("https://".length);
const CAPABILITY = NodeCrypto.randomBytes(24).toString("hex");
const KEY = { scalar: new Uint8Array(32).fill(47) };
const SEED = NodePath.resolve(import.meta.dirname, "seedHost.ts");

const args = process.argv.slice(2);
const mode = args[0];
const work = args[1] === undefined ? undefined : NodePath.resolve(args[1]);
const usage = (): never => {
  console.error(
    "usage: node dispatchBench.ts seed <work> [--chats 320] [--turns 200]\n       node dispatchBench.ts run <work> <out.json> --template <dir> | --live-seed 320,200 [options: see the file's header]\n       node dispatchBench.ts table <folder of out.json files>\n       node dispatchBench.ts trace <server.trace.ndjson or logs folder> [--over 500]",
  );
  process.exit(2);
};
if (!["seed", "run", "table", "trace"].includes(String(mode)) || work === undefined) usage();
const option = (name: string, fallback: string): string => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? fallback : String(args[at + 1]);
};
const flag = (name: string): boolean => args.includes(`--${name}`);
// An option this file does not know is refused: a misspelt or unsplit one (a shell that passes
// "--io-load 6" as one word) would otherwise measure something other than what its label says.
const VALUED = ["chats", "turns", "template", "live-seed", "sends", "load", "io-load", "io-kind", "label", "cpu-prof", "provider", "model", "passes", "pause-ms", "providers-path", "project-root", "sample", "host-env", "plain-t3", "over"];
const SWITCHES = ["overlap", "new-chat", "then-new-chat", "as-phone", "probe"];
for (let at = 2; at < args.length; at += 1) {
  const name = args[at]!.startsWith("--") ? args[at]!.slice(2) : undefined;
  if (name !== undefined && VALUED.includes(name) && args[at + 1] !== undefined) at += 1;
  else if (name === undefined ? at > (mode === "run" ? 2 : 1) : !SWITCHES.includes(name)) {
    console.error(`dispatchBench.ts: unknown or incomplete argument: ${JSON.stringify(args[at])}`);
    process.exit(2);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Milliseconds since the epoch with sub-millisecond steps, comparable with T3's span start times. */
const clock = (): number => performance.timeOrigin + performance.now();
const round = (value: number): number => Math.round(value * 100) / 100;
const quantile = (sorted: ReadonlyArray<number>, q: number): number =>
  sorted.length === 0 ? Number.NaN : sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
const summary = (samples: ReadonlyArray<number>) => {
  const sorted = samples.filter((value) => !Number.isNaN(value)).toSorted((a, b) => a - b);
  return { runs: sorted.length, median: round(quantile(sorted, 0.5)), p90: round(quantile(sorted, 0.9)), min: round(sorted[0] ?? Number.NaN), max: round(sorted.at(-1) ?? Number.NaN) };
};

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

function cupola(port: number, method: string, path: string, as: "owner" | "phone", body?: unknown): Promise<{ readonly status: number; readonly json: unknown }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const request = NodeHttp.request({ host: "127.0.0.1", port, method, path, agent: false, timeout: 30_000 }, (response) => {
      const chunks: Array<Buffer> = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const answer = Buffer.concat(chunks).toString("utf8");
        let json: unknown;
        try {
          json = answer === "" ? undefined : JSON.parse(answer);
        } catch {
          json = answer;
        }
        resolve({ status: response.statusCode ?? 0, json });
      });
    });
    if (as === "owner") request.setHeader("x-wonder-loopback-capability", CAPABILITY);
    else {
      request.setHeader("host", AUTHORITY);
      request.setHeader("origin", ORIGIN);
    }
    if (text !== undefined) request.setHeader("content-type", "application/json");
    request.on("timeout", () => request.destroy(new Error(`${method} ${path} timed out after 30000 ms`)));
    request.on("error", reject);
    request.end(text);
  });
}

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;
const must = (answer: { readonly status: number; readonly json: unknown }, status: number, what: string): unknown => {
  if (answer.status !== status) throw new Error(`${what}: HTTP ${answer.status} ${JSON.stringify(answer.json)}`);
  return answer.json;
};

const dataDir = NodePath.join(work!, "cupola-data");
const baseDir = NodePath.join(dataDir, "t3");
const start = async (nodeArgs: ReadonlyArray<string> = []): Promise<{ readonly server: StartedServer; readonly port: number }> => {
  const port = await freePort();
  const server = await startServer({
    scratch: work!,
    baseDir,
    nodeArgs,
    env: {
      CUPOLA_T3_SOCKET: "1",
      WONDER_LOOPBACK_CAPABILITY: CAPABILITY,
      WONDER_DATA_DIR: dataDir,
      WONDER_LISTEN_ADDR: `127.0.0.1:${port}`,
      WONDER_PUBLIC_ORIGIN: ORIGIN,
      ...hostEnvironment(),
    },
  });
  return { server, port };
};

/** What the measurement needs of a started server, Cupola's entry or T3's own. */
interface Host {
  readonly pid: number;
  readonly output: () => string;
  readonly terminate: () => Promise<unknown>;
}

const hostEnvironment = (): Record<string, string> => ({
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_OTEL_SDK_DISABLED: "true",
  // `--host-env NAME=VALUE`: one more variable for the host (a diagnostic switch under test).
  ...(option("host-env", "").includes("=") ? { [option("host-env", "").split("=")[0]!]: option("host-env", "").split("=").slice(1).join("=") } : {}),
  // `--providers-path DIRS` lets T3 find the provider programs installed there (claude, codex), as on
  // a real computer; it then runs them to check versions and sign-in. Without it none is found.
  ...(option("providers-path", "") === "" ? {} : { PATH: [HERMETIC_PATH, option("providers-path", "")].join(NodePath.delimiter) }),
});

/**
 * T3's own server from a checkout of T3 Code (`t3 serve`), with none of Cupola's code: the same
 * data directory, T3's own socket. For telling what is T3's from what is Cupola's.
 */
async function startPlain(checkout: string, nodeArgs: ReadonlyArray<string>): Promise<{ readonly host: Host; readonly origin: string; readonly token: string }> {
  const bin = NodePath.join(NodePath.resolve(checkout), "apps", "server", "src", "bin.ts");
  const port = await freePort();
  const home = NodePath.join(work!, "home");
  NodeFs.mkdirSync(home, { recursive: true });
  const env = { PATH: HERMETIC_PATH, HOME: home, ...hostEnvironment() };
  const child = ChildProcess.spawn(process.execPath, [...nodeArgs, bin, "serve", "--base-dir", baseDir, "--port", String(port), "--host", "127.0.0.1", "--no-browser"], { cwd: work!, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const terminate = async (): Promise<number | null> => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    try {
      return await exited;
    } finally {
      clearTimeout(timer);
    }
  };
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    const up = await fetch(`${origin}/.well-known/t3/environment`, { signal: AbortSignal.timeout(2000) }).then(
      (response) => response.ok,
      () => false,
    );
    if (up) break;
    if (child.exitCode !== null || Date.now() > deadline) {
      await terminate();
      throw new Error(`T3's server did not start in 90000 ms; output:\n${output.slice(-3000)}`);
    }
    await sleep(100);
  }
  const issued = ChildProcess.spawnSync(process.execPath, [bin, "auth", "session", "issue", "--base-dir", baseDir, "--token-only"], { cwd: work!, env, encoding: "utf8", timeout: 60_000 });
  const token = issued.stdout.split("\n").filter((line) => line.trim() !== "").at(-1)?.trim() ?? "";
  if (issued.status !== 0 || token === "") {
    await terminate();
    throw new Error(`no T3 session: ${issued.stderr.slice(-800)}`);
  }
  return { host: { pid: child.pid!, output: () => output, terminate }, origin, token };
}

/** T3's own socket with the session `token`, behind the interface the sealed channel's has. */
async function openDirect(origin: string, token: string): Promise<{ readonly socket: T3Socket; readonly close: () => Promise<void> }> {
  const issued = await fetch(`${origin}/api/auth/websocket-ticket`, { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!issued.ok) throw new Error(`no WebSocket ticket: HTTP ${issued.status}`);
  const { ticket } = (await issued.json()) as { readonly ticket: string };
  const url = new URL("/ws", origin.replace(/^http/, "ws"));
  url.searchParams.set("orchestrationProtocol", "2");
  url.searchParams.set("wsTicket", ticket);
  const ws = new WebSocket(url.href);
  const frames: Array<Record<string, unknown>> = [];
  const streams = new Map<string, Array<unknown>>();
  let wake: () => void = () => undefined;
  let next = 1;
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    frames.push(frame);
    if (frame["_tag"] === "Chunk") {
      const requestId = String(frame["requestId"]);
      streams.get(requestId)?.push(...(frame["values"] as ReadonlyArray<unknown>));
      // Effect RPC's flow control: the next chunk comes once this one is acknowledged.
      ws.send(JSON.stringify({ _tag: "Ack", requestId }));
    }
    wake();
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("T3's socket failed to open")));
  });
  const until: T3Socket["until"] = async (probe, what, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = probe();
      if (found !== undefined) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`${what}: not within ${timeoutMs} ms; last frames: ${JSON.stringify(frames.slice(-3)).slice(0, 1500)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  };
  const sendFrame: T3Socket["sendFrame"] = (frame) => {
    ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
    return Promise.resolve({ result: {} });
  };
  const socket: T3Socket = {
    id: "direct",
    frames,
    sendFrame,
    until,
    request: async (tag, payload, headers = []) => {
      const requestId = `r${next}`;
      next += 1;
      await sendFrame({ _tag: "Request", id: requestId, tag, payload, headers });
      return until(() => frames.find((frame) => frame["_tag"] === "Exit" && frame["requestId"] === requestId), `the Exit of ${tag}`);
    },
    stream: async (tag, payload) => {
      const values: Array<unknown> = [];
      const requestId = `r${next}`;
      next += 1;
      streams.set(requestId, values);
      await sendFrame({ _tag: "Request", id: requestId, tag, payload, headers: [] });
      return { requestId, values };
    },
    closedWith: () => undefined,
  };
  return {
    socket,
    close: () =>
      new Promise<void>((resolve) => {
        ws.addEventListener("close", () => resolve());
        ws.close();
      }),
  };
}

async function seed(): Promise<number> {
  NodeFs.mkdirSync(work!, { recursive: true });
  const { server } = await start();
  try {
    const child = ChildProcess.spawnSync(process.execPath, [SEED, dataDir, "--chats", option("chats", "320"), "--turns", option("turns", "200")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 3 * 60 * 60 * 1000,
    });
    process.stdout.write(child.stdout);
    if (child.status !== 0) return child.status ?? 1;
    const last = child.stdout.trim().split("\n").at(-1)!;
    NodeFs.writeFileSync(NodePath.join(work!, "seed.json"), `${last}\n`);
    return 0;
  } finally {
    await server.terminate();
  }
}

interface Span {
  readonly name: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly startTimeUnixNano: string;
  readonly durationMs: number;
  readonly attributes?: Record<string, unknown>;
}

const parseSpan = (line: string): Span | undefined => {
  try {
    return JSON.parse(line) as Span;
  } catch {
    // A line cut by the trace file's rotation.
    return undefined;
  }
};

/** The spans of T3's trace: one file, or every `server.trace.ndjson*` of a logs folder. */
function readSpans(from: string = NodePath.join(baseDir, "userdata", "logs")): Array<Span> {
  const files = NodeFs.statSync(from).isDirectory()
    ? NodeFs.readdirSync(from)
        .filter((entry) => entry.startsWith("server.trace.ndjson"))
        .map((entry) => NodePath.join(from, entry))
    : [from];
  return files.flatMap((file) =>
    NodeFs.readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line) => {
        const span = line === "" ? undefined : parseSpan(line);
        return span === undefined ? [] : [span];
      }),
  );
}

/**
 * What ran while `root` did: every span that began inside it and took at least `floorMs`, in the
 * order they began. T3's handler span is a sibling of the RPC span, not its child, and work of other
 * fibers (a run starting, a status refresh) shares the event loop and the database, so the window
 * is read whole rather than as the span's own subtree.
 */
function during(spans: ReadonlyArray<Span>, root: Span, floorMs: number): Array<string> {
  const begin = BigInt(root.startTimeUnixNano);
  const end = begin + BigInt(Math.ceil(root.durationMs * 1_000_000));
  const parents = new Map(spans.map((span) => [span.spanId, span.parentSpanId]));
  const inside = (span: Span): boolean => BigInt(span.startTimeUnixNano) >= begin && BigInt(span.startTimeUnixNano) <= end;
  const window = new Set(spans.filter(inside).map((span) => span.spanId));
  const depth = (span: Span): number => {
    let count = 0;
    for (let parent = span.parentSpanId; parent !== undefined && window.has(parent) && count < 40; parent = parents.get(parent)) count += 1;
    return count;
  };
  return spans
    .filter((span) => inside(span) && span.durationMs >= floorMs)
    .toSorted((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)))
    .slice(0, 400)
    .map((span) => `${round(Number(BigInt(span.startTimeUnixNano) - begin) / 1_000_000).toFixed(2).padStart(10)} ms ${round(span.durationMs).toFixed(2).padStart(10)} ms  ${"  ".repeat(Math.min(depth(span), 12))}${span.name}`);
}

/** `table <dir>`: the runs in a folder as Markdown, one table per metric and one row per label. */
function table(dir: string): number {
  const byLabel = new Map<string, Array<Record<string, unknown>>>();
  for (const name of NodeFs.readdirSync(dir).filter((entry) => entry.endsWith(".json")).toSorted()) {
    const one = JSON.parse(NodeFs.readFileSync(NodePath.join(dir, name), "utf8")) as Record<string, unknown>;
    if (!Array.isArray(one["sends"])) continue;
    const label = String(one["label"]);
    byLabel.set(label, [...(byLabel.get(label) ?? []), one]);
  }
  const titles: Record<string, string> = {
    clientMs: "Send to acceptance, at the device (clientMs)",
    spanMs: "T3's own span ws.rpc.orchestration.dispatchCommand (spanMs)",
    inboundMs: "Device's send to the start of T3's span (inboundMs)",
    outboundMs: "End of T3's span to the device (outboundMs)",
    ackMs: "Device's send to the host's answer to t3.send (ackMs)",
  };
  for (const [metric, title] of Object.entries(titles)) {
    console.log(`\n### ${title}\n`);
    console.log("| setup | runs | sends | median | p90 | max | over 100 ms | over 1 s | each run's median |");
    console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const [label, runs] of byLabel) {
      const perRun = runs.map((one) => (one["sends"] as ReadonlyArray<Record<string, number>>).map((send) => send[metric]!).filter((value) => typeof value === "number" && !Number.isNaN(value)));
      const all = perRun.flat().toSorted((x, y) => x - y);
      const medians = perRun.map((values) => round(quantile(values.toSorted((x, y) => x - y), 0.5)));
      console.log(
        `| ${label} | ${runs.length} | ${all.length} | ${round(quantile(all, 0.5))} | ${round(quantile(all, 0.9))} | ${round(all.at(-1) ?? Number.NaN)} | ${all.filter((value) => value > 100).length} | ${all.filter((value) => value > 1000).length} | ${medians.join(", ")} |`,
      );
    }
  }
  console.log("\n### A second device's read-only call while the sends run (probeMs, server.getConfig every 100 ms)\n");
  console.log("| setup | runs | calls | median of medians | worst p90 | max | over 100 ms | over 1 s |");
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const [label, runs] of byLabel) {
    const probes = runs.flatMap((one) => (one["probeMs"] === undefined ? [] : [one["probeMs"] as Record<string, number>]));
    if (probes.length === 0) continue;
    const pick = (name: string): Array<number> => probes.map((entry) => entry[name]!).toSorted((x, y) => x - y);
    const total = (name: string): number => probes.reduce((sum, entry) => sum + entry[name]!, 0);
    console.log(`| ${label} | ${probes.length} | ${total("runs")} | ${quantile(pick("median"), 0.5)} | ${pick("p90").at(-1)} | ${pick("max").at(-1)} | ${total("over100ms")} | ${total("over1000ms")} |`);
  }
  return 0;
}

/**
 * `trace <file or logs folder> [--over 500]`: every `message.dispatch` in a trace of T3's (any
 * host's `userdata/logs`), and for those slower than `--over` ms what ran meanwhile. A send held by
 * the disk shows `COMMIT`, `BEGIN` or `sqlite` spans as long as the send.
 */
function trace(from: string): number {
  const over = Number(option("over", "500"));
  const spans = readSpans(from);
  const sends = spans
    .filter((span) => span.name.startsWith("ws.rpc") && span.name.includes("dispatchCommand") && span.attributes?.["orchestration_v2.command_type"] === "message.dispatch")
    .toSorted((x, y) => Number(BigInt(x.startTimeUnixNano) - BigInt(y.startTimeUnixNano)));
  console.log(`${sends.length} message.dispatch spans in ${spans.length} spans; ${JSON.stringify(summary(sends.map((span) => span.durationMs)))}`);
  for (const span of sends) {
    console.log(`${new Date(Number(BigInt(span.startTimeUnixNano) / 1_000_000n)).toISOString()}  ${round(span.durationMs)} ms`);
    if (span.durationMs < over) continue;
    for (const line of during(spans, span, Math.max(1, span.durationMs * 0.03))) console.log(line);
  }
  return 0;
}

async function run(): Promise<number> {
  const out = args[2];
  const template = option("template", "");
  const liveSeed = option("live-seed", "");
  if (out === undefined || out.startsWith("--") || (template === "") === (liveSeed === "")) usage();
  const SENDS = Number(option("sends", "10"));
  const LOAD = Number(option("load", "0"));
  const IO_LOAD = Number(option("io-load", "0"));
  const IO_KIND = option("io-kind", "fullfsync");
  const SAMPLE_SECONDS = Number(option("sample", "0"));
  const provider = option("provider", "devReplay");
  const model = option("model", "multi-turn");
  const profile = option("cpu-prof", "");
  const overlap = flag("overlap");
  const asPhone = flag("as-phone");
  const projectRoot = option("project-root", "");
  const plain = option("plain-t3", "");
  const PASSES = Number(option("passes", "1"));
  const PAUSE_MS = Number(option("pause-ms", "0"));
  interface Sample {
    readonly index: number;
    readonly pass: number;
    readonly kind: "long" | "new";
    readonly commandId: string;
    readonly sentAt: number;
    readonly ackMs: number;
    readonly clientMs: number;
    readonly exitAt: number;
    readonly ok: boolean;
    readonly runMs?: number;
  }

  NodeFs.rmSync(work!, { recursive: true, force: true });
  let seeded: { readonly projectId: string; readonly longThreadId: string } = { projectId: "", longThreadId: "" };
  if (template === "") NodeFs.mkdirSync(work!, { recursive: true });
  else {
    NodeFs.cpSync(NodePath.resolve(template), work!, { recursive: true });
    seeded = JSON.parse(NodeFs.readFileSync(NodePath.join(work!, "seed.json"), "utf8")) as typeof seeded;
    // The trace of the seeding is not this run's.
    NodeFs.rmSync(NodePath.join(baseDir, "userdata", "logs"), { recursive: true, force: true });
  }

  const results: Record<string, unknown> = {
    when: new Date().toISOString(),
    label: option("label", LOAD === 0 ? "idle" : `load-${LOAD}`),
    machine: `${NodeOs.cpus()[0]?.model ?? "unknown"}, ${NodeOs.cpus().length} cores, ${Math.round(NodeOs.totalmem() / 2 ** 30)} GB`,
    node: process.version,
    load: LOAD,
    ioLoad: IO_LOAD,
    ioKind: IO_KIND,
    loadAverageBefore: NodeOs.loadavg().map(round),
    driveFreeGb: round((NodeFs.statfsSync(NodeOs.tmpdir()).bavail * NodeFs.statfsSync(NodeOs.tmpdir()).bsize) / 2 ** 30),
    provider,
    model,
    overlap,
    asPhone,
    projectRoot,
    server: plain === "" ? "Cupola's entry, the sealed channel, t3.socket" : `T3's own serve from ${NodePath.resolve(plain)}, T3's own socket`,
    passes: PASSES,
    newChat: flag("new-chat"),
    thenNewChat: flag("then-new-chat"),
  };
  const burners: Array<ChildProcess.ChildProcess> = [];
  const ioFiles: Array<string> = [];
  let server: Host | undefined;
  let close: (() => Promise<void>) | undefined;
  let failed = false;
  try {
    for (let count = 0; count < LOAD; count += 1) burners.push(ChildProcess.spawn("/bin/sh", ["-c", "exec yes > /dev/null"], { stdio: "ignore" }));
    // Disk load: each writer rewrites a 32 MB file over and over and, by `--io-kind`, flushes it to the
    // drive (`fullfsync`, F_FULLFSYNC, the default), asks for a plain `fsync`, or leaves it to the system (`none`).
    const flush = IO_KIND === "fullfsync" ? " fcntl.fcntl(f,fcntl.F_FULLFSYNC)\n" : IO_KIND === "fsync" ? " os.fsync(f)\n" : "";
    for (let count = 0; count < IO_LOAD; count += 1) {
      const file = NodePath.join(NodeOs.tmpdir(), `cupola-dispatch-bench-io-${process.pid}-${count}`);
      ioFiles.push(file);
      burners.push(
        ChildProcess.spawn(
          "/usr/bin/python3",
          ["-I", "-c", `import os,sys,fcntl\nb=os.urandom(1<<20)\nwhile True:\n f=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)\n for _ in range(32): os.write(f,b)\n${flush} os.close(f)\n`, file],
          { stdio: "ignore" },
        ),
      );
    }
    if (LOAD > 0 || IO_LOAD > 0) await sleep(3000);
    const nodeArgs = profile === "" ? [] : ["--cpu-prof", "--cpu-prof-dir", NodePath.resolve(profile)];
    /** Opens what one launch of the app opens: a connection and T3's socket on it. */
    let connect: () => Promise<{ readonly socket: T3Socket; readonly close: () => Promise<void> }>;
    if (plain !== "") {
      const started = await startPlain(plain, nodeArgs);
      server = started.host;
      connect = () => openDirect(started.origin, started.token);
    } else {
      const started = await start(nodeArgs);
      const child = started.server;
      server = { pid: child.child.pid!, output: child.output, terminate: child.terminate };
      const port = started.port;
      if (liveSeed !== "") {
        // The chats are made in this same host process, which then serves the phone: a host that has
        // been running and working, not one just started on a settled database.
        const [chats = "320", turns = "200"] = liveSeed.split(",");
        const seeding = ChildProcess.spawnSync(process.execPath, [SEED, dataDir, "--chats", chats, "--turns", turns], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 3 * 60 * 60 * 1000 });
        if (seeding.status !== 0) throw new Error(`seedHost.ts exited with ${seeding.status}: ${seeding.stdout.slice(-800)}`);
        seeded = JSON.parse(seeding.stdout.trim().split("\n").at(-1)!) as typeof seeded;
        console.log(`seeded in the running host: ${chats} chats, ${turns} turns`);
      }

      const offer = must(await cupola(port, "POST", "/api/v1/pairing/offers", "owner"), 201, "pairing offer");
      const claim = must(
        await cupola(port, "POST", "/api/v1/pairing/code", "phone", { humanCode: field(offer, "humanCode"), publicKey: publicJwk(KEY.scalar), label: "Bench phone", sessionExpiration: "never", model: "iPhone12,1" }),
        200,
        "pairing code",
      );
      const id = String(field(claim, "deviceId"));
      const challenge = field(claim, "challenge");
      must(await cupola(port, "POST", `/api/v1/pairing/pending/${id}/confirm`, "owner", { code: phoneCode(challenge) }), 204, "pairing confirm");
      const parsed = { ...challengeOf(challenge), deviceId: id };
      const session = must(await cupola(port, "POST", "/api/v1/pairing/session", "phone", { challengeId: parsed.challengeId, signature: signChallenge(KEY, parsed) }), 200, "pairing session");
      const pin = (await Effect.runPromise(HostKeyFile.hostKey(dataDir))).pin();
      const sessionToken = String(field(session, "sessionToken"));
      const csrfToken = String(field(session, "csrfToken"));
      connect = async () => {
        const client = await connectSealed(`ws://127.0.0.1:${port}/api/v1/rpc/sealed`, ORIGIN, pin, sessionToken);
        const fresh = { ...challengeOf(await client.ok("auth.challenge")), deviceId: id };
        await client.ok("initialize", {
          protocolVersion: 1,
          clientInfo: { name: "Cupola" },
          auth: { deviceId: id, csrfToken, challengeId: fresh.challengeId, signature: signChallenge(KEY, fresh) },
        });
        return { socket: await openT3(client), close: () => client.close() };
      };
    }
    // macOS `sample`: the host's thread stacks while the sends run, to see what a slow one is blocked in.
    const sampler =
      SAMPLE_SECONDS > 0
        ? ChildProcess.spawn("/usr/bin/sample", [String(server.pid), String(SAMPLE_SECONDS), "1", "-file", `${NodePath.resolve(out!).replace(/\.json$/, "")}.sample.txt`], { stdio: "ignore" })
        : undefined;
    if (sampler !== undefined) await sleep(1500);
    const eventType = (value: unknown): string => String(field(field(value, "event"), "type"));
    const samples: Array<Sample> = [];
    // `--probe`: a second device that only reads (`server.getConfig`, no database write) every 100 ms
    // while the sends run. How long it waits is how long every other client of the host waits.
    const probeMs: Array<number> = [];
    let probing = flag("probe");
    const probe = probing
      ? (async () => {
          const other = await connect();
          while (probing) {
            const started = clock();
            await other.socket.request("server.getConfig", {});
            probeMs.push(clock() - started);
            await sleep(100);
          }
          await other.close();
        })()
      : undefined;
    for (let pass = 0; pass < PASSES; pass += 1) {
      // One pass is one launch of the app: a new connection, the chat list, the chat, the sends.
      const opened = await connect();
      const socket = opened.socket;
      close = opened.close;
      const shell = await socket.stream("orchestration.subscribeShell", {});
      await socket.until(() => shell.values.find((value) => field(value, "kind") === "snapshot"), "the shell snapshot");
      if (projectRoot !== "" && pass === 0) {
        // A Project on a folder of the caller's (a git repository, say), made as the phone makes one.
        const projectId = NodeCrypto.randomUUID();
        const made = await socket.request("projects.mutate", { type: "project.create", commandId: `command:bench:${NodeCrypto.randomUUID()}`, projectId, title: "Dispatch bench", workspaceRoot: NodePath.resolve(projectRoot) });
        if (field(field(made, "exit"), "_tag") !== "Success") throw new Error(`project.create failed: ${JSON.stringify(made).slice(0, 1200)}`);
        seeded = { ...seeded, projectId };
      }
      const createThread = async (): Promise<string> => {
        const created = `thread:bench:${NodeCrypto.randomUUID()}`;
        const answer = await socket.request("orchestration.dispatchCommand", {
          type: "thread.create",
          createdBy: "user",
          creationSource: "mobile",
          commandId: `command:bench:${NodeCrypto.randomUUID()}`,
          threadId: created,
          projectId: seeded.projectId,
          title: "Dispatch bench",
          modelSelection: { instanceId: provider, model },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        if (field(field(answer, "exit"), "_tag") !== "Success") throw new Error(`thread.create failed: ${JSON.stringify(answer).slice(0, 1200)}`);
        return created;
      };
      /** Opens the chat as the phone does, then sends `count` messages to it. */
      const sendTo = async (threadId: string, count: number, kind: Sample["kind"]): Promise<void> => {
        const stream = await socket.stream("orchestration.subscribeThread", { threadId });
        await socket.until(() => stream.values.find((value) => ["snapshot", "synchronized"].includes(String(field(value, "kind")))), "the thread's first item");
        const settledRuns = (): number =>
          stream.values.filter((value) => eventType(value) === "run.updated" && ["completed", "failed", "interrupted"].includes(String(field(field(field(value, "event"), "payload"), "status")))).length;
        for (let turn = 0; turn < count; turn += 1) {
          const index = samples.length;
          const settled = settledRuns();
          const commandId = `command:bench:${NodeCrypto.randomUUID()}`;
          const requestId = `d${index + 1}`;
          const sentAt = clock();
          const sent = await socket.sendFrame({
            _tag: "Request",
            id: requestId,
            tag: "orchestration.dispatchCommand",
            payload: {
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "mobile",
              commandId,
              threadId,
              messageId: `message:bench:${NodeCrypto.randomUUID()}`,
              text: provider === "devReplay" ? `Bench send ${index + 1}.` : "Reply with the single word: ok",
              attachments: [],
              // The phone names no model (the chat's own is used) and lets T3 choose the delivery
              // (apps/native/Sources/WonderPairing/T3Outgoing.swift).
              ...(asPhone ? { deliveryIntent: "auto" } : { modelSelection: { instanceId: provider, model } }),
              dispatchMode: { type: "start_immediately" },
            },
            headers: [],
          });
          const ackMs = clock() - sentAt;
          if (!("result" in sent)) throw new Error(`t3.send answered ${JSON.stringify(sent)}`);
          const exit = await socket.until(() => socket.frames.findLast((frame) => frame["_tag"] === "Exit" && frame["requestId"] === requestId), "the Exit of message.dispatch", 180_000);
          const exitAt = clock();
          const ok = field(field(exit, "exit"), "_tag") === "Success";
          if (!ok) console.error(`send ${index + 1} failed in T3: ${JSON.stringify(exit).slice(0, 800)}`);
          let runMs: number | undefined;
          if (!overlap) {
            await socket.until(() => (settledRuns() > settled ? true : undefined), "the run's end", 240_000);
            runMs = clock() - sentAt;
          }
          samples.push({ index: index + 1, pass: pass + 1, kind, commandId, sentAt, ackMs, clientMs: exitAt - sentAt, exitAt, ok, ...(runMs === undefined ? {} : { runMs }) });
          console.log(`send ${index + 1} (pass ${pass + 1}, ${kind}): client ${round(exitAt - sentAt)} ms, ack ${round(ackMs)} ms${runMs === undefined ? "" : `, run ${round(runMs)} ms`}`);
        }
      };
      if (!flag("new-chat")) await sendTo(seeded.longThreadId, SENDS, "long");
      if (flag("new-chat") || flag("then-new-chat")) await sendTo(await createThread(), flag("new-chat") ? SENDS : 1, "new");
      if (PAUSE_MS > 0) await sleep(PAUSE_MS);
      if (pass + 1 < PASSES) await close();
    }
    if (overlap) await sleep(5000);
    probing = false;
    await probe;
    if (probe !== undefined) results["probeMs"] = { ...summary(probeMs), over100ms: probeMs.filter((ms) => ms > 100).length, over1000ms: probeMs.filter((ms) => ms > 1000).length };
    if (sampler !== undefined && sampler.exitCode === null) await new Promise<void>((resolve) => sampler.once("exit", () => resolve()));
    results["loadAverageAfter"] = NodeOs.loadavg().map(round);
    // A load process that ended (a full drive ends the writers) means the sends ran without the load asked for.
    const ended = burners.filter((burner) => burner.exitCode !== null || burner.signalCode !== null).length;
    results["loadProcessesEnded"] = ended;
    if (ended > 0) throw new Error(`${ended} of ${burners.length} load processes ended before the sends did: this run did not have the load it names`);

    // T3 writes its trace in batches; give the last spans time to land.
    await sleep(1500);
    const spans = readSpans();
    const rows = samples.map((sample) => {
      const span = spans.find((entry) => entry.name.includes("dispatchCommand") && entry.name.startsWith("ws.rpc") && entry.attributes?.["orchestration_v2.command_id"] === sample.commandId);
      if (span === undefined) return { ...sample, spanMs: Number.NaN, inboundMs: Number.NaN, outboundMs: Number.NaN, children: [] as Array<string> };
      const spanStart = Number(BigInt(span.startTimeUnixNano) / 1000n) / 1000;
      return {
        ...sample,
        spanMs: span.durationMs,
        inboundMs: spanStart - sample.sentAt,
        outboundMs: sample.exitAt - (spanStart + span.durationMs),
        children: during(spans, span, Math.max(1, span.durationMs * 0.03)),
      };
    });
    results["spanNames"] = [...new Set(spans.filter((entry) => entry.name.includes("dispatchCommand")).map((entry) => entry.name))];
    results["sends"] = rows.map(({ children: _children, sentAt: _sentAt, exitAt: _exitAt, ...row }) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === "number" ? round(value) : value])));
    const later = rows.slice(1);
    for (const key of ["clientMs", "ackMs", "spanMs", "inboundMs", "outboundMs"] as const) {
      results[key] = { all: summary(rows.map((row) => row[key])), first: round(rows[0]?.[key] ?? Number.NaN), afterFirst: summary(later.map((row) => row[key])) };
    }
    results["slowest"] = rows
      .toSorted((a, b) => b.clientMs - a.clientMs)
      .slice(0, 3)
      .map((row) => ({ index: row.index, clientMs: round(row.clientMs), spanMs: round(row.spanMs), children: row.children }));
    // The trace itself, beside the numbers, for a closer look.
    const traceOut = `${NodePath.resolve(out!).replace(/\.json$/, "")}.trace.ndjson`;
    NodeFs.mkdirSync(NodePath.dirname(traceOut), { recursive: true });
    NodeFs.writeFileSync(traceOut, spans.map((span) => JSON.stringify(span)).join("\n"));
    results["trace"] = traceOut;
    console.log(JSON.stringify({ label: results["label"], clientMs: results["clientMs"], spanMs: results["spanMs"], inboundMs: results["inboundMs"], outboundMs: results["outboundMs"] }));
  } catch (error) {
    failed = true;
    console.error(error);
    results["error"] = String(error);
    if (server !== undefined) results["serverOutputTail"] = server.output().slice(-3000);
  } finally {
    for (const burner of burners) burner.kill("SIGKILL");
    for (const file of ioFiles) NodeFs.rmSync(file, { force: true });
    // The numbers are already taken: a connection that will not close is reported, not fatal.
    await close?.().catch((error: unknown) => console.error(`closing the device's connection: ${String(error)}`));
    await server?.terminate();
    NodeFs.mkdirSync(NodePath.dirname(NodePath.resolve(out!)), { recursive: true });
    NodeFs.writeFileSync(out!, `${JSON.stringify(results, null, 2)}\n`);
    console.log(`wrote ${out}`);
  }
  return failed ? 1 : 0;
}

process.exit(mode === "seed" ? await seed() : mode === "table" ? table(work!) : mode === "trace" ? trace(work!) : await run());
