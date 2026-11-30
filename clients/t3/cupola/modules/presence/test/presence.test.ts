// @effect-diagnostics globalDate:off -- a phone signs with its own wall clock.
/**
 * crates/wonderd/src/push.rs `mod tests`: the presence test, under its Rust name, against this
 * module's route on a test host.
 *
 * The Rust test restores a device by hand and calls the handler with an `AuthenticatedDevice`;
 * here a phone is paired through the pairing routes and signs in, so the same requests also pass
 * the host's authentication.
 */
import * as RpcCore from "@cupola/module-rpc-core";
import { makeTestHost, type TestHost } from "@cupola/module-rpc-core/testing";
import { Push } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { layer as devicesLayer } from "../../devices/src/index.ts";
import { layer as pairingLayer } from "../../pairing/src/index.ts";
import { type PairedPhone, pairPhone } from "../../pairing/test/routeHelpers.ts";
import { signAction } from "../../push/test/helpers.ts";
import { layer as presenceLayer } from "../src/index.ts";

const PATH = "/api/v1/push/presence";

const fixture = (): Promise<TestHost> =>
  makeTestHost({ modules: [RpcCore.layer, pairingLayer, devicesLayer, presenceLayer] });

const post = (host: TestHost, phone: PairedPhone, body: unknown) =>
  host.request({
    method: "POST",
    path: PATH,
    headers: {
      "content-type": "application/json",
      origin: host.config.publicOrigin,
      cookie: phone.cookie,
      "x-wonder-csrf": phone.csrf,
    },
    body: JSON.stringify(body),
  });

const signer = (phone: PairedPhone) => ({ scalar: phone.key.scalar, deviceId: phone.id, sessionBinding: phone.csrf });

describe("crates/wonderd/src/push.rs mod tests: presence", () => {
  it("presence_requires_a_device_signature_and_rejects_replay_and_tampering", async () => {
    const host = await fixture();
    try {
      const phone = await pairPhone(host, 17, "Phone");
      const issued = Date.now();
      const sign = (body: ReadonlyArray<string>, actionNonce: string, issuedAtMs: number) =>
        signAction(signer(phone), host.state.hostInstallationId, "push.presence", PATH, body, { actionNonce, issuedAtMs });
      const valid = { state: "foreground", ...sign(["foreground"], "presence-proof", issued) };
      const tampered = { ...valid, state: "background" };
      // The open conversation is signed too, so it cannot be swapped.
      const open = {
        state: "foreground",
        conversationId: "chat",
        ...sign(["foreground", "chat"], "presence-open", issued + 1),
      };
      const swapped = { ...open, conversationId: "other" };
      const { conversationId: _dropped, ...dropped } = open;
      for (const [body, expected] of [
        [{ state: "foreground" }, 401],
        [tampered, 401],
        [valid, 200],
        [valid, 401],
        [swapped, 401],
        [dropped, 401],
        [open, 200],
      ] as const) {
        const answer = await post(host, phone, body);
        assert.strictEqual(answer.status, expected, `${JSON.stringify(body)}: ${answer.text}`);
      }
    } finally {
      await host.close();
    }
  });
});

describe("presence (not Rust tests)", () => {
  it("a report is stored for the device and quiets only what the phone has open", async () => {
    const host = await fixture();
    try {
      const phone = await pairPhone(host, 23, "Phone");
      const report = async (state: string, conversationId?: string) => {
        const body = conversationId === undefined ? [state] : [state, conversationId];
        const answer = await post(host, phone, {
          state,
          ...(conversationId === undefined ? {} : { conversationId }),
          ...signAction(signer(phone), host.state.hostInstallationId, "push.presence", PATH, body),
        });
        assert.strictEqual(answer.status, 200, answer.text);
        assert.strictEqual(answer.text, '{"updated":true}');
      };
      const stored = () =>
        host.run(
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql.unsafe<{ readonly conversation: string | null; readonly foreground: number }>(
              `SELECT conversation_id AS conversation, foreground_until_ms>0 AS foreground FROM cupola_push_presence WHERE device_id='${phone.id}'`,
            ),
          ),
        );
      await report("foreground", "chat");
      assert.deepStrictEqual(await stored(), [{ conversation: "chat", foreground: 1 }]);
      // A notification for the open chat is not sent to that phone; one for another chat is.
      const routes = await host.run(
        Effect.gen(function* () {
          const store = yield* Push.PushStore;
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(
            `INSERT INTO cupola_push_registrations(id,device_id,endpoint,sender_secret) VALUES('registration','${phone.id}','https://push.invalid','secret')`,
          );
          yield* store.enqueueExternalPush("codex:a:completed", "chat", "completed", Option.none());
          yield* store.enqueueExternalPush("codex:b:completed", "elsewhere", "completed", Option.none());
          yield* store.distributePush;
          return yield* sql.unsafe<{ readonly conversation: string }>(
            "SELECT conversation_id AS conversation FROM cupola_push_outbox",
          );
        }),
      );
      assert.deepStrictEqual(routes, [{ conversation: "elsewhere" }]);
      await report("background");
      assert.deepStrictEqual(await stored(), [{ conversation: "", foreground: 0 }]);
    } finally {
      await host.close();
    }
  });

  it("refuses what the Rust host refuses, in its words", async () => {
    const host = await fixture();
    try {
      const phone = await pairPhone(host, 29, "Phone");
      const signed = (state: string, body: ReadonlyArray<string>, extra: Record<string, unknown> = {}) => ({
        state,
        ...extra,
        ...signAction(signer(phone), host.state.hostInstallationId, "push.presence", PATH, body),
      });
      // The owner at the computer is not a device.
      const owner = await host.owner("POST", PATH, { state: "foreground" });
      assert.strictEqual(owner.status, 500);
      assert.include(owner.text, "wonderd::AuthenticatedDevice");
      assert.strictEqual((await post(host, phone, signed("asleep", ["asleep"]))).status, 400);
      const long = "c".repeat(257);
      assert.strictEqual((await post(host, phone, signed("foreground", ["foreground", long], { conversationId: long }))).status, 400);
      const control = "chat\n";
      assert.strictEqual(
        (await post(host, phone, signed("foreground", ["foreground", control], { conversationId: control }))).status,
        400,
      );
      const unknown = await post(host, phone, { state: "foreground", extra: 1 });
      assert.strictEqual(unknown.status, 422);
      assert.strictEqual(
        unknown.text,
        "Failed to deserialize the JSON body into the target type: extra: Unknown field",
      );
      const stale = await post(host, phone, {
        state: "foreground",
        ...signAction(signer(phone), host.state.hostInstallationId, "push.presence", PATH, ["foreground"], {
          issuedAtMs: Date.now() - 61_000,
        }),
      });
      assert.deepStrictEqual([stale.status, stale.text], [401, "signed action is stale"]);
      const wrongKey = await post(host, phone, {
        state: "foreground",
        ...signAction({ ...signer(phone), scalar: new Uint8Array(32).fill(3) }, host.state.hostInstallationId, "push.presence", PATH, [
          "foreground",
        ]),
      });
      assert.deepStrictEqual([wrongKey.status, wrongKey.text], [401, "invalid action signature"]);
    } finally {
      await host.close();
    }
  });
});
