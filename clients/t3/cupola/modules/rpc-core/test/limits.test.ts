/**
 * crates/wonderd/src/rpc/server.rs `mod limits` and `mod queue_budget`, each test under its Rust
 * name. The Rust queue test drives `reply` with a 4 MiB budget of its own; the port's budget lives
 * inside the connection loop, so it is exercised over a real connection at its real size.
 */
import { TAG_BYTES } from "@cupola/module-sealed/channel";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { WebSocket } from "ws";

import * as RpcCore from "../src/index.ts";
import { Protocol, Router, Server } from "../src/index.ts";
import { makeTestHost, TEST_CAPABILITY, TEST_ORIGIN } from "../src/testing.ts";
import { at, connected, pairedPhone } from "./hostHelpers.ts";

const { codes } = Protocol;
const OWNER = { "x-wonder-loopback-capability": TEST_CAPABILITY };
const utf8 = new TextEncoder();
const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/** A test route on the host's table, as the Rust tests build `Router::new().route(..)`. */
const route = (path: string, body: () => Uint8Array) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* Router.HostRouter;
      yield* router.add({
        method: "GET",
        path,
        handler: () =>
          Effect.sync(() => ({ status: 200, headers: [["content-type", "application/json"]] as const, body: body() })),
      });
    }),
  );

function opened(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: OWNER, perMessageDeflate: false });
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

/** Sends one frame and resolves with the next text frame. */
function ask(socket: WebSocket, frame: string): Promise<string> {
  return new Promise((resolve, reject) => {
    socket.once("message", (data: Buffer) => resolve(data.toString("utf8")));
    socket.once("close", () => reject(new Error("the connection ended")));
    socket.send(frame);
  });
}

const request = (id: number, method: string, params?: unknown): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });

const INITIALIZE = { protocolVersion: Protocol.PROTOCOL_VERSION, clientInfo: { name: "test" } };

describe("crates/wonderd/src/rpc/server.rs limits", () => {
  it("a_reply_fills_the_phones_frame_and_one_byte_more_is_refused_inside_it", () => {
    const envelope = bytes(Protocol.encode(7, Result.succeed("")));
    const fits = Server.MAX_RESPONSE_WIRE_BYTES - TAG_BYTES - envelope;
    let frame = Server.capped(7, Result.succeed("a".repeat(fits)), Server.tooLarge);
    assert.strictEqual(bytes(frame) + TAG_BYTES, Server.MAX_RESPONSE_WIRE_BYTES);
    frame = Server.capped(7, Result.succeed("a".repeat(fits + 1)), Server.tooLarge);
    assert.isBelow(bytes(frame), 1024, frame);
    const refusal: unknown = JSON.parse(frame);
    assert.strictEqual(at(refusal, "id"), 7);
    assert.strictEqual(at(refusal, "error", "code"), codes.forHttpStatus(413));
    assert.strictEqual(at(refusal, "error", "data", "httpStatus"), 413);
    assert.strictEqual(at(refusal, "error", "message"), Server.TOO_LARGE);

    // `http.request` refuses as the route would: a 413 the phone reads.
    frame = Server.capped(7, Result.succeed("a".repeat(fits + 1)), Server.httpTooLarge);
    const answer: unknown = JSON.parse(frame);
    assert.strictEqual(at(answer, "id"), 7);
    assert.strictEqual(at(answer, "result", "status"), 413);
    const detail: unknown = JSON.parse(Buffer.from(String(at(answer, "result", "body")), "base64").toString("utf8"));
    assert.strictEqual(at(detail, "detail"), Server.TOO_LARGE_FOR_RELAY);
  });

  it("a_routed_call_over_the_body_budget_is_a_413", async () => {
    const host = await makeTestHost({
      modules: [RpcCore.layer, route("/api/v1/over", () => new Uint8Array(Server.MAX_RESULT_BYTES + 1))],
    });
    try {
      // The Rust test's router has no middleware; here the call passes it as a paired phone on the primary route.
      await pairedPhone(host);
      const reply = await host.run(
        Effect.gen(function* () {
          const server = yield* Server.makeServer;
          return yield* server.dispatch(
            {
              _tag: "Device",
              deviceId: "phone",
              session: "session-token",
              origin: TEST_ORIGIN,
              csrf: undefined,
              homeRoute: undefined,
              sealed: true,
            },
            false,
            { method: "GET", uri: "/api/v1/over", body: undefined },
          );
        }),
      );
      const error = Result.isFailure(reply) ? reply.failure : assert.fail("the oversized body was passed back");
      assert.strictEqual(error.code, codes.forHttpStatus(413));
      assert.strictEqual(error.message, Server.TOO_LARGE);
    } finally {
      await host.close();
    }
  });

  // Not a Rust test: the request limits `initialize` reports are the ones the socket enforces.
  it("a request over the limit is refused inside the connection and a frame past the socket's cap ends it", async () => {
    const host = await makeTestHost({ modules: [RpcCore.layer] });
    try {
      const { base } = await host.listen();
      const socket = await opened(`${base.replace("http://", "ws://")}/api/v1/rpc`);
      const initialized: unknown = JSON.parse(await ask(socket, request(1, "initialize", INITIALIZE)));
      assert.strictEqual(at(initialized, "result", "capabilities", "maxRequestBytes"), Server.MAX_REQUEST_BYTES);
      assert.strictEqual(at(initialized, "result", "capabilities", "maxInFlight"), Server.MAX_IN_FLIGHT);
      assert.strictEqual(Server.MAX_REQUEST_BYTES, 256 * 1024);
      assert.strictEqual(Server.MAX_IN_FLIGHT, 32);

      const padded = (length: number): string => {
        const empty = bytes(request(2, "threads.delete", { pad: "" }));
        return request(2, "threads.delete", { pad: "x".repeat(length - empty) });
      };
      const fits: unknown = JSON.parse(await ask(socket, padded(Server.MAX_REQUEST_BYTES)));
      assert.deepStrictEqual([at(fits, "id"), at(fits, "error", "code")], [2, codes.METHOD_NOT_FOUND]);
      const over: unknown = JSON.parse(await ask(socket, padded(Server.MAX_REQUEST_BYTES + 1)));
      assert.deepStrictEqual([at(over, "id"), at(over, "error", "code")], [null, codes.INVALID_REQUEST]);
      assert.strictEqual(at(over, "error", "message"), "This request is larger than the host reads.");

      const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      socket.send(padded(Server.MAX_PLAIN_FRAME_BYTES + 1));
      await ended;
    } finally {
      await host.close();
    }
  });
});

describe("crates/wonderd/src/rpc/server.rs queue_budget", () => {
  // The reply queue holds 256 replies and each may be MAX_RESPONSE_WIRE_BYTES, so a device that
  // asked for big answers and never read them could pin gigabytes of the host's memory. Answers
  // past the connection's byte budget become a small BUSY error, and the budget comes back as
  // the writer drops what it has sent.
  it("answers_a_peer_has_not_read_stop_at_the_queue_budget", async () => {
    const REQUESTS = 200;
    const big = utf8.encode(JSON.stringify({ data: "x".repeat(1_000_000) }));
    let handled = 0;
    let onHandled = (): void => {};
    const host = await makeTestHost({
      modules: [
        RpcCore.layer,
        route("/api/v1/host/status", () => {
          handled += 1;
          onHandled();
          return big;
        }),
      ],
    });
    try {
      const { base } = await host.listen();
      const url = `${base.replace("http://", "ws://")}/api/v1/rpc`;
      const socket = await opened(url);
      await ask(socket, request(-1, "initialize", INITIALIZE));

      // The peer stops reading, then asks one at a time (each once the route has served the last).
      socket.pause();
      const frames: string[] = [];
      let onFrame = (): void => {};
      socket.on("message", (data: Buffer) => {
        frames.push(data.toString("utf8"));
        onFrame();
      });
      for (let id = 0; id < REQUESTS; id += 1) {
        const served = new Promise<void>((resolve) => {
          onHandled = () => {
            if (handled === id + 1) resolve();
          };
        });
        socket.send(request(id, "host.status"));
        await served;
      }
      // The last answer is queued once another connection has been answered after it was served.
      const witness = await connected(url, OWNER);
      await witness.call("host.status");

      const all = new Promise<void>((resolve) => {
        onFrame = () => {
          if (frames.length === REQUESTS) resolve();
        };
      });
      socket.resume();
      await all;
      const waiting = frames.map((frame) => ({ frame, json: JSON.parse(frame) as unknown }));
      assert.deepStrictEqual(
        waiting.map((item) => Number(at(item.json, "id"))).toSorted((left, right) => left - right),
        Array.from({ length: REQUESTS }, (_, id) => id),
        "every request is answered, one way or the other",
      );
      const isBusy = (item: { readonly json: unknown }): boolean => at(item.json, "error", "code") === codes.BUSY;
      const held = waiting.filter((item) => !isBusy(item)).reduce((sum, item) => sum + bytes(item.frame), 0);
      // Answers the writer had already handed to the socket's buffers are past the queue.
      const IN_SOCKET_BUFFERS = 16 * 1024 * 1024;
      assert.isAtMost(
        held,
        Server.MAX_QUEUED_REPLY_BYTES + IN_SOCKET_BUFFERS,
        `${held} bytes of answers queued past the budget`,
      );
      const busy = waiting.filter(isBusy);
      assert.isNotEmpty(busy, "nothing was held back");
      for (const item of busy) {
        assert.isBelow(bytes(item.frame), Server.UNCOUNTED_REPLY_BYTES);
        assert.strictEqual(
          at(item.json, "error", "message"),
          "Too many answers are waiting for this connection to read them. Read what has arrived, then ask again.",
        );
      }
      // Once the writer has sent them, the budget is whole again.
      socket.removeAllListeners("message");
      const next: unknown = JSON.parse(await ask(socket, request(99, "host.status")));
      assert.strictEqual(at(next, "id"), 99);
      assert.strictEqual(bytes(String(at(next, "result", "data"))), 1_000_000, "the budget returned with the sent replies");
      socket.terminate();
      witness.socket.terminate();
    } finally {
      await host.close();
    }
  });
});
