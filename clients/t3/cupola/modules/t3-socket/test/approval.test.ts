/**
 * approval.json: a `runtime-request.respond` carries the device's action signature in the Request
 * header `x-cupola-approval`. The host verifies it as every signed action (`verify_signed_action`)
 * and writes the Request to T3 without the header; unsigned, altered, stale and replayed answers
 * never reach T3.
 */
import { actionTranscriptToBytes } from "@cupola/api/transcript";
import { afterEach, assert, describe, it } from "@effect/vitest";

import { APPROVAL_HEADER } from "../src/allowList.ts";
import { canonicalJson, EXPECTED_STATE, inspect, RESPOND_ACTION } from "../src/frames.ts";
import { CONTEXT, makeRig, OK, type Rig } from "./rig.ts";
import * as Vectors from "./vectors.ts";

const file = Vectors.approval();
let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe("approval.json: the signed runtime-request.respond", () => {
  it("holds the contract's 9 vectors", () => {
    assert.strictEqual(file.vectors.length, 9);
  });

  for (const vector of file.vectors) {
    it(vector.name, async () => {
      rig = await makeRig({ kind: vector.deviceKind });
      const id = await rig.open();
      const dial = rig.t3.dials[0]!;
      const frames = vector.sequence ?? [vector.frame ?? assert.fail("a vector without a frame")];
      const expects = Array.isArray(vector.expect) ? vector.expect : [vector.expect as Vectors.Expect];
      assert.strictEqual(frames.length, expects.length);
      for (const [index, frame] of frames.entries()) {
        const expected = expects[index]!;
        const before = dial.sent.length;
        const answer = await rig.send(id, frame);
        if ("error" in expected) {
          assert.deepStrictEqual(answer, { error: expected.error });
          assert.strictEqual(dial.sent.length, before, "a refused answer does not reach T3");
          continue;
        }
        assert.deepStrictEqual(answer, OK);
        assert.strictEqual(dial.sent.length, before + 1);
        const written = dial.sent[before]!;
        // T3 never sees the signature: no header, and nothing of it anywhere in the frame.
        assert.deepStrictEqual(JSON.parse(written), JSON.parse(expected.forward));
        assert.deepStrictEqual((JSON.parse(written) as { readonly headers: unknown }).headers, []);
        assert.notInclude(written, APPROVAL_HEADER);
        assert.notInclude(written, "signature");
      }
      // A refusal leaves the socket open.
      assert.deepStrictEqual(await rig.send(id, '{"_tag":"Ping"}'), OK);
    });

    const steps = vector.steps;
    const frame = vector.frame;
    if (steps === undefined || frame === undefined) continue;
    it(`${vector.name}: the canonical body, its hash, the target and the transcript`, () => {
      const parsed = JSON.parse(frame) as { readonly payload: unknown };
      assert.strictEqual(canonicalJson(parsed.payload), steps.canonicalBody);
      const inspected = inspect(vector.deviceKind, frame);
      assert.strictEqual(inspected._tag, "Signed");
      if (inspected._tag !== "Signed") return;
      assert.strictEqual(inspected.approval.bodySha256, steps.bodySha256);
      assert.strictEqual(inspected.approval.target, steps.target);
      const transcript = actionTranscriptToBytes({
        action: RESPOND_ACTION,
        target: inspected.approval.target,
        bodySha256: inspected.approval.bodySha256,
        actionNonce: inspected.approval.actionNonce,
        sessionBinding: CONTEXT.sessionBinding,
        deviceId: CONTEXT.deviceId,
        hostInstallationId: CONTEXT.hostInstallationId,
        issuedAtMs: inspected.approval.issuedAtMs,
        expectedState: EXPECTED_STATE,
      });
      assert.strictEqual(Buffer.from(transcript).toString("hex"), steps.transcriptHex);
    });
  }

  it("a signature made for another session's CSRF token does not verify", async () => {
    rig = await makeRig({ kind: "phone" });
    const other = await rig.connect({ device: { deviceId: CONTEXT.deviceId, sessionBinding: "csrf-02" } });
    const opened = await rig.call("t3.open", {}, other);
    assert.deepStrictEqual(opened, { result: { id: "t3s_1" } });
    const signed = file.vectors[0]!.frame!;
    const answer = await rig.call("t3.send", { id: "t3s_1", frame: signed }, other);
    assert.strictEqual("error" in answer ? (answer.error.data as { body: { error: string } }).body.error : "", "approval_signature_invalid");
    assert.deepStrictEqual(rig.t3.dials[0]!.sent, []);
  });

  it("ids are signed as one percent-encoded path segment each", () => {
    const frame = JSON.stringify({
      _tag: "Request",
      id: "1",
      tag: "orchestration.dispatchCommand",
      payload: { type: "runtime-request.respond", commandId: "c", threadId: "a/b c", requestId: "r?é", decision: "accept" },
      headers: [[APPROVAL_HEADER, JSON.stringify({ actionNonce: "n", issuedAtMs: 1, expectedState: "pending", signature: "s" })]],
    });
    const inspected = inspect("phone", frame);
    assert.strictEqual(inspected._tag, "Signed");
    if (inspected._tag !== "Signed") return;
    assert.strictEqual(inspected.approval.target, "/t3/threads/a%2Fb%20c/runtime-requests/r%3F%C3%A9");
  });

  it("a header that is not exactly the signature object is refused as invalid", () => {
    const respond = (header: unknown): string =>
      JSON.stringify({
        _tag: "Request",
        id: "1",
        tag: "orchestration.dispatchCommand",
        payload: { type: "runtime-request.respond", commandId: "c", threadId: "t", requestId: "r", decision: "accept" },
        headers: [[APPROVAL_HEADER, typeof header === "string" ? header : JSON.stringify(header)]],
      });
    const good = { actionNonce: "n", issuedAtMs: 1, expectedState: "pending", signature: "s" };
    assert.strictEqual(inspect("phone", respond(good))._tag, "Signed");
    for (const bad of [
      "not json",
      [],
      { ...good, expectedState: "resolved" },
      { ...good, issuedAtMs: "1" },
      { ...good, issuedAtMs: 1.5 },
      { ...good, issuedAtMs: -1 },
      { ...good, actionNonce: 7 },
      { ...good, extra: true },
      { actionNonce: "n", issuedAtMs: 1, expectedState: "pending" },
    ]) {
      const inspected = inspect("phone", respond(bad));
      assert.strictEqual(inspected._tag, "Refused", JSON.stringify(bad));
      if (inspected._tag !== "Refused") continue;
      assert.deepStrictEqual(inspected.error.data?.body, { error: "approval_signature_invalid" });
    }
  });
});
