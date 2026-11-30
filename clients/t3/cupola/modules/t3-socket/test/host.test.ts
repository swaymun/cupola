// @effect-diagnostics globalDate:off -- an approval is signed at the wall-clock time the host checks.
/**
 * The module on a served host: a paired device's real sealed socket (`/api/v1/rpc/sealed`), the
 * RPC server's `initialize`, and a scripted T3. What the handler tests cannot show: the capability
 * and method list a client reads, notifications in the sealed channel behind their answers, the
 * approval signed with the device's own session, and a host that does not serve the contract.
 */
import { layer as devicesLayer } from "@cupola/module-devices";
import { layer as pairingLayer } from "@cupola/module-pairing";
import { actionTranscriptToBytes } from "@cupola/api/transcript";
import * as RpcCore from "@cupola/module-rpc-core";
import { makeTestHost, TEST_CAPABILITY, TEST_ORIGIN, type TestHost } from "@cupola/module-rpc-core/testing";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as PubSub from "effect/PubSub";
import { WebSocket } from "ws";

import { sign } from "../../../api/test/helpers.ts";
import { pairPhone, type PairedPhone, signedChallenge } from "../../pairing/test/routeHelpers.ts";
import { APPROVAL_HEADER } from "../src/allowList.ts";
import { bodySha256, EXPECTED_STATE, RESPOND_ACTION, respondTarget } from "../src/frames.ts";
import * as T3SocketModule from "../src/index.ts";
import { MODEL, scriptedT3, type ScriptedT3, until } from "./rig.ts";
import { connectSealed, openT3, type Outcome, type SealedClient } from "./sealedClient.ts";

interface Served {
  readonly host: TestHost;
  readonly t3: ScriptedT3;
  readonly base: string;
  readonly pin: string;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function serve(withModule = true): Promise<Served> {
  const t3 = scriptedT3();
  const host = await makeTestHost({
    modules: [
      RpcCore.layer,
      pairingLayer,
      devicesLayer,
      ...(withModule ? [T3SocketModule.layerOver(t3.layer)] : []),
    ],
  });
  cleanups.push(() => host.close());
  const { base } = await host.listen();
  const pin = (await host.run(RpcCore.HostKeyFile.hostKey(host.config.dataDir))).pin();
  return { host, t3, base: base.replace("http://", "ws://"), pin };
}

/** A paired device's sealed connection, initialized with its signed challenge. */
async function device(
  served: Served,
  kind: "phone" | "tablet" | "browser",
  seed: number,
): Promise<{ readonly phone: PairedPhone; readonly client: SealedClient; readonly initialized: Record<string, unknown> }> {
  const phone = await pairPhone(served.host, seed, `Test ${kind}`, MODEL[kind]);
  const session = phone.cookie.slice("__Host-wonder_session=".length);
  const client = await connectSealed(`${served.base}/api/v1/rpc/sealed`, TEST_ORIGIN, served.pin, session);
  cleanups.push(() => client.close());
  const challenge = await client.ok("auth.challenge");
  const initialized = (await client.ok("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "Cupola" },
    auth: { deviceId: phone.id, csrfToken: phone.csrf, ...signedChallenge(phone.key, phone.id, challenge) },
  })) as Record<string, unknown>;
  return { phone, client, initialized };
}

const errorOf = (outcome: Outcome): { readonly code: number; readonly reason: unknown } => {
  if (!("error" in outcome)) return assert.fail(`expected an error, got ${JSON.stringify(outcome)}`);
  const data = outcome.error.data as { readonly body?: { readonly error?: string } } | undefined;
  return { code: outcome.error.code, reason: data?.body?.error };
};

describe("t3.socket on a served host, through the sealed channel", () => {
  it("initialize advertises the methods, the notifications and the device's t3Socket capability", async () => {
    const served = await serve();
    const { initialized } = await device(served, "phone", 31);
    const methods = initialized["methods"] as ReadonlyArray<string>;
    const notifications = initialized["notifications"] as ReadonlyArray<string>;
    assert.deepStrictEqual(methods.slice(-3), ["t3.open", "t3.send", "t3.close"]);
    assert.deepStrictEqual(methods.slice(0, -3), RpcCore.Protocol.METHODS.map((method) => method.name));
    assert.deepStrictEqual(notifications.slice(-2), ["t3.frame", "t3.closed"]);
    assert.deepStrictEqual(notifications.slice(0, -2), [...RpcCore.Protocol.NOTIFICATIONS]);
    const capabilities = initialized["capabilities"] as Record<string, unknown>;
    assert.deepStrictEqual(capabilities["t3Socket"], {
      orchestrationProtocol: 2,
      deviceKind: "phone",
      maxInboundFrameBytes: 262_144,
      maxOutboundFrameBytes: 16_777_216,
      maxSockets: 4,
    });
    // The capabilities every host has are still there.
    assert.strictEqual(capabilities["eventBatches"], true);
    assert.strictEqual(capabilities["maxRequestBytes"], 262_144);

    const browser = await device(served, "browser", 32);
    assert.strictEqual(
      ((browser.initialized["capabilities"] as Record<string, unknown>)["t3Socket"] as { deviceKind: string }).deviceKind,
      "browser",
    );
  });

  it("a host that does not serve the contract answers as an older host: -32601 and no t3Socket", async () => {
    const served = await serve(false);
    const { client, initialized } = await device(served, "phone", 33);
    assert.deepStrictEqual(initialized["methods"], RpcCore.Protocol.METHODS.map((method) => method.name));
    assert.deepStrictEqual(initialized["notifications"], [...RpcCore.Protocol.NOTIFICATIONS]);
    assert.isFalse(Object.hasOwn(initialized["capabilities"] as object, "t3Socket"));
    for (const method of ["t3.open", "t3.send", "t3.close"]) {
      assert.strictEqual(errorOf(await client.call(method, {})).code, -32601, method);
    }
  });

  it("the switch: on wherever the host runs; only CUPOLA_T3_SOCKET=0 turns it off", () => {
    assert.strictEqual(T3SocketModule.ENABLE_VARIABLE, "CUPOLA_T3_SOCKET");
    for (const env of [{}, { CUPOLA_T3_SOCKET: "1" }, { CUPOLA_T3_SOCKET: "" }, { CUPOLA_T3_SOCKET: "true" }]) {
      assert.isTrue(T3SocketModule.enabledIn(env), JSON.stringify(env));
    }
    assert.isFalse(T3SocketModule.enabledIn({ CUPOLA_T3_SOCKET: "0" }));
  });

  it("t3.* before initialize is -32090; the owner's socket is refused with -32003 and has no capability", async () => {
    const served = await serve();
    const phone = await pairPhone(served.host, 34, "Phone", MODEL.phone);
    const session = phone.cookie.slice("__Host-wonder_session=".length);
    const early = await connectSealed(`${served.base}/api/v1/rpc/sealed`, TEST_ORIGIN, served.pin, session);
    cleanups.push(() => early.close());
    assert.strictEqual(errorOf(await early.call("t3.open", {})).code, -32090);

    const owner = new WebSocket(`${served.base}/api/v1/rpc`, { headers: { "x-wonder-loopback-capability": TEST_CAPABILITY } });
    cleanups.push(async () => owner.terminate());
    await new Promise((resolve, reject) => {
      owner.once("open", resolve);
      owner.once("error", reject);
    });
    const answers: Array<Record<string, unknown>> = [];
    owner.on("message", (data: Buffer) => answers.push(JSON.parse(data.toString("utf8"))));
    owner.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "cupola rpc" } } }));
    owner.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "t3.open", params: {} }));
    await until(() => assert.strictEqual(answers.length, 2));
    const initialized = answers[0]!["result"] as Record<string, unknown>;
    assert.strictEqual(initialized["authority"], "owner");
    assert.isFalse(Object.hasOwn(initialized["capabilities"] as object, "t3Socket"));
    assert.strictEqual((answers[1]!["error"] as { code: number }).code, -32003);
    assert.deepStrictEqual(served.t3.dials, []);
  });

  it("a stream through the sealed channel: frames to T3 in order, T3's frames back as t3.frame, then t3.close", async () => {
    const served = await serve();
    const { client, phone } = await device(served, "phone", 35);
    const socket = await openT3(client);
    assert.strictEqual(socket.id, "t3s_1");
    const dial = served.t3.dials[0]!;
    assert.strictEqual(dial.device.deviceId, phone.id);
    assert.strictEqual(dial.device.label, "Test phone");
    assert.strictEqual(dial.device.table, "phone");

    const shell = await socket.stream("orchestration.subscribeShell", {});
    assert.deepStrictEqual(dial.sent, [
      '{"_tag":"Request","id":"1","tag":"orchestration.subscribeShell","payload":{},"headers":[]}',
    ]);
    dial.push('{"_tag":"Chunk","requestId":"1","values":[{"kind":"snapshot","threads":[]}]}');
    await socket.until(() => (shell.values.length === 1 ? true : undefined), "the first chunk");
    await until(() => assert.deepStrictEqual(dial.sent[1], '{"_tag":"Ack","requestId":"1"}'));

    // A refused tag: nothing of it reaches T3, and the socket stays open.
    const refused = await socket.sendFrame({ _tag: "Request", id: "9", tag: "terminal.clear", payload: {}, headers: [] });
    assert.deepStrictEqual(errorOf(refused), { code: -32003, reason: "tag_not_allowed" });
    assert.strictEqual(dial.sent.length, 2);

    // A 1 MiB frame from T3 arrives in parts that each fit a sealed frame, and joins back exactly.
    const big = JSON.stringify({ _tag: "Chunk", requestId: "1", values: [{ text: "é".repeat(520_000) }] });
    dial.push(big);
    await socket.until(() => (shell.values.length === 2 ? true : undefined), "the large chunk");
    assert.strictEqual(JSON.stringify(socket.frames[1]), big);
    const parts = client.notifications.filter((entry) => entry.method === "t3.frame").slice(1);
    assert.deepStrictEqual(parts.map((entry) => entry.params["more"]), [true, true, false]);
    assert.isBelow(client.largestFrame(), 1024 * 1024);

    assert.deepStrictEqual(await client.call("t3.close", { id: socket.id }), { result: {} });
    assert.isTrue(dial.closedByHost);
    assert.deepStrictEqual(errorOf(await client.call("t3.send", { id: socket.id, frame: '{"_tag":"Ping"}' })), {
      code: -32004,
      reason: "socket_not_open",
    });
  });

  it("a phone's mode chips, provider sign-in and provider update reach T3; cloud, peer links, guest links and T3 updates do not", async () => {
    const served = await serve();
    const { client } = await device(served, "phone", 40);
    const socket = await openT3(client);
    const dial = served.t3.dials[0]!;
    const forwarded = [
      { _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", payload: { type: "thread.runtime-mode.set", commandId: "c-1", threadId: "thread-1", runtimeMode: "approval-required" }, headers: [] },
      { _tag: "Request", id: "2", tag: "orchestration.dispatchCommand", payload: { type: "thread.interaction-mode.set", commandId: "c-2", threadId: "thread-1", interactionMode: "plan" }, headers: [] },
      { _tag: "Request", id: "3", tag: "provider.auth.start", payload: {}, headers: [] },
      { _tag: "Request", id: "4", tag: "server.searchAcpRegistry", payload: {}, headers: [] },
      { _tag: "Request", id: "5", tag: "server.updateProvider", payload: { provider: "codex", instanceId: "codex" }, headers: [] },
    ];
    for (const frame of forwarded) assert.deepStrictEqual(await socket.sendFrame(frame), { result: {} });
    assert.deepStrictEqual(dial.sent, forwarded.map((frame) => JSON.stringify(frame)));

    for (const tag of ["cloud.installRelayClient", "peerLinks.link", "guestShare.create", "server.updateServer"]) {
      const refused = await socket.sendFrame({ _tag: "Request", id: "9", tag, payload: {}, headers: [] });
      assert.deepStrictEqual(errorOf(refused), { code: -32003, reason: "tag_not_allowed" }, tag);
    }
    const guest = await socket.sendFrame({ _tag: "Request", id: "10", tag: "orchestration.dispatchCommand", payload: { type: "thread.guest-share.close", commandId: "c-3", threadId: "thread-1" }, headers: [] });
    assert.deepStrictEqual(errorOf(guest), { code: -32003, reason: "command_not_allowed" });
    assert.strictEqual(dial.sent.length, forwarded.length);
  });

  it("a respond signed with the device's key and this session's CSRF token reaches T3 without the header; unsigned and replayed ones do not", async () => {
    const served = await serve();
    const { client, phone } = await device(served, "phone", 36);
    const socket = await openT3(client);
    const dial = served.t3.dials[0]!;
    const payload = {
      type: "runtime-request.respond",
      commandId: "cmd-1",
      threadId: "thread-1",
      requestId: "rr-1",
      decision: "accept",
    };
    const respond = (headers: ReadonlyArray<readonly [string, string]>) => ({
      _tag: "Request",
      id: "7",
      tag: "orchestration.dispatchCommand",
      payload,
      headers,
    });
    const issuedAtMs = Date.now();
    const approval = (nonce: string, sessionBinding: string) =>
      JSON.stringify({
        actionNonce: nonce,
        issuedAtMs,
        expectedState: EXPECTED_STATE,
        signature: sign(
          phone.key.scalar,
          actionTranscriptToBytes({
            action: RESPOND_ACTION,
            target: respondTarget(payload.threadId, payload.requestId),
            bodySha256: bodySha256(payload),
            actionNonce: nonce,
            sessionBinding,
            deviceId: phone.id,
            hostInstallationId: served.host.state.hostInstallationId,
            issuedAtMs: BigInt(issuedAtMs),
            expectedState: EXPECTED_STATE,
          }),
        ),
      });

    assert.deepStrictEqual(errorOf(await socket.sendFrame(respond([]))), {
      code: -32001,
      reason: "approval_signature_required",
    });
    assert.deepStrictEqual(errorOf(await socket.sendFrame(respond([[APPROVAL_HEADER, approval("nonce-a", "another-csrf")]]))), {
      code: -32001,
      reason: "approval_signature_invalid",
    });
    assert.deepStrictEqual(dial.sent, []);

    const signed = respond([[APPROVAL_HEADER, approval("nonce-b", phone.csrf)]]);
    assert.deepStrictEqual(await socket.sendFrame(signed), { result: {} });
    assert.strictEqual(dial.sent.length, 1);
    assert.deepStrictEqual(JSON.parse(dial.sent[0]!), respond([]));
    assert.notInclude(dial.sent[0]!, APPROVAL_HEADER);

    assert.deepStrictEqual(errorOf(await socket.sendFrame(signed)), { code: -32009, reason: "approval_nonce_used" });
    assert.strictEqual(dial.sent.length, 1);
  });

  it(
    "a device that stops reading makes T3 wait: past 128 MiB unread the host takes no more, and nothing is lost or answered BUSY",
    { timeout: 180_000 },
    async () => {
      const served = await serve();
      const { client } = await device(served, "phone", 39);
      const socket = await openT3(client);
      const dial = served.t3.dials[0]!;
      // 150 MiB of T3 frames, each one t3.frame part, while the device reads nothing.
      const count = 400;
      const frame = (index: number): string =>
        JSON.stringify({ _tag: "Pong", n: index, fill: "x".repeat(384 * 1024 - 64) });
      client.pause();
      for (let index = 0; index < count; index += 1) dial.push(frame(index));
      // The host takes what fits the connection's unread budget and the socket's buffers, then stops.
      let last = -1;
      let unchanged = 0;
      await until(() => {
        unchanged = dial.taken === last ? unchanged + 1 : 0;
        last = dial.taken;
        assert.isAtLeast(unchanged, 150, `still taking: ${dial.taken}`);
      }, 120_000);
      assert.isAbove(dial.taken, 128, "it took frames up to the budget");
      assert.isBelow(dial.taken, count, "it stopped before the end");
      const budgetFrames = Math.ceil((128 * 1024 * 1024) / (384 * 1024));
      assert.isAtMost(dial.taken, budgetFrames + 40, "no more than the budget and the buffers hold");

      client.resume();
      await socket.until(() => (socket.frames.length === count ? true : undefined), "every frame", 120_000);
      assert.deepStrictEqual(socket.frames.map((entry) => entry["n"]), Array.from({ length: count }, (_, index) => index));
      assert.deepStrictEqual(client.unsolicited, []);
      assert.strictEqual(dial.taken, count);
    },
  );

  it("when the device's connection ends, its T3 sockets are closed", async () => {
    const served = await serve();
    const { client } = await device(served, "phone", 37);
    await openT3(client);
    await openT3(client);
    await client.close();
    await until(() => assert.deepStrictEqual(served.t3.dials.map((dial) => dial.closedByHost), [true, true]));
  });

  it("revoking a device ends its T3 session", async () => {
    const served = await serve();
    const { phone } = await device(served, "phone", 38);
    await served.host.run(PubSub.publish(served.host.state.revocations, phone.id));
    await until(() => assert.deepStrictEqual(served.t3.revoked, [phone.id]));
  });
});
