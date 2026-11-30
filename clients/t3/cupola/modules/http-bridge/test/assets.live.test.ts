// @effect-diagnostics nodeBuiltinImport:off -- a real host process, plain HTTP to pair, attachment files on disk.
/**
 * T3's assets live: Cupola's own entry (cupola/server/src/main.ts) as one process with T3's server
 * inside it, and a paired phone that mints a URL with `assets.createUrl` on its T3 socket and
 * fetches it with `http.request`, as the phone's html_render page does. T3's own signer and token
 * check decide what is allowed; the host adds the SHA-256 and the type check.
 *
 * No model is called: the attachments are files written into T3's attachment folder, as T3's
 * html_render stores a page.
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

import { publicJwk, signChallenge } from "../../../api/test/helpers.ts";
import { challengeOf, phoneCode } from "../../pairing/test/routeHelpers.ts";
import { startServer, type StartedServer } from "../../../server/test/harness.ts";
import { connectSealed, openT3, type SealedClient, type T3Socket } from "../../t3-socket/test/sealedClient.ts";

const ORIGIN = "https://wonder.example.ts.net";
const AUTHORITY = ORIGIN.slice("https://".length);
const CAPABILITY = "assets-live-capability";
const KEY = { scalar: new Uint8Array(32).fill(43) };

const PAGE = Buffer.from(`<!doctype html><html><body><h1>Quarterly chart</h1><script>document.body.dataset.ok="1"</script></body></html>`);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), NodeCrypto.randomBytes(64)]);

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/** One JSON request to Cupola's own listener, as the owner (the capability) or the phone (its origin). */
function cupola(
  port: number,
  method: string,
  path: string,
  as: "owner" | "phone",
  body?: unknown,
  session?: string,
): Promise<{ readonly status: number; readonly json: unknown }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const request = NodeHttp.request({ host: "127.0.0.1", port, method, path, agent: false, timeout: 30_000 }, (response) => {
      const chunks: Array<Buffer> = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const answer = Buffer.concat(chunks).toString("utf8");
        // A plain-text answer (an authentication refusal) stays text.
        const json: unknown = answer === "" ? undefined : /^[[{"]/.test(answer) ? JSON.parse(answer) : answer;
        resolve({ status: response.statusCode ?? 0, json });
      });
    });
    if (as === "owner") request.setHeader("x-wonder-loopback-capability", CAPABILITY);
    else {
      request.setHeader("host", AUTHORITY);
      request.setHeader("origin", ORIGIN);
      if (session !== undefined) request.setHeader("cookie", `__Host-wonder_session=${session}`);
    }
    if (text !== undefined) request.setHeader("content-type", "application/json");
    request.on("timeout", () => request.destroy(new Error(`${method} ${path} timed out after 30000 ms`)));
    request.on("error", reject);
    request.end(text);
  });
}

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;
const sha256 = (bytes: Uint8Array): string => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

let server: StartedServer | undefined;
let port = 0;
let client: SealedClient | undefined;
let socket: T3Socket | undefined;
let sessionToken = "";

/** Writes a file into T3's attachment folder under a new id with this extension; returns the id. */
function storeAttachment(extension: string, bytes: Uint8Array): string {
  const id = `assets-live-${NodeCrypto.randomUUID()}-${extension}`;
  const folder = NodePath.join(server!.baseDir, "userdata", "attachments");
  NodeFs.mkdirSync(folder, { recursive: true });
  NodeFs.writeFileSync(NodePath.join(folder, `${id}.${extension}`), bytes);
  return id;
}

/** `assets.createUrl` on the phone's T3 socket, as T3's web app mints an inline html_render page. */
async function mint(attachmentId: string, mimeType: string): Promise<string> {
  const exit = await socket!.request("assets.createUrl", {
    resource: { _tag: "attachment", attachmentId, fileName: "page", mimeType, disposition: "inline" },
  });
  const inner = exit["exit"] as { readonly _tag?: string; readonly value?: unknown } | undefined;
  if (inner?._tag !== "Success") return assert.fail(`assets.createUrl failed in T3: ${JSON.stringify(exit).slice(0, 1500)}`);
  const relativeUrl = String(field(inner.value, "relativeUrl"));
  assert.match(relativeUrl, /^\/api\/assets\/[^/]+\/[^/]+$/);
  return relativeUrl;
}

/** The phone's path for T3's `/api/assets/<rest>`. */
const bridged = (relativeUrl: string): string => `/api/v1/t3/assets/${relativeUrl.slice("/api/assets/".length)}`;
const fetch = (path: string): Promise<unknown> => client!.ok("http.request", { method: "GET", path });
const bodyOf = (answer: unknown): Buffer => Buffer.from(String(field(answer, "body")), "base64");

beforeAll(async () => {
  const scratch = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-assets-live-"));
  port = await freePort();
  server = await startServer({
    scratch,
    env: {
      CUPOLA_T3_SOCKET: "1",
      WONDER_LOOPBACK_CAPABILITY: CAPABILITY,
      WONDER_DATA_DIR: NodePath.join(scratch, "cupola-data"),
      WONDER_LISTEN_ADDR: `127.0.0.1:${port}`,
      WONDER_PUBLIC_ORIGIN: ORIGIN,
    },
  });
  const offer = await cupola(port, "POST", "/api/v1/pairing/offers", "owner");
  assert.strictEqual(offer.status, 201, JSON.stringify(offer.json));
  const claim = await cupola(port, "POST", "/api/v1/pairing/code", "phone", {
    humanCode: field(offer.json, "humanCode"),
    publicKey: publicJwk(KEY.scalar),
    label: "Assets test phone",
    sessionExpiration: "never",
    model: "iPhone15,2",
  });
  assert.strictEqual(claim.status, 200, JSON.stringify(claim.json));
  const id = String(field(claim.json, "deviceId"));
  const challenge = field(claim.json, "challenge");
  const confirmed = await cupola(port, "POST", `/api/v1/pairing/pending/${id}/confirm`, "owner", { code: phoneCode(challenge) });
  assert.strictEqual(confirmed.status, 204, JSON.stringify(confirmed.json));
  const parsed = { ...challengeOf(challenge), deviceId: id };
  const session = await cupola(port, "POST", "/api/v1/pairing/session", "phone", {
    challengeId: parsed.challengeId,
    signature: signChallenge(KEY, parsed),
  });
  assert.strictEqual(session.status, 200, JSON.stringify(session.json));
  sessionToken = String(field(session.json, "sessionToken"));
  const pin = (await Effect.runPromise(HostKeyFile.hostKey(NodePath.join(scratch, "cupola-data")))).pin();
  client = await connectSealed(`ws://127.0.0.1:${port}/api/v1/rpc/sealed`, ORIGIN, pin, sessionToken);
  const fresh = { ...challengeOf(await client.ok("auth.challenge")), deviceId: id };
  await client.ok("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "Cupola" },
    auth: { deviceId: id, csrfToken: String(field(session.json, "csrfToken")), challengeId: fresh.challengeId, signature: signChallenge(KEY, fresh) },
  });
  socket = await openT3(client);
}, 150_000);

afterAll(async () => {
  await client?.close();
  const output = server?.output() ?? "";
  const code = await server?.stop();
  // 130 is the exit code of T3's runtime for a stop by signal: a clean shutdown.
  if (server !== undefined && code !== 130) assert.fail(`the server exited with ${code}; output:\n${output.slice(-4000)}`);
}, 60_000);

describe("live: a phone fetches T3's assets through http.request", () => {
  it("fetches an html_render page T3 signed, with its SHA-256", { timeout: 60_000 }, async () => {
    const url = await mint(storeAttachment("html", PAGE), "text/html");
    const answer = await fetch(bridged(url));
    assert.strictEqual(field(answer, "status"), 200, JSON.stringify(answer).slice(0, 400));
    assert.strictEqual(field(answer, "contentType"), "text/html; charset=utf-8");
    assert.deepStrictEqual(bodyOf(answer), PAGE);
    assert.strictEqual(field(answer, "sha256"), sha256(PAGE));
    // A picture, the same way.
    const picture = await fetch(bridged(await mint(storeAttachment("png", PNG), "image/png")));
    assert.strictEqual(field(picture, "status"), 200);
    assert.strictEqual(field(picture, "contentType"), "image/png");
    assert.strictEqual(field(picture, "sha256"), sha256(PNG));
  });

  it("gets T3's refusal for a tampered token or another file's name", { timeout: 60_000 }, async () => {
    const url = await mint(storeAttachment("html", PAGE), "text/html");
    const [, , , token, file] = url.split("/");
    // One character of the signed claims changed: T3's signature check fails.
    const flipped = `${token!.slice(0, 5)}${token![5] === "A" ? "B" : "A"}${token!.slice(6)}`;
    for (const path of [`/api/v1/t3/assets/${flipped}/${file}`, `/api/v1/t3/assets/${token!.split(".")[0]}.AAAA/${file}`]) {
      const answer = await fetch(path);
      assert.strictEqual(field(answer, "status"), 404, path);
      assert.strictEqual(field(answer, "errorCode"), "asset_not_found", path);
      assert.isUndefined(field(answer, "sha256"), path);
    }
  });

  it("refuses a file whose bytes are not the type T3 serves it as", { timeout: 60_000 }, async () => {
    // A .png attachment that holds a page: T3 serves it as image/png.
    const url = await mint(storeAttachment("png", PAGE), "image/png");
    const answer = await fetch(bridged(url));
    assert.strictEqual(field(answer, "status"), 422, JSON.stringify(answer).slice(0, 400));
    assert.strictEqual(field(answer, "errorCode"), "asset_type_mismatch");
    assert.notInclude(bodyOf(answer).toString("utf8"), "Quarterly chart");
  });

  it("is not reachable over the phone's plain HTTP, even with its session", { timeout: 60_000 }, async () => {
    const url = await mint(storeAttachment("html", PAGE), "text/html");
    // The session is good: the same call answers 200 a moment later inside the channel.
    const answer = await cupola(port, "GET", bridged(url), "phone", undefined, sessionToken);
    assert.strictEqual(answer.status, 404, JSON.stringify(answer.json));
    assert.strictEqual(field(await fetch(bridged(url)), "status"), 200);
  });
});
