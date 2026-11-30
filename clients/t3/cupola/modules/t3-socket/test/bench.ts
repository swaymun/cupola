// @effect-diagnostics nodeBuiltinImport:off -- a launcher for a real host process, plain files and child processes.
// @effect-diagnostics globalDate:off globalConsole:off globalTimers:off globalFetch:off -- a command-line measurement prints and waits.
/**
 * Measures the host a phone talks to: Cupola's own entry (cupola/server/src/main.ts) as one process,
 * a paired phone on the sealed channel, T3 through `t3.socket`. Not a test: it prints numbers and
 * writes them as JSON. No model is called (T3's free replay agent plays the turns).
 *
 *   node clients/t3/cupola/modules/t3-socket/test/bench.ts <out.json> [--chats 320] [--runs 5] [--idle-seconds 30]
 *        [--together 3] [--release DIR] [--only-start] [--bare] [--node-arg FLAG ...] [--env NAME=VALUE ...]
 *
 * `--release DIR` measures a built release (the unpacked output of scripts/release-t3-linux.sh: its own
 * Node and the bundled `lib/server.mjs`) and not this checkout's source on the Node running the bench.
 * `--only-start` stops after the cold starts (start time and empty idle memory). `--node-arg` and `--env`
 * (repeatable) add a Node option or an environment variable to the server, to try one on this computer.
 * `--bare` starts the server without the launch settings the supervisor gives it (server/src/launch.ts).
 *
 * Everything lives in a throwaway home and data directory under the system temp folder, removed at
 * the end. It never reads or writes the owner's host or data.
 *
 * What it measures (each: every sample, median and p90):
 *   coldStartMs        process spawn to the ready line, empty data directory
 *   warmStartMs        the same on the data directory that holds the chats
 *   sealedConnectMs    sealed handshake + auth.challenge + initialize
 *   t3OpenMs           t3.open (T3 session + ticket + loopback socket)
 *   roundTripMs        server.getConfig through the sealed channel and t3.socket
 *   directRoundTripMs  the same call on T3's own socket (no sealed channel), for the difference
 *   sealedOnlyMs       auth.challenge: a sealed call T3 never sees
 *   shellSnapshotMs    orchestration.subscribeShell to its snapshot, with the chats
 *   threadSnapshotMs   orchestration.subscribeThread to its first item, on the chat with turns
 *   rss / cpu          resident memory and CPU of the server process: idle with no device, idle
 *                      with a subscribed device, and while turns run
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
import { desktopBootstrapToken, desktopSignIn, startServer, type StartedServer, webSocketUrl } from "../../../server/test/harness.ts";
import { connectSealed, openT3, type SealedClient, type T3Socket } from "./sealedClient.ts";

const ORIGIN = "https://wonder.example.ts.net";
const AUTHORITY = ORIGIN.slice("https://".length);
const CAPABILITY = NodeCrypto.randomBytes(24).toString("hex");
const REPLAY_AGENT = NodePath.resolve(import.meta.dirname, "../../../../upstream/apps/server/scripts/dev-replay-agent.ts");
const KEY = { scalar: new Uint8Array(32).fill(43) };

const args = process.argv.slice(2);
const out = args[0];
if (out === undefined || out.startsWith("--")) {
  console.error("usage: node bench.ts <out.json> [--chats 320] [--runs 5] [--idle-seconds 30] [--turns 6] [--release DIR] [--only-start] [--bare]");
  process.exit(2);
}
const option = (name: string, fallback: number): number => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? fallback : Number(args[at + 1]);
};
const CHATS = option("chats", 320);
const RUNS = option("runs", 5);
const IDLE_SECONDS = option("idle-seconds", 30);
const TURNS = option("turns", 6);
const CALLS = option("calls", 200);
const TOGETHER = option("together", 3);
/** How long a started host is left alone before its idle memory is read: past the server's first idle collection (server/src/idleMemory.ts). */
const IDLE_SETTLE_MS = 6000;
// Beside the options it serves, not in the import block above: that block stays as main has it.
import { startLaunchedServer } from "../../../server/test/launched.ts";
const RELEASE = args.includes("--release") ? NodePath.resolve(String(args[args.indexOf("--release") + 1])) : undefined;
const ONLY_START = args.includes("--only-start");
const BARE = args.includes("--bare");
const repeated = (name: string): ReadonlyArray<string> => args.flatMap((arg, at) => (arg === `--${name}` ? [String(args[at + 1])] : []));
const NODE_ARGS = repeated("node-arg");
const EXTRA_ENV = Object.fromEntries(repeated("env").map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const now = (): number => performance.now();
const round = (value: number): number => Math.round(value * 100) / 100;
const quantile = (sorted: ReadonlyArray<number>, q: number): number =>
  sorted.length === 0 ? Number.NaN : sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
const summary = (samples: ReadonlyArray<number>) => {
  const sorted = samples.toSorted((a, b) => a - b);
  return {
    runs: samples.length,
    median: round(quantile(sorted, 0.5)),
    p90: round(quantile(sorted, 0.9)),
    min: round(sorted[0] ?? Number.NaN),
    max: round(sorted.at(-1) ?? Number.NaN),
    ...(samples.length <= 12 ? { samples: samples.map(round) } : {}),
  };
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
const exitValue = (exit: Record<string, unknown>, what: string): unknown => {
  const inner = exit["exit"] as { readonly _tag?: string; readonly value?: unknown } | undefined;
  if (inner?._tag !== "Success") throw new Error(`${what} failed in T3: ${JSON.stringify(exit).slice(0, 1500)}`);
  return inner.value;
};

/** Resident memory (MB) and CPU time (s) of the server process and its children (provider agents). */
function processUsage(pid: number): { readonly rssMb: number; readonly cpuSeconds: number; readonly treeRssMb: number } {
  const text = ChildProcess.execFileSync("/bin/ps", ["-axo", "pid=,ppid=,rss=,time="], { encoding: "utf8" });
  const rows = text
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length === 4)
    .map(([id, parent, rss, time]) => {
      const clock = time!.split(":").map(Number);
      const seconds = clock.reduce((total, part) => total * 60 + part, 0);
      return { pid: Number(id), parent: Number(parent), rssMb: Number(rss) / 1024, seconds };
    });
  const own = rows.find((row) => row.pid === pid);
  if (own === undefined) throw new Error(`the server process ${pid} is gone`);
  const tree = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (tree.has(row.parent) && !tree.has(row.pid)) {
        tree.add(row.pid);
        grew = true;
      }
    }
  }
  const treeRss = rows.filter((row) => tree.has(row.pid)).reduce((total, row) => total + row.rssMb, 0);
  return { rssMb: round(own.rssMb), cpuSeconds: own.seconds, treeRssMb: round(treeRss) };
}

/** CPU of the server process over a quiet window, as a percentage of one core. */
async function cpuOver(pid: number, seconds: number): Promise<{ readonly cpuPercent: number; readonly rssMb: number; readonly seconds: number }> {
  const before = processUsage(pid);
  const started = now();
  await sleep(seconds * 1000);
  const after = processUsage(pid);
  const elapsed = (now() - started) / 1000;
  return { cpuPercent: round(((after.cpuSeconds - before.cpuSeconds) / elapsed) * 100), rssMb: after.rssMb, seconds: round(elapsed) };
}

const environment = (scratch: string, port: number): Record<string, string> => ({
  CUPOLA_T3_SOCKET: "1",
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_OTEL_SDK_DISABLED: "true",
  WONDER_LOOPBACK_CAPABILITY: CAPABILITY,
  WONDER_DATA_DIR: NodePath.join(scratch, "cupola-data"),
  WONDER_LISTEN_ADDR: `127.0.0.1:${port}`,
  WONDER_PUBLIC_ORIGIN: ORIGIN,
  ...EXTRA_ENV,
});

async function timedStart(scratch: string | undefined): Promise<{ readonly server: StartedServer; readonly ms: number; readonly port: number }> {
  const port = await freePort();
  const directory = scratch ?? NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-t3-bench-"));
  const started = now();
  // The tests' own start (harness.ts: src/main.ts, bare) when that is what was asked for; else as the
  // supervisor starts it, and a built release when one is named (server/test/launched.ts).
  const server =
    BARE && RELEASE === undefined && NODE_ARGS.length === 0
      ? await startServer({ scratch: directory, env: environment(directory, port) })
      : await startLaunchedServer({ scratch: directory, env: environment(directory, port), nodeArgs: NODE_ARGS, launchSettings: !BARE, ...(RELEASE === undefined ? {} : { release: RELEASE }) });
  return { server, ms: now() - started, port };
}

interface Phone {
  readonly id: string;
  readonly csrf: string;
  readonly session: string;
}

async function pair(port: number): Promise<Phone> {
  const offer = must(await cupola(port, "POST", "/api/v1/pairing/offers", "owner"), 201, "pairing offer");
  const claim = must(
    await cupola(port, "POST", "/api/v1/pairing/code", "phone", {
      humanCode: field(offer, "humanCode"),
      publicKey: publicJwk(KEY.scalar),
      label: "Bench phone",
      sessionExpiration: "never",
      model: "iPhone12,1",
    }),
    200,
    "pairing code",
  );
  const id = String(field(claim, "deviceId"));
  const challenge = field(claim, "challenge");
  must(await cupola(port, "POST", `/api/v1/pairing/pending/${id}/confirm`, "owner", { code: phoneCode(challenge) }), 204, "pairing confirm");
  const parsed = { ...challengeOf(challenge), deviceId: id };
  const session = must(
    await cupola(port, "POST", "/api/v1/pairing/session", "phone", { challengeId: parsed.challengeId, signature: signChallenge(KEY, parsed) }),
    200,
    "pairing session",
  );
  return { id, csrf: String(field(session, "csrfToken")), session: String(field(session, "sessionToken")) };
}

async function connect(server: StartedServer, port: number, phone: Phone): Promise<SealedClient> {
  const pin = (await Effect.runPromise(HostKeyFile.hostKey(NodePath.join(server.scratch, "cupola-data")))).pin();
  const client = await connectSealed(`ws://127.0.0.1:${port}/api/v1/rpc/sealed`, ORIGIN, pin, phone.session);
  const fresh = { ...challengeOf(await client.ok("auth.challenge")), deviceId: phone.id };
  await client.ok("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "Cupola" },
    auth: { deviceId: phone.id, csrfToken: phone.csrf, challengeId: fresh.challengeId, signature: signChallenge(KEY, fresh) },
  });
  return client;
}

/** A persistent T3 socket of the owner's, for the comparison without the sealed channel. */
async function ownerSocket(server: StartedServer): Promise<{ readonly request: (tag: string, payload: unknown) => Promise<Record<string, unknown>>; readonly close: () => void }> {
  const token = await desktopBootstrapToken(server.readyFile.bootstrapSecret!);
  const owner = await desktopSignIn(server.ready.origin, token);
  const socket = new WebSocket(webSocketUrl(server.ready.origin, { orchestrationProtocol: "2", wsTicket: owner.ticket! }));
  const waiting = new Map<string, (frame: Record<string, unknown>) => void>();
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    if (frame["_tag"] !== "Exit") return;
    waiting.get(String(frame["requestId"]))?.(frame);
    waiting.delete(String(frame["requestId"]));
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("the owner's T3 socket failed")));
  });
  let next = 1;
  return {
    request: (tag, payload) =>
      new Promise((resolve, reject) => {
        const id = String(next);
        next += 1;
        const timer = setTimeout(() => reject(new Error(`no answer to ${tag} in 30000 ms`)), 30_000);
        waiting.set(id, (frame) => {
          clearTimeout(timer);
          resolve(frame);
        });
        socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      }),
    close: () => socket.close(),
  };
}

const results: Record<string, unknown> = {
  when: new Date().toISOString(),
  machine: `${NodeOs.cpus()[0]?.model ?? "unknown"}, ${NodeOs.cpus().length} cores, ${Math.round(NodeOs.totalmem() / 2 ** 30)} GB`,
  node: process.version,
  server: RELEASE === undefined ? "source (cupola/server/src/main.ts, types stripped at start)" : `release ${RELEASE}`,
  chats: CHATS,
  launchSettings: !BARE,
  ...(NODE_ARGS.length > 0 ? { nodeArgs: NODE_ARGS } : {}),
  ...(Object.keys(EXTRA_ENV).length > 0 ? { env: EXTRA_ENV } : {}),
};
const scratches: Array<string> = [];
let live: StartedServer | undefined;
let failed = false;

measure: try {
  // 1. Cold start, empty data directory.
  const cold: Array<number> = [];
  const idleRss: Array<number> = [];
  for (let run = 0; run < RUNS; run += 1) {
    const { server, ms } = await timedStart(undefined);
    scratches.push(server.scratch);
    cold.push(ms);
    await sleep(IDLE_SETTLE_MS);
    idleRss.push(processUsage(server.child.pid!).rssMb);
    await server.stop();
  }
  results["coldStartMs"] = summary(cold);
  results["emptyIdleRssMb"] = summary(idleRss);
  console.log("coldStartMs", JSON.stringify(results["coldStartMs"]), "emptyIdleRssMb", JSON.stringify(results["emptyIdleRssMb"]));
  if (ONLY_START) break measure;

  // 2. The host that gets the chats.
  const first = await timedStart(undefined);
  live = first.server;
  scratches.push(live.scratch);
  let port = first.port;
  const phone = await pair(port);

  const connects: Array<number> = [];
  let client: SealedClient | undefined;
  for (let run = 0; run < RUNS; run += 1) {
    await client?.close();
    const started = now();
    client = await connect(live, port, phone);
    connects.push(now() - started);
  }
  results["sealedConnectMs"] = summary(connects);

  const opens: Array<number> = [];
  let socket: T3Socket | undefined;
  for (let run = 0; run < RUNS; run += 1) {
    if (socket !== undefined) await client!.ok("t3.close", { id: socket.id });
    const started = now();
    socket = await openT3(client!);
    opens.push(now() - started);
  }
  results["t3OpenMs"] = summary(opens);

  // The Project and the replay provider, as the computer's owner.
  const owner = await ownerSocket(live);
  const projectId = String(field(exitValue(await owner.request("projects.ensureScratch", {}), "projects.ensureScratch"), "projectId"));
  exitValue(
    await owner.request("server.updateSettings", {
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: "devReplay",
        instance: { driver: "acpRegistry", displayName: "Replay (dev)", config: { source: "local", commandPath: process.execPath, commandArgs: [REPLAY_AGENT] } },
      },
    }),
    "server.updateSettings",
  );

  // 3. Round trips on an idle host.
  const trip = async (call: () => Promise<unknown>): Promise<Array<number>> => {
    const samples: Array<number> = [];
    for (let run = 0; run < CALLS; run += 1) {
      const started = now();
      await call();
      samples.push(now() - started);
    }
    return samples;
  };
  await trip(async () => exitValue(await socket!.request("server.getConfig", {}), "server.getConfig")).then((warmUp) => warmUp.length);
  results["roundTripMs"] = summary(await trip(async () => exitValue(await socket!.request("server.getConfig", {}), "server.getConfig")));
  results["directRoundTripMs"] = summary(await trip(async () => exitValue(await owner.request("server.getConfig", {}), "server.getConfig (direct)")));
  results["sealedOnlyMs"] = summary(await trip(() => client!.ok("auth.challenge")));
  console.log("roundTripMs", JSON.stringify(results["roundTripMs"]), "direct", JSON.stringify(results["directRoundTripMs"]), "sealed only", JSON.stringify(results["sealedOnlyMs"]));

  // 4. The chats.
  const createThread = async (title: string): Promise<string> => {
    const threadId = `thread:bench:${NodeCrypto.randomUUID()}`;
    exitValue(
      await socket!.request("orchestration.dispatchCommand", {
        type: "thread.create",
        createdBy: "user",
        creationSource: "mobile",
        commandId: `command:bench:${NodeCrypto.randomUUID()}`,
        threadId,
        projectId,
        title,
        modelSelection: { instanceId: "devReplay", model: "multi-turn" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      }),
      "thread.create",
    );
    return threadId;
  };
  const creates: Array<number> = [];
  const threads: Array<string> = [];
  for (let count = 0; count < CHATS; count += 1) {
    const started = now();
    threads.push(await createThread(`Bench chat ${count + 1}: refactor the settings pane and its tests`));
    creates.push(now() - started);
  }
  results["threadCreateMs"] = summary(creates);
  console.log("threadCreateMs", JSON.stringify(results["threadCreateMs"]));

  // 5. Turns on one chat (the replay agent), with memory and CPU while they run.
  const longThread = threads[0]!;
  const stream = await socket!.stream("orchestration.subscribeThread", { threadId: longThread });
  await socket!.until(() => stream.values.find((value) => ["snapshot", "synchronized"].includes(String(field(value, "kind")))), "the thread's first item");
  const eventType = (value: unknown): string => String(field(field(value, "event"), "type"));
  const statuses = (): ReadonlyArray<string> =>
    stream.values.filter((value) => eventType(value) === "run.updated").map((value) => String(field(field(field(value, "event"), "payload"), "status")));
  const firstToken: Array<number> = [];
  const turnMs: Array<number> = [];
  let busyRss = 0;
  let busyTreeRss = 0;
  const busyBefore = processUsage(live.child.pid!);
  const busyStarted = now();
  for (let turn = 0; turn < TURNS; turn += 1) {
    const settled = statuses().filter((status) => ["completed", "failed", "interrupted"].includes(status)).length;
    const seen = stream.values.length;
    const started = now();
    exitValue(
      await socket!.request("orchestration.dispatchCommand", {
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "mobile",
        commandId: `command:bench:${NodeCrypto.randomUUID()}`,
        threadId: longThread,
        messageId: `message:bench:${NodeCrypto.randomUUID()}`,
        text: `Bench turn ${turn + 1}.`,
        attachments: [],
        modelSelection: { instanceId: "devReplay", model: "multi-turn" },
        dispatchMode: { type: "start_immediately" },
      }),
      "message.dispatch",
    );
    await socket!.until(
      () =>
        stream.values.slice(seen).find((value) => eventType(value) === "turn-item.updated" && field(field(field(value, "event"), "payload"), "type") === "assistant_message"),
      "the first assistant item",
      120_000,
    );
    firstToken.push(now() - started);
    const usage = processUsage(live.child.pid!);
    busyRss = Math.max(busyRss, usage.rssMb);
    busyTreeRss = Math.max(busyTreeRss, usage.treeRssMb);
    await socket!.until(
      () => (statuses().filter((status) => ["completed", "failed", "interrupted"].includes(status)).length > settled ? true : undefined),
      "the run's end",
      180_000,
    );
    turnMs.push(now() - started);
  }
  const busyAfter = processUsage(live.child.pid!);
  results["replaySendToFirstAssistantItemMs"] = summary(firstToken);
  results["replayTurnMs"] = summary(turnMs);
  results["busy"] = {
    peakRssMb: Math.max(busyRss, busyAfter.rssMb),
    peakTreeRssMb: busyTreeRss,
    cpuPercent: round(((busyAfter.cpuSeconds - busyBefore.cpuSeconds) / ((now() - busyStarted) / 1000)) * 100),
    threadStreamItems: stream.values.length,
  };
  console.log("busy", JSON.stringify(results["busy"]));

  // 6. Snapshots, each on a new socket (what a phone does at launch and when it opens a chat).
  const shellMs: Array<number> = [];
  const threadMs: Array<number> = [];
  let shellBytes = 0;
  let shellThreads = 0;
  let threadBytes = 0;
  for (let run = 0; run < RUNS; run += 1) {
    const fresh = await openT3(client!);
    let started = now();
    const shell = await fresh.stream("orchestration.subscribeShell", {});
    const snapshot = await fresh.until(() => shell.values.find((value) => field(value, "kind") === "snapshot"), "the shell snapshot");
    shellMs.push(now() - started);
    shellBytes = JSON.stringify(snapshot).length;
    shellThreads = (field(field(snapshot, "snapshot"), "threads") as ReadonlyArray<unknown> | undefined)?.length ?? -1;
    started = now();
    const opened = await fresh.stream("orchestration.subscribeThread", { threadId: longThread });
    const item = await fresh.until(() => opened.values.find((value) => ["snapshot", "synchronized"].includes(String(field(value, "kind")))), "the thread snapshot");
    threadMs.push(now() - started);
    threadBytes = JSON.stringify(item).length;
    await client!.ok("t3.close", { id: fresh.id });
  }
  results["shellSnapshotMs"] = { ...summary(shellMs), bytes: shellBytes, threads: shellThreads };
  results["threadSnapshotMs"] = { ...summary(threadMs), bytes: threadBytes };
  results["largestSealedFrameBytes"] = client!.largestFrame();
  console.log("shellSnapshotMs", JSON.stringify(results["shellSnapshotMs"]), "threadSnapshotMs", JSON.stringify(results["threadSnapshotMs"]));

  // 6b. Snapshots asked for at once (a phone, a tablet and the browser opening together): each of
  // TOGETHER new sockets asks for the chat list and three chats, and the time is until the last of
  // them arrives. T3 reads through a small pool of database reader threads, so this is where a
  // smaller pool would show. The sealed channel allows 4 sockets a device; one is already open.
  const togetherMs: Array<number> = [];
  const firstItem = (each: T3Socket, tag: string, payload: unknown, what: string): Promise<unknown> =>
    each.stream(tag, payload).then((opened) => each.until(() => opened.values.find((value) => ["snapshot", "synchronized"].includes(String(field(value, "kind")))), what));
  for (let run = 0; run < RUNS; run += 1) {
    const sockets: Array<T3Socket> = [];
    for (let count = 0; count < TOGETHER; count += 1) sockets.push(await openT3(client!));
    const started = now();
    await Promise.all(
      sockets.flatMap((each) => [
        firstItem(each, "orchestration.subscribeShell", {}, "a shell snapshot"),
        ...threads.slice(0, 3).map((threadId) => firstItem(each, "orchestration.subscribeThread", { threadId }, "a thread snapshot")),
      ]),
    );
    togetherMs.push(now() - started);
    for (const each of sockets) await client!.ok("t3.close", { id: each.id });
  }
  results["snapshotsTogetherMs"] = { ...summary(togetherMs), sockets: TOGETHER, snapshots: TOGETHER * 4 };
  console.log("snapshotsTogetherMs", JSON.stringify(results["snapshotsTogetherMs"]));

  // 7. Idle with a subscribed device (shell stream open), then with no device.
  const idleShell = await socket!.stream("orchestration.subscribeShell", {});
  await socket!.until(() => idleShell.values.find((value) => field(value, "kind") === "snapshot"), "the shell snapshot");
  await sleep(5000);
  const framesBefore = client!.notifications.length;
  results["idleSubscribed"] = { ...(await cpuOver(live.child.pid!, IDLE_SECONDS)), framesFromHost: client!.notifications.length - framesBefore };
  console.log("idleSubscribed", JSON.stringify(results["idleSubscribed"]));
  owner.close();
  await client!.close();
  await sleep(5000);
  results["idleNoDevice"] = await cpuOver(live.child.pid!, IDLE_SECONDS);
  console.log("idleNoDevice", JSON.stringify(results["idleNoDevice"]));

  // 8. Restart on the data directory with the chats.
  const warm: Array<number> = [];
  const warmRss: Array<number> = [];
  const warmShell: Array<number> = [];
  for (let run = 0; run < RUNS; run += 1) {
    await live.terminate();
    const again = await timedStart(live.scratch);
    live = again.server;
    port = again.port;
    warm.push(again.ms);
    // The first shell snapshot after a start (nothing cached in the process).
    const device = await connect(live, port, phone);
    const fresh = await openT3(device);
    const started = now();
    const shell = await fresh.stream("orchestration.subscribeShell", {});
    await fresh.until(() => shell.values.find((value) => field(value, "kind") === "snapshot"), "the shell snapshot");
    warmShell.push(now() - started);
    await device.close();
    await sleep(IDLE_SETTLE_MS);
    warmRss.push(processUsage(live.child.pid!).rssMb);
  }
  results["warmStartMs"] = summary(warm);
  results["firstShellSnapshotAfterStartMs"] = summary(warmShell);
  results["idleRssWithChatsMb"] = summary(warmRss);
  console.log("warmStartMs", JSON.stringify(results["warmStartMs"]), "first shell", JSON.stringify(results["firstShellSnapshotAfterStartMs"]));
} catch (error) {
  failed = true;
  console.error(error);
  results["error"] = String(error);
  if (live !== undefined) results["serverOutputTail"] = live.output().slice(-3000);
} finally {
  await live?.terminate();
  for (const scratch of scratches) NodeFs.rmSync(scratch, { recursive: true, force: true });
  NodeFs.mkdirSync(NodePath.dirname(NodePath.resolve(out)), { recursive: true });
  NodeFs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`wrote ${out}`);
}
process.exit(failed ? 1 : 0);
