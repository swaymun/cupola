/**
 * Rename, revoke and forget (crates/wonderd/src/lib.rs rename_device, revoke_device,
 * forget_device, verify_signed_action). The Rust tests that drive these routes live with the
 * pairing and socket tests (crates/wonderd/src/enrollment_tests.rs, crates/wonderd/src/rpc/tests.rs);
 * the TypeScript ports of those files left out the steps that need this module, and each such
 * step is here under its Rust test's name. The tests that are not Rust tests say so.
 */
import { Protocol } from "@cupola/module-rpc-core";
import { type TestHost } from "@cupola/module-rpc-core/testing";
import { canonicalActionTranscript } from "@cupola/api/transcript";
import { actionBodySha256 } from "@cupola/module-relay/signedAction";
import { nowMs } from "@cupola/module-rpc-core/pairingState";
import { Devices } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { sign } from "../../../api/test/helpers.ts";
import {
  at,
  call,
  fixture,
  local,
  type PairedPhone,
  pairPhone,
  send,
  storedDevices,
  text,
} from "../../pairing/test/routeHelpers.ts";
import { loadVectors, record, entries, text as vectorText } from "../../../api/test/vectors.ts";
import {
  type Client,
  code,
  connected,
  fixture as socketFixture,
  ok,
  pairedPhone,
  rpcError,
  SESSION_COOKIE,
  signedChallenge,
} from "../../rpc-core/test/hostHelpers.ts";
import { validateHttpContract } from "../../host-status/test/contract.ts";
import { validDeviceLabel } from "../src/index.ts";

const { codes } = Protocol;

const isRevoked = async (host: TestHost, id: string): Promise<boolean> => {
  const device = (await storedDevices(host)).find((stored) => stored.id === id);
  return device === undefined ? assert.fail(`no device ${id}`) : Option.isSome(device.revokedAt);
};

const hostInstallationId = (host: TestHost): string => host.state.hostInstallationId;

/** The signed fields a phone adds to a device action, signed with its key over the action transcript. */
async function signedFields(
  host: TestHost,
  phone: PairedPhone,
  action: string,
  target: string,
  body: ReadonlyArray<string>,
  options: { readonly nonce?: string; readonly issuedAtMs?: bigint } = {},
): Promise<{ readonly actionNonce: string; readonly issuedAtMs: number; readonly signature: string }> {
  const actionNonce = options.nonce ?? `${action}-${phone.id}-${target}`;
  const issuedAtMs = options.issuedAtMs ?? (await host.run(nowMs));
  const signature = sign(
    phone.key.scalar,
    canonicalActionTranscript({
      action,
      target,
      bodySha256: actionBodySha256(body),
      actionNonce,
      sessionBinding: phone.csrf,
      deviceId: phone.id,
      hostInstallationId: hostInstallationId(host),
      issuedAtMs,
      expectedState: "active",
    }),
  );
  return { actionNonce, issuedAtMs: Number(issuedAtMs), signature };
}

/** As the phone, from the public origin, with its session cookie and CSRF token. */
const asPhone = (host: TestHost, phone: PairedPhone): Readonly<Record<string, string>> => ({
  origin: host.config.publicOrigin,
  cookie: phone.cookie,
  "x-wonder-csrf": phone.csrf,
});

/** crates/wonderd/src/enrollment_tests.rs phone_revoke */
async function phoneRevoke(host: TestHost, phone: PairedPhone, targetId: string) {
  const path = `/api/v1/devices/${targetId}/revoke`;
  const fields = await signedFields(host, phone, "device.revoke", path, [], { nonce: `revoke-${phone.id}-${targetId}` });
  return send(host, "POST", path, asPhone(host, phone), fields);
}

describe("crates/wonderd/src/enrollment_tests.rs: the devices steps", () => {
  // The enrollment half of this test (confirmation on the computer, the refused session before it,
  // a storage failure) is in ../../pairing/test/enrollment.test.ts; this is the revoke half.
  it("enrollment_requires_local_confirmation_and_revoke_blocks_renewal", async () => {
    const host = await fixture();
    try {
      const phone = await pairPhone(host, 7, "Test iPhone");
      const token = phone.cookie.slice("__Host-wonder_session=".length);
      const now = await host.run(nowMs);
      assert.deepStrictEqual(
        await host.run(host.pairing.use((state) => state.protocol.verifySession(token, Option.none(), now))),
        Result.succeed(phone.id),
      );
      assert.strictEqual((await call(host, `/api/v1/devices/${phone.id}/revoke`, null, true)).status, 204);
      const later = await host.run(nowMs);
      assert.isTrue(
        Result.isFailure(
          await host.run(host.pairing.use((state) => state.protocol.verifySession(token, Option.none(), later))),
        ),
      );
      const sessions = await host.run(
        Effect.gen(function* () {
          const devices = yield* Devices.DeviceStore;
          return yield* Effect.orDie(devices.listActiveSessions(Number(later)));
        }),
      );
      assert.deepStrictEqual(sessions, []);
      const renewal = await call(host, "/api/v1/pairing/session/refresh-challenge", { deviceId: phone.id }, false);
      assert.notStrictEqual(renewal.status, 200);
    } finally {
      await host.close();
    }
  });

  it("paired_device_revokes_only_itself_and_owner_revokes_any", async () => {
    const host = await fixture();
    try {
      const phoneA = await pairPhone(host, 11, "Phone A");
      const phoneB = await pairPhone(host, 12, "Phone B");
      const phoneC = await pairPhone(host, 13, "Phone C");

      assert.strictEqual((await phoneRevoke(host, phoneA, phoneB.id)).status, 403);
      assert.isFalse(await isRevoked(host, phoneB.id));
      // A device that does not exist is refused the same way, so the answer does not reveal
      // which device ids are paired.
      assert.strictEqual((await phoneRevoke(host, phoneA, "not-a-device")).status, 403);

      assert.strictEqual((await phoneRevoke(host, phoneA, phoneA.id)).status, 204);
      assert.isTrue(await isRevoked(host, phoneA.id));
      assert.isFalse(await isRevoked(host, phoneB.id));

      assert.strictEqual((await call(host, `/api/v1/devices/${phoneC.id}/revoke`, null, true)).status, 204);
      assert.isTrue(await isRevoked(host, phoneC.id));
      assert.isFalse(await isRevoked(host, phoneB.id));
    } finally {
      await host.close();
    }
  });
});

/** crates/wonderd/src/rpc/tests.rs serve */
async function rpcUrl(host: TestHost): Promise<string> {
  const { base } = await host.listen();
  return `${base.replace("http://", "ws://")}/api/v1/rpc`;
}

const OWNER_INIT = { protocolVersion: Protocol.PROTOCOL_VERSION, clientInfo: { name: "test" } };

/** A paired phone's socket, initialized with its signed challenge (rpc/tests.rs phone_socket, device_contract). */
async function phoneSocket(host: TestHost): Promise<Client> {
  const key = await pairedPhone(host);
  const phone = await connected(await rpcUrl(host), {
    origin: host.config.publicOrigin,
    cookie: SESSION_COOKIE,
    "x-wonder-csrf": "csrf-token",
  });
  const challenge = ok(await phone.call("auth.challenge"));
  const initialized = ok(
    await phone.call("initialize", { protocolVersion: 1, clientInfo: { name: "phone" }, auth: signedChallenge(key, challenge) }),
  );
  assert.strictEqual(at(initialized, "deviceId"), "phone");
  return phone;
}

describe("crates/wonderd/src/rpc/tests.rs: the devices calls", () => {
  it("the_local_owner_negotiates_then_calls_the_existing_routes", async () => {
    const host = await socketFixture();
    try {
      const client = await connected(await rpcUrl(host), { "x-wonder-loopback-capability": host.config.loopbackCapability });
      ok(await client.call("initialize", OWNER_INIT));
      const devices = ok(await client.call("devices.list", {}));
      assert.isTrue(Array.isArray(devices) && devices.some((device) => at(device, "id") === "owner"));
      // An unknown device is a 404.
      assert.strictEqual(code(await client.call("devices.forget", { deviceId: "nobody" })), codes.forHttpStatus(404));
      assert.strictEqual(
        code(await client.call("devices.rename", { deviceId: "nobody", label: "Work" })),
        codes.forHttpStatus(404),
      );
    } finally {
      await host.close();
    }
  });

  // device_contract: a phone's revoke without its signature is refused as over HTTP.
  it("a_paired_device_proves_its_session_and_keeps_todays_limits", async () => {
    const host = await socketFixture();
    try {
      const phone = await phoneSocket(host);
      const refused = rpcError(await phone.call("devices.revoke", { deviceId: "owner" }));
      assert.strictEqual(refused.code, codes.forHttpStatus(401));
      assert.strictEqual(refused.message, "signed action fields are required");
      // A refused action leaves the connection open.
      validateHttpContract("hostStatus", ok(await phone.call("host.status")));
    } finally {
      await host.close();
    }
  });
});

describe("crates/wonderd/src/lib.rs rename_device, revoke_device, forget_device", () => {
  // Not a Rust test: revoking a device through the route ends its live sockets (`state.revocations`).
  it("the owner's revoke ends the device's open socket", async () => {
    const host = await socketFixture();
    try {
      const phone = await phoneSocket(host);
      assert.strictEqual((await host.owner("POST", "/api/v1/devices/phone/revoke", {})).status, 204);
      await phone.closed;
      assert.deepStrictEqual(await phone.call("host.status"), { _tag: "Closed" });
      // Revoked twice: the device is no longer an active one.
      assert.strictEqual((await host.owner("POST", "/api/v1/devices/phone/revoke", {})).status, 404);
    } finally {
      await host.close();
    }
  }, 30_000);

  // Not a Rust test: rename as the owner, refusals of a label, an unknown device.
  it("the owner renames a device to a trimmed label of 1 to 160 characters", async () => {
    const host = await fixture();
    try {
      const phone = await pairPhone(host, 41, "iPhone", "iPhone17,1");
      const renamed = await send(host, "PATCH", `/api/v1/devices/${phone.id}`, local(host), { label: "  Work iPhone " });
      assert.strictEqual(renamed.status, 200, renamed.text);
      assert.deepInclude(renamed.json as object, { id: phone.id, label: "Work iPhone", kind: "phone", role: "owner" });
      assert.strictEqual((await storedDevices(host)).find((device) => device.id === phone.id)?.label, "Work iPhone");

      for (const label of ["", "   ", "x".repeat(161), "two\nlines", "tab\there"]) {
        const refused = await send(host, "PATCH", `/api/v1/devices/${phone.id}`, local(host), { label });
        assert.strictEqual(refused.status, 400, JSON.stringify(label));
        assert.strictEqual(refused.text, "device label must be 1-160 characters and contain no control characters");
      }
      // 160 characters counted as characters, not bytes.
      const wide = "é".repeat(160);
      assert.strictEqual((await send(host, "PATCH", `/api/v1/devices/${phone.id}`, local(host), { label: wide })).status, 200);

      const unknown = await send(host, "PATCH", "/api/v1/devices/nobody", local(host), { label: "Work" });
      assert.strictEqual(unknown.status, 404);
      assert.strictEqual(unknown.text, "");
      // `label` is required; the signed fields are not, for the owner.
      const missing = await send(host, "PATCH", `/api/v1/devices/${phone.id}`, local(host), {});
      assert.strictEqual(missing.status, 422);
      assert.strictEqual(
        missing.text,
        "Failed to deserialize the JSON body into the target type: label: Missing field",
      );
    } finally {
      await host.close();
    }
  });

  // Not a Rust test: a phone renames only with a fresh, unused signature over the trimmed label.
  it("a phone's rename is a signed action, used once and only while fresh", async () => {
    const host = await fixture();
    try {
      const phone = await pairPhone(host, 42, "iPhone");
      const path = `/api/v1/devices/${phone.id}`;
      const unsigned = await send(host, "PATCH", path, asPhone(host, phone), { label: "Mine" });
      assert.deepStrictEqual([unsigned.status, unsigned.text], [401, "signed action fields are required"]);

      const fields = await signedFields(host, phone, "device.rename", path, ["Mine"]);
      const renamed = await send(host, "PATCH", path, asPhone(host, phone), { label: " Mine ", ...fields });
      assert.strictEqual(renamed.status, 200, renamed.text);
      assert.strictEqual(at(renamed.json, "label"), "Mine");
      const replayed = await send(host, "PATCH", path, asPhone(host, phone), { label: "Mine", ...fields });
      assert.deepStrictEqual([replayed.status, replayed.text], [401, "signed action was already used"]);

      const otherLabel = await signedFields(host, phone, "device.rename", path, ["Mine"], { nonce: "other" });
      const tampered = await send(host, "PATCH", path, asPhone(host, phone), { label: "Theirs", ...otherLabel });
      assert.deepStrictEqual([tampered.status, tampered.text], [401, "invalid action signature"]);

      const stale = await signedFields(host, phone, "device.rename", path, ["Mine"], {
        nonce: "stale",
        issuedAtMs: (await host.run(nowMs)) - 60_001n,
      });
      const old = await send(host, "PATCH", path, asPhone(host, phone), { label: "Mine", ...stale });
      assert.deepStrictEqual([old.status, old.text], [401, "signed action is stale"]);

      const empty = await send(host, "PATCH", path, asPhone(host, phone), { label: "Mine", actionNonce: "", issuedAtMs: 1, signature: "x" });
      assert.deepStrictEqual([empty.status, empty.text], [401, "signed action fields are required"]);
    } finally {
      await host.close();
    }
  });

  // Not a Rust test: which bodies are read (404: the device is unknown) and which are refused, with
  // the status the Rust host gave (target/debug/wonderd, 2026-11-17) as the owner on an unknown
  // device. A refusal of the wrong shape is in the schema's words.
  it("rename and revoke bodies are refused with the Rust host's statuses", async () => {
    const host = await fixture();
    try {
      const prefix = "Failed to deserialize the JSON body into the target type: ";
      const u64 = "Expected a whole number from 0 to 18446744073709551615";
      const cases: ReadonlyArray<readonly [string, string, number, string]> = [
        ["PATCH", "{}", 422, `${prefix}label: Missing field`],
        ["PATCH", '["a"]', 422, `${prefix}Expected object`],
        ["PATCH", '{"label":1}', 422, `${prefix}label: Expected string`],
        ["PATCH", '{"label":"a","issuedAtMs":"x"}', 422, `${prefix}issuedAtMs: ${u64}`],
        ["PATCH", '{"label":"a","issuedAtMs":-1}', 422, `${prefix}issuedAtMs: ${u64}`],
        ["PATCH", '{"label":"a","issuedAtMs":1.5}', 422, `${prefix}issuedAtMs: ${u64}`],
        ["PATCH", '{"issuedAtMs":"x"}', 422, `${prefix}label: Missing field`],
        ["PATCH", '{"label":"a","label":"b"}', 422, `${prefix}label: Field given twice`],
        ["PATCH", '{"label":"a","zzz":1}', 404, ""],
        ["PATCH", '{"label":"a","actionNonce":5}', 422, `${prefix}actionNonce: Expected string | null`],
        ["PATCH", '{"label":"a","actionNonce":null}', 404, ""],
        ["PATCH", "null", 422, `${prefix}Expected object`],
        ["PATCH", '{"label":"a"', 400, "Failed to parse the request body as JSON: EOF while parsing an object at line 1 column 12"],
        ["PATCH", "", 400, "Failed to parse the request body as JSON: EOF while parsing a value at line 1 column 0"],
        ["PATCH", '{"label":"a","actionNonce":"n","actionNonce":"m"}', 422, `${prefix}actionNonce: Field given twice`],
        ["PATCH", '{"label":"a","issuedAtMs":18446744073709551616}', 422, `${prefix}issuedAtMs: ${u64}`],
        ["POST", "", 400, "Failed to parse the request body as JSON: EOF while parsing a value at line 1 column 0"],
        ["POST", "null", 404, ""],
        ["POST", "[]", 422, `${prefix}Expected object | null`],
        // The Rust host read an array as the struct's fields in order; an object is the only form now.
        ["POST", '["n",1,"s"]', 422, `${prefix}Expected object | null`],
        ["POST", '{"issuedAtMs":"x"}', 422, `${prefix}issuedAtMs: ${u64}`],
        ["POST", '{"zz":1}', 404, ""],
      ];
      const answers: Array<readonly [string, string, number, string]> = [];
      for (const [method, body] of cases) {
        const path = method === "PATCH" ? "/api/v1/devices/x" : "/api/v1/devices/x/revoke";
        const reply = await host.request({
          method,
          path,
          headers: { ...local(host), "content-type": "application/json" },
          body,
        });
        answers.push([method, body, reply.status, reply.text]);
      }
      assert.deepStrictEqual(answers, cases);
      // Forget reads no body.
      for (const body of ["", "garbage"]) {
        const reply = await host.request({ method: "POST", path: "/api/v1/devices/x/forget", headers: local(host), body });
        assert.deepStrictEqual([reply.status, reply.text], [404, "revoked device not found"]);
      }
      const untyped = await host.request({ method: "PATCH", path: "/api/v1/devices/x", headers: local(host), body: '{"label":"a"}' });
      assert.strictEqual(untyped.status, 415);
    } finally {
      await host.close();
    }
  });

  // Not a Rust test: forget is the owner's at the computer, and only for a revoked device.
  it("forget removes a revoked device and nothing else", async () => {
    const host = await fixture();
    try {
      const phone = await pairPhone(host, 43, "iPhone");
      const notLocal = await send(host, "POST", `/api/v1/devices/${phone.id}/forget`, asPhone(host, phone), null);
      assert.deepStrictEqual([notLocal.status, notLocal.text], [403, "local owner required"]);
      const active = await send(host, "POST", `/api/v1/devices/${phone.id}/forget`, local(host), null);
      assert.deepStrictEqual([active.status, active.text], [404, "revoked device not found"]);

      assert.strictEqual((await call(host, `/api/v1/devices/${phone.id}/revoke`, null, true)).status, 204);
      const forgotten = await send(host, "POST", `/api/v1/devices/${phone.id}/forget`, local(host), null);
      assert.strictEqual(forgotten.status, 204);
      assert.isFalse((await storedDevices(host)).some((device) => device.id === phone.id));
      assert.strictEqual(await host.run(host.pairing.use((state) => state.protocol.forgetDevice(phone.id))), false);
      const again = await send(host, "POST", `/api/v1/devices/${phone.id}/forget`, local(host), null);
      assert.strictEqual(again.status, 404);
    } finally {
      await host.close();
    }
  });

  // Not a Rust test: lib.rs valid_device_label, case by case.
  it("valid_device_label counts characters and refuses control characters", () => {
    assert.isTrue(validDeviceLabel("Work iPhone"));
    assert.isTrue(validDeviceLabel(" x "));
    assert.isTrue(validDeviceLabel("😀".repeat(160)));
    assert.isFalse(validDeviceLabel("😀".repeat(161)));
    assert.isFalse(validDeviceLabel(""));
    assert.isFalse(validDeviceLabel("\u0085"));
    assert.isFalse(validDeviceLabel("a\u007fb"));
  });

  // Not a Rust test: the body hashes of the shared crypto oracle (tests/oracle/crypto/actions.json).
  it("action_body_sha256 matches the oracle's device.rename and device.revoke bodies", () => {
    const vectors = loadVectors("actions.json");
    const signed = entries(vectors["signed"], "signed").filter((entry) =>
      vectorText(record(entry["fields"], "fields")["action"], "action").startsWith("device."),
    );
    assert.strictEqual(signed.length, 2);
    for (const entry of signed) {
      const fields = record(entry["fields"], "fields");
      const body = entry["body"] as ReadonlyArray<string>;
      assert.strictEqual(actionBodySha256(body), vectorText(fields["bodySha256"], "bodySha256"), text(entry["id"]));
    }
  });
});
