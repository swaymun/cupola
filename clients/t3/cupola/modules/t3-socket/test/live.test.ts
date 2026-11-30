// @effect-diagnostics nodeBuiltinImport:off -- a real host process, plain HTTP to pair, a frame log on disk.
// @effect-diagnostics globalDate:off globalFetch:off
/**
 * The contract live: Cupola's own entry (cupola/server/src/main.ts) as one process, T3's server
 * inside it, and a paired phone that chats through the sealed channel and `t3.socket` only.
 *
 * No model is called. The provider is T3's own free replay agent for dev servers
 * (upstream/apps/server/scripts/dev-replay-agent.ts): a local ACP agent that plays T3's recorded
 * turns with simulated streaming, so T3's real adapter and orchestration run. The phone adds it as
 * a provider instance itself, through `server.updateSettings`.
 *
 * The one step outside the phone's table is the project a thread needs (`projects.ensureScratch`
 * is a browser tag): the test makes it as the computer's owner on T3's own socket.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { HostKeyFile } from "@cupola/module-rpc-core";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { publicJwk, sign, signChallenge } from "../../../api/test/helpers.ts";
import { challengeOf, phoneCode } from "../../pairing/test/routeHelpers.ts";
import { callRpc, desktopBootstrapToken, desktopSignIn, startServer, type StartedServer, webSocketUrl } from "../../../server/test/harness.ts";
import { connectSealed, openT3, type Outcome, type SealedClient, type T3Socket } from "./sealedClient.ts";

const ORIGIN = "https://wonder.example.ts.net";
const AUTHORITY = ORIGIN.slice("https://".length);
const CAPABILITY = "live-test-capability";
const REPLAY_AGENT = NodePath.resolve(import.meta.dirname, "../../../../upstream/apps/server/scripts/dev-replay-agent.ts");
const KEY = { scalar: new Uint8Array(32).fill(41) };

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/** One request to Cupola's own listener, as the phone (its origin) or the owner (the capability). */
function cupola(
  port: number,
  method: string,
  path: string,
  as: "owner" | "phone",
  body?: unknown,
): Promise<{ readonly status: number; readonly json: unknown }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const request = NodeHttp.request(
      { host: "127.0.0.1", port, method, path, agent: false, timeout: 30_000 },
      (response) => {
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
      },
    );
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

/** The frame log the report quotes: one line per RPC frame, long strings shortened. */
const log: Array<string> = [];
/** The same frames whole, for whoever needs a value the short log cut. */
const fullLog: Array<string> = [];
const shorten = (text: string): string => (text.length <= 420 ? text : `${text.slice(0, 400)}… (${text.length} chars)`);
const note = (line: string): void => void log.push(`# ${line}`);

let server: StartedServer | undefined;
let cupolaPort = 0;
/** The chat the second test made; the terminal test opens its shell there. */
let chatThreadId: string | undefined;
let client: SealedClient | undefined;
let phone: { readonly id: string; readonly csrf: string; readonly session: string } | undefined;

const errorOf = (outcome: Outcome): { readonly code: number; readonly message: string; readonly body: unknown } => {
  if (!("error" in outcome)) return assert.fail(`expected an error, got ${JSON.stringify(outcome)}`);
  return { code: outcome.error.code, message: outcome.error.message, body: field(outcome.error.data, "body") };
};
const exitValue = (exit: Record<string, unknown>, what: string): unknown => {
  const inner = exit["exit"] as { readonly _tag?: string; readonly value?: unknown } | undefined;
  if (inner?._tag !== "Success") return assert.fail(`${what} failed in T3: ${JSON.stringify(exit).slice(0, 1500)}`);
  return inner.value;
};

beforeAll(async () => {
  const scratch = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-t3-socket-live-"));
  cupolaPort = await freePort();
  server = await startServer({
    scratch,
    // No CUPOLA_T3_SOCKET: the contract is served wherever the host runs (FIX-HOST-LIVE).
    env: {
      WONDER_LOOPBACK_CAPABILITY: CAPABILITY,
      WONDER_DATA_DIR: NodePath.join(scratch, "cupola-data"),
      WONDER_LISTEN_ADDR: `127.0.0.1:${cupolaPort}`,
      WONDER_PUBLIC_ORIGIN: ORIGIN,
    },
  });
}, 120_000);

afterAll(async () => {
  await client?.close();
  const directory = process.env.CUPOLA_T3_TRANSCRIPT_DIR;
  if (directory !== undefined && directory !== "") {
    NodeFs.mkdirSync(directory, { recursive: true });
    NodeFs.writeFileSync(NodePath.join(directory, "t3-socket-live.frames.log"), `${log.join("\n")}\n`);
    NodeFs.writeFileSync(NodePath.join(directory, "t3-socket-live.frames.full.log"), `${fullLog.join("\n")}\n`);
    NodeFs.writeFileSync(NodePath.join(directory, "t3-socket-live.server.log"), server?.output() ?? "");
  }
  const output = server?.output() ?? "";
  const code = await server?.stop();
  // 130 is the exit code of T3's runtime (Effect's runMain) for a stop by signal: a clean shutdown.
  if (server !== undefined && code !== 130) assert.fail(`the server exited with ${code}; output:\n${output.slice(-4000)}`);
}, 60_000);

describe("live: a paired phone chats through t3.socket with Cupola's own server process", () => {
  it("pairs, opens a sealed session, and reads the t3Socket capability", { timeout: 60_000 }, async () => {
    const offer = await cupola(cupolaPort, "POST", "/api/v1/pairing/offers", "owner");
    assert.strictEqual(offer.status, 201, JSON.stringify(offer.json));
    const claim = await cupola(cupolaPort, "POST", "/api/v1/pairing/code", "phone", {
      humanCode: field(offer.json, "humanCode"),
      publicKey: publicJwk(KEY.scalar),
      label: "Live test phone",
      sessionExpiration: "never",
      model: "iPhone15,2",
    });
    assert.strictEqual(claim.status, 200, JSON.stringify(claim.json));
    const id = String(field(claim.json, "deviceId"));
    const challenge = field(claim.json, "challenge");
    const confirmed = await cupola(cupolaPort, "POST", `/api/v1/pairing/pending/${id}/confirm`, "owner", {
      code: phoneCode(challenge),
    });
    assert.strictEqual(confirmed.status, 204, JSON.stringify(confirmed.json));
    const parsed = { ...challengeOf(challenge), deviceId: id };
    const session = await cupola(cupolaPort, "POST", "/api/v1/pairing/session", "phone", {
      challengeId: parsed.challengeId,
      signature: signChallenge(KEY, parsed),
    });
    assert.strictEqual(session.status, 200, JSON.stringify(session.json));
    phone = { id, csrf: String(field(session.json, "csrfToken")), session: String(field(session.json, "sessionToken")) };

    const pin = (await Effect.runPromise(HostKeyFile.hostKey(NodePath.join(server!.scratch, "cupola-data")))).pin();
    client = await connectSealed(`ws://127.0.0.1:${cupolaPort}/api/v1/rpc/sealed`, ORIGIN, pin, phone.session, (direction, text) => {
      log.push(`${direction} ${shorten(text)}`);
      fullLog.push(`${direction} ${text}`);
    });
    const fresh = { ...challengeOf(await client.ok("auth.challenge")), deviceId: id };
    const initialized = (await client.ok("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "Cupola" },
      auth: { deviceId: id, csrfToken: phone.csrf, challengeId: fresh.challengeId, signature: signChallenge(KEY, fresh) },
    })) as Record<string, unknown>;
    assert.strictEqual(initialized["authority"], "device");
    assert.deepStrictEqual((initialized["capabilities"] as Record<string, unknown>)["t3Socket"], {
      orchestrationProtocol: 2,
      deviceKind: "phone",
      maxInboundFrameBytes: 262_144,
      maxOutboundFrameBytes: 16_777_216,
      maxSockets: 4,
    });
    assert.includeMembers(initialized["methods"] as Array<string>, ["t3.open", "t3.send", "t3.close"]);
    assert.includeMembers(initialized["notifications"] as Array<string>, ["t3.frame", "t3.closed"]);
  });

  let socket: T3Socket | undefined;
  it("subscribes to the shell, creates a thread, sends a message and receives T3's streamed items", { timeout: 180_000 }, async () => {
    assert.isDefined(client, "the pairing test did not run");
    // The project, as the computer's owner on T3's own socket (not a phone tag).
    const token = await desktopBootstrapToken(server!.readyFile.bootstrapSecret!);
    const owner = await desktopSignIn(server!.ready.origin, token);
    const ensured = await callRpc(
      webSocketUrl(server!.ready.origin, { orchestrationProtocol: "2", wsTicket: owner.ticket! }),
      "projects.ensureScratch",
      {},
    );
    assert.strictEqual(ensured.exit._tag, "Success", JSON.stringify(ensured));
    const projectId = String(field(ensured.exit.value, "projectId"));
    note(`owner (T3's own socket): projects.ensureScratch -> ${projectId}`);

    socket = await openT3(client!);
    assert.match(socket.id, /^t3s_\d+$/);

    // A unary call: T3's own configuration.
    const config = exitValue(await socket.request("server.getConfig", {}), "server.getConfig");
    assert.isObject(config);

    // T3's replay agent as a provider instance, added by the phone.
    exitValue(
      await socket.request("server.updateSettings", {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: "devReplay",
          instance: {
            driver: "acpRegistry",
            displayName: "Replay (dev)",
            config: { source: "local", commandPath: process.execPath, commandArgs: [REPLAY_AGENT] },
          },
        },
      }),
      "server.updateSettings",
    );

    const shell = await socket.stream("orchestration.subscribeShell", {});
    await socket.until(
      () => shell.values.find((value) => field(value, "kind") === "snapshot"),
      "the shell snapshot",
    );

    const threadId = `thread:live:${NodeCrypto.randomUUID()}`;
    chatThreadId = threadId;
    const created = await socket.request("orchestration.dispatchCommand", {
      type: "thread.create",
      createdBy: "user",
      creationSource: "mobile",
      commandId: `command:live:${NodeCrypto.randomUUID()}`,
      threadId,
      projectId,
      title: "Live test chat",
      modelSelection: { instanceId: "devReplay", model: "multi-turn" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    exitValue(created, "thread.create");
    // The shell stream, still open, names the new thread.
    await socket.until(
      () => shell.values.find((value) => JSON.stringify(value).includes(threadId)),
      "the new thread on the shell stream",
    );

    const thread = await socket.stream("orchestration.subscribeThread", { threadId });
    await socket.until(
      () => thread.values.find((value) => ["snapshot", "synchronized"].includes(String(field(value, "kind")))),
      "the thread's first stream item",
    );

    const dispatched = await socket.request("orchestration.dispatchCommand", {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "mobile",
      commandId: `command:live:${NodeCrypto.randomUUID()}`,
      threadId,
      messageId: `message:live:${NodeCrypto.randomUUID()}`,
      text: "Hello from the phone.",
      attachments: [],
      modelSelection: { instanceId: "devReplay", model: "multi-turn" },
      dispatchMode: { type: "start_immediately" },
    });
    exitValue(dispatched, "message.dispatch");

    const eventType = (value: unknown): string => String(field(field(value, "event"), "type"));
    const payloads = (type: string): ReadonlyArray<unknown> =>
      thread.values.filter((value) => eventType(value) === type).map((value) => field(field(value, "event"), "payload"));
    const statuses = (): ReadonlyArray<string> => payloads("run.updated").map((run) => String(field(run, "status")));
    // Streamed: the run's items arrive as events while it runs, then the run settles.
    await socket.until(
      () => (["completed", "failed", "interrupted"].includes(statuses().at(-1) ?? "") ? true : undefined),
      "the run's end",
      120_000,
    );
    assert.strictEqual(statuses()[0], "running", statuses().join(", "));
    assert.strictEqual(statuses().at(-1), "completed", statuses().join(", "));
    const types = new Set(thread.values.filter((value) => field(value, "kind") === "event").map(eventType));
    assert.includeMembers([...types], ["message.updated", "run.created", "turn-item.updated", "run.updated"]);
    // The phone's message and the agent's answer are both items of the stream.
    const items = payloads("turn-item.updated");
    const user = items.find((item) => field(item, "type") === "user_message");
    assert.strictEqual(field(user, "text"), "Hello from the phone.");
    assert.strictEqual(field(user, "creationSource"), "mobile");
    const assistant = items.filter((item) => field(item, "type") === "assistant_message");
    assert.isAbove(assistant.length, 0, `turn items: ${items.map((item) => String(field(item, "type"))).join(", ")}`);
    assert.isAbove(String(field(assistant.at(-1), "text") ?? "").length, 0, JSON.stringify(assistant.at(-1)).slice(0, 800));
    note(`the agent answered: ${JSON.stringify(String(field(assistant.at(-1), "text")).slice(0, 200))}`);
    note(`thread stream: ${thread.values.length} items; event types: ${[...types].toSorted().join(", ")}`);
    note(`run statuses: ${statuses().join(" -> ")}; turn items: ${items.map((item) => String(field(item, "type"))).join(", ")}`);
  });

  it("opens a terminal in the chat, types a command, reads its output and closes it", { timeout: 60_000 }, async () => {
    assert.isDefined(socket, "the chat test did not run");
    assert.isDefined(chatThreadId, "the chat test made no thread");
    const threadId = chatThreadId!;
    const terminalId = "term-phone-1";
    const cwd = NodeFs.realpathSync(NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-t3-socket-terminal-")));

    const listed = await socket!.stream("subscribeTerminalMetadata", {});
    await socket!.until(() => listed.values.find((value) => field(value, "type") === "snapshot"), "the terminal list");

    const opened = exitValue(
      await socket!.request("terminal.open", { threadId, terminalId, cwd, cols: 80, rows: 24 }),
      "terminal.open",
    );
    assert.strictEqual(field(opened, "terminalId"), terminalId);
    assert.strictEqual(field(opened, "cwd"), cwd);
    await socket!.until(
      () => listed.values.find((value) => field(value, "type") === "upsert" && field(field(value, "terminal"), "terminalId") === terminalId),
      "the new terminal on the list stream",
    );

    const attached = await socket!.stream("terminal.attach", { threadId, terminalId });
    await socket!.until(() => attached.values.find((value) => field(value, "type") === "snapshot"), "the attach snapshot");
    // What the shell echoes of the typed line holds the quotes; only the command's output is `cupola-ok`.
    exitValue(await socket!.request("terminal.write", { threadId, terminalId, data: "echo 'cupola'-'ok'\r" }), "terminal.write");
    const printed = (): string =>
      attached.values
        .map((value) =>
          field(value, "type") === "output" ? String(field(value, "data")) : field(value, "type") === "snapshot" ? String(field(field(value, "snapshot"), "history")) : "",
        )
        .join("");
    await socket!.until(() => (printed().includes("cupola-ok") ? true : undefined), "the command's output");
    note(`terminal: ${attached.values.length} attach items; output holds cupola-ok`);

    exitValue(await socket!.request("terminal.resize", { threadId, terminalId, cols: 100, rows: 30 }), "terminal.resize");
    exitValue(await socket!.request("terminal.close", { threadId, terminalId, deleteHistory: true }), "terminal.close");
    await socket!.until(
      () => listed.values.find((value) => field(value, "type") === "remove" && field(value, "terminalId") === terminalId),
      "the terminal leaving the list stream",
    );
    NodeFs.rmSync(cwd, { recursive: true, force: true });
  });

  it("a refused tag and an unsigned respond are refused, and the socket stays open", { timeout: 60_000 }, async () => {
    assert.isDefined(socket, "the chat test did not run");
    const refusedTag = errorOf(
      await socket!.sendFrame({ _tag: "Request", id: "900", tag: "terminal.clear", payload: {}, headers: [] }),
    );
    assert.deepStrictEqual(refusedTag, {
      code: -32003,
      message: "This isn't available from this device.",
      body: { error: "tag_not_allowed", tag: "terminal.clear" },
    });
    const respond = { type: "runtime-request.respond", commandId: "cmd-1", threadId: "thread-1", requestId: "rr-1", decision: "accept" };
    const unsigned = errorOf(
      await socket!.sendFrame({ _tag: "Request", id: "901", tag: "orchestration.dispatchCommand", payload: respond, headers: [] }),
    );
    assert.deepStrictEqual(unsigned, {
      code: -32001,
      message: "Answer this request on a paired device that can sign it.",
      body: { error: "approval_signature_required" },
    });
    const forged = errorOf(
      await socket!.sendFrame({
        _tag: "Request",
        id: "902",
        tag: "orchestration.dispatchCommand",
        payload: respond,
        headers: [["x-cupola-approval", JSON.stringify({ actionNonce: "n-1", issuedAtMs: Date.now(), expectedState: "pending", signature: sign(new Uint8Array(32).fill(9), new Uint8Array(8)) })]],
      }),
    );
    assert.deepStrictEqual(forged.body, { error: "approval_signature_invalid" });

    // More sockets for the same device reuse its T3 session; the fifth on one connection is refused.
    const more = [];
    for (let count = 0; count < 3; count += 1) more.push(await openT3(client!));
    exitValue(await more[2]!.request("server.getConfig", {}), "server.getConfig on a fourth socket");
    assert.strictEqual(errorOf(await client!.call("t3.open", {})).code, -32092);
    for (const extra of more) assert.deepStrictEqual(await client!.call("t3.close", { id: extra.id }), { result: {} });

    // A provider's Update is forwarded, and T3's own guard answers: an instance T3 does not have has
    // no one-click update, so nothing is installed and T3's typed failure reaches the phone.
    const update = await socket!.request("server.updateProvider", { provider: "codex", instanceId: "no-such-instance" });
    assert.deepStrictEqual(update["exit"], {
      _tag: "Failure",
      cause: [{ _tag: "Fail", error: { _tag: "ServerProviderUpdateError", provider: "codex", reason: "This provider does not support one-click updates." } }],
    });

    // Still open: T3 answers a call on the same socket.
    exitValue(await socket!.request("server.getConfig", {}), "server.getConfig after the refusals");
    assert.deepStrictEqual(await client!.call("t3.close", { id: socket!.id }), { result: {} });
    assert.isUndefined(socket!.closedWith());
    assert.strictEqual(errorOf(await client!.call("t3.send", { id: socket!.id, frame: '{"_tag":"Ping"}' })).code, -32004);
  });
});
