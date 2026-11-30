// @effect-diagnostics globalDate:off -- measures the 10 s wait of t3.open in real time.
/**
 * The rules of docs/protocol/RPC.md "T3 socket" that the vectors do not script: who may use it,
 * the socket limit, the errors of "Close and errors", ordering and backpressure.
 */
import { afterEach, assert, describe, it } from "@effect/vitest";

import { ALLOW_LISTS } from "../src/allowList.ts";
import { MAX_SOCKETS } from "../src/limits.ts";
import { CONTEXT, makeRig, OK, type Answer, type Rig, until } from "./rig.ts";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const PING = '{"_tag":"Ping"}';
const errorOf = (answer: Answer): { readonly code: number; readonly reason: unknown; readonly status: unknown } => {
  if (!("error" in answer)) return assert.fail(`expected an error, got ${JSON.stringify(answer)}`);
  const data = answer.error.data as { readonly httpStatus?: number; readonly body?: { readonly error?: string } } | undefined;
  return { code: answer.error.code, reason: data?.body?.error, status: data?.httpStatus };
};
const request = (tag: string, payload: unknown = {}): string =>
  JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] });

describe("t3.socket: who, limits, errors and ordering", () => {
  it("only a paired device's sealed connection is served: the owner and the plain socket get -32003", async () => {
    rig = await makeRig({ kind: "phone" });
    const owner = await rig.connect({ caller: { _tag: "Owner" }, sealed: false, device: undefined });
    const plain = await rig.connect({ sealed: false });
    const uninitialized = await rig.connect({ device: undefined });
    for (const connection of [owner, plain, uninitialized]) {
      for (const [method, params] of [
        ["t3.open", {}],
        ["t3.send", { id: "t3s_1", frame: PING }],
        ["t3.close", { id: "t3s_1" }],
      ] as const) {
        const answer = await rig.call(method, params, connection);
        assert.deepStrictEqual(errorOf(answer), { code: -32003, reason: undefined, status: undefined });
      }
      assert.deepStrictEqual(await rig.capabilities(connection), {});
    }
    assert.deepStrictEqual(rig.t3.dials, []);
  });

  it("a device the host's records do not hold is not served", async () => {
    rig = await makeRig({ kind: "phone" });
    const stranger = await rig.connect({ device: { deviceId: "device-99", sessionBinding: "csrf" } });
    assert.strictEqual(errorOf(await rig.call("t3.open", {}, stranger)).code, -32003);
    assert.deepStrictEqual(await rig.capabilities(stranger), {});
  });

  it("the table is the device kind's in the host's records: tablet as phone, browser as browser", async () => {
    const terminal = request("terminal.clear");
    assert.isTrue(ALLOW_LISTS.browser.tags.has("terminal.clear"));
    for (const [kind, table] of [["phone", "phone"], ["tablet", "phone"], ["browser", "browser"]] as const) {
      const used = await makeRig({ kind });
      try {
        assert.strictEqual((await used.capabilities() as { t3Socket: { deviceKind: string } }).t3Socket.deviceKind, table);
        const id = await used.open();
        assert.strictEqual(used.t3.dials[0]!.device.table, table);
        assert.strictEqual(used.t3.dials[0]!.device.deviceId, CONTEXT.deviceId);
        const answer = await used.send(id, terminal);
        if (table === "browser") assert.deepStrictEqual(answer, OK);
        else assert.deepStrictEqual(errorOf(answer), { code: -32003, reason: "tag_not_allowed", status: 403 });
      } finally {
        await used.close();
      }
    }
  });

  it("a fifth socket on one connection is -32092; closing one makes room; another connection has its own four", async () => {
    rig = await makeRig({ kind: "phone" });
    const ids = [];
    for (let count = 0; count < MAX_SOCKETS; count += 1) ids.push(await rig.open());
    assert.deepStrictEqual(ids, ["t3s_1", "t3s_2", "t3s_3", "t3s_4"]);
    assert.deepStrictEqual(errorOf(await rig.call("t3.open", {})), { code: -32092, reason: undefined, status: undefined });
    assert.strictEqual(rig.t3.dials.length, 4);
    const other = await rig.connect();
    assert.deepStrictEqual(await rig.call("t3.open", {}, other), { result: { id: "t3s_1" } });
    assert.deepStrictEqual(await rig.call("t3.close", { id: "t3s_2" }), OK);
    assert.strictEqual(await rig.open(), "t3s_5");
    // A socket T3 ended no longer counts either.
    rig.t3.dials[0]!.end(1006, "");
    await until(() => assert.strictEqual(rig!.notifications.length, 1));
    assert.strictEqual(await rig.open(), "t3s_6");
  });

  it("t3.open answers -32103 when T3 refuses the connection, and nothing stays open", async () => {
    rig = await makeRig({ kind: "phone" });
    rig.t3.mode = "refuse";
    assert.deepStrictEqual(errorOf(await rig.call("t3.open", {})), { code: -32103, reason: undefined, status: undefined });
    rig.t3.mode = "accept";
    assert.strictEqual(await rig.open(), "t3s_1");
  });

  it("t3.open answers -32103 when T3 does not accept within 10 s", { timeout: 30_000 }, async () => {
    rig = await makeRig({ kind: "phone" });
    rig.t3.mode = "hang";
    const started = Date.now();
    assert.strictEqual(errorOf(await rig.call("t3.open", {})).code, -32103);
    const waited = Date.now() - started;
    assert.isAtLeast(waited, 9_900);
    assert.isBelow(waited, 15_000);
  });

  it("t3.open takes no path, t3.send and t3.close need their fields: -32602", async () => {
    rig = await makeRig({ kind: "phone" });
    assert.strictEqual(errorOf(await rig.call("t3.open", { path: "/ws?x=1" })).code, -32602);
    const id = await rig.open();
    assert.strictEqual(errorOf(await rig.call("t3.send", { id })).code, -32602);
    assert.strictEqual(errorOf(await rig.call("t3.send", { id, frame: PING, more: "yes" })).code, -32602);
    assert.strictEqual(errorOf(await rig.call("t3.send", { frame: PING })).code, -32602);
    assert.strictEqual(errorOf(await rig.call("t3.close", {})).code, -32602);
    assert.deepStrictEqual(rig.t3.dials[0]!.sent, []);
  });

  it("an id this connection never opened, or closed, is socket_not_open (-32004); another connection's id too", async () => {
    rig = await makeRig({ kind: "phone" });
    const notOpen = { code: -32004, reason: "socket_not_open", status: 404 };
    assert.deepStrictEqual(errorOf(await rig.send("t3s_1", PING)), notOpen);
    assert.deepStrictEqual(errorOf(await rig.call("t3.close", { id: "t3s_1" })), notOpen);
    const id = await rig.open();
    const other = await rig.connect();
    assert.deepStrictEqual(errorOf(await rig.call("t3.send", { id, frame: PING }, other)), notOpen);
    assert.deepStrictEqual(errorOf(await rig.call("t3.close", { id }, other)), notOpen);
    assert.deepStrictEqual(await rig.call("t3.close", { id }), OK);
    assert.isTrue(rig.t3.dials[0]!.closedByHost);
    assert.deepStrictEqual(errorOf(await rig.send(id, PING)), notOpen);
    assert.deepStrictEqual(errorOf(await rig.call("t3.close", { id })), notOpen);
    assert.deepStrictEqual(rig.t3.dials[0]!.sent, []);
  });

  it("after t3.closed a send is socket_closed (-32010); the client may still close the id, once", async () => {
    rig = await makeRig({ kind: "phone" });
    const id = await rig.open();
    rig.t3.dials[0]!.push('{"_tag":"Pong"}');
    rig.t3.dials[0]!.end(1001, "going away");
    await until(() => assert.strictEqual(rig!.notifications.length, 2));
    // `t3.closed` is the socket's last notification, after its last `t3.frame`.
    assert.deepStrictEqual(rig.notifications, [
      { jsonrpc: "2.0", method: "t3.frame", params: { id, frame: '{"_tag":"Pong"}', more: false } },
      { jsonrpc: "2.0", method: "t3.closed", params: { id, code: 1001, reason: "going away" } },
    ]);
    assert.deepStrictEqual(errorOf(await rig.send(id, PING)), { code: -32010, reason: "socket_closed", status: 410 });
    assert.deepStrictEqual(await rig.call("t3.close", { id }), OK);
    assert.strictEqual(errorOf(await rig.call("t3.close", { id })).reason, "socket_not_open");
    assert.strictEqual(errorOf(await rig.send(id, PING)).reason, "socket_not_open");
  });

  it("no notification for an id follows the answer to its t3.close", async () => {
    rig = await makeRig({ kind: "phone" });
    const id = await rig.open();
    const dial = rig.t3.dials[0]!;
    rig.flow.stalled = true;
    dial.push('{"_tag":"Chunk","requestId":"1","values":[1]}');
    dial.push('{"_tag":"Chunk","requestId":"1","values":[2]}');
    await until(() => assert.isAtLeast(dial.taken, 1));
    assert.deepStrictEqual(await rig.call("t3.close", { id }), OK);
    rig.flow.stalled = false;
    dial.push('{"_tag":"Chunk","requestId":"1","values":[3]}');
    dial.end(1000, "");
    const other = await rig.open();
    rig.t3.dials[1]!.push('{"_tag":"Pong"}');
    await until(() => assert.isAtLeast(rig!.notifications.length, 1));
    assert.deepStrictEqual(rig.notifications.map((entry) => entry.params["id"]), [other]);
  });

  it("frames reach T3 in the order the calls were read, each socket its own T3 connection", async () => {
    rig = await makeRig({ kind: "phone" });
    const first = await rig.open();
    const second = await rig.open();
    const sent = [];
    for (let count = 0; count < 20; count += 1) {
      const frame = JSON.stringify({ _tag: "Ack", requestId: String(count) });
      sent.push(frame);
      assert.deepStrictEqual(await rig.send(count % 2 === 0 ? first : second, frame), OK);
    }
    assert.deepStrictEqual(rig.t3.dials[0]!.sent, sent.filter((_, index) => index % 2 === 0));
    assert.deepStrictEqual(rig.t3.dials[1]!.sent, sent.filter((_, index) => index % 2 === 1));
  });

  it("parts of one frame are consecutive for a socket and one frame is assembled per socket", async () => {
    rig = await makeRig({ kind: "phone" });
    const first = await rig.open();
    const second = await rig.open();
    const frame = request("server.getConfig");
    assert.deepStrictEqual(await rig.send(first, frame.slice(0, 10), true), OK);
    assert.deepStrictEqual(await rig.send(second, PING), OK);
    assert.deepStrictEqual(rig.t3.dials[0]!.sent, [], "a held part is not written");
    assert.deepStrictEqual(await rig.send(first, frame.slice(10, 30), true), OK);
    assert.deepStrictEqual(await rig.send(first, frame.slice(30)), OK);
    assert.deepStrictEqual(rig.t3.dials[0]!.sent, [frame]);
    assert.deepStrictEqual(rig.t3.dials[1]!.sent, [PING]);
    // A frame of exactly the limit, cut inside a character at every part, is still within it.
    const room = 262_144 - Buffer.byteLength(request("server.getConfig", { text: "" }), "utf8");
    const full = request("server.getConfig", { text: `${"😀".repeat(Math.floor(room / 4))}${"a".repeat(room % 4)}` });
    assert.strictEqual(Buffer.byteLength(full, "utf8"), 262_144);
    const at = full.indexOf("😀") + 1;
    const cuts = [0, at, at + 20_002, at + 40_004, full.length];
    for (let index = 0; index + 1 < cuts.length; index += 1) {
      const last = index + 2 === cuts.length;
      assert.deepStrictEqual(await rig.send(second, full.slice(cuts[index], cuts[index + 1]), last ? undefined : true), OK);
    }
    assert.isTrue(rig.t3.dials[1]!.sent[1] === full);
    // A frame split inside a character is whole again once joined.
    const emoji = request("server.getConfig", { text: "😀" });
    const cut = emoji.indexOf("😀") + 1;
    assert.deepStrictEqual(await rig.send(first, emoji.slice(0, cut), true), OK);
    assert.deepStrictEqual(await rig.send(first, emoji.slice(cut)), OK);
    assert.strictEqual(rig.t3.dials[0]!.sent[1], emoji);
  });

  it("a device that stops reading stalls only the reading of its own T3 sockets; nothing is dropped", async () => {
    rig = await makeRig({ kind: "phone" });
    const id = await rig.open();
    const dial = rig.t3.dials[0]!;
    rig.flow.stalled = true;
    const frames = Array.from({ length: 50 }, (_, index) => `{"_tag":"Chunk","requestId":"1","values":[${index}]}`);
    for (const frame of frames) dial.push(frame);
    await until(() => assert.strictEqual(dial.taken, 1));
    // While the first notification waits for the device, the host takes nothing more from T3.
    await rig.send(id, PING);
    assert.strictEqual(dial.taken, 1);
    assert.deepStrictEqual(rig.notifications, []);
    rig.flow.stalled = false;
    await until(() => assert.strictEqual(rig!.notifications.length, frames.length));
    assert.deepStrictEqual(rig.notifications.map((entry) => entry.params["frame"]), frames);
  });

  it("the sockets of a connection end with it, without notifications", async () => {
    rig = await makeRig({ kind: "phone" });
    await rig.open();
    await rig.open();
    const other = await rig.connect();
    await rig.call("t3.open", {}, other);
    await rig.disconnect();
    assert.deepStrictEqual(rig.t3.dials.map((dial) => dial.closedByHost), [true, true, false]);
    assert.deepStrictEqual(rig.notifications, []);
  });

  it("T3's frames are passed on unread, whatever they are", async () => {
    rig = await makeRig({ kind: "phone" });
    const id = await rig.open();
    const frames = ["not json", "", '{"_tag":"Defect","defect":"x"}', "é😀  "];
    for (const frame of frames) rig.t3.dials[0]!.push(frame);
    await until(() => assert.strictEqual(rig!.notifications.length, frames.length));
    assert.deepStrictEqual(
      rig.notifications.map((entry) => entry.params),
      frames.map((frame) => ({ id, frame, more: false })),
    );
  });
});
