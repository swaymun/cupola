/**
 * crates/wonderd/src/live_activity_tests.rs: the phone's word about its card
 * (`POST /api/v1/push/live-activity`, `register`), signed over its pairing and forwarded to the
 * Worker. Like the Rust test, the handler runs with the device's extension set directly (no
 * middleware); `the request as the replay sends it` below goes through the router.
 */
// @effect-diagnostics nodeBuiltinImport:off -- reads the recorded serde cases; hashes as the host does.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Pairing from "@cupola/api/transcript";
import { actionBodySha256 } from "@cupola/module-relay/signedAction";
import { Decode, Http } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { register, Registration } from "../src/index.ts";
import { fixture, paired, sign, signingKey, START_TOKEN, TOKEN } from "./helpers.ts";

const PATH = "/api/v1/push/live-activity";
const TIMEOUT = 30_000;

describe("live activity registration (crates/wonderd/src/live_activity_tests.rs)", () => {
  it(
    "phones_forward_their_card_state_with_a_signed_action_over_their_pairing",
    async () => {
      const made = await fixture();
      const { worker } = made;
      try {
        const { key, jwk } = signingKey(23);
        await made.run(
          made.host.pairing.use((held) => held.protocol.restoreDevice("owner", jwk, false, Option.none())),
        );
        let issued = BigInt(await made.run(Clock.currentTimeMillis));
        const signed = (kind: string, token: string): Record<string, unknown> => {
          issued += 1n;
          const nonce = `nonce-${issued}`;
          const transcript = Pairing.actionTranscriptToBytes({
            action: "push.liveActivity",
            target: PATH,
            bodySha256: actionBodySha256([kind, token]),
            actionNonce: nonce,
            sessionBinding: "phone-session",
            deviceId: "owner",
            hostInstallationId: made.host.state.hostInstallationId,
            issuedAtMs: issued,
            expectedState: "active",
          });
          return { kind, token, actionNonce: nonce, issuedAtMs: Number(issued), signature: sign(key, transcript) };
        };
        const call = async (body: unknown): Promise<readonly [number, unknown]> => {
          const response = await made.run(
            register({
              request: {
                method: "POST",
                path: PATH,
                query: undefined,
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(JSON.stringify(body)),
              },
              params: {},
              authority: {
                ...Http.NO_AUTHORITY,
                owner: true,
                device: { deviceId: "owner", sessionBinding: "phone-session" },
              },
            }),
          );
          const text = Buffer.from(response.body).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          return [response.status, json] as const;
        };
        const forwarded = () => worker.states.splice(0);
        // Without notifications for this Mac, the Worker could not push to the phone.
        assert.strictEqual((await call(signed("update", TOKEN)))[0], 409);
        await paired(made);
        const tampered = signed("update", TOKEN);
        tampered.token = START_TOKEN;
        assert.strictEqual((await call(tampered))[0], 401);
        for (const [kind, token] of [
          ["other", TOKEN],
          ["update", "not-hex"],
          ["ended", ""],
          ["dismissed", TOKEN],
          ["foreground", TOKEN],
        ] as const) {
          assert.strictEqual((await call(signed(kind, token)))[0], 400, kind);
        }
        assert.strictEqual(forwarded().length, 0);

        // A token registers with the Worker, which answers with the combined state.
        worker.stateReply = { registered: true, state: { phase: "running", running: 3, needsInput: 0 } };
        const [status, body] = await call(signed("update", TOKEN));
        assert.strictEqual(status, 200);
        assert.deepStrictEqual(body, { registered: true, state: { phase: "running", running: 3, needsInput: 0 } });
        worker.stateReply = { registered: true };
        assert.strictEqual((await call(signed("start", START_TOKEN)))[0], 200);
        // The owner swiped the card away, then opened Cupola again.
        worker.stateReply = { registered: false, dismissed: true };
        assert.deepStrictEqual((await call(signed("dismissed", "")))[1], { registered: false });
        assert.deepStrictEqual((await call(signed("update", TOKEN)))[1], { registered: false, dismissed: true });
        worker.stateReply = { dismissed: false };
        assert.deepStrictEqual((await call(signed("foreground", "")))[1], { registered: false });
        worker.stateReply = { registered: false };
        assert.strictEqual((await call(signed("ended", TOKEN)))[0], 200);
        // Turning Live Activities off forgets the card and its rows.
        assert.strictEqual((await call(signed("start", "")))[0], 200);
        assert.deepStrictEqual(forwarded(), [
          { kind: "update", token: TOKEN },
          { kind: "start", token: START_TOKEN },
          { kind: "dismissed" },
          { kind: "update", token: TOKEN },
          { kind: "foreground" },
          { kind: "ended", token: TOKEN },
          { kind: "off" },
        ]);
        // The Worker being unreachable is retried by the phone.
        worker.status = 503;
        assert.strictEqual((await call(signed("update", TOKEN)))[0], 503);
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );
});

// Not a Rust test: what is answered before the handler's own checks.
// `registration-serde.cases.jsonl` is the output of real serde_json for the `Registration` struct
// (flatten plus deny_unknown_fields) read the way axum's `Json` reads it: the answer's status and
// text, or the decoded fields. The schema reads and refuses the same bodies with the same status;
// a 422's text is the schema's own. It was printed by a scratch crate outside the repository with the
// struct copied from live_activity.rs and the host's versions (serde 1.0.229, serde_json 1.0.151,
// serde_path_to_error 0.1.20); never write a line by hand.
const CASES = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "registration-serde.cases.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line !== "")
  .map(
    (line) =>
      JSON.parse(line) as {
        readonly input: string;
        readonly status?: number;
        readonly error?: string;
        readonly ok?: {
          readonly kind: string;
          readonly token: string;
          readonly actionNonce: string | null;
          readonly issuedAtMs: string | null;
          readonly signature: string | null;
        };
      },
  );

/**
 * serde refused a whole number written as a float for `issuedAtMs` (422); the schema reads it as the
 * number it is, so the handler answers it (lead decision 2026-11-22: serde's own rules are not owed).
 */
const WHOLE_NUMBER_AS_FLOAT: ReadonlyArray<string> = [
  '{"kind":"a","token":"","issuedAtMs":1e3}',
  '{"kind":"a","token":"","issuedAtMs":-0}',
];

describe("live activity registration body", () => {
  const call = (made: Awaited<ReturnType<typeof fixture>>, body: string, device = true) =>
    made
      .run(
        register({
          request: {
            method: "POST",
            path: PATH,
            query: undefined,
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(body),
          },
          params: {},
          authority: device
            ? { ...Http.NO_AUTHORITY, owner: true, device: { deviceId: "owner", sessionBinding: "s" } }
            : { ...Http.NO_AUTHORITY, owner: true, localOwner: true },
        }),
      )
      .then((response) => [response.status, Buffer.from(response.body).toString("utf8")] as const);

  it(
    "refuses before the handler as axum and serde do",
    async () => {
      const made = await fixture();
      try {
        // The owner at the computer has no device: the Extension extractor fails first.
        assert.deepStrictEqual(await call(made, "not json", false), [
          500,
          "Missing request extension: Extension of type `wonderd::AuthenticatedDevice` was not found. Perhaps you forgot to add it? See `axum::Extension`.",
        ]);
        for (const input of WHOLE_NUMBER_AS_FLOAT) {
          assert.isTrue(CASES.some((entry) => entry.input === input && entry.status === 422), input);
          // Read, and answered by the handler: `a` is no kind it knows.
          assert.deepStrictEqual(await call(made, input), [400, ""], input);
        }
        for (const recorded of CASES.filter((entry) => entry.status !== undefined && !WHOLE_NUMBER_AS_FLOAT.includes(entry.input))) {
          const prefix =
            recorded.status === 422
              ? "Failed to deserialize the JSON body into the target type: "
              : "Failed to parse the request body as JSON: ";
          // The status and the sentence's start are the Rust host's; what follows is the schema's or the reader's.
          const [status, text] = await call(made, recorded.input);
          assert.strictEqual(status, recorded.status!, recorded.input);
          assert.isTrue(text.startsWith(prefix), `${recorded.input}: ${text}`);
          if (recorded.status === 400) assert.strictEqual(text, prefix + recorded.error, recorded.input);
        }
        // Every signed field is checked before the signature: a missing one is 401.
        assert.deepStrictEqual(await call(made, `{"kind":"start","token":"","actionNonce":"n","issuedAtMs":null}`), [
          401,
          "signed action fields are required",
        ]);
        assert.deepStrictEqual(
          await call(made, `{"kind":"start","token":"","actionNonce":"n","issuedAtMs":1,"signature":"s"}`),
          [401, "signed action is stale"],
        );
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );

  it("decodes what serde decodes", () => {
    for (const recorded of CASES.filter((entry) => !WHOLE_NUMBER_AS_FLOAT.includes(entry.input))) {
      const decoded = Decode.fromStr(Registration, recorded.input);
      if (recorded.ok === undefined) {
        assert.isTrue(Result.isFailure(decoded), recorded.input);
        continue;
      }
      assert.isTrue(Result.isSuccess(decoded), recorded.input);
      const value = Result.getOrThrow(decoded);
      assert.deepStrictEqual(
        {
          kind: value.kind,
          token: value.token,
          actionNonce: value.action.actionNonce ?? null,
          issuedAtMs: value.action.issuedAtMs?.toString() ?? null,
          signature: value.action.signature ?? null,
        },
        recorded.ok,
        recorded.input,
      );
    }
  });

  it("hashes the kind and token as serde_json writes the array", () => {
    // `action_body_sha256(&json!([kind, token]))`: sha256 of the compact JSON text, in hex.
    const expected = NodeCrypto.createHash("sha256").update('["start","a\\"b\\u0001é"]').digest("hex");
    assert.strictEqual(actionBodySha256(["start", 'a"b\u0001é']), expected);
  });
});
