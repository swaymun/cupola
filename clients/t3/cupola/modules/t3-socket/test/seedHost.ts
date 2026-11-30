// @effect-diagnostics nodeBuiltinImport:off -- a command-line tool over a running throwaway host's files.
// @effect-diagnostics globalDate:off globalConsole:off globalTimers:off globalFetch:off -- it prints progress and waits.
/**
 * Fills a running throwaway host with chats, for measuring a phone against it: many chats in T3's
 * scratch Project and one long chat. No model is called: the long chat's turns are played by T3's
 * free replay agent (upstream/apps/server/scripts/dev-replay-agent.ts), added as the provider
 * `devReplay`. Run it as the computer's owner, on the same computer as the host.
 *
 *   node clients/t3/cupola/modules/t3-socket/test/seedHost.ts <WONDER_DATA_DIR> [--chats 320] [--turns 60] [--scenario multi-turn] [--thread ID]
 *
 * Only ever point it at a data folder made for a test (never the owner's): it reads T3's bootstrap
 * secret from `<WONDER_DATA_DIR>/t3/userdata/cupola-server.json` and writes chats into that host.
 * It prints `{projectId, longThreadId, chats, turns}` as its last line.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { desktopBootstrapToken, desktopSignIn, webSocketUrl } from "../../../server/test/harness.ts";

const REPLAY_AGENT = NodePath.resolve(import.meta.dirname, "../../../../upstream/apps/server/scripts/dev-replay-agent.ts");

const args = process.argv.slice(2);
const dataDir = args[0];
if (dataDir === undefined || dataDir.startsWith("--")) {
  console.error("usage: node seedHost.ts <WONDER_DATA_DIR> [--chats 320] [--turns 60] [--scenario multi-turn] [--thread ID]");
  process.exit(2);
}
const option = (name: string, fallback: string): string => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? fallback : String(args[at + 1]);
};
const CHATS = Number(option("chats", "320"));
const TURNS = Number(option("turns", "60"));
const SCENARIO = option("scenario", "multi-turn");
const TURN_TIMEOUT_MS = Number(option("turn-timeout-ms", "180000"));

const ready = JSON.parse(NodeFs.readFileSync(NodePath.join(dataDir, "t3", "userdata", "cupola-server.json"), "utf8")) as {
  readonly origin: string;
  readonly bootstrapSecret: string;
};
const exits = new Map<string, (frame: Record<string, unknown>) => void>();
const chunks = new Map<string, (values: ReadonlyArray<unknown>) => void>();
/**
 * Signs in as the computer's owner and opens T3's socket. The host's own modules sign in the same
 * way, and T3 keeps one such session: theirs revokes this one a few seconds later and the socket
 * then goes silent, so every wait below reconnects when an answer does not come.
 */
const connect = async (): Promise<WebSocket> => {
  const token = await desktopBootstrapToken(ready.bootstrapSecret);
  const owner = await desktopSignIn(ready.origin, token);
  if (owner.ticket === undefined) throw new Error(`T3 refused the owner's sign-in (HTTP ${owner.tokenStatus})`);
  const opened = new WebSocket(webSocketUrl(ready.origin, { orchestrationProtocol: "2", wsTicket: owner.ticket }));
  opened.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    const id = String(frame["requestId"]);
    if (frame["_tag"] === "Exit") {
      exits.get(id)?.(frame);
      exits.delete(id);
    } else if (frame["_tag"] === "Chunk") {
      chunks.get(id)?.(frame["values"] as ReadonlyArray<unknown>);
      // Effect RPC's flow control: the next chunk comes once this one is acknowledged.
      opened.send(JSON.stringify({ _tag: "Ack", requestId: id }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    opened.addEventListener("open", () => resolve());
    opened.addEventListener("error", () => reject(new Error("T3's socket failed to open")));
  });
  return opened;
};
let socket = await connect();
/** Runs `attempt`, reconnecting and trying again when the socket has gone silent. */
const persistent = async <T>(attempt: () => Promise<T>): Promise<T> => {
  for (let tries = 0; ; tries += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (tries >= 20 || !(error instanceof Error) || !error.message.startsWith("no ")) throw error;
      socket.close();
      socket = await connect();
    }
  }
};

let next = 1;
const request = (tag: string, payload: unknown): Promise<unknown> => persistent(() => requestOnce(tag, payload));
const requestOnce = (tag: string, payload: unknown): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const id = String(next);
    next += 1;
    const timer = setTimeout(() => reject(new Error(`no answer to ${tag} in 10000 ms`)), 10_000);
    exits.set(id, (frame) => {
      clearTimeout(timer);
      const exit = frame["exit"] as { readonly _tag?: string; readonly value?: unknown } | undefined;
      if (exit?._tag === "Success") resolve(exit.value);
      else reject(new Error(`${tag} failed in T3: ${JSON.stringify(frame).slice(0, 1200)}`));
    });
    socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  });
const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;

const projectId = String(field(await request("projects.ensureScratch", {}), "projectId"));
await request("server.updateSettings", {
  patch: {},
  providerInstanceMutation: {
    operation: "upsert",
    instanceId: "devReplay",
    instance: { driver: "acpRegistry", displayName: "Replay (dev)", config: { source: "local", commandPath: process.execPath, commandArgs: [REPLAY_AGENT] } },
  },
});

const TOPICS = ["Refactor the settings pane", "Fix the flaky upload test", "Draft release notes", "Profile the chat list", "Review the pairing flow", "Tidy the build scripts", "Plan the migration", "Explain the sealed channel"];
const createThread = async (title: string, model: string): Promise<string> => {
  const threadId = `thread:seed:${NodeCrypto.randomUUID()}`;
  await request("orchestration.dispatchCommand", {
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: `command:seed:${NodeCrypto.randomUUID()}`,
    threadId,
    projectId,
    title,
    modelSelection: { instanceId: "devReplay", model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  return threadId;
};
for (let count = 0; count < CHATS; count += 1) {
  await createThread(`${TOPICS[count % TOPICS.length]} ${count + 1}`, "multi-turn");
  if ((count + 1) % 80 === 0) console.log(`chats: ${count + 1}/${CHATS}`);
}

// The long chat: one replayed turn after another. Each turn's end is read from a new subscription's
// snapshot (the latest run and its status), not from one long-lived stream: a stream held across
// about forty turns stopped delivering here while the host went on (see the PERF-LATENCY report).
const longThreadId = option("thread", "") || (await createThread("Long chat: many turns", SCENARIO));
const latestRun = (): Promise<{ readonly count: number; readonly status: string }> => persistent(latestRunOnce);
const latestRunOnce = (): Promise<{ readonly count: number; readonly status: string }> =>
  new Promise((resolve, reject) => {
    const id = String(next);
    next += 1;
    const timer = setTimeout(() => reject(new Error("no thread snapshot in 10000 ms")), 10_000);
    chunks.set(id, (values) => {
      const snapshot = values.find((value) => field(value, "kind") === "snapshot");
      if (snapshot === undefined) return;
      clearTimeout(timer);
      chunks.delete(id);
      socket.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
      const runs = (field(field(snapshot, "projection"), "runs") as ReadonlyArray<unknown> | undefined) ?? [];
      const last = runs.at(-1);
      resolve({ count: Number(field(snapshot, "latestLocalTurnOrdinal") ?? field(last, "ordinal") ?? runs.length), status: String(field(last, "status") ?? "none") });
    });
    socket.send(JSON.stringify({ _tag: "Request", id, tag: "orchestration.subscribeThread", payload: { threadId: longThreadId, acceptBoundedSnapshot: true }, headers: [] }));
  });
for (let turn = 0; turn < TURNS; turn += 1) {
  const before = await latestRun();
  await request("orchestration.dispatchCommand", {
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: `command:seed:${NodeCrypto.randomUUID()}`,
    threadId: longThreadId,
    messageId: `message:seed:${NodeCrypto.randomUUID()}`,
    text: `Turn ${turn + 1}: walk me through the next part, with the files you read and what you changed.`,
    attachments: [],
    modelSelection: { instanceId: "devReplay", model: SCENARIO },
    dispatchMode: { type: "start_immediately" },
  });
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  for (;;) {
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    const now = await latestRun();
    if (now.count > before.count && ["completed", "failed", "interrupted"].includes(now.status)) break;
    if (Date.now() > deadline) throw new Error(`turn ${turn + 1} did not end in ${TURN_TIMEOUT_MS} ms (latest run ${now.count}: ${now.status})`);
  }
  if ((turn + 1) % 10 === 0) console.log(`turns: ${turn + 1}/${TURNS}`);
}
socket.close();
console.log(JSON.stringify({ projectId, longThreadId, chats: CHATS, turns: TURNS }));
process.exit(0);
