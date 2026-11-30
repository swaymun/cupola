// @effect-diagnostics nodeBuiltinImport:off -- a scripted T3 on a loopback HTTP listener.
/**
 * T3's assets through `http.request` (src/assets.ts): a sealed phone fetches `/api/v1/t3/assets/…`,
 * the host forwards it to a scripted T3 on loopback and answers with the bytes and their SHA-256,
 * or refuses a body that is not its type. The real T3 (its signer and token check) is in
 * assets.live.test.ts.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { layer as pairingLayer } from "@cupola/module-pairing";
import * as RpcCore from "@cupola/module-rpc-core";
import { HostKeyFile } from "@cupola/module-rpc-core";
import { makeTestHost, TEST_ORIGIN, type TestHost } from "@cupola/module-rpc-core/testing";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Layer from "effect/Layer";

import { at, type Client, code, connectSealed, ok, pairedPhone, SESSION_COOKIE, signedChallenge } from "../../rpc-core/test/hostHelpers.ts";
import { Assets, enabledIn, layerOver } from "../src/index.ts";

const { codes } = RpcCore.Protocol;

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  NodeCrypto.randomBytes(200),
]);
const HTML = Buffer.from(`<!doctype html><html><body><h1>Release notes</h1><script>document.title="x"</script></body></html>`);
const GOOD = "eyJraW5kIjoiYXR0YWNobWVudCJ9.c2lnbmVk";

interface Seen {
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
}

/** T3's asset route, scripted: the tokens it signed, and every request it saw. */
function scriptedT3(): Promise<{ readonly url: string; readonly seen: Array<Seen>; readonly close: () => Promise<void> }> {
  const seen: Array<Seen> = [];
  const answers: Record<string, readonly [number, Record<string, string>, Uint8Array]> = {
    [`/api/assets/${GOOD}/page.html`]: [200, { "content-type": "text/html; charset=utf-8" }, HTML],
    [`/api/assets/${GOOD}/pic.png`]: [200, { "content-type": "image/png" }, PNG],
    // A file whose bytes are not its type: text served as a PNG.
    [`/api/assets/${GOOD}/fake.png`]: [200, { "content-type": "image/png" }, Buffer.from("<html>not a picture</html>")],
    [`/api/assets/${GOOD}/none.bin`]: [200, {}, PNG],
    [`/api/assets/${GOOD}/big.bin`]: [200, { "content-type": "application/octet-stream" }, Buffer.alloc(RpcCore.Server.MAX_RESULT_BYTES + 1)],
    [`/api/assets/${GOOD}/zipped.html`]: [200, { "content-type": "text/html", "content-encoding": "gzip" }, HTML],
    [`/api/assets/${GOOD}/broken.png`]: [500, { "content-type": "text/plain" }, Buffer.from("Internal Server Error")],
  };
  const server = NodeHttp.createServer((request, response) => {
    seen.push({ url: request.url ?? "", headers: request.headers });
    const path = (request.url ?? "").split("?")[0]!;
    const answer = answers[path] ?? [404, { "content-type": "text/plain" }, Buffer.from("Not Found")];
    response.writeHead(answer[0], answer[1]);
    response.end(answer[2]);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const bodyOf = (answer: unknown): Buffer => Buffer.from(String(at(answer, "body")), "base64");
const sha256 = (bytes: Uint8Array): string => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const get = (path: string): unknown => ({ method: "GET", path });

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

describe("http.request reaches T3's assets", () => {
  it("answers an HTML page and a picture with their bytes, type and SHA-256", { timeout: 20_000 }, async () => {
    for (const [file, bytes, type] of [
      ["page.html", HTML, "text/html; charset=utf-8"],
      ["pic.png", PNG, "image/png"],
    ] as const) {
      const answer = ok(await phone.call("http.request", get(`/api/v1/t3/assets/${GOOD}/${file}?v=2`)));
      assert.strictEqual(at(answer, "status"), 200, file);
      assert.strictEqual(at(answer, "contentType"), type, file);
      assert.deepStrictEqual(bodyOf(answer), bytes, file);
      assert.strictEqual(at(answer, "sha256"), sha256(bytes), file);
    }
    // T3 got the path and query unchanged, and nothing of the phone's: no cookie, CSRF token or origin.
    const forwarded = t3.seen.find((seen) => seen.url === `/api/assets/${GOOD}/page.html?v=2`);
    assert.isDefined(forwarded);
    for (const header of ["cookie", "x-wonder-csrf", "origin", "authorization", "range"]) {
      assert.isUndefined(forwarded!.headers[header], header);
    }
  });

  it("refuses a body that is not its type, and sends none of it", { timeout: 20_000 }, async () => {
    for (const file of ["fake.png", "none.bin"]) {
      const answer = ok(await phone.call("http.request", get(`/api/v1/t3/assets/${GOOD}/${file}`)));
      assert.strictEqual(at(answer, "status"), 422, file);
      assert.strictEqual(at(answer, "errorCode"), Assets.errorCodes.typeMismatch, file);
      assert.isUndefined(at(answer, "sha256"), file);
      assert.notInclude(bodyOf(answer).toString("utf8"), "not a picture", file);
    }
  });

  it("passes T3's refusal of a tampered or unknown token as asset_not_found", { timeout: 20_000 }, async () => {
    const tampered = `${GOOD.slice(0, -1)}X`;
    const answer = ok(await phone.call("http.request", get(`/api/v1/t3/assets/${tampered}/page.html`)));
    assert.strictEqual(at(answer, "status"), 404);
    assert.strictEqual(at(answer, "errorCode"), Assets.errorCodes.notFound);
    assert.isUndefined(at(answer, "sha256"));
    // T3's other failures keep their status, with no hash.
    const broken = ok(await phone.call("http.request", get(`/api/v1/t3/assets/${GOOD}/broken.png`)));
    assert.strictEqual(at(broken, "status"), 500);
    assert.isUndefined(at(broken, "sha256"));
  });

  it("refuses an answer over the 16 MB limit and one it cannot check", { timeout: 30_000 }, async () => {
    const big = ok(await phone.call("http.request", get(`/api/v1/t3/assets/${GOOD}/big.bin`)));
    assert.strictEqual(at(big, "status"), 413);
    const zipped = ok(await phone.call("http.request", get(`/api/v1/t3/assets/${GOOD}/zipped.html`)));
    assert.strictEqual(at(zipped, "status"), 502);
    assert.strictEqual(at(zipped, "errorCode"), Assets.errorCodes.unavailable);
  });

  it("keeps the path checks of every http.request path", { timeout: 20_000 }, async () => {
    for (const path of [
      `/api/v1/t3/assets/${GOOD}/../page.html`,
      `/api/v1/t3/assets/${GOOD}//page.html`,
      `/api/v1/t3/assets/${GOOD}/page.html#x`,
    ]) {
      assert.strictEqual(code(await phone.call("http.request", get(path))), codes.forHttpStatus(404), path);
    }
    // Other shapes and methods are not T3's asset route.
    const deeper = ok(await phone.call("http.request", get(`/api/v1/t3/assets/${GOOD}/a/page.html`)));
    assert.strictEqual(at(deeper, "status"), 404);
    const post = ok(await phone.call("http.request", { method: "POST", path: `/api/v1/t3/assets/${GOOD}/page.html`, body: "{}" }));
    assert.strictEqual(at(post, "status"), 405);
  });

  it("is not served over plain HTTP, even with the phone's session", { timeout: 20_000 }, async () => {
    const before = t3.seen.length;
    const answer = await host.request({
      method: "GET",
      path: `/api/v1/t3/assets/${GOOD}/page.html`,
      headers: { cookie: SESSION_COOKIE, origin: TEST_ORIGIN, host: TEST_ORIGIN.slice("https://".length) },
    });
    assert.strictEqual(answer.status, 404);
    assert.strictEqual(t3.seen.length, before, "nothing reached T3");
  });
});

describe("http.request when T3 is not there", () => {
  it("answers t3_unavailable", { timeout: 20_000 }, async () => {
    const gone = await scriptedT3();
    await gone.close();
    const lonely = await makeTestHost({
      modules: [RpcCore.layer, pairingLayer, layerOver(Layer.succeed(Assets.T3Origin, Assets.originOf(gone.url)))],
    });
    try {
      const client = await sealedPhone(lonely);
      const answer = ok(await client.call("http.request", get(`/api/v1/t3/assets/${GOOD}/page.html`)));
      assert.strictEqual(at(answer, "status"), 503);
      assert.strictEqual(at(answer, "errorCode"), Assets.errorCodes.unavailable);
      client.socket.close();
    } finally {
      await lonely.close();
    }
  });

  it("without the module, the path is the 404 it was on the Rust host", { timeout: 20_000 }, async () => {
    const plain = await makeTestHost({ modules: [RpcCore.layer, pairingLayer] });
    try {
      const client = await sealedPhone(plain);
      const answer = ok(await client.call("http.request", get(`/api/v1/t3/assets/${GOOD}/page.html`)));
      assert.strictEqual(at(answer, "status"), 404);
      assert.isUndefined(at(answer, "sha256"));
      client.socket.close();
    } finally {
      await plain.close();
    }
  });
});

describe("the switch", () => {
  it("serves T3's assets wherever the host runs; only CUPOLA_T3_SOCKET=0 turns them off", () => {
    for (const env of [{}, { CUPOLA_T3_SOCKET: "1" }, { CUPOLA_T3_SOCKET: "" }]) assert.isTrue(enabledIn(env), JSON.stringify(env));
    assert.isFalse(enabledIn({ CUPOLA_T3_SOCKET: "0" }));
  });
});
