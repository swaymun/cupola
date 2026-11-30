/**
 * limits.json: an assembled frame from the device is at most 256 KiB, sent in parts; a frame from
 * T3 arrives as `t3.frame` parts of at most 384 KiB; a T3 frame over 16 MiB ends that socket.
 */
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { WebSocket, WebSocketServer } from "ws";

import { dialWebSocket, upstreamOver } from "../src/dialer.ts";
import * as Limits from "../src/limits.ts";
import { type Answer, makeRig, OK, type Rig, until } from "./rig.ts";
import * as Vectors from "./vectors.ts";

const file = Vectors.limits();
const utf8Length = (text: string): number => Buffer.byteLength(text, "utf8");
let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** `template` with @FILL@ replaced by `fill` repeated until the frame is exactly `frameBytes`. */
function build(given: NonNullable<Vectors.LimitVector["build"]>): { readonly frame: string; readonly parts: ReadonlyArray<string> } {
  const room = given.frameBytes - utf8Length(given.template.replace("@FILL@", ""));
  const frame = given.template.replace("@FILL@", given.fill.repeat(room / utf8Length(given.fill)));
  assert.strictEqual(utf8Length(frame), given.frameBytes);
  const parts: Array<string> = [];
  for (let at = 0; at < frame.length; at += given.partBytes) parts.push(frame.slice(at, at + given.partBytes));
  return { frame, parts };
}

describe("limits.json: frame sizes", () => {
  it("the limits are the contract's", () => {
    assert.strictEqual(Limits.MAX_INBOUND_FRAME_BYTES, file.maxInboundFrameBytes);
    assert.strictEqual(Limits.MAX_OUTBOUND_FRAME_BYTES, file.maxOutboundFrameBytes);
    assert.strictEqual(Limits.OUTBOUND_PART_BYTES, file.outboundPartBytes);
    assert.strictEqual(file.vectors.length, 5);
  });

  for (const vector of file.vectors) {
    const given = vector.build;
    if (given === undefined) continue;
    it(vector.name, async () => {
      rig = await makeRig({ kind: vector.deviceKind ?? "phone" });
      const id = await rig.open();
      const dial = rig.t3.dials[0]!;
      const { frame, parts } = build(given);
      const answers = [];
      for (const [index, part] of parts.entries()) {
        answers.push(await rig.send(id, part, index < parts.length - 1 ? true : undefined));
      }
      const expected = (vector.expect.sendAnswers ?? []).map(
        (answer): Answer => ("code" in answer ? { error: answer as Vectors.WireError } : { result: answer }),
      );
      assert.deepStrictEqual(answers, expected);
      if (vector.expect.forward === null) {
        assert.deepStrictEqual(dial.sent, [], "nothing of a frame over the limit reaches T3");
      } else {
        assert.strictEqual(vector.expect.forward, "the assembled frame");
        assert.strictEqual(dial.sent.length, 1);
        assert.isTrue(dial.sent[0] === frame, "T3 receives the assembled frame byte for byte");
      }
      if (vector.expect.socketStaysOpen === true) {
        assert.deepStrictEqual(await rig.send(id, '{"_tag":"Ping"}'), OK);
        assert.deepStrictEqual(dial.sent, ['{"_tag":"Ping"}']);
      }
    });
  }

  const outbound = file.vectors.find((vector) => vector.expect.partBytes !== undefined)!;
  it(outbound.name, async () => {
    rig = await makeRig({ kind: "phone" });
    const id = await rig.open();
    const empty = '{"_tag":"Chunk","requestId":"1","values":[""]}';
    const frame = empty.replace('""', `"${"x".repeat(outbound.t3FrameBytes! - utf8Length(empty))}"`);
    assert.strictEqual(utf8Length(frame), outbound.t3FrameBytes);
    rig.t3.dials[0]!.push(frame);
    const expected = outbound.expect.partBytes!;
    await until(() => assert.strictEqual(rig!.notifications.length, expected.length));
    assert.deepStrictEqual(rig.notifications.map((entry) => entry.method), expected.map(() => "t3.frame"));
    assert.deepStrictEqual(rig.notifications.map((entry) => utf8Length(String(entry.params["frame"]))), [...expected]);
    assert.deepStrictEqual(rig.notifications.map((entry) => entry.params["more"]), [...outbound.expect.more!]);
    assert.deepStrictEqual(rig.notifications.map((entry) => entry.params["id"]), expected.map(() => id));
    assert.isTrue(rig.notifications.map((entry) => entry.params["frame"]).join("") === frame);
  });

  it("parts are split only between characters", () => {
    // 3-byte and 4-byte characters around every boundary.
    const text = "€😀".repeat(40_000);
    const parts = Limits.splitOutbound(text, 1000);
    assert.isTrue(parts.join("") === text);
    for (const [index, part] of parts.entries()) {
      assert.isAtMost(utf8Length(part), 1000);
      // Every part but the last is full up to the character that would not fit.
      if (index < parts.length - 1) assert.isAbove(utf8Length(part), 996);
      assert.notInclude(part, "�");
    }
    assert.deepStrictEqual(Limits.splitOutbound(""), [""]);
    assert.deepStrictEqual(Limits.splitOutbound("abc"), ["abc"]);
  });

  const oversized = file.vectors.find((vector) => vector.expect.notifications !== undefined)!;
  it(oversized.name, async () => {
    // A real socket: the limit is the reader's, so the 16 MiB + 1 frame is really sent.
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : assert.fail("no port");
    server.on("connection", (socket) => {
      socket.send("x".repeat(Limits.MAX_OUTBOUND_FRAME_BYTES));
      socket.send("y".repeat(oversized.t3FrameBytes!));
    });
    const scope = await Effect.runPromise(Scope.make());
    try {
      const upstream = await Effect.runPromise(dialWebSocket(`ws://127.0.0.1:${port}/`).pipe(Scope.provide(scope)));
      const first = await Effect.runPromise(upstream.take);
      assert.strictEqual(first._tag, "Frame");
      assert.strictEqual(first._tag === "Frame" ? utf8Length(first.text) : 0, file.maxOutboundFrameBytes);
      const second = await Effect.runPromise(upstream.take);
      const expected = (oversized.expect.notifications![0] as { readonly params: { readonly code: number; readonly reason: string } }).params;
      assert.deepStrictEqual(second, { _tag: "Closed", code: expected.code, reason: expected.reason });
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await new Promise((resolve) => server.close(resolve));
    }

    // And what the device reads when T3's socket ends that way.
    rig = await makeRig({ kind: "phone" });
    await rig.open();
    rig.t3.dials[0]!.end(1009, "frame_too_large");
    await until(() => assert.strictEqual(rig!.notifications.length, 1));
    assert.deepStrictEqual(rig.notifications, oversized.expect.notifications);
  });

  it("the host's T3 socket is paused while frames wait to be taken, and read again once they are", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : assert.fail("no port");
    const frames = Array.from({ length: 40 }, (_, index) => `{"_tag":"Chunk","requestId":"1","values":[${index}]}`);
    server.on("connection", (socket) => {
      for (const frame of frames) socket.send(frame);
      socket.close(1000, "done");
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
    try {
      const upstream = upstreamOver(socket);
      await until(() => assert.isTrue(socket.isPaused, "the socket is paused once frames are held"));
      const taken: Array<unknown> = [];
      for (;;) {
        const next = await Effect.runPromise(upstream.take);
        taken.push(next);
        if (next._tag === "Closed") break;
      }
      assert.deepStrictEqual(taken, [
        ...frames.map((text) => ({ _tag: "Frame", text })),
        { _tag: "Closed", code: 1000, reason: "done" },
      ]);
      assert.isFalse(await Effect.runPromise(upstream.send("late")), "a send after the end is not written");
    } finally {
      socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("after a part passes the limit, the frame's later parts are refused until its last", async () => {
    rig = await makeRig({ kind: "phone" });
    const id = await rig.open();
    const part = "a".repeat(128 * 1024);
    const tooLarge = (answer: unknown): boolean =>
      JSON.stringify(answer).includes('"frame_too_large"') && JSON.stringify(answer).includes('"maxBytes":262144');
    assert.deepStrictEqual(await rig.send(id, part, true), OK);
    assert.deepStrictEqual(await rig.send(id, part, true), OK);
    assert.isTrue(tooLarge(await rig.send(id, "a", true)), "the part that passes the limit");
    assert.isTrue(tooLarge(await rig.send(id, "a", true)), "a later part");
    assert.isTrue(tooLarge(await rig.send(id, "a")), "its last part");
    assert.deepStrictEqual(await rig.send(id, '{"_tag":"Ping"}'), OK, "the next frame");
    assert.deepStrictEqual(rig.t3.dials[0]!.sent, ['{"_tag":"Ping"}']);
  });
});
