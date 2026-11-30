// @effect-diagnostics nodeBuiltinImport:off -- the tests read the guide and the phone's path table from the repository.
/**
 * The pure tests of crates/wonderd/src/rpc/tests.rs and crates/wonderd/src/rpc/server.rs `mod frames`,
 * each under its Rust name. README.md "Rust tests" lists every Rust test and where it went.
 */
import * as NodeFs from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  type Caller,
  codes,
  encode,
  LOCAL_SENDER,
  METHODS,
  NOTIFICATIONS,
  notification,
  readFrame,
  route,
  type RouteCall,
  RpcError,
  sealedHttpPath,
  segment,
  sender,
} from "../src/protocol.ts";
import * as Serde from "../src/serde.ts";
import { Fuzz } from "./fuzz.ts";

const REPO = new URL("../../../../../../", import.meta.url);
const OWNER: Caller = { _tag: "Owner" };

/** The methods `route` answers with a missing route's 404: T3 serves chats in the fork. */
const CHAT_METHODS: ReadonlyArray<string> = [
  "projects.list",
  "threads.list",
  "models.list",
  "threads.create",
  "threads.attach",
  "threads.delegate",
  "threads.read",
  "threads.notifications",
  "threads.setNotifications",
  "threads.moveToWorktree",
  "threads.send",
  "threads.queue",
  "queue.edit",
  "approvals.list",
  "approvals.resolve",
];

// crates/wonderd/src/rpc/tests.rs example. The chat methods' examples are left out: `route` does not read their params.
function example(name: string): Serde.Value {
  switch (name) {
    case "initialize":
      return { protocolVersion: 1, clientInfo: { name: "test" } };
    case "host.rename":
      return { name: "Studio" };
    case "media.orphans":
    case "media.prune":
      return { olderThanDays: 14 };
    case "devices.revoke":
      return { deviceId: "d 1" };
    case "devices.forget":
    case "pairing.reject":
      return { deviceId: "d1" };
    case "devices.rename":
      return { deviceId: "d1", label: "Work iPhone" };
    case "pairing.confirm":
      return { deviceId: "d1", code: "B36D1B62BB5F" };
    case "pairing.cancel":
      return { offerId: "o1" };
    case "relay.set":
      return { allowed: true };
    case "relay.enable":
      return { grant: "g".repeat(43), label: "k7xq2abcdefghijklmnopqrstu" };
    case "providers.list":
      return { refresh: true };
    case "providers.reconnect":
      return { provider: "codex" };
    case "update.prepare":
    case "update.cancel":
      return { requestId: "00000000-0000-4000-8000-000000000002", consentedRunning: 1 };
    case "voice.setKey":
      return { apiKey: "sk-0123456789abcdefghij" };
    default:
      return {};
  }
}

const expectCall = (result: Result.Result<RouteCall, RpcError>, what: string): RouteCall => {
  if (Result.isFailure(result)) {
    return assert.fail(`${what}: expected a route call, got ${result.failure.code} ${result.failure.message}`);
  }
  return result.success;
};

const expectRefusal = (result: Result.Result<RouteCall, RpcError>, what: string): RpcError => {
  if (Result.isSuccess(result)) {
    return assert.fail(`${what}: expected a refusal, got ${result.success.method} ${result.success.uri}`);
  }
  return result.failure;
};

// crates/wonderd/src/rpc/tests.rs percent_decode
function percentDecode(text: string): Uint8Array {
  const out: number[] = [];
  for (let at = 0; at < text.length; ) {
    if (text[at] === "%") {
      out.push(Number.parseInt(text.slice(at + 1, at + 3), 16));
      at += 3;
    } else {
      out.push(text.charCodeAt(at));
      at += 1;
    }
  }
  return new Uint8Array(out);
}

describe("crates/wonderd/src/rpc/tests.rs", () => {
  it("every_method_routes_to_its_declared_route_with_params_the_schema_accepts", () => {
    // Not translated: validating each example against the published schema (the generator is not ported).
    for (const method of METHODS) {
      if (method.route === undefined) continue;
      const result = route(method.name, example(method.name), OWNER);
      if (CHAT_METHODS.includes(method.name)) {
        // Differs from Rust on purpose: a chat method is the 404 a missing route gives.
        const refusal = expectRefusal(result, method.name);
        assert.strictEqual(refusal.code, codes.forHttpStatus(404), method.name);
        assert.strictEqual(refusal.httpStatus, 404, method.name);
        continue;
      }
      const call = expectCall(result, method.name);
      const [verb, template] = method.route.split(" ") as [string, string];
      assert.strictEqual(call.method, verb, method.name);
      // Each `{param}` is exactly one percent-encoded segment.
      const path = call.uri.split("?")[0]!;
      const want = template.split("/");
      const got = path.split("/");
      assert.strictEqual(got.length, want.length, `${method.name}: ${path}`);
      for (const [index, part] of want.entries()) {
        if (!part.startsWith("{")) assert.strictEqual(got[index], part, `${method.name}: ${path}`);
      }
    }
    // An unknown param is refused, not ignored. Rust shows it with `threads.send` (a chat method
    // here); `devices.revoke` is the routed method the oracle shows it with.
    const error = expectRefusal(
      route("devices.revoke", { deviceId: "d1", actionNonce: "n" }, OWNER),
      "devices.revoke",
    );
    assert.strictEqual(error.code, codes.INVALID_PARAMS);
    assert.strictEqual(
      error.message,
      "Invalid params: actionNonce: Unknown field",
    );
  });

  it("the_guide_has_a_row_for_every_method", () => {
    const guide = NodeFs.readFileSync(new URL("docs/protocol/RPC.md", REPO), "utf8");
    const words = {
      any: "any",
      owner: "owner",
      pairedSigned: "signed",
      ownerOrSigned: "owner or signed",
      sealedDevice: "sealed device",
    } as const;
    for (const method of METHODS) {
      const authority = words[method.authority];
      assert.isTrue(
        guide.includes(`| \`${method.name}\` | ${authority} |`),
        `docs/protocol/RPC.md has no method-table row for \`${method.name}\` with authority ${authority}`,
      );
    }
    for (const name of NOTIFICATIONS) {
      assert.isTrue(
        guide.includes(`\`${name}\``),
        `docs/protocol/RPC.md does not describe the \`${name}\` notification`,
      );
    }
  });

  it("ids_stay_one_path_segment_and_queries_are_encoded", () => {
    assert.strictEqual(segment("6f1c-AB_9.~"), "6f1c-AB_9.~");
    assert.strictEqual(segment("../x y"), "..%2Fx%20y");
    const call = expectCall(route("devices.revoke", example("devices.revoke"), OWNER), "devices.revoke");
    assert.strictEqual(call.uri, "/api/v1/devices/d%201/revoke");
    // The local owner sends no signed fields; the route accepts `null`.
    assert.strictEqual(call.body, "null");
    // Rust's encoded query is `threads.list`'s (a chat method here); `providers.list` has the other
    // routed query that goes through `query`.
    const listed = expectCall(route("providers.list", example("providers.list"), OWNER), "providers.list");
    assert.strictEqual(listed.uri, "/api/v1/providers?refresh=true");
    assert.strictEqual(
      expectCall(route("providers.list", {}, OWNER), "providers.list").uri,
      "/api/v1/providers",
    );
  });

  it("the_sender_comes_from_the_session_never_from_params", () => {
    assert.strictEqual(sender(OWNER), LOCAL_SENDER);
    assert.strictEqual(sender({ _tag: "Device", deviceId: "phone" }), "phone");
    // Not translated: the `deviceId` and `clientMessageId` of the bodies `threads.send` and
    // `threads.create` post. Both are chat methods, which have no Cupola route in the fork.
    for (const method of ["threads.send", "threads.create"]) {
      for (const caller of [OWNER, { _tag: "Device", deviceId: "phone" }] as const) {
        const refusal = expectRefusal(route(method, { deviceId: "other" }, caller), method);
        assert.strictEqual(refusal.httpStatus, 404, method);
      }
    }
  });

  it("route_refusals_keep_their_status_and_the_daemons_words", () => {
    const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
    assert.strictEqual(codes.forHttpStatus(401), -32001);
    assert.strictEqual(codes.forHttpStatus(404), -32004);
    assert.strictEqual(codes.forHttpStatus(409), -32009);
    assert.strictEqual(codes.forHttpStatus(503), -32103);
    let error = RpcError.fromHttp(409, bytes(`{"detail":"Pairing is paused."}`));
    assert.strictEqual(error.message, "Pairing is paused.");
    assert.strictEqual(error.httpStatus, 409);
    error = RpcError.fromHttp(503, bytes("This computer's connection address isn't ready yet."));
    assert.strictEqual(error.message, "This computer's connection address isn't ready yet.");
    error = RpcError.fromHttp(409, bytes(`{"error":"idempotency_conflict"}`));
    assert.deepStrictEqual(error.data?.body, { error: "idempotency_conflict" });
  });

  it("sealed_http_paths_match_the_phones_table", () => {
    const table = JSON.parse(
      NodeFs.readFileSync(new URL("tests/contracts/native/sealed-http-paths.json", REPO), "utf8"),
    ) as { readonly served: ReadonlyArray<string>; readonly refused: ReadonlyArray<string> };
    for (const [key, served] of [
      ["served", true],
      ["refused", false],
    ] as const) {
      const paths = table[key];
      assert.isAbove(paths.length, 0, key);
      for (const path of paths) assert.strictEqual(sealedHttpPath(path), served, path);
    }
  });

  it("arbitrary_frames_and_ids_cannot_panic_the_reader_or_escape_their_segment", () => {
    const fuzz = new Fuzz(0xf4a3en);
    const names = METHODS.map((method) => method.name);
    for (let round = 0; round < 3000; round += 1) {
      const text = fuzz.text(48);
      const pick = fuzz.below(3);
      const frame =
        pick === 0
          ? text
          : pick === 1
            ? Serde.toStringSorted({ jsonrpc: "2.0", id: fuzz.next() % 1000n, method: text })
            : Serde.toStringSorted({
                jsonrpc: "2.0",
                id: text,
                method: names[fuzz.below(names.length)]!,
                params: { threadId: text, deviceId: text, id: text },
              });
      assert.include(["Call", "Notification", "Invalid"], readFrame(frame)._tag);
      const encoded = segment(text);
      assert.match(encoded, /^[A-Za-z0-9\-_.~%]*$/, encoded);
      assert.deepStrictEqual(percentDecode(encoded), new TextEncoder().encode(text), encoded);
    }
  });
});

describe("crates/wonderd/src/rpc/server.rs mod frames", () => {
  // crates/wonderd/src/rpc/server.rs frames::event
  const event = (sequence: number): Serde.Value => ({
    sequence,
    hostEpoch: "epoch",
    event: { type: "assistantDelta", text: 'caf\u{e9} "quoted"\n', zeta: [1, { b: 2, a: 1 }] },
  });
  /** What serde_json writes for `event(sequence)`: a `Value`, so its keys are sorted. */
  const eventText = (sequence: number): string =>
    `{"event":{"text":"caf\u{e9} \\"quoted\\"\\n","type":"assistantDelta","zeta":[1,{"a":1,"b":2}]},"hostEpoch":"epoch","sequence":${sequence}}`;

  it("a_subscription_frame_equals_the_typed_notification", () => {
    // Rust compares `subscription_frame` (the events module's, not ported here) with `notification`
    // of the typed params. This holds `notification` to the text both produce in Rust.
    for (const subscription of ["sub-1", "sub-2", "sub-3"]) {
      assert.strictEqual(
        notification("event", { subscriptionId: subscription, event: event(7) }),
        `{"jsonrpc":"2.0","method":"event","params":{"event":${eventText(7)},"subscriptionId":"${subscription}"}}`,
      );
      assert.strictEqual(
        notification("events.batch", { subscriptionId: subscription, events: [event(7), event(8)] }),
        `{"jsonrpc":"2.0","method":"events.batch","params":{"events":[${eventText(7)},${eventText(8)}],"subscriptionId":"${subscription}"}}`,
      );
    }
  });
});

describe("frames as the Rust code writes them (no Rust test; text recorded from serde_json 1.0.151)", () => {
  it("encode writes the envelope in Response's order and a result's keys sorted", () => {
    assert.strictEqual(
      encode(undefined, Result.fail(new RpcError(codes.PARSE_ERROR, "Not JSON: x"))),
      `{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Not JSON: x"}}`,
    );
    assert.strictEqual(
      encode(
        7,
        Result.succeed({
          b: 1,
          a: [
            new Serde.Float(1.5),
            new Serde.Float(1e16),
            new Serde.Float(1e-7),
            new Serde.Float(-0),
            new Serde.Float(100),
            9007199254740993n,
            -(1n << 63n),
          ],
          "\u{e9}": "\u{1}\u{7f}\u{2028}/",
        }),
      ),
      `{"jsonrpc":"2.0","id":7,"result":{"a":[1.5,1e+16,1e-7,-0.0,100.0,9007199254740993,-9223372036854775808],"b":1,"\u{e9}":"\\u0001\u{7f}\u{2028}/"}}`,
    );
    assert.strictEqual(
      encode(
        'x"y',
        Result.fail(
          RpcError.fromHttp(409, new TextEncoder().encode(`{"error":"idempotency_conflict","a":1}`)),
        ),
      ),
      `{"jsonrpc":"2.0","id":"x\\"y","error":{"code":-32009,"message":"This changed on the computer. Refresh and try again.","data":{"httpStatus":409,"body":{"a":1,"error":"idempotency_conflict"}}}}`,
    );
    assert.strictEqual(
      encode(
        -(1n << 63n),
        Result.fail(new RpcError(codes.UNSUPPORTED_VERSION, "v", { supported: [1] })),
      ),
      `{"jsonrpc":"2.0","id":-9223372036854775808,"error":{"code":-32093,"message":"v","data":{"supported":[1]}}}`,
    );
  });

  it("read_frame answers a call, a notification or one error", () => {
    const call = readFrame(`{"jsonrpc":"2.0","id":18446744073709551615,"method":"m"}`);
    // An ID above `i64::MAX` is not a `RequestId`: the frame is refused under a `null` ID.
    assert.deepStrictEqual([call._tag, call._tag === "Invalid" ? call.id : "?"], ["Invalid", undefined]);
    const exact = readFrame(`{"jsonrpc":"2.0","id":9223372036854775807,"method":"m","params":null}`);
    assert.deepStrictEqual(
      exact._tag === "Call" ? [exact.id, exact.request.method, exact.request.params] : exact,
      [9223372036854775807n, "m", undefined],
    );
    assert.strictEqual(readFrame(`{"jsonrpc":"2.0","id":null,"method":"m"}`)._tag, "Notification");
    const old = readFrame(`{"jsonrpc":"1.0","id":2,"method":"host.status"}`);
    assert.deepStrictEqual(
      old._tag === "Invalid" ? [old.id, old.error.code, old.error.message] : old,
      [2, codes.INVALID_REQUEST, "Not a JSON-RPC 2.0 request."],
    );
    const batch = readFrame(`[{"jsonrpc":"2.0","id":1,"method":"host.status"}]`);
    assert.deepStrictEqual(
      batch._tag === "Invalid" ? [batch.id, batch.error.code] : batch,
      [undefined, codes.INVALID_REQUEST],
    );
    const large = readFrame(" ".repeat(256 * 1024 + 1));
    assert.deepStrictEqual(
      large._tag === "Invalid" ? [large.error.code, large.error.message] : large,
      [codes.INVALID_REQUEST, "This request is larger than the host reads."],
    );
  });

  it("a route refusal's plain-text words are trimmed as Rust trims them", () => {
    const body = new TextEncoder().encode(" \u{a0}\u{2028}spaced\u{feff} \u{2029}\u{3000}\n");
    assert.strictEqual(RpcError.fromHttp(422, body).message, "spaced\u{feff}");
    assert.strictEqual(RpcError.fromHttp(404, new Uint8Array()).message, "Not found.");
  });

  it("the routed bodies are what the routes read", () => {
    const body = (name: string, params: Serde.Value): string | undefined =>
      expectCall(route(name, params, OWNER), name).body;
    assert.strictEqual(
      body("update.prepare", example("update.prepare")),
      `{"consentedRunning":1,"requestId":"00000000-0000-4000-8000-000000000002"}`,
    );
    assert.strictEqual(body("update.cancel", { requestId: "r" }), `{"requestId":"r"}`);
    assert.strictEqual(body("media.prune", {}), `{"olderThanDays":null}`);
    assert.strictEqual(body("pairing.offer", {}), undefined);
    assert.strictEqual(body("pairing.offer", { route: "home" }), `{"route":"home"}`);
    assert.strictEqual(
      body("relay.enable", {
        grant: "g",
        label: "l",
        signed: { signature: "s", issuedAtMs: 18446744073709551615n, actionNonce: "n" },
      }),
      `{"actionNonce":"n","grant":"g","issuedAtMs":18446744073709551615,"label":"l","signature":"s"}`,
    );
    for (const provider of ["codex", "claude", "opencode", "cursor"]) {
      assert.strictEqual(
        expectCall(route("providers.reconnect", { provider }, OWNER), provider).uri,
        `/api/v1/host/providers/${provider}/reconnect`,
      );
    }
  });
});
