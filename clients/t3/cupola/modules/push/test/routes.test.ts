/**
 * Not Rust tests: the push routes on a test host, as a paired phone calls them. The oracle
 * (tests/oracle/push) records only refusals of `registration`, because success needs Cupola's
 * push service over https; here the service is a stand-in behind the transport seam, so the whole
 * path runs: register, a route for a queued push, replay, revoke.
 */
import { signedActionFields } from "@cupola/module-relay/signedAction";
import * as RpcCore from "@cupola/module-rpc-core";
import { Decode, Serde } from "@cupola/module-rpc-core";
import { makeTestHost, type TestHost } from "@cupola/module-rpc-core/testing";
import { Push } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { layer as devicesLayer } from "../../devices/src/index.ts";
import { layer as pairingLayer } from "../../pairing/src/index.ts";
import { type PairedPhone, pairPhone } from "../../pairing/test/routeHelpers.ts";
import * as Config from "../src/config.ts";
import { layerRoutesWith } from "../src/index.ts";
import { buildRequest, type PushRequest, PushTransport } from "../src/transport.ts";
import { signAction } from "./helpers.ts";

const ENDPOINT = "https://push.example.test";
const REGISTRATION = "9f24d8ab-fde5-4a9e-9bcc-f7b398cd0d28";
const SECRET = "a".repeat(43);
const PREVIEW_KEY = Buffer.alloc(32, 7).toString("base64url");

interface Service {
  readonly sent: PushRequest[];
  account: boolean;
}

const fixture = async (env: Config.Env = { WONDER_PUSH_ENDPOINT: ENDPOINT }) => {
  const service: Service = { sent: [], account: true };
  const transport = Layer.succeed(
    PushTransport,
    PushTransport.of({
      execute: Effect.fn("PushTransport.execute")((request: PushRequest) =>
        Effect.sync(() => {
          service.sent.push(request);
          const id = /registrations\/([^/]+)\/status$/.exec(request.url)?.[1] ?? "";
          return Option.some({
            status: 200,
            body: Option.some(Serde.toStringSorted({ id, account: service.account })),
          });
        }),
      ),
    }),
  );
  const host = await makeTestHost({
    modules: [RpcCore.layer, pairingLayer, devicesLayer, layerRoutesWith({ env: () => env }).pipe(Layer.provide(transport))],
  });
  return { host, service };
};

const call = (host: TestHost, phone: PairedPhone, method: string, path: string, body?: unknown) =>
  host.request({
    method,
    path,
    headers: {
      origin: host.config.publicOrigin,
      cookie: phone.cookie,
      "x-wonder-csrf": phone.csrf,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const signer = (phone: PairedPhone) => ({ scalar: phone.key.scalar, deviceId: phone.id, sessionBinding: phone.csrf });

describe("push routes (not Rust tests)", () => {
  it("a phone registers, opens a notification's route, and revokes", async () => {
    const { host, service } = await fixture();
    try {
      const phone = await pairPhone(host, 31, "Phone");
      const sign = (action: string, path: string, body: ReadonlyArray<string>) =>
        signAction(signer(phone), host.state.hostInstallationId, action, path, body);
      const config = await call(host, phone, "GET", "/api/v1/push/config");
      assert.strictEqual(
        config.text,
        '{"endpoint":"https://push.example.test","environment":"production","previewVersion":1,"topic":"com.swaymun.wonder"}',
      );
      const registration = {
        id: REGISTRATION,
        senderSecret: SECRET,
        previewKey: PREVIEW_KEY,
        ...sign("push.register", "/api/v1/push/registration", [REGISTRATION, SECRET, PREVIEW_KEY]),
      };
      // A service that does not vouch for an account is refused, and nothing is stored.
      service.account = false;
      const unproven = await call(host, phone, "POST", "/api/v1/push/registration", {
        ...registration,
        ...sign("push.register", "/api/v1/push/registration", [REGISTRATION, SECRET, PREVIEW_KEY]),
      });
      assert.deepStrictEqual(
        [unproven.status, unproven.text],
        [503, "Push registration could not be verified with a Cupola account."],
      );
      service.account = true;
      const registered = await call(host, phone, "POST", "/api/v1/push/registration", registration);
      assert.deepStrictEqual([registered.status, registered.text], [200, '{"registered":true}']);
      const asked = service.sent.at(-1)!;
      assert.strictEqual(asked.url, `${ENDPOINT}/v1/registrations/${REGISTRATION}/status`);
      assert.deepStrictEqual(asked.headers, { authorization: `Bearer ${SECRET}`, "content-type": "application/json" });
      assert.strictEqual(asked.body, "{}");
      const stored = await host.run(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.unsafe<Record<string, unknown>>(
            "SELECT device_id,endpoint,sender_secret,preview_key,revoked FROM cupola_push_registrations",
          ),
        ),
      );
      assert.deepStrictEqual(stored, [
        { device_id: phone.id, endpoint: ENDPOINT, sender_secret: SECRET, preview_key: PREVIEW_KEY, revoked: 0 },
      ]);
      // The same signed request again is a replay.
      const replayed = await call(host, phone, "POST", "/api/v1/push/registration", registration);
      assert.deepStrictEqual([replayed.status, replayed.text], [401, "signed action was already used"]);

      // A queued notification's route opens its chat, for this phone only.
      const route = await host.run(
        Effect.gen(function* () {
          const store = yield* Push.PushStore;
          yield* store.enqueueExternalPush("t3:thread-1:run-1:completed", "thread-1", "completed", Option.none());
          yield* store.distributePush;
          const sql = yield* SqlClient.SqlClient;
          return (yield* sql.unsafe<{ readonly id: string }>("SELECT id FROM cupola_push_routes"))[0]!.id;
        }),
      );
      const opened = await call(host, phone, "GET", `/api/v1/push/routes/${route}`);
      assert.deepStrictEqual([opened.status, opened.text], [200, '{"conversationId":"thread-1"}']);
      const other = await pairPhone(host, 37, "Tablet", "iPad14,1");
      assert.strictEqual((await call(host, other, "GET", `/api/v1/push/routes/${route}`)).status, 404);
      assert.strictEqual((await call(host, phone, "GET", "/api/v1/push/routes/not-a-uuid")).status, 400);

      const revoked = await call(host, phone, "POST", "/api/v1/push/revoke", sign("push.revoke", "/api/v1/push/revoke", []));
      assert.deepStrictEqual([revoked.status, revoked.text], [200, '{"revoked":true}']);
      assert.isFalse(await host.run(Effect.flatMap(Push.PushStore, (store) => store.pushEnabled)));
    } finally {
      await host.close();
    }
  });

  it("registration checks the request before the signature, and the endpoint before both", async () => {
    const { host, service } = await fixture();
    try {
      const phone = await pairPhone(host, 41, "Phone");
      const register = (id: string, senderSecret: string, previewKey?: string) =>
        call(host, phone, "POST", "/api/v1/push/registration", {
          id,
          senderSecret,
          ...(previewKey === undefined ? {} : { previewKey }),
          ...signAction(
            signer(phone),
            host.state.hostInstallationId,
            "push.register",
            "/api/v1/push/registration",
            previewKey === undefined ? [id, senderSecret] : [id, senderSecret, previewKey],
          ),
        });
      assert.strictEqual((await register("not-a-uuid", SECRET)).status, 400);
      assert.strictEqual((await register(REGISTRATION, "short")).status, 400);
      assert.strictEqual((await register(REGISTRATION, `${"a".repeat(42)}!`)).status, 400);
      assert.strictEqual((await register(REGISTRATION, SECRET, "AAAA")).status, 400);
      assert.strictEqual((await register(REGISTRATION, SECRET, `${PREVIEW_KEY}=`)).status, 400);
      assert.strictEqual((await register(REGISTRATION, SECRET)).status, 200);
      assert.strictEqual(service.sent.length, 1);
      const owner = await host.owner("POST", "/api/v1/push/registration", { id: REGISTRATION, senderSecret: SECRET });
      assert.strictEqual(owner.status, 500);
    } finally {
      await host.close();
    }
    const unset = await fixture({ WONDER_PUSH_ENDPOINT: "http://push.example.test" });
    try {
      const phone = await pairPhone(unset.host, 43, "Phone");
      const refused = await call(unset.host, phone, "POST", "/api/v1/push/registration", {
        id: REGISTRATION,
        senderSecret: SECRET,
      });
      assert.strictEqual(refused.status, 503);
      assert.strictEqual((await call(unset.host, phone, "GET", "/api/v1/push/config")).json !== undefined, true);
      assert.include((await call(unset.host, phone, "GET", "/api/v1/push/config")).text, '"endpoint":null');
    } finally {
      await unset.host.close();
    }
  });

  it("endpoint: an https origin and nothing more", () => {
    const of = (value: string | undefined) =>
      Option.getOrNull(Config.endpoint(value === undefined ? {} : { WONDER_PUSH_ENDPOINT: value }));
    assert.strictEqual(of(undefined), Config.OFFICIAL_ENDPOINT);
    assert.strictEqual(of("https://push.example.test"), "https://push.example.test");
    assert.strictEqual(of("https://push.example.test/"), "https://push.example.test");
    assert.strictEqual(of("https://push.example.test:8443/"), "https://push.example.test:8443");
    for (const refused of [
      "http://push.example.test",
      "https://user@push.example.test",
      "https://user:secret@push.example.test",
      "https://push.example.test/v1",
      "https://push.example.test//",
      "https://push.example.test/?x=1",
      "https://push.example.test/?",
      "https://push.example.test/#top",
      "push.example.test",
      "",
    ]) {
      assert.strictEqual(of(refused), null, refused);
    }
  });

  it("ids and keys are read as the Rust host reads them", () => {
    for (const id of [
      REGISTRATION,
      REGISTRATION.toUpperCase(),
      REGISTRATION.replaceAll("-", ""),
      `{${REGISTRATION}}`,
      `urn:uuid:${REGISTRATION}`,
    ]) {
      assert.isTrue(Config.isUuid(id), id);
    }
    for (const id of ["", "not-a-uuid", `${REGISTRATION}0`, REGISTRATION.replace("9", "g"), ` ${REGISTRATION}`]) {
      assert.isFalse(Config.isUuid(id), id);
    }
    assert.strictEqual(Option.getOrThrow(Config.decodeBase64Url(PREVIEW_KEY)).length, 32);
    // Padding, the standard alphabet, a dangling character and stray trailing bits are refused.
    for (const key of [`${PREVIEW_KEY}=`, "ab+/", "a", "AB"]) {
      assert.isTrue(Option.isNone(Config.decodeBase64Url(key)), key);
    }
    assert.isTrue(Option.isSome(Config.decodeBase64Url("AA")));
    assert.isTrue(Option.isNone(buildRequest("https://push.example.test/x", "secret\nline", {})));
    assert.isTrue(Option.isNone(buildRequest("not an address", "secret", {})));
  });

  it("a request with a signed action's fields beside its own is read apart, and refuses other keys", () => {
    const Request = Decode.flattened({ id: Schema.String, note: Decode.option(Schema.String) }, signedActionFields);
    const read = (text: string) => Decode.fromSlice(Request, Buffer.from(text, "utf8"));
    const words = (text: string) => {
      const result = read(text);
      return Result.isFailure(result) ? `${result.failure.category}: ${result.failure.message}` : "ok";
    };
    const none = { actionNonce: undefined, issuedAtMs: undefined, signature: undefined };
    assert.deepStrictEqual(
      Result.getOrThrow(read('{"signature":"s","id":"a","issuedAtMs":5,"actionNonce":"n"}')),
      { id: "a", note: undefined, flat: { actionNonce: "n", issuedAtMs: 5n, signature: "s" } },
    );
    assert.deepStrictEqual(Result.getOrThrow(read('{"id":"a","note":null}')), { id: "a", note: undefined, flat: none });
    assert.deepStrictEqual(Result.getOrThrow(read('{"id":"a","issuedAtMs":null,"signature":null}')), {
      id: "a",
      note: undefined,
      flat: none,
    });
    const U64 = "Expected a whole number from 0 to 18446744073709551615";
    for (const [text, expected] of [
      // tests/oracle/push/registration.jsonl, record 27, has this shape.
      ['{"id":"a","extra":1}', "data: extra: Unknown field"],
      ['{"extra":1}', "data: extra: Unknown field"],
      ['{"note":"n"}', "data: id: Missing field"],
      ['{"id":"a","id":"b"}', "data: id: Field given twice"],
      ['{"id":"a","signature":"s","signature":"t"}', "data: signature: Field given twice"],
      ['{"id":1}', "data: id: Expected string"],
      ['{"id":"a","issuedAtMs":"soon"}', `data: issuedAtMs: ${U64}`],
      ["[]", "data: Expected object"],
      ['{"id":"a"', "eof: EOF while parsing an object at line 1 column 9"],
      ['{"id":"a","issuedAtMs":-1}', `data: issuedAtMs: ${U64}`],
      ['{"id":"a","issuedAtMs":1.5}', `data: issuedAtMs: ${U64}`],
      ['{"id":"a","extra":{"deep":[1,}}', "syntax: expected value at line 1 column 30"],
      ["null", "data: Expected object"],
      ['"text"', "data: Expected object"],
    ] as const) {
      assert.strictEqual(words(text), expected, text);
    }
  });
});
