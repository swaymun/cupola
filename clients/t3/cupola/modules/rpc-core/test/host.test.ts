/**
 * The tests of crates/wonderd/src/rpc/tests.rs and crates/wonderd/src/rpc/server.rs that need a
 * served host: a real socket on the loopback listener, the router, a paired device. Each carries
 * its Rust name. Chat threads, events, terminals and the relay tunnel are not this host's (see the
 * module README), so the calls a test makes on them are left out where the comment says so.
 */
import { HostKey } from "@cupola/api/protocol";
import { assert, describe, it } from "@effect/vitest";
import * as PubSub from "effect/PubSub";
import { WebSocket } from "ws";

import { validateHttpContract } from "../../host-status/test/contract.ts";
import { HostKeyFile, Protocol, State } from "../src/index.ts";
import { TEST_CAPABILITY, TEST_ORIGIN, type TestHost } from "../src/testing.ts";
import {
  at,
  type Client,
  code,
  connected,
  connectSealed,
  fixture,
  frameHeader,
  ok,
  pairedPhone,
  rawUpgrade,
  refused,
  rpcError,
  SESSION_COOKIE,
  signedChallenge,
  statusLog,
} from "./hostHelpers.ts";
import type { SigningKey } from "../../../api/test/helpers.ts";
import * as RelayModule from "../../relay/src/index.ts";

const { codes } = Protocol;
const OWNER = { "x-wonder-loopback-capability": TEST_CAPABILITY };

/** crates/wonderd/src/rpc/tests.rs serve */
async function serve(host: TestHost): Promise<{ readonly url: string; readonly base: string; readonly port: number }> {
  const { base, port } = await host.listen();
  const ws = base.replace("http://", "ws://");
  return { url: `${ws}/api/v1/rpc`, base: ws, port };
}

/** The next text message of a raw socket, or undefined when it ended first. */
function nextText(socket: WebSocket): Promise<string | undefined> {
  return new Promise((resolve) => {
    const onMessage = (data: Buffer, isBinary: boolean): void => {
      if (isBinary) return;
      socket.off("message", onMessage);
      socket.off("close", onClose);
      resolve(data.toString("utf8"));
    };
    const onClose = (): void => {
      socket.off("message", onMessage);
      resolve(undefined);
    };
    socket.on("message", onMessage);
    socket.once("close", onClose);
  });
}

function opened(url: string, headers: Readonly<Record<string, string>>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { ...headers }, perMessageDeflate: false });
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

const revoke = (host: TestHost, deviceId: string): Promise<boolean> =>
  host.run(PubSub.publish(host.state.revocations, deviceId));

const hostPin = async (host: TestHost): Promise<string> =>
  (await host.run(HostKeyFile.hostKey(host.config.dataDir))).pin();

const init = (auth: unknown): unknown => ({ protocolVersion: 1, clientInfo: { name: "phone" }, auth });

/**
 * crates/wonderd/src/rpc/tests.rs device_contract. What a paired device may and may not do over
 * one socket, the same over `/api/v1/rpc` and sealed over `/api/v1/rpc/sealed`.
 */
async function deviceContract(host: TestHost, key: SigningKey, phone: Client): Promise<void> {
  // The session alone is not enough: initialize needs the signed challenge.
  assert.strictEqual(
    code(await phone.call("initialize", { protocolVersion: 1, clientInfo: { name: "phone" } })),
    codes.INVALID_PARAMS,
  );
  let challenge = ok(await phone.call("auth.challenge"));
  const forged = signedChallenge(key, challenge);
  forged["csrfToken"] = "wrong-csrf";
  assert.strictEqual(code(await phone.call("initialize", init(forged))), codes.forHttpStatus(401));
  challenge = ok(await phone.call("auth.challenge"));
  const result = ok(await phone.call("initialize", init(signedChallenge(key, challenge))));
  assert.strictEqual(at(result, "authority"), "device");
  assert.strictEqual(at(result, "deviceId"), "phone");

  // Reads work; owner-only and signed actions are refused as over HTTP.
  validateHttpContract("hostStatus", ok(await phone.call("host.status")));
  assert.strictEqual(code(await phone.call("pairing.offer")), codes.forHttpStatus(403));
  // Not applicable: `host.providers` (403) is the provider runtimes' route, T3's and not ported.
  // Not applicable: `devices.revoke` (401) is the `devices` group's revoke route, not ported yet.
  // Only the owner, on the computer, allows the relay.
  assert.strictEqual(code(await phone.call("relay.set", { allowed: true })), codes.forHttpStatus(403));
  assert.strictEqual(
    code(await phone.call("relay.enable", { grant: "A".repeat(43), label: "k7xq2abcdefghijklmnopqrstu" })),
    codes.forHttpStatus(401),
  );
  assert.isFalse(RelayModule.Relay.readSettings(host.config.dataDir).allowed);

  // Revoking the device ends its socket at once.
  await revoke(host, "phone");
  await phone.closed;
  assert.deepStrictEqual(await phone.call("host.status"), { _tag: "Closed" });
}

describe("crates/wonderd/src/rpc/tests.rs over a real socket", () => {
  it("the_local_owner_negotiates_then_calls_the_existing_routes", async () => {
    const host = await fixture();
    try {
      // A client that is not the owner or a paired device never gets a socket.
      const { url } = await serve(host);
      await refused(url, {});
      await refused(url, { "x-wonder-loopback-capability": "wrong" });

      const client = await connected(url, OWNER);
      assert.strictEqual(code(await client.call("host.status")), codes.NOT_INITIALIZED);
      const versionRefused = rpcError(
        await client.call("initialize", { protocolVersion: 99, clientInfo: { name: "test" } }),
      );
      assert.strictEqual(versionRefused.code, codes.UNSUPPORTED_VERSION);
      assert.deepStrictEqual(at(versionRefused.data, "supported"), [Protocol.PROTOCOL_VERSION]);

      const initialize = (name: string) =>
        client.call("initialize", {
          protocolVersion: Protocol.PROTOCOL_VERSION,
          clientInfo: { name, version: State.RELEASE_VERSION },
        });
      const initialized = ok(await initialize("test"));
      assert.strictEqual(at(initialized, "authority"), "owner");
      // Apps tell hosts apart by the release they run, as `cupola version` says.
      assert.strictEqual(at(initialized, "serverInfo", "version"), State.RELEASE_VERSION);
      assert.strictEqual(at(initialized, "hostEpoch"), host.state.hostEpoch);
      assert.deepStrictEqual(
        at(initialized, "methods"),
        Protocol.METHODS.map((method) => method.name),
      );
      assert.strictEqual(code(await initialize("again")), codes.ALREADY_INITIALIZED);

      // The owner never signs a challenge; it hears why instead of an internal error.
      const challenge = rpcError(await client.call("auth.challenge"));
      assert.strictEqual(challenge.code, codes.forHttpStatus(403));
      assert.isTrue(challenge.message.startsWith("Only a paired device signs in"), challenge.message);

      validateHttpContract("hostStatus", ok(await client.call("host.status")));
      const devices = ok(await client.call("devices.list", {}));
      assert.isTrue(Array.isArray(devices) && devices.some((device) => at(device, "id") === "owner"));
      // Not applicable: `projects.list`, `threads.read`, `threads.setNotifications` and
      // `threads.notifications` are chat methods, T3's in the fork.

      // Not applicable: `approvals.resolve` (401) is a chat method.
      // An unknown device is a 404. (`devices` forget and rename are not ported yet: the 404 is the missing route's.)
      assert.strictEqual(code(await client.call("devices.forget", { deviceId: "nobody" })), codes.forHttpStatus(404));
      assert.strictEqual(
        code(await client.call("devices.rename", { deviceId: "nobody", label: "Work" })),
        codes.forHttpStatus(404),
      );
      // Not applicable: `threads.read` with a misspelled param (INVALID_PARAMS) is a chat method.
      assert.strictEqual(code(await client.call("threads.delete")), codes.METHOD_NOT_FOUND);
    } finally {
      await host.close();
    }
  });

  it("malformed_frames_get_json_rpc_errors_and_the_connection_survives", async () => {
    const host = await fixture();
    try {
      const { url } = await serve(host);
      const socket = await opened(url, OWNER);
      const ask = async (frame: string): Promise<unknown> => {
        const reply = nextText(socket);
        socket.send(frame);
        const answer = await reply;
        return answer === undefined ? assert.fail("the connection ended") : (JSON.parse(answer) as unknown);
      };
      assert.strictEqual(at(await ask("{not json"), "error", "code"), codes.PARSE_ERROR);
      const batch = await ask('[{"jsonrpc":"2.0","id":1,"method":"host.status"}]');
      assert.strictEqual(at(batch, "error", "code"), codes.INVALID_REQUEST);
      const old = await ask('{"jsonrpc":"1.0","id":2,"method":"host.status"}');
      assert.deepStrictEqual([at(old, "id"), at(old, "error", "code")], [2, codes.INVALID_REQUEST]);
      const initialized = await ask(
        '{"jsonrpc":"2.0","id":"a","method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"t"}}}',
      );
      assert.strictEqual(at(initialized, "id"), "a");
      assert.strictEqual(at(initialized, "result", "protocolVersion"), 1);
      socket.terminate();
    } finally {
      await host.close();
    }
  });

  it("a_paired_device_proves_its_session_and_keeps_todays_limits", async () => {
    const host = await fixture();
    try {
      const key = await pairedPhone(host);
      // Without the session cookie, or from another origin, no socket.
      const { url } = await serve(host);
      await refused(url, { origin: TEST_ORIGIN });
      await refused(url, { cookie: SESSION_COOKIE, origin: "https://evil.example" });

      const phone = await connected(url, { cookie: SESSION_COOKIE, origin: TEST_ORIGIN });
      await deviceContract(host, key, phone);
    } finally {
      await host.close();
    }
  });

  // A socket opened over a second trusted route without an Origin header (a native client's
  // upgrade) keeps that route: its challenges name it, so the phone's signature verifies, and
  // its calls keep passing the origin check.
  it("a_socket_over_a_secondary_route_without_origin_gets_that_routes_challenge", async () => {
    const SECOND = "https://wonder.example.com";
    const log = statusLog(
      `{"state":"ready","origin":"${TEST_ORIGIN}","routes":[{"kind":"custom","origin":"${SECOND}"}]}`,
    );
    const host = await fixture({ config: { publicOriginFile: log.path } });
    try {
      const key = await pairedPhone(host);
      const { url } = await serve(host);
      // A host outside the trusted set gets no socket.
      await refused(url, { cookie: SESSION_COOKIE, host: "wonder.example.org" });

      for (const [headers, route] of [
        [{ cookie: SESSION_COOKIE, host: "wonder.example.com" }, SECOND],
        [{ cookie: SESSION_COOKIE, origin: TEST_ORIGIN }, TEST_ORIGIN],
      ] as const) {
        const phone = await connected(url, headers);
        const challenge = ok(await phone.call("auth.challenge"));
        assert.strictEqual(at(challenge, "origin"), route);
        const result = ok(await phone.call("initialize", init(signedChallenge(key, challenge))));
        assert.strictEqual(at(result, "authority"), "device");
        validateHttpContract("hostStatus", ok(await phone.call("host.status")));
        phone.socket.terminate();
      }
    } finally {
      await host.close();
      log.remove();
    }
  });

  it("revocation_closes_the_socket_of_a_device_that_stopped_reading", async () => {
    const host = await fixture();
    try {
      const key = await pairedPhone(host);
      const { url } = await serve(host);
      const phone = await connected(url, { cookie: SESSION_COOKIE, origin: TEST_ORIGIN });
      const challenge = ok(await phone.call("auth.challenge"));
      const initialized = ok(await phone.call("initialize", init(signedChallenge(key, challenge))));
      assert.strictEqual(at(initialized, "authority"), "device");

      // Requests with large answers, never read, fill the reply queue and the socket buffers
      // until the host has nowhere to put the next answer.
      phone.socket.pause();
      const method = "x".repeat(100 * 1024);
      let sent = 0;
      const flood = (id: number): void => {
        if (id >= 2_000 || phone.socket.readyState !== WebSocket.OPEN) return;
        phone.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method }), (error) => {
          if (error !== undefined && error !== null) return;
          sent += 1;
          flood(id + 1);
        });
      };
      flood(0);
      // The flood has stalled once it sends nothing while another connection is answered 64 times.
      const witness = await connected(url, OWNER);
      let last = -1;
      while (sent !== last) {
        last = sent;
        for (let turn = 0; turn < 64; turn += 1) await witness.call("host.status");
      }
      assert.isBelow(last, 2_000, "the host read every request without backpressure");

      await revoke(host, "phone");
      // The host drops the connection. Answers already in this client's receive buffer may
      // still arrive first, so the contract is that the stream ends soon.
      const revokedAt = performance.now();
      phone.socket.resume();
      await phone.closed;
      assert.isBelow(performance.now() - revokedAt, 10_000, "the revoked socket was still open 10 s after revocation");
      witness.socket.terminate();
    } finally {
      await host.close();
    }
  });

  // tungstenite caps a frame at 16 MiB unless told otherwise and only checks the message cap once
  // the whole frame has been buffered. A frame that promises more than the connection may ever
  // carry must end it from the header alone.
  it("a_frame_promising_more_than_a_connection_carries_ends_it_at_the_header", async () => {
    const host = await fixture();
    try {
      const { port } = await serve(host);
      // The sealed socket is dialed on the primary route: the relay address is the `relay` group's.
      for (const [path, headers] of [
        ["/api/v1/rpc/sealed", { origin: TEST_ORIGIN, host: TEST_ORIGIN.slice("https://".length) }],
        ["/api/v1/rpc", OWNER],
      ] as const) {
        const tcp = await rawUpgrade(port, path, headers);
        const started = performance.now();
        // A close frame, then EOF; a reset also ends it.
        const ended = new Promise<void>((resolve) => {
          tcp.once("close", () => resolve());
          tcp.on("error", () => resolve());
        });
        tcp.write(frameHeader(8n * 1024n * 1024n));
        tcp.resume();
        await ended;
        assert.isBelow(
          performance.now() - started,
          2_000,
          `${path}: the host waited for an 8 MiB frame it can never accept`,
        );
      }
    } finally {
      await host.close();
    }
  });

  it("rpc_over_the_relay_address_is_sealed_or_refused", async () => {
    const host = await fixture();
    try {
      const key = await pairedPhone(host);
      const { url, base } = await serve(host);
      // Not applicable: plaintext RPC refused on the relay address (by Host or Origin) needs the
      // relay tunnel on, which is the `relay` group's. The sealed half runs on the primary route.
      (await connected(url, { cookie: SESSION_COOKIE, origin: TEST_ORIGIN })).socket.terminate();

      // Sealed needs a trusted origin and the pinned key.
      const sealed = `${base}/api/v1/rpc/sealed`;
      const pin = await hostPin(host);
      assert.isNumber(await connectSealed(sealed, "https://evil.example", pin, "session-token"));
      const impostor = HostKey.generate().pin();
      assert.strictEqual(await connectSealed(sealed, TEST_ORIGIN, impostor, "session-token"), "handshake");

      const sealedPhone = async (session: string): Promise<Client> => {
        const client = await connectSealed(sealed, TEST_ORIGIN, pin, session);
        return typeof client === "object" ? client : assert.fail(`no sealed socket: ${client}`);
      };
      // A wrong session, or a revoked device, gets no calls.
      const stranger = await sealedPhone("not-a-session");
      assert.deepStrictEqual(await stranger.call("auth.challenge"), { _tag: "Closed" });

      // A cookie on the sealed upgrade is not a session: only the sealed one is.
      const socket = await opened(sealed, {
        origin: TEST_ORIGIN,
        host: TEST_ORIGIN.slice("https://".length),
        cookie: SESSION_COOKIE,
      });
      const answer = nextText(socket);
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "auth.challenge" }));
      const heard = await answer;
      assert.isFalse(heard !== undefined && heard.includes("result"), heard);

      // The right session works, and the sealed socket also ends on revocation.
      const phone = await sealedPhone("session-token");
      const challenge = ok(await phone.call("auth.challenge"));
      const result = ok(await phone.call("initialize", init(signedChallenge(key, challenge))));
      assert.strictEqual(at(result, "deviceId"), "phone");
      phone.socket.terminate();
    } finally {
      await host.close();
    }
  });
});

describe("crates/wonderd/src/rpc/server.rs authority_tests", () => {
  // The dispatcher owns the refusal, both before and after initialization. A local owner must
  // hear a useful explanation without framework or wire terms.
  it("owner_challenges_explain_that_this_computer_is_already_signed_in", async () => {
    const host = await fixture();
    try {
      const { url } = await serve(host);
      const socket = await opened(url, OWNER);
      for (const method of ["auth.challenge", "initialize", "auth.challenge"]) {
        const params =
          method === "initialize"
            ? { protocolVersion: Protocol.PROTOCOL_VERSION, clientInfo: { name: "test" } }
            : null;
        const reply = nextText(socket);
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
        const answer = await reply;
        const response: unknown = answer === undefined ? assert.fail("the connection ended") : JSON.parse(answer);
        if (method === "initialize") {
          assert.strictEqual(at(response, "result", "authority"), "owner");
        } else {
          assert.strictEqual(at(response, "error", "code"), codes.forHttpStatus(403));
          assert.strictEqual(
            at(response, "error", "message"),
            "Only a paired device signs in with a challenge. This computer is already signed in as its owner.",
          );
        }
      }
      socket.terminate();
    } finally {
      await host.close();
    }
  });
});
