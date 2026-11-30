// @effect-diagnostics nodeBuiltinImport:off -- a command-line tool: plain HTTP to pair, a state file on disk.
// @effect-diagnostics globalDate:off globalConsole:off -- it prints its result for the caller.
/**
 * A phone, for tests outside this package (Cupola for Chrome's browser tests): pairs with a running
 * throwaway host as a phone-kind device and starts a chat the way the phone does, through the sealed
 * channel and `t3.socket` only (`thread.create` with creationSource "mobile", then
 * `message.dispatch`), as live.test.ts's phone half does. Not a test.
 *
 *   node test/phoneChat.ts <state file> '<request json>'
 *
 * The request: `{port, origin, capability, dataDir, projectId, title, instanceId, model}` — the host's
 * Cupola port, its public origin (WONDER_PUBLIC_ORIGIN, sent as Origin to 127.0.0.1), its loopback
 * owner capability (to confirm the pairing as the computer's owner), its WONDER_DATA_DIR (the host
 * key's pin), the Project, the chat's title and its provider instance and model. The first call pairs
 * and keeps the phone's device id and session in the state file; later calls are the same phone.
 * Prints `PHONECHAT {"threadId": …, "deviceKind": "phone"}` as its last line.
 *
 * Only ever point it at a host made for a test (never the owner's).
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeHttp from "node:http";

import { HostKeyFile } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";

import { publicJwk, signChallenge } from "../../../api/test/helpers.ts";
import { challengeOf, phoneCode } from "../../pairing/test/routeHelpers.ts";
import { connectSealed, openT3 } from "./sealedClient.ts";

interface Request {
  readonly port: number;
  readonly origin: string;
  readonly capability: string;
  readonly dataDir: string;
  readonly projectId: string;
  readonly title: string;
  readonly instanceId: string;
  readonly model: string;
}
interface Phone {
  readonly id: string;
  readonly csrf: string;
  readonly session: string;
}

const [statePath, requestText] = process.argv.slice(2);
if (statePath === undefined || requestText === undefined) {
  console.error("usage: node phoneChat.ts <state file> '<request json>'");
  process.exit(2);
}
const request = JSON.parse(requestText) as Request;
const KEY = { scalar: new Uint8Array(32).fill(43) };
const authority = request.origin.slice("https://".length);

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;

function cupola(method: string, path: string, as: "owner" | "phone", body?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const sent = NodeHttp.request({ host: "127.0.0.1", port: request.port, method, path, agent: false, timeout: 30_000 }, (response) => {
      const chunks: Array<Buffer> = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const answer = Buffer.concat(chunks).toString("utf8");
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) reject(new Error(`${method} ${path} answered ${status}: ${answer}`));
        else resolve(answer === "" ? undefined : JSON.parse(answer));
      });
    });
    // The owner by the loopback capability; the phone as a browser at the public origin would be.
    if (as === "owner") sent.setHeader("x-wonder-loopback-capability", request.capability);
    else {
      sent.setHeader("host", authority);
      sent.setHeader("origin", request.origin);
    }
    if (text !== undefined) sent.setHeader("content-type", "application/json");
    sent.on("timeout", () => sent.destroy(new Error(`${method} ${path} timed out after 30000 ms`)));
    sent.on("error", reject);
    sent.end(text);
  });
}

async function pair(): Promise<Phone> {
  const offer = await cupola("POST", "/api/v1/pairing/offers", "owner");
  const claim = await cupola("POST", "/api/v1/pairing/code", "phone", {
    humanCode: field(offer, "humanCode"),
    publicKey: publicJwk(KEY.scalar),
    label: "Test phone",
    sessionExpiration: "never",
    model: "iPhone12,1",
  });
  const id = String(field(claim, "deviceId"));
  const challenge = field(claim, "challenge");
  await cupola("POST", `/api/v1/pairing/pending/${id}/confirm`, "owner", { code: phoneCode(challenge) });
  const parsed = { ...challengeOf(challenge), deviceId: id };
  const session = await cupola("POST", "/api/v1/pairing/session", "phone", {
    challengeId: parsed.challengeId,
    signature: signChallenge(KEY, parsed),
  });
  return { id, csrf: String(field(session, "csrfToken")), session: String(field(session, "sessionToken")) };
}

const exitValue = (exit: Record<string, unknown>, what: string): unknown => {
  const inner = exit["exit"] as { readonly _tag?: string; readonly value?: unknown } | undefined;
  if (inner?._tag !== "Success") throw new Error(`${what} failed in T3: ${JSON.stringify(exit).slice(0, 1500)}`);
  return inner.value;
};

const phone: Phone = NodeFs.existsSync(statePath) ? (JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as Phone) : await pair();
NodeFs.writeFileSync(statePath, JSON.stringify(phone), { mode: 0o600 });

const pin = (await Effect.runPromise(HostKeyFile.hostKey(request.dataDir))).pin();
const client = await connectSealed(`ws://127.0.0.1:${request.port}/api/v1/rpc/sealed`, request.origin, pin, phone.session);
try {
  const fresh = { ...challengeOf(await client.ok("auth.challenge")), deviceId: phone.id };
  const initialized = await client.ok("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "Cupola" },
    auth: { deviceId: phone.id, csrfToken: phone.csrf, challengeId: fresh.challengeId, signature: signChallenge(KEY, fresh) },
  });
  const deviceKind = field(field(field(initialized, "capabilities"), "t3Socket"), "deviceKind");
  if (deviceKind !== "phone") throw new Error(`the host sees this device as ${String(deviceKind)}, not a phone`);
  const socket = await openT3(client);
  const threadId = `thread:phone:${NodeCrypto.randomUUID()}`;
  const modelSelection = { instanceId: request.instanceId, model: request.model };
  exitValue(
    await socket.request("orchestration.dispatchCommand", {
      type: "thread.create",
      createdBy: "user",
      creationSource: "mobile",
      commandId: `command:phone:${NodeCrypto.randomUUID()}`,
      threadId,
      projectId: request.projectId,
      title: request.title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    }),
    "thread.create",
  );
  exitValue(
    await socket.request("orchestration.dispatchCommand", {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "mobile",
      commandId: `command:phone:${NodeCrypto.randomUUID()}`,
      threadId,
      messageId: `message:phone:${NodeCrypto.randomUUID()}`,
      text: request.title,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
    }),
    "message.dispatch",
  );
  console.log(`PHONECHAT ${JSON.stringify({ threadId, deviceKind })}`);
} finally {
  await client.close();
}
