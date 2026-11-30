/**
 * stream.json and interrupt.json: one connection, step by step. `c` is what the device sends, `h`
 * what the host answers or notifies, `t3` what the host writes to and reads from T3's socket.
 */
import { afterEach, assert, describe, it } from "@effect/vitest";

import { inspect } from "../src/frames.ts";
import { makeRig, type Answer, type Rig, until } from "./rig.ts";
import * as Vectors from "./vectors.ts";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

interface Replayed {
  /** Steps this host's socket handlers do not serve, by what they are. */
  readonly notServedHere: Array<string>;
}

/**
 * Replays a script: every device call is made in order, and every answer, notification and T3-side
 * frame must be the script's, in the script's order per kind.
 */
async function replay(script: Vectors.ScriptFile, used: Rig, kind: string): Promise<Replayed> {
  const answers = new Map<number, Answer>();
  const notServedHere: Array<string> = [];
  let notificationsRead = 0;
  let dialsSeen = used.t3.dials.length;
  const sentRead = new Map<number, number>();
  const current = () => used.t3.dials[used.t3.dials.length - 1] ?? assert.fail("no T3 socket is open");
  const nextSent = async (): Promise<string> => {
    const dial = current();
    const index = used.t3.dials.length - 1;
    const read = sentRead.get(index) ?? 0;
    await until(() => assert.isAbove(dial.sent.length, read, "the host wrote nothing more to T3"));
    sentRead.set(index, read + 1);
    return dial.sent[read]!;
  };

  for (const [index, step] of script.steps.entries()) {
    const where = `${kind} step ${index}: ${JSON.stringify(step).slice(0, 160)}`;
    if ("c" in step) {
      const { id, method, params } = step.c;
      if (method === "initialize") continue; // its capability is checked on its own below
      if (method === "http.request") {
        notServedHere.push("c http.request");
        continue;
      }
      assert.isTrue(method === "t3.open" || method === "t3.send" || method === "t3.close", where);
      answers.set(id!, await used.call(method as "t3.open" | "t3.send" | "t3.close", params));
    } else if ("h" in step) {
      const frame = step.h;
      if (frame.method !== undefined) {
        await until(() => assert.isAbove(used.notifications.length, notificationsRead, where));
        assert.deepStrictEqual<unknown>(used.notifications[notificationsRead], frame, where);
        notificationsRead += 1;
      } else if (step.abridged === true) {
        if (answers.has(frame.id!)) assert.fail(`${where}: an abridged answer to a call this replay made`);
        notServedHere.push(frame.id === 1 ? "h initialize" : "h http.request");
      } else {
        const answer = answers.get(frame.id!) ?? assert.fail(`${where}: no call with this id was made`);
        assert.deepStrictEqual(
          answer,
          frame.error === undefined ? { result: frame.result } : { error: frame.error },
          where,
        );
      }
    } else if (step.t3 === "out") {
      if ("upgrade" in step) {
        await until(() => assert.strictEqual(used.t3.dials.length, dialsSeen + 1, where));
        dialsSeen += 1;
      } else if ("frame" in step) {
        assert.strictEqual(await nextSent(), step.frame, where);
      } else if ("close" in step) {
        assert.strictEqual(step.close, 1000, where);
        await until(() => assert.isTrue(current().closedByHost, where));
      } else {
        notServedHere.push("t3 http");
      }
    } else if ("frame" in step) {
      current().push(step.frame);
    } else {
      current().end(1006, "");
    }
  }
  assert.strictEqual(used.notifications.length, notificationsRead, `${kind}: a notification the script does not have`);
  for (const [index, dial] of used.t3.dials.entries()) {
    assert.strictEqual(dial.sent.length, sentRead.get(index) ?? 0, `${kind}: a frame to T3 the script does not have`);
  }
  return { notServedHere };
}

describe("stream.json and interrupt.json: one connection, in order", () => {
  /**
   * stream.json names its device a phone, but its first Request is
   * `orchestration.searchThreadStream`, which only the browser's table has (the phone's has
   * `searchThreads` and `searchThread`). The stream is the same for either kind, so it is replayed
   * as the browser, and the phone's refusal of that one frame is pinned here.
   */
  it("stream.json's first Request is one the phone's table lacks (the vector is replayed as the browser)", () => {
    const script = Vectors.stream();
    assert.strictEqual(script.deviceKind, "phone");
    const sends = script.steps.flatMap((step) =>
      "c" in step && step.c.method === "t3.send" ? [String(step.c.params!["frame"])] : [],
    );
    const refusedForPhone = sends.filter((frame) => inspect("phone", frame)._tag === "Refused");
    assert.deepStrictEqual(refusedForPhone.map((frame) => (JSON.parse(frame) as { tag: string }).tag), [
      "orchestration.searchThreadStream",
    ]);
    assert.deepStrictEqual(sends.filter((frame) => inspect("browser", frame)._tag === "Refused"), []);
  });

  it("stream.json: open, a stream with Chunk, Ack and Exit, close, and a dropped socket", async () => {
    const script = Vectors.stream();
    assert.strictEqual(script.steps.length, 40);
    rig = await makeRig({ kind: "browser" });
    const replayed = await replay(script, rig, "stream.json");
    // `http.request` on /api/v1/t3/ and `initialize` are not the socket handlers'.
    assert.deepStrictEqual(replayed.notServedHere, ["h initialize", "c http.request", "t3 http", "h http.request"]);
    assert.strictEqual(rig.t3.dials.length, 2);
  });

  it("stream.json: initialize's t3Socket capability, for the phone the script names", async () => {
    const script = Vectors.stream();
    const step = script.steps[1]!;
    const expected = "h" in step ? (step.h.result!["capabilities"] as { readonly t3Socket: unknown }).t3Socket : undefined;
    rig = await makeRig({ kind: "phone" });
    assert.deepStrictEqual(await rig.capabilities(), { t3Socket: expected });
    const methods = "h" in step ? (step.h.result!["methods"] as ReadonlyArray<string>) : [];
    const notifications = "h" in step ? (step.h.result!["notifications"] as ReadonlyArray<string>) : [];
    const { METHODS, NOTIFICATIONS } = await import("../src/sockets.ts");
    assert.deepStrictEqual(methods.slice(1), [...METHODS]);
    assert.deepStrictEqual(notifications.slice(1), [...NOTIFICATIONS]);
  });

  it("interrupt.json: a subscribeThread ended with Interrupt", async () => {
    const script = Vectors.interrupt();
    assert.strictEqual(script.steps.length, 10);
    rig = await makeRig({ kind: script.deviceKind });
    assert.strictEqual(await rig.open(), "t3s_1");
    const replayed = await replay(script, rig, "interrupt.json");
    assert.deepStrictEqual(replayed.notServedHere, []);
  });
});
