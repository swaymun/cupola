/**
 * `http.request`: a paired phone's own HTTP API calls inside the sealed channel.
 * crates/wonderd/src/rpc/tests.rs and the `limits` tests of crates/wonderd/src/rpc/server.rs
 * that the `http-bridge` group owns. The bridge itself is `dispatchHttp` in rpc-core's server
 * (see this module's README); these tests hold it to the Rust host's behavior.
 */
import { layer as pairingLayer } from "@cupola/module-pairing";
import * as RpcCore from "@cupola/module-rpc-core";
import { makeServer, MAX_RESULT_BYTES, MAX_RESPONSE_WIRE_BYTES, capped, httpTooLarge, type Credentials } from "@cupola/module-rpc-core/server";
import { makeTestHost, TEST_ORIGIN, type TestHost } from "@cupola/module-rpc-core/testing";
import * as Sealed from "@cupola/module-sealed/channel";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { layer as hostStatusLayer } from "../../host-status/src/index.ts";
import * as RelayModule from "../../relay/src/index.ts";
import {
  at,
  type Client,
  code,
  connected,
  connectSealed,
  ok,
  pairedPhone,
  SESSION_COOKIE,
  signedChallenge,
} from "../../rpc-core/test/hostHelpers.ts";
import { HostKeyFile } from "@cupola/module-rpc-core";

const { codes } = RpcCore.Protocol;

const body = (answer: unknown): Buffer => Buffer.from(String(at(answer, "body")), "base64");

const request = (method: string, path: string, requestBody?: string): unknown => ({
  method,
  path,
  ...(requestBody === undefined ? {} : { body: requestBody }),
});

/** crates/wonderd/src/rpc/server.rs limits incompressible: bytes deflate cannot shrink, like a photo. */
function incompressible(length: number): Uint8Array {
  let state = 0x9e37_79b9_7f4a_7c15n;
  const mask = (1n << 64n) - 1n;
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    state ^= (state << 13n) & mask;
    state ^= state >> 7n;
    state ^= (state << 17n) & mask;
    out[index] = Number(state & 0xffn);
  }
  return out;
}

describe("crates/wonderd/src/rpc/tests.rs http.request", () => {
  // The phone's own HTTP API calls run inside the sealed channel with its session and CSRF token,
  // answer with the route's status and body (a refusal is an answer, not an RPC error), and reach
  // only device API paths. Only a sealed device connection can use it. Run on the primary route:
  // the relay edge is the `relay` group's.
  it("a_sealed_phone_makes_its_http_calls_inside_the_channel", async () => {
    // `state.relay` of the Rust fixture: `Manager::new(.., Environment::disabled(), None)`.
    const host = await makeTestHost({
      modules: [RpcCore.layer, pairingLayer, hostStatusLayer, RelayModule.layerWith(RelayModule.Relay.environmentDisabled())],
    });
    try {
      const key = await pairedPhone(host);
      const { base } = await host.listen();
      const ws = base.replace("http://", "ws://");
      const pin = (await host.run(HostKeyFile.hostKey(host.config.dataDir))).pin();
      const sealed = await connectSealed(`${ws}/api/v1/rpc/sealed`, TEST_ORIGIN, pin, "session-token");
      const phone: Client = typeof sealed === "object" ? sealed : assert.fail(`no sealed socket: ${sealed}`);
      // Not before initialize.
      assert.strictEqual(
        code(await phone.call("http.request", request("GET", "/api/v1/host/status"))),
        codes.NOT_INITIALIZED,
      );
      const challenge = ok(await phone.call("auth.challenge"));
      ok(
        await phone.call("initialize", {
          protocolVersion: 1,
          clientInfo: { name: "phone" },
          auth: signedChallenge(key, challenge),
        }),
      );

      let answer = ok(await phone.call("http.request", request("GET", "/api/v1/host/status")));
      assert.strictEqual(at(answer, "status"), 200);
      assert.strictEqual(at(answer, "contentType"), "application/json");
      assert.isObject(JSON.parse(body(answer).toString("utf8")));

      // A POST carries the session and CSRF token: the device is signed in, so the route answers
      // as it would over HTTP: `/api/v1/relay/enable` asks for the action signature.
      answer = ok(
        await phone.call(
          "http.request",
          request("POST", "/api/v1/relay/enable", `{"grant":"g","label":"k7xq2abcdefghijklmnopqrstu"}`),
        ),
      );
      assert.strictEqual(at(answer, "status"), 401);
      assert.strictEqual(body(answer).toString("utf8"), "signed action fields are required");

      // A refusal keeps its status for the phone to read.
      answer = ok(
        await phone.call(
          "http.request",
          request("GET", "/api/v1/conversations/d19b0f7e-97bb-45d7-8206-324a62386dd9/nope"),
        ),
      );
      assert.strictEqual(at(answer, "status"), 404);

      for (const path of [
        "/api/v1/events",
        "/api/v1/rpc",
        "/api/v1/rpc/sealed",
        "/api/v1/pairing/claim",
        "/api/v1/pairing/code",
        "/api/v1/pairing/offers",
        "/api/v1/pairing/session/other",
        "/api/v1/mcp",
        "/api/v1/terminals/term_1/socket",
        "/api/v1/../readyz",
        "/api/v1//host/status",
        "/readyz",
        "/pair",
        "/api/v1/host/status#x",
      ]) {
        assert.strictEqual(
          code(await phone.call("http.request", request("GET", path))),
          codes.forHttpStatus(404),
          path,
        );
      }
      // The phone renews its session through the channel, as it does at home: the challenge names
      // the route the phone used.
      answer = ok(
        await phone.call(
          "http.request",
          request("POST", "/api/v1/pairing/session/refresh-challenge", `{"deviceId":"phone"}`),
        ),
      );
      assert.strictEqual(at(answer, "status"), 200, JSON.stringify(answer));
      const renewal = JSON.parse(body(answer).toString("utf8")) as unknown;
      assert.strictEqual(at(renewal, "origin"), TEST_ORIGIN);
      const signed = signedChallenge(key, renewal);
      answer = ok(
        await phone.call(
          "http.request",
          request(
            "POST",
            "/api/v1/pairing/session",
            JSON.stringify({ challengeId: signed["challengeId"], signature: signed["signature"] }),
          ),
        ),
      );
      assert.strictEqual(at(answer, "status"), 200, JSON.stringify(answer));
      assert.strictEqual(at(JSON.parse(body(answer).toString("utf8")), "deviceId"), "phone");

      assert.strictEqual(
        code(await phone.call("http.request", request("TRACE", "/api/v1/host/status"))),
        codes.INVALID_PARAMS,
      );
      phone.socket.terminate();

      // The plain socket and the owner have their own routes; not this.
      const plain = await connected(`${ws}/api/v1/rpc`, { cookie: SESSION_COOKIE, origin: TEST_ORIGIN });
      const again = ok(await plain.call("auth.challenge"));
      ok(
        await plain.call("initialize", {
          protocolVersion: 1,
          clientInfo: { name: "phone" },
          auth: signedChallenge(key, again),
        }),
      );
      const example = request("GET", "/api/v1/host/status");
      assert.strictEqual(code(await plain.call("http.request", example)), codes.forHttpStatus(403));
      plain.socket.terminate();
      const owner = await connected(`${ws}/api/v1/rpc`, {
        "x-wonder-loopback-capability": host.config.loopbackCapability,
      });
      ok(await owner.call("initialize", { protocolVersion: 1, clientInfo: { name: "relay-test" } }));
      assert.strictEqual(code(await owner.call("http.request", example)), codes.forHttpStatus(403));
      owner.socket.terminate();
    } finally {
      await host.close();
    }
  }, 20_000);
});

describe("crates/wonderd/src/rpc/server.rs limits (http.request)", () => {
  /** Routes the Rust tests mount on a bare router, added here beside the session core. */
  const testRoutes = Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* RpcCore.Router.HostRouter;
      const bytes = (data: Uint8Array): RpcCore.Http.HostResponse => ({
        status: 200,
        headers: [["content-type", "application/octet-stream"]],
        body: data,
      });
      yield* router.add({ method: "GET", path: "/api/v1/full", handler: () => Effect.sync(() => bytes(incompressible(MAX_RESULT_BYTES))) });
      yield* router.add({ method: "GET", path: "/api/v1/over", handler: () => Effect.sync(() => bytes(incompressible(MAX_RESULT_BYTES + 1))) });
      yield* router.add({
        method: "GET",
        path: "/api/v1/projects/{id}/threads",
        handler: ({ request }) =>
          Effect.succeed(RpcCore.Http.text(200, String(request.headers["x-wonder-agent-families"] === "open"))),
      });
    }),
  );

  const withPhone = async (body: (host: TestHost, get: (path: string, openFamilies?: boolean) => Promise<string>) => Promise<void>) => {
    const host = await makeTestHost({ modules: [RpcCore.layer, pairingLayer, testRoutes] });
    try {
      await pairedPhone(host);
      const phone: Credentials = {
        _tag: "Device",
        deviceId: "phone",
        session: "session-token",
        origin: TEST_ORIGIN,
        csrf: "csrf-token",
        homeRoute: undefined,
        sealed: true,
      };
      const get = (path: string, openFamilies = false): Promise<string> =>
        host.run(
          Effect.gen(function* () {
            const server = yield* makeServer;
            const answer = yield* server.dispatchHttp(phone, {
              responseCompression: undefined,
              method: "GET",
              path,
              body: undefined,
              compact: false,
              openFamilies,
            });
            return capped(7, answer, httpTooLarge);
          }),
        );
      await body(host, get);
    } finally {
      await host.close();
    }
  };

  const result = (frame: string): unknown => {
    const parsed = JSON.parse(frame) as unknown;
    assert.strictEqual(at(parsed, "id"), 7);
    return at(parsed, "result");
  };

  it("a_full_size_attachment_fits_and_a_larger_body_is_a_413_not_an_internal_error", () =>
    withPhone(async (_host, get) => {
      let frame = await get("/api/v1/full");
      assert.isAtMost(Buffer.byteLength(frame) + Sealed.TAG_BYTES, MAX_RESPONSE_WIRE_BYTES);
      let answer = result(frame);
      assert.strictEqual(at(answer, "status"), 200);
      assert.isTrue(body(answer).equals(Buffer.from(incompressible(MAX_RESULT_BYTES))));

      frame = await get("/api/v1/over");
      assert.isBelow(frame.length, 1024, frame);
      answer = result(frame);
      assert.strictEqual(at(answer, "status"), 413);
      assert.strictEqual(at(answer, "contentType"), "application/json");
    }), 30_000);

  // Contract: through the relay, an app reads a T3-only agent's rows only when its `http.request`
  // says so (`openFamilies`), as the header does on the home network; a call without it is as an
  // older app's.
  it("open_families_reach_the_route_only_when_the_call_asks", () =>
    withPhone(async (_host, get) => {
      for (const open of [false, true]) {
        const answer = result(await get("/api/v1/projects/p/threads", open));
        assert.strictEqual(at(answer, "status"), 200, JSON.stringify(answer));
        assert.strictEqual(body(answer).toString("utf8"), String(open));
      }
    }), 15_000);
});

