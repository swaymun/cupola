/**
 * tests/oracle/crypto/actions.json, every entry: byte-exact `wonder-action-v1` transcripts, canonical
 * bodies and their SHA-256, RFC 6979 signatures, and what `verifyActionSignature` answers.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { PairingState } from "../src/protocol.ts";
import {
  ACTION_PROTOCOL_DOMAIN,
  type ActionTranscript,
  actionTranscriptToBytes,
  canonicalActionTranscript,
} from "../src/transcript.ts";
import { expectErr, expectOk, hex, type PairingReason, sign, unhex } from "./helpers.ts";
import {
  device,
  devices,
  entries,
  flag,
  integer,
  loadVectors,
  onlyKeys,
  record,
  sha256Hex,
  text,
} from "./vectors.ts";

const vectors = loadVectors("actions.json");
const byLabel = devices(vectors["devices"], "devices");

const transcriptOf = (value: unknown, what: string): ActionTranscript => {
  const fields = record(value, what);
  onlyKeys(
    fields,
    [
      "action",
      "target",
      "bodySha256",
      "actionNonce",
      "sessionBinding",
      "deviceId",
      "hostInstallationId",
      "issuedAtMs",
      "expectedState",
    ],
    what,
  );
  return {
    action: text(fields["action"], `${what}.action`),
    target: text(fields["target"], `${what}.target`),
    bodySha256: text(fields["bodySha256"], `${what}.bodySha256`),
    actionNonce: text(fields["actionNonce"], `${what}.actionNonce`),
    sessionBinding: text(fields["sessionBinding"], `${what}.sessionBinding`),
    deviceId: text(fields["deviceId"], `${what}.deviceId`),
    hostInstallationId: text(fields["hostInstallationId"], `${what}.hostInstallationId`),
    issuedAtMs: integer(fields["issuedAtMs"], `${what}.issuedAtMs`),
    expectedState: text(fields["expectedState"], `${what}.expectedState`),
  };
};

/** The fields of a recorded transcript: ten LF-separated lines, none of which holds an LF. */
const transcriptFromHex = (transcriptHex: string, what: string): ActionTranscript => {
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(unhex(transcriptHex)).split("\n");
  assert.strictEqual(lines.length, 10, `${what}: transcript lines`);
  const line = (index: number): string => lines[index] ?? assert.fail(`${what}: line ${index}`);
  assert.strictEqual(line(0), ACTION_PROTOCOL_DOMAIN, `${what}: domain`);
  assert.match(line(8), /^(0|[1-9][0-9]*)$/, `${what}: issuedAtMs`);
  return {
    action: line(1),
    target: line(2),
    bodySha256: line(3),
    actionNonce: line(4),
    sessionBinding: line(5),
    deviceId: line(6),
    hostInstallationId: line(7),
    issuedAtMs: BigInt(line(8)),
    expectedState: line(9),
  };
};

describe("crypto oracle: actions.json", () => {
  it("the domain is the port's", () => {
    assert.strictEqual(vectors["domain"], ACTION_PROTOCOL_DOMAIN);
  });

  it("signed: transcripts, canonical bodies and signatures for every action route", () => {
    let checked = 0;
    for (const entry of entries(vectors["signed"], "signed")) {
      const what = text(entry["id"], "signed id");
      onlyKeys(
        entry,
        [
          "id",
          "side",
          "bodySource",
          "fields",
          "body",
          "canonicalBody",
          "transcriptHex",
          "device",
          "signature",
        ],
        what,
      );
      const transcript = transcriptOf(entry["fields"], `${what}.fields`);
      const bytes = actionTranscriptToBytes(transcript);
      assert.strictEqual(hex(bytes), text(entry["transcriptHex"], what), `${what} transcript`);
      assert.deepStrictEqual(canonicalActionTranscript(transcript), bytes, what);
      assert.deepStrictEqual(
        transcriptFromHex(text(entry["transcriptHex"], what), what),
        transcript,
        `${what} transcript fields`,
      );

      // The canonical body is the compact JSON of `body`, and the transcript signs its SHA-256.
      const canonicalBody = text(entry["canonicalBody"], what);
      assert.strictEqual(JSON.stringify(entry["body"]), canonicalBody, `${what} canonical body`);
      assert.strictEqual(sha256Hex(canonicalBody), transcript.bodySha256, `${what} body hash`);

      const signer = device(byLabel, text(entry["device"], what), what);
      const signature = text(entry["signature"], what);
      assert.strictEqual(sign(signer.scalar, bytes), signature, `${what} reproduces`);
      const state = new PairingState();
      state.restoreDevice(transcript.deviceId, signer.publicJwk, false, Option.none());
      expectOk(
        state.verifyActionSignature(transcript.deviceId, transcript, signature),
        `${what} verifies`,
      );
      for (const other of byLabel.values()) {
        if (other.label === signer.label) continue;
        const impostor = new PairingState();
        impostor.restoreDevice(transcript.deviceId, other.publicJwk, false, Option.none());
        expectErr(
          impostor.verifyActionSignature(transcript.deviceId, transcript, signature),
          "InvalidSignature",
          `${what} under ${other.label}'s key`,
        );
      }
      checked += 1;
    }
    assert.isAbove(checked, 0);
  });

  it("checks: every verdict of PairingState.verifyActionSignature", () => {
    // The generator's state: device/1 restored under the signed actions' device id.
    const first = entries(vectors["signed"], "signed")[0] ?? assert.fail("signed is empty");
    const deviceId = transcriptOf(first["fields"], "signed[0].fields").deviceId;
    const restored = (revoked: boolean): PairingState => {
      const state = new PairingState();
      state.restoreDevice(
        deviceId,
        device(byLabel, "device/1", "checks").publicJwk,
        revoked,
        Option.none(),
      );
      return state;
    };
    let valid = 0;
    let refused = 0;
    const reasons: ReadonlyArray<PairingReason> = ["InvalidSignature", "BindingMismatch", "NotFound"];
    const seen = new Set<string>();
    for (const entry of entries(vectors["checks"], "checks")) {
      const what = text(entry["id"], "checks id");
      onlyKeys(
        entry,
        [
          "id",
          "side",
          "about",
          "sessionDeviceId",
          "checkedTranscriptHex",
          "signedBy",
          "signature",
          "deviceRevoked",
          "valid",
          "error",
        ],
        what,
      );
      const transcript = transcriptFromHex(text(entry["checkedTranscriptHex"], what), what);
      assert.strictEqual(
        hex(actionTranscriptToBytes(transcript)),
        text(entry["checkedTranscriptHex"], what),
        `${what} transcript`,
      );
      const revoked = "deviceRevoked" in entry && flag(entry["deviceRevoked"], what);
      const signature = text(entry["signature"], what);
      const signer = device(byLabel, text(entry["signedBy"], what), what);
      const result = restored(revoked).verifyActionSignature(
        text(entry["sessionDeviceId"], what),
        transcript,
        signature,
      );
      if ("error" in entry) {
        assert.isFalse("valid" in entry, `${what}: both valid and error`);
        const name = text(entry["error"], what);
        const reason = reasons.find((known) => known === name) ?? assert.fail(`${what}: ${name}`);
        expectErr(result, reason, what);
        seen.add(reason);
        refused += 1;
      } else {
        assert.isTrue(flag(entry["valid"], `${what}.valid`), `${what}.valid`);
        expectOk(result, what);
        assert.strictEqual(
          sign(signer.scalar, actionTranscriptToBytes(transcript)),
          signature,
          `${what} reproduces`,
        );
        valid += 1;
      }
    }
    assert.isAbove(valid, 0, "no accepted signature");
    assert.isAbove(refused, 0, "no refused signature");
    assert.deepStrictEqual([...seen].sort(), [...reasons].sort());
  });

  // README: `"kind": "rule"` entries state rules the public Rust API cannot run. The issuedAtMs
  // window and action-nonce replay are private or store-backed in lib.rs verify_signed_action, so
  // only the recorded data's shape and self-consistency are asserted here; the route tests own them.
  it("rules: the issuedAtMs window and replay are recorded as rules, with consistent data", () => {
    const window = record(vectors["issuedAtWindow"], "issuedAtWindow");
    onlyKeys(window, ["cases", "maxSkewMs", "rule", "source"], "issuedAtWindow");
    const maxSkewMs = integer(window["maxSkewMs"], "issuedAtWindow.maxSkewMs");
    assert.strictEqual(maxSkewMs, 60_000n);
    text(window["rule"], "issuedAtWindow.rule");
    assert.isTrue(text(window["source"], "issuedAtWindow.source").startsWith("rule "));
    let cases = 0;
    const verdicts = new Set<string>();
    for (const entry of entries(window["cases"], "issuedAtWindow.cases")) {
      const what = text(entry["id"], "issuedAtWindow id");
      onlyKeys(entry, ["id", "kind", "side", "issuedAtMs", "nowMs", "verdict"], what);
      assert.strictEqual(entry["kind"], "rule", what);
      const issuedAtMs = integer(entry["issuedAtMs"], what);
      const nowMs = integer(entry["nowMs"], what);
      const skew = issuedAtMs > nowMs ? issuedAtMs - nowMs : nowMs - issuedAtMs;
      const verdict = text(entry["verdict"], what);
      assert.strictEqual(verdict, skew > maxSkewMs ? "stale" : "fresh", what);
      verdicts.add(verdict);
      cases += 1;
    }
    assert.isAbove(cases, 0);
    assert.deepStrictEqual([...verdicts].sort(), ["fresh", "stale"]);

    const replay = record(vectors["replay"], "replay");
    onlyKeys(replay, ["id", "kind", "side", "rule", "source"], "replay");
    assert.strictEqual(replay["kind"], "rule");
    assert.strictEqual(replay["id"], "action.replay");
    text(replay["rule"], "replay.rule");
    assert.strictEqual(vectors["sessionBinding"], "the session's CSRF token");
  });
});
