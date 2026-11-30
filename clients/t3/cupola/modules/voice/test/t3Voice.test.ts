// @effect-diagnostics nodeBuiltinImport:off -- a scripted T3 on a loopback HTTP listener.
/**
 * T3's voice input for a paired device (src/t3Voice.ts): who may call it, the T3 session the host
 * sends in the device's place, and a recording staged in chunks and posted to T3 whole and intact.
 * T3 is scripted on loopback; the browser flow itself is clients/chrome/tests/browser/voice-input.spec.ts.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import type { Http, Router } from "@cupola/module-rpc-core";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { T3Voice } from "../src/index.ts";

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Buffer;
}

/** T3's voice routes, scripted: the token `stale` is refused as T3 refuses an ended session. */
function scriptedT3(): Promise<{ readonly url: string; readonly seen: Array<Seen>; readonly close: () => Promise<void> }> {
  const seen: Array<Seen> = [];
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks) });
      response.writeHead(request.headers.authorization === "Bearer stale" ? 401 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify({ text: "heard", bytes: Buffer.concat(chunks).length }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

let t3: Awaited<ReturnType<typeof scriptedT3>>;
/** Tokens issued, in order: the first is `stale` so the retry with a fresh one is exercised. */
const issued: Array<{ readonly deviceId: string; readonly fresh: boolean }> = [];
let routes: { readonly plain: Router.Handler; readonly recording: Router.Handler };

beforeAll(async () => {
  t3 = await scriptedT3();
  routes = await Effect.runPromise(
    T3Voice.makeRoutes.pipe(
      Effect.provideService(
        T3Voice.T3Voice,
        T3Voice.T3Voice.of({
          origin: t3.url,
          tokenFor: Effect.fn("scripted.tokenFor")(function* (deviceId: string, fresh: boolean) {
            issued.push({ deviceId, fresh });
            return issued.length === 1 ? "stale" : `token-${deviceId}`;
          }),
        }),
      ),
    ),
  );
}, 30_000);

afterAll(async () => {
  await t3?.close();
}, 30_000);

const context = (
  method: string,
  path: string,
  body: unknown,
  options: { readonly sealed?: boolean; readonly deviceId?: string | null; readonly query?: string } = {},
): Router.RouteContext => ({
  request: {
    method,
    path,
    query: options.query,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(body)),
    sealedCall: options.sealed ?? true,
  },
  params: {},
  authority: {
    localOwner: false,
    owner: true,
    device: options.deviceId === null ? undefined : { deviceId: options.deviceId ?? "browser-1", sessionBinding: "b" },
    matchedOrigin: undefined,
  },
});

const run = (handler: Router.Handler, routeContext: Router.RouteContext): Promise<Http.HostResponse> => Effect.runPromise(handler(routeContext));
const json = (response: Http.HostResponse): Record<string, unknown> => JSON.parse(Buffer.from(response.body).toString("utf8")) as Record<string, unknown>;
const sha256 = (bytes: Uint8Array): string => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

describe("T3's voice input through http.request", () => {
  it("answers only a sealed call from a paired device", { timeout: 30_000 }, async () => {
    const before = t3.seen.length;
    assert.strictEqual((await run(routes.plain, context("GET", "/api/v1/t3/voice/status", undefined, { sealed: false }))).status, 404);
    assert.strictEqual((await run(routes.plain, context("GET", "/api/v1/t3/voice/status", undefined, { deviceId: null }))).status, 404);
    assert.strictEqual(t3.seen.length, before, "nothing reached T3");
  });

  it("calls T3 with the device's T3 session, issuing a new one once when T3 has ended it", { timeout: 30_000 }, async () => {
    const answer = await run(routes.plain, context("POST", "/api/v1/t3/voice/models/select", { modelId: "m" }, { query: "x=1" }));
    assert.strictEqual(answer.status, 200);
    const [refused, accepted] = t3.seen.slice(-2);
    assert.strictEqual(refused!.headers.authorization, "Bearer stale");
    assert.strictEqual(accepted!.headers.authorization, "Bearer token-browser-1");
    assert.strictEqual(accepted!.url, "/api/voice/models/select?x=1");
    assert.strictEqual(accepted!.body.toString("utf8"), JSON.stringify({ modelId: "m" }));
    // Nothing of the device's goes to T3 but the path, query, type and body.
    assert.isUndefined(accepted!.headers.cookie);
    assert.deepStrictEqual(issued.slice(0, 2), [
      { deviceId: "browser-1", fresh: false },
      { deviceId: "browser-1", fresh: true },
    ]);
  });

  it("stages a recording in chunks and posts it to T3 whole", { timeout: 30_000 }, async () => {
    const audio = NodeCrypto.randomBytes(T3Voice.MAX_CHUNK_BYTES + 1000);
    const chunk = (offset: number, length: number, overrides: Record<string, unknown> = {}) =>
      context("POST", "/api/v1/t3/voice/transcribe", {
        offset,
        totalBytes: audio.length,
        sha256: sha256(audio),
        contentType: "application/octet-stream",
        chunk: audio.subarray(offset, offset + length).toString("base64"),
        ...overrides,
      });
    const before = t3.seen.length;
    const first = await run(routes.recording, chunk(0, T3Voice.MAX_CHUNK_BYTES));
    assert.strictEqual(first.status, 202);
    assert.deepStrictEqual(json(first), { staged: T3Voice.MAX_CHUNK_BYTES });
    // A chunk from the wrong place is refused with how much the host holds.
    const misplaced = await run(routes.recording, chunk(10, 10));
    assert.strictEqual(misplaced.status, 409);
    assert.strictEqual(json(misplaced)["staged"], T3Voice.MAX_CHUNK_BYTES);
    assert.strictEqual(t3.seen.length, before, "nothing reaches T3 before the last chunk");
    const last = await run(routes.recording, chunk(T3Voice.MAX_CHUNK_BYTES, 1000));
    assert.strictEqual(last.status, 200);
    assert.deepStrictEqual(json(last), { text: "heard", bytes: audio.length });
    const posted = t3.seen.at(-1)!;
    assert.strictEqual(posted.url, "/api/voice/transcribe");
    assert.strictEqual(posted.headers["content-type"], "application/octet-stream");
    assert.isTrue(posted.body.equals(audio));
  });

  it("refuses a recording that is not the one named, and one too long", { timeout: 30_000 }, async () => {
    const audio = NodeCrypto.randomBytes(500);
    const before = t3.seen.length;
    const changed = await run(
      routes.recording,
      context("POST", "/api/v1/t3/voice/transcribe", {
        offset: 0,
        totalBytes: audio.length,
        sha256: sha256(Buffer.from("something else")),
        contentType: "application/octet-stream",
        chunk: audio.toString("base64"),
      }),
    );
    assert.strictEqual(changed.status, 422);
    const tooLong = await run(
      routes.recording,
      context("POST", "/api/v1/t3/voice/transcribe", {
        offset: 0,
        totalBytes: T3Voice.MAX_RECORDING_BYTES + 1,
        sha256: sha256(audio),
        contentType: "application/octet-stream",
        chunk: audio.toString("base64"),
      }),
    );
    assert.strictEqual(tooLong.status, 413);
    assert.strictEqual(t3.seen.length, before, "nothing reached T3");
  });
});
