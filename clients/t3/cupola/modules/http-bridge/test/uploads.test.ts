// @effect-diagnostics nodeBuiltinImport:off -- a scripted T3 on a loopback HTTP listener; the contract's vector file.
/**
 * T3's attachment uploads through `http.request` (src/uploads.ts): a sealed phone sends a file in
 * chunks to `/api/v1/t3/attachments/upload/…`, the host stages them and posts the whole file to a
 * scripted T3 on loopback. The steps of the contract's vector (tests/fixtures/t3-socket/http.json,
 * `upload`) are replayed as written; then size, type and who may call.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { layer as pairingLayer } from "@cupola/module-pairing";
import * as RpcCore from "@cupola/module-rpc-core";
import { HostKeyFile } from "@cupola/module-rpc-core";
import { makeTestHost, TEST_ORIGIN, type TestHost } from "@cupola/module-rpc-core/testing";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";

import { at, type Client, code, connectSealed, ok, pairedPhone, rpcError, SESSION_COOKIE, signedChallenge } from "../../rpc-core/test/hostHelpers.ts";
import { Assets, layerOver, Uploads } from "../src/index.ts";

const { codes } = RpcCore.Protocol;

interface Vector {
  readonly upload: {
    readonly bytes: { readonly pngSignatureThenRange256Times: number; readonly length: number; readonly sha256: string };
    readonly steps: ReadonlyArray<{ readonly c?: { readonly params: Record<string, unknown> }; readonly h?: { readonly result: Record<string, unknown> } }>;
    readonly integrityFailure: { readonly c: { readonly params: Record<string, unknown> }; readonly h: { readonly result: Record<string, unknown> } };
    readonly maxChunkBytes: number;
    readonly maxTotalBytes: number;
  };
}
const vector = JSON.parse(
  NodeFs.readFileSync(NodePath.resolve(import.meta.dirname, "../../../../../../tests/fixtures/t3-socket/http.json"), "utf8"),
) as Vector;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** The vector's file: the PNG signature, then bytes 0..255 repeated. */
const FILE = Buffer.concat([
  Buffer.from(PNG_SIGNATURE),
  ...Array.from({ length: vector.upload.bytes.pngSignatureThenRange256Times }, () => Buffer.from(Array.from({ length: 256 }, (_, byte) => byte))),
]);
const sha256 = (bytes: Uint8Array): string => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const CHUNK = vector.upload.maxChunkBytes;
const PATH = "/api/v1/t3/attachments/upload/att-1?sig=s&exp=1";

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Buffer;
}

/** T3's upload route, scripted: 204 for a known attachment, T3's own refusals for the others. */
function scriptedT3(): Promise<{
  readonly url: string;
  readonly seen: Array<Seen>;
  /** `/api/attachments/upload/slow…` is answered only when the test calls `release`; `arrived` resolves when it is posted. */
  readonly slow: { readonly arrived: Promise<void>; readonly release: () => void };
  readonly close: () => Promise<void>;
}> {
  const seen: Array<Seen> = [];
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = request.url ?? "";
      seen.push({ method: request.method ?? "", url, headers: request.headers, body: Buffer.concat(chunks) });
      if (url.startsWith("/api/attachments/upload/expired")) {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("Not Found");
      } else if (url.startsWith("/api/attachments/upload/slow")) {
        arrive();
        void released.then(() => {
          response.writeHead(204);
          response.end();
        });
      } else if (url.startsWith("/api/attachments/upload/short")) {
        response.writeHead(400, { "content-type": "text/plain" });
        response.end("Body was 3 bytes, expected 4.");
      } else {
        response.writeHead(204);
        response.end();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        seen,
        slow: { arrived, release },
        close: () =>
          new Promise((done) => {
            release();
            server.close(() => done());
          }),
      });
    });
  });
}

async function sealedPhone(host: TestHost): Promise<Client> {
  const key = await pairedPhone(host);
  const { base } = await host.listen();
  const pin = (await host.run(HostKeyFile.hostKey(host.config.dataDir))).pin();
  const sealed = await connectSealed(`${base.replace("http://", "ws://")}/api/v1/rpc/sealed`, TEST_ORIGIN, pin, "session-token");
  const phone = typeof sealed === "object" ? sealed : assert.fail(`no sealed socket: ${sealed}`);
  const challenge = ok(await phone.call("auth.challenge"));
  ok(await phone.call("initialize", { protocolVersion: 1, clientInfo: { name: "phone" }, auth: signedChallenge(key, challenge) }));
  return phone;
}

const bodyText = (answer: unknown): string => Buffer.from(String(at(answer, "body")), "base64").toString("utf8");

/** One chunk of `file` as an `http.request` call. */
const chunkOf = (
  file: Uint8Array,
  offset: number,
  options: { readonly path?: string; readonly sha256?: string; readonly contentType?: string; readonly sendOffset?: number; readonly totalBytes?: number; readonly length?: number } = {},
): unknown => ({
  method: "POST",
  path: options.path ?? PATH,
  body: Buffer.from(file.subarray(offset, offset + (options.length ?? CHUNK))).toString("base64"),
  upload: {
    offset: options.sendOffset ?? offset,
    totalBytes: options.totalBytes ?? file.length,
    sha256: options.sha256 ?? sha256(file),
    contentType: options.contentType ?? "image/png",
  },
});

/** Sends every chunk of `file` in order and returns the last answer. */
async function uploadWhole(phone: Client, file: Uint8Array, options: Parameters<typeof chunkOf>[2] = {}): Promise<unknown> {
  let answer: unknown;
  for (let offset = 0; offset === 0 || offset < file.length; offset += CHUNK) {
    answer = ok(await phone.call("http.request", chunkOf(file, offset, options)));
    if (at(answer, "status") !== 202) break;
  }
  return answer;
}

let t3: Awaited<ReturnType<typeof scriptedT3>>;
let host: TestHost;
let phone: Client;

beforeAll(async () => {
  t3 = await scriptedT3();
  host = await makeTestHost({
    modules: [RpcCore.layer, pairingLayer, layerOver(Layer.succeed(Assets.T3Origin, Assets.originOf(t3.url)))],
  });
  phone = await sealedPhone(host);
}, 30_000);

afterAll(async () => {
  phone?.socket.close();
  await host?.close();
  await t3?.close();
}, 30_000);

describe("http.request stages an attachment upload (http.json, upload)", () => {
  it("is the vector's file and limits", () => {
    assert.strictEqual(FILE.length, vector.upload.bytes.length);
    assert.strictEqual(sha256(FILE), vector.upload.bytes.sha256);
    assert.strictEqual(Uploads.MAX_CHUNK_BYTES, vector.upload.maxChunkBytes);
    assert.strictEqual(Uploads.MAX_TOTAL_BYTES, vector.upload.maxTotalBytes);
  });

  it("replays the vector: a chunk, a wrong offset, the last chunk, T3's answer", { timeout: 30_000 }, async () => {
    const calls = vector.upload.steps.filter((step) => step.c !== undefined).map((step) => step.c!.params);
    const answers = vector.upload.steps.filter((step) => step.h !== undefined).map((step) => step.h!.result);
    assert.strictEqual(calls.length, 3);
    // The vector writes each body as a range of the file.
    const bodies = [FILE.subarray(0, CHUNK), FILE.subarray(CHUNK), FILE.subarray(CHUNK)];
    assert.isAtMost(FILE.length - CHUNK, CHUNK);
    const before = t3.seen.length;
    for (const [index, params] of calls.entries()) {
      const answer = ok(await phone.call("http.request", { ...params, body: Buffer.from(bodies[index]!).toString("base64") })) as Record<string, unknown>;
      // The host leaves out what the vector writes as null.
      const expected = Object.fromEntries(Object.entries(answers[index]!).filter(([, value]) => value !== null));
      assert.deepStrictEqual(answer, expected, `step ${index + 1}`);
      // Nothing reaches T3 before the last chunk.
      assert.strictEqual(t3.seen.length - before, index === 2 ? 1 : 0, `step ${index + 1}`);
    }
    const posted = t3.seen[before]!;
    assert.strictEqual(posted.method, "POST");
    assert.strictEqual(posted.url, "/api/attachments/upload/att-1?sig=s&exp=1");
    assert.strictEqual(posted.headers["content-type"], "image/png");
    assert.strictEqual(posted.headers["content-length"], String(FILE.length));
    assert.isTrue(posted.body.equals(FILE));
    // Nothing of the phone's goes to T3: the signed link is the credential.
    for (const header of ["cookie", "x-wonder-csrf", "origin", "authorization", "x-cupola-upload-sha256"]) {
      assert.isUndefined(posted.headers[header], header);
    }
  });

  it("refuses a file that is not the one named, sends T3 nothing and keeps none of it", { timeout: 30_000 }, async () => {
    const before = t3.seen.length;
    const wrong = { sha256: String((vector.upload.integrityFailure.c.params["upload"] as { sha256: string }).sha256) };
    const answer = await uploadWhole(phone, FILE, wrong);
    const expected = Object.fromEntries(Object.entries(vector.upload.integrityFailure.h.result).filter(([, value]) => value !== null));
    assert.deepStrictEqual(answer, expected);
    assert.strictEqual(t3.seen.length, before);
    // The last chunk again (its answer lost) gets the same refusal, and T3 still nothing.
    assert.deepStrictEqual(ok(await phone.call("http.request", chunkOf(FILE, CHUNK, wrong))), expected);
    assert.strictEqual(t3.seen.length, before);
    // The staged bytes are gone: a chunk in the middle has nothing to follow.
    const after = ok(await phone.call("http.request", chunkOf(FILE, 1, { ...wrong, length: 10 })));
    assert.strictEqual(at(after, "status"), 409);
    assert.strictEqual(at(after, "staged"), 0);
  });

  it("resumes from what it holds, and starts over for another file on the same link", { timeout: 30_000 }, async () => {
    const path = "/api/v1/t3/attachments/upload/att-resume?sig=s";
    assert.strictEqual(at(ok(await phone.call("http.request", chunkOf(FILE, 0, { path }))), "staged"), CHUNK);
    // The same first chunk again (a lost answer): the host says where to go on.
    const again = ok(await phone.call("http.request", chunkOf(FILE, 0, { path })));
    assert.strictEqual(at(again, "status"), 409);
    assert.strictEqual(at(again, "errorCode"), Uploads.errorCodes.offset);
    assert.strictEqual(at(again, "staged"), CHUNK);
    // Another file from offset 0 replaces it.
    const other = Buffer.concat([Buffer.from(PNG_SIGNATURE), Buffer.from("another picture")]);
    const before = t3.seen.length;
    assert.strictEqual(at(await uploadWhole(phone, other, { path }), "status"), 204);
    assert.isTrue(t3.seen[before]!.body.equals(other));
  });
});

describe("an upload whose last answer is lost", () => {
  it("asked again while T3 takes the file, says all is staged; asked after, gives T3's answer without posting again", { timeout: 30_000 }, async () => {
    const path = "/api/v1/t3/attachments/upload/slow-1?sig=s";
    const before = t3.seen.length;
    assert.strictEqual(at(ok(await phone.call("http.request", chunkOf(FILE, 0, { path }))), "staged"), CHUNK);
    // The last chunk: the host posts the whole file to T3, which has not answered yet.
    const last = phone.call("http.request", chunkOf(FILE, CHUNK, { path }));
    await t3.slow.arrived;
    // The device's call timed out and it asks again: the last chunk, then an empty ask at the end.
    for (const params of [chunkOf(FILE, CHUNK, { path }), chunkOf(FILE, FILE.length, { path, length: 0 })]) {
      const meanwhile = ok(await phone.call("http.request", params));
      assert.strictEqual(at(meanwhile, "status"), 409);
      assert.strictEqual(at(meanwhile, "errorCode"), Uploads.errorCodes.offset);
      assert.strictEqual(at(meanwhile, "staged"), FILE.length);
    }
    t3.slow.release();
    assert.strictEqual(at(ok(await last), "status"), 204);
    // T3 answered: the same answer for the last chunk again and for an empty ask at the end.
    for (const params of [chunkOf(FILE, CHUNK, { path }), chunkOf(FILE, FILE.length, { path, length: 0 })]) {
      assert.strictEqual(at(ok(await phone.call("http.request", params)), "status"), 204);
    }
    // Another file's last chunk on the same link is not that answer.
    const other = ok(await phone.call("http.request", chunkOf(FILE, CHUNK, { path, sha256: "0".repeat(64) })));
    assert.strictEqual(at(other, "status"), 409);
    assert.strictEqual(at(other, "staged"), 0);
    // T3 was posted the file once.
    assert.strictEqual(t3.seen.length - before, 1);
  });

  it("keeps an answer for two minutes, and a device that starts the link over from offset 0 posts again", { timeout: 30_000 }, async () => {
    assert.strictEqual(Uploads.FINISHED_TTL_MS, 2 * 60_000);
    const path = "/api/v1/t3/attachments/upload/again?sig=s";
    const before = t3.seen.length;
    assert.strictEqual(at(await uploadWhole(phone, FILE, { path }), "status"), 204);
    assert.strictEqual(at(await uploadWhole(phone, FILE, { path }), "status"), 204);
    assert.strictEqual(t3.seen.length - before, 2);
  });
});

describe("an upload's size and type", () => {
  it("refuses a file over 50 MiB before taking a byte, and a chunk over 128 KiB", { timeout: 30_000 }, async () => {
    const before = t3.seen.length;
    const huge = ok(await phone.call("http.request", chunkOf(FILE, 0, { path: "/api/v1/t3/attachments/upload/huge", totalBytes: Uploads.MAX_TOTAL_BYTES + 1 })));
    assert.strictEqual(at(huge, "status"), 413);
    assert.strictEqual(at(huge, "errorCode"), Uploads.errorCodes.tooLarge);
    const fat = ok(await phone.call("http.request", chunkOf(FILE, 0, { path: "/api/v1/t3/attachments/upload/fat", length: CHUNK + 1 })));
    assert.strictEqual(at(fat, "status"), 413);
    // More bytes than the upload named.
    const small = FILE.subarray(0, 100);
    const over = ok(await phone.call("http.request", chunkOf(FILE, 0, { path: "/api/v1/t3/attachments/upload/over", totalBytes: 50, sha256: sha256(small), length: 100 })));
    assert.strictEqual(at(over, "status"), 413);
    assert.strictEqual(t3.seen.length, before);
    // A file of exactly the limit is taken: its first chunk is staged.
    const atLimit = ok(await phone.call("http.request", chunkOf(FILE, 0, { path: "/api/v1/t3/attachments/upload/limit", totalBytes: Uploads.MAX_TOTAL_BYTES })));
    assert.strictEqual(at(atLimit, "status"), 202);
  });

  it("refuses a body that is not the picture its type promises, and sends T3 none of it", { timeout: 30_000 }, async () => {
    const before = t3.seen.length;
    const script = Buffer.from("<html><script>alert(1)</script></html>");
    for (const contentType of ["image/png", "image/svg+xml; charset=binary", "application/pdf", "video/mp4"]) {
      const answer = await uploadWhole(phone, contentType.startsWith("image/svg") ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]) : script, {
        path: "/api/v1/t3/attachments/upload/fake",
        contentType,
      });
      assert.strictEqual(at(answer, "status"), 415, contentType);
      assert.strictEqual(at(answer, "errorCode"), Uploads.errorCodes.typeMismatch, contentType);
      assert.notInclude(bodyText(answer), "alert", contentType);
    }
    assert.strictEqual(t3.seen.length, before);
  });

  it("takes text, a type it has no format for, and an empty file", { timeout: 30_000 }, async () => {
    const before = t3.seen.length;
    const note = Buffer.from("notes for the agent\n");
    assert.strictEqual(at(await uploadWhole(phone, note, { path: "/api/v1/t3/attachments/upload/note", contentType: "text/plain" }), "status"), 204);
    const data = NodeCrypto.randomBytes(300);
    assert.strictEqual(at(await uploadWhole(phone, data, { path: "/api/v1/t3/attachments/upload/data", contentType: "application/x-custom" }), "status"), 204);
    assert.strictEqual(at(await uploadWhole(phone, new Uint8Array(), { path: "/api/v1/t3/attachments/upload/empty", contentType: "text/plain" }), "status"), 204);
    assert.deepStrictEqual(
      t3.seen.slice(before).map((seen) => [seen.headers["content-type"], seen.body.length]),
      [["text/plain", note.length], ["application/x-custom", 300], ["text/plain", 0]],
    );
  });

  it("passes T3's own refusal with its status and sentence", { timeout: 30_000 }, async () => {
    const expired = await uploadWhole(phone, FILE.subarray(0, 64), { path: "/api/v1/t3/attachments/upload/expired.sig" });
    assert.strictEqual(at(expired, "status"), 404);
    assert.strictEqual(bodyText(expired), "Not Found");
    const short = await uploadWhole(phone, FILE.subarray(0, 64), { path: "/api/v1/t3/attachments/upload/short.sig" });
    assert.strictEqual(at(short, "status"), 400);
    assert.strictEqual(bodyText(short), "Body was 3 bytes, expected 4.");
    assert.isUndefined(at(short, "staged"));
  });
});

describe("who may upload, and how", () => {
  it("is not served over plain HTTP, even with the phone's session", { timeout: 20_000 }, async () => {
    const before = t3.seen.length;
    const answer = await host.request({
      method: "POST",
      path: "/api/v1/t3/attachments/upload/att-1",
      headers: {
        cookie: SESSION_COOKIE,
        origin: TEST_ORIGIN,
        host: TEST_ORIGIN.slice("https://".length),
        "x-wonder-csrf": "csrf-token",
        "content-type": "image/png",
        "x-cupola-upload-offset": "0",
        "x-cupola-upload-total": String(FILE.length),
        "x-cupola-upload-sha256": sha256(FILE),
      },
      body: FILE.subarray(0, 64),
    });
    assert.strictEqual(answer.status, 404);
    assert.strictEqual(t3.seen.length, before, "nothing reached T3");
  });

  it("refuses the upload path without upload, upload on another path, and a malformed upload (-32602)", { timeout: 20_000 }, async () => {
    const before = t3.seen.length;
    assert.strictEqual(code(await phone.call("http.request", { method: "POST", path: PATH, body: "{}" })), codes.INVALID_PARAMS);
    const upload = { offset: 0, totalBytes: 4, sha256: sha256(Buffer.from("abcd")), contentType: "text/plain" };
    for (const [why, params] of [
      ["another path", { method: "POST", path: "/api/v1/t3/assets/a/b.png", body: "YWJjZA==", upload }],
      ["another method", { method: "PUT", path: PATH, body: "YWJjZA==", upload }],
      ["a deeper path", { method: "POST", path: "/api/v1/t3/attachments/upload/a/b", body: "YWJjZA==", upload }],
      ["a body that is not base64", { method: "POST", path: PATH, body: "not base64!", upload }],
      ["a hash that is not one", { method: "POST", path: PATH, body: "YWJjZA==", upload: { ...upload, sha256: "ABCD" } }],
      ["a type that is not one", { method: "POST", path: PATH, body: "YWJjZA==", upload: { ...upload, contentType: "text/plain\r\nx-evil: 1" } }],
      ["a negative offset", { method: "POST", path: PATH, body: "YWJjZA==", upload: { ...upload, offset: -1 } }],
      ["an unknown field", { method: "POST", path: PATH, body: "YWJjZA==", upload: { ...upload, more: true } }],
      ["an upload that is not an object", { method: "POST", path: PATH, body: "YWJjZA==", upload: "yes" }],
    ] as const) {
      assert.strictEqual(code(await phone.call("http.request", params)), codes.INVALID_PARAMS, why);
    }
    assert.strictEqual(t3.seen.length, before);
    // Any other field is refused by name: `upload` is read apart from its params.
    const unknown = await phone.call("http.request", { method: "GET", path: "/api/v1/host/status", headers: {} });
    assert.strictEqual(
      rpcError(unknown).message,
      "Invalid params: headers: Unknown field",
    );
  });

  it("holds at most four uploads for a device, and drops them when the device is revoked", { timeout: 30_000 }, async () => {
    const lonelyT3 = await scriptedT3();
    const own = await makeTestHost({
      modules: [RpcCore.layer, pairingLayer, layerOver(Layer.succeed(Assets.T3Origin, Assets.originOf(lonelyT3.url)))],
    });
    try {
      const client = await sealedPhone(own);
      const path = (index: number) => `/api/v1/t3/attachments/upload/many-${index}`;
      for (let index = 0; index < Uploads.MAX_STAGED_PER_DEVICE; index += 1) {
        assert.strictEqual(at(ok(await client.call("http.request", chunkOf(FILE, 0, { path: path(index) }))), "status"), 202, String(index));
      }
      const fifth = ok(await client.call("http.request", chunkOf(FILE, 0, { path: path(99) })));
      assert.strictEqual(at(fifth, "status"), 429);
      assert.strictEqual(at(fifth, "errorCode"), Uploads.errorCodes.busy);
      // Revoking the device ends its connection and drops what it staged: after pairing again
      // (the same device id), the first upload's next chunk has nothing to follow.
      const devices = await own.run(
        Effect.gen(function* () {
          const state = yield* RpcCore.State.HostState;
          return yield* PubSub.publish(state.revocations, "phone");
        }),
      );
      assert.isTrue(devices);
      await new Promise<void>((resolve) => client.socket.once("close", () => resolve()));
      const back = await sealedPhone(own);
      const next = ok(await back.call("http.request", chunkOf(FILE, CHUNK, { path: path(0) })));
      assert.strictEqual(at(next, "status"), 409);
      assert.strictEqual(at(next, "staged"), 0);
      back.socket.close();
      assert.strictEqual(lonelyT3.seen.length, 0);
    } finally {
      await own.close();
      await lonelyT3.close();
    }
  });

  it("without the module, the path is the 404 it was", { timeout: 20_000 }, async () => {
    const plain = await makeTestHost({ modules: [RpcCore.layer, pairingLayer] });
    try {
      const client = await sealedPhone(plain);
      const answer = ok(await client.call("http.request", chunkOf(FILE, 0)));
      assert.strictEqual(at(answer, "status"), 404);
      assert.isUndefined(at(answer, "staged"));
      client.socket.close();
    } finally {
      await plain.close();
    }
  });
});
