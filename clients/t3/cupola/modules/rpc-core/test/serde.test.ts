// @effect-diagnostics nodeBuiltinImport:off -- the tests read the recorded serde_json cases beside this file.
/**
 * Reading JSON: the reader's own words for text that is not JSON (serde.ts), and which params are
 * read and which refused (decode.ts, Effect Schema).
 *
 * `serde-json.cases.jsonl` is the output of real serde_json 1.0.151 (the retired Rust host's) for
 * each input: `str` is the error of `serde_json::from_str::<T>`, `value` the error of
 * `serde_json::from_value::<T>`, `null` where it reads. A `Value` is still read with the same
 * error text, line and column. A typed value is read or refused as serde did, in the schema's
 * words; the inputs where the two differ are listed below with the reason.
 */
import * as NodeFs from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as Protocol from "../src/protocol.ts";
import * as Decode from "../src/decode.ts";
import * as Serde from "../src/serde.ts";

const OWNER: Protocol.Caller = { _tag: "Owner" };

const invalid = (frame: string): Protocol.RpcError => {
  const read = Protocol.readFrame(frame);
  return read._tag === "Invalid" ? read.error : assert.fail(`${frame}: read as ${read._tag}`);
};

const refusal = <T>(result: Result.Result<T, Protocol.RpcError>): Protocol.RpcError =>
  Result.isFailure(result) ? result.failure : assert.fail("expected Invalid params");

const json = (text: string): Serde.Value => {
  const parsed = Serde.parse(text);
  return Result.isSuccess(parsed) ? parsed.success : assert.fail(`${text}: ${parsed.failure.message}`);
};

describe("the texts the oracle shows", () => {
  it("a frame that is not JSON", () => {
    const error = invalid("not json");
    assert.strictEqual(error.code, Protocol.codes.PARSE_ERROR);
    assert.strictEqual(error.message, "Not JSON: expected ident at line 1 column 2");
    assert.strictEqual(invalid("{not json").message, "Not JSON: key must be a string at line 1 column 2");
  });

  it("an unknown field is named", () => {
    const error = refusal(
      Protocol.parse(
        Protocol.InitializeParams,
        json(`{"protocolVersion":1,"clientInfo":{"name":"t"},"unknownField":1}`),
      ),
    );
    assert.strictEqual(error.code, Protocol.codes.INVALID_PARAMS);
    assert.strictEqual(error.message, "Invalid params: unknownField: Unknown field");
    assert.strictEqual(
      refusal(Protocol.route("devices.revoke", json(`{"deviceId":"d","actionNonce":"n"}`), OWNER)).message,
      "Invalid params: actionNonce: Unknown field",
    );
  });

  it("an unknown field of a method with no params", () => {
    assert.strictEqual(
      refusal(Protocol.route("host.status", json(`{"unknown":1}`), OWNER)).message,
      "Invalid params: unknown: Unknown field",
    );
    // `null` and absent params are `{}`.
    assert.isTrue(Result.isSuccess(Protocol.route("host.status", null, OWNER)));
    assert.isTrue(Result.isSuccess(Protocol.route("host.status", undefined, OWNER)));
  });

  it("a missing field", () => {
    assert.strictEqual(
      refusal(Protocol.route("voice.setKey", json("{}"), OWNER)).message,
      "Invalid params: apiKey: Missing field",
    );
    assert.strictEqual(
      refusal(Protocol.parse(Protocol.HttpRequestParams, json(`{"method":"GET"}`))).message,
      "Invalid params: path: Missing field",
    );
    assert.strictEqual(
      refusal(Protocol.parse(Protocol.InitializeParams, json("{}"))).message,
      "Invalid params: protocolVersion: Missing field",
    );
  });

  it("a value of the wrong type, with the path to it and none of the values sent", () => {
    const message = (name: string, params: string): string =>
      refusal(Protocol.route(name, json(params), OWNER)).message;
    assert.strictEqual(message("devices.forget", `{"deviceId":5}`), "Invalid params: deviceId: Expected string");
    assert.strictEqual(message("devices.forget", `"d1"`), "Invalid params: Expected object");
    assert.strictEqual(message("relay.set", `{"allowed":"true"}`), "Invalid params: allowed: Expected boolean");
    assert.strictEqual(message("host.rename", `{"name":1.25}`), "Invalid params: name: Expected string | null");
    assert.strictEqual(
      message("media.orphans", `{"olderThanDays":4294967296}`),
      "Invalid params: olderThanDays: Expected a whole number from 0 to 4294967295",
    );
    assert.strictEqual(
      message("media.orphans", `{"olderThanDays":1e16}`),
      "Invalid params: olderThanDays: Expected a whole number from 0 to 4294967295",
    );
    assert.strictEqual(
      message("providers.reconnect", `{"provider":"gemini"}`),
      'Invalid params: provider: Expected "codex" | "claude" | "opencode" | "cursor"',
    );
    assert.strictEqual(message("host.status", "[1]"), "Invalid params: Expected object");
    assert.strictEqual(
      refusal(
        Protocol.parse(Protocol.InitializeParams, json(`{"protocolVersion":1,"clientInfo":{"name":"t","extra":1}}`)),
      ).message,
      "Invalid params: clientInfo.extra: Unknown field",
    );
  });
});

describe("u64 on the wire", () => {
  it("is exact up to u64::MAX and refused above it", () => {
    const signed = (issuedAtMs: string): Result.Result<Protocol.RouteCall, Protocol.RpcError> =>
      Protocol.route(
        "devices.revoke",
        json(`{"deviceId":"d","signed":{"actionNonce":"n","issuedAtMs":${issuedAtMs},"signature":"s"}}`),
        OWNER,
      );
    const exact = signed("18446744073709551615");
    assert.strictEqual(
      Result.isSuccess(exact) ? exact.success.body : exact.failure.message,
      `{"actionNonce":"n","issuedAtMs":18446744073709551615,"signature":"s"}`,
    );
    const above = signed("9007199254740993");
    assert.strictEqual(
      Result.isSuccess(above) ? above.success.body : above.failure.message,
      `{"actionNonce":"n","issuedAtMs":9007199254740993,"signature":"s"}`,
    );
    const refused = "Invalid params: signed.issuedAtMs: Expected a whole number from 0 to 18446744073709551615";
    assert.strictEqual(refusal(signed("18446744073709551616")).message, refused);
    assert.strictEqual(refusal(signed("-1")).message, refused);
  });
});

interface Case {
  readonly type: string;
  readonly input: string;
  readonly parses: boolean;
  readonly str: string | null;
  readonly value: string | null;
}

/** The params types of crates/wonderd/src/rpc/mod.rs that have recorded cases; `Value` is the reader itself. */
const TYPES: Record<string, Decode.De<unknown>> = {
  Empty: Decode.strict({}),
  InitializeParams: Protocol.InitializeParams,
  HostRenameParams: Protocol.HostRenameParams,
  DeviceParams: Protocol.DeviceParams,
  DeviceRenameParams: Protocol.DeviceRenameParams,
  DevicesRevokeParams: Protocol.DevicesRevokeParams,
  RelaySetParams: Protocol.RelaySetParams,
  RelayEnableParams: Protocol.RelayEnableParams,
  HttpRequestParams: Protocol.HttpRequestParams,
  PairingOfferParams: Protocol.PairingOfferParams,
  PairingCancelParams: Protocol.PairingCancelParams,
  PairingConfirmParams: Protocol.PairingConfirmParams,
  ProvidersListParams: Protocol.ProvidersListParams,
  ProviderParams: Protocol.ProviderParams,
  UpdateParams: Protocol.UpdateParams,
  VoiceSetKeyParams: Protocol.VoiceSetKeyParams,
  VoiceDictionaryParams: Protocol.VoiceDictionaryParams,
  OrphanParams: Protocol.OrphanParams,
};

/**
 * Where a schema and serde's derived `Deserialize` disagree on whether an input is read
 * (lead decision 2026-11-22: the Rust host's serde behavior is no longer owed). No client sends these.
 */
const DIFFERENT: ReadonlyArray<{ readonly why: string; readonly now: "read" | "refused"; readonly inputs: ReadonlyArray<string> }> = [
  {
    why: "serde reads a struct from an array of its fields in order; a schema reads an object only",
    now: "refused",
    inputs: [
      "Empty []",
      'InitializeParams {"protocolVersion":1,"clientInfo":["t"]}',
      'InitializeParams {"protocolVersion":1,"clientInfo":["t","1"]}',
      'InitializeParams {"protocolVersion":1,"clientInfo":{"name":"t"},"capabilities":[]}',
      'InitializeParams [1,{"name":"t"}]',
      'InitializeParams [1,{"name":"t"},{},null]',
      'HostRenameParams ["a"]',
      "HostRenameParams [null]",
      'DevicesRevokeParams {"deviceId":"d","signed":["n",1,"s"]}',
    ],
  },
  {
    why: 'serde reads a unit variant from `{"variant":null}`; a schema reads the string only',
    now: "refused",
    inputs: ['PairingOfferParams {"route":{"home":null}}'],
  },
  {
    why: "serde refuses a whole number written as a float (`1.0`, `1e2`, `-0`); JSON has one number type",
    now: "read",
    inputs: [
      'InitializeParams {"protocolVersion":1.0,"clientInfo":{"name":"t"}}',
      'InitializeParams {"protocolVersion":1e2,"clientInfo":{"name":"t"}}',
      'InitializeParams {"protocolVersion":-0,"clientInfo":{"name":"t"}}',
    ],
  },
];

const different = (entry: Case): "read" | "refused" | undefined =>
  DIFFERENT.find((group) => group.inputs.includes(`${entry.type} ${entry.input}`))?.now;

describe("serde_json 1.0.151, case by case", () => {
  const cases = NodeFs.readFileSync(new URL("./serde-json.cases.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Case);
  const named = new Set(cases.map((entry) => `${entry.type} ${entry.input}`));

  it("has the recorded cases for every params type, and every listed difference is a recorded case", () => {
    assert.isAbove(cases.length, 400);
    assert.deepStrictEqual(
      [...new Set(cases.map((entry) => entry.type))].toSorted(),
      [...Object.keys(TYPES), "Value"].toSorted(),
    );
    for (const input of DIFFERENT.flatMap((group) => group.inputs)) {
      assert.isTrue(named.has(input), input);
    }
  });

  it("text is read to a `Value` with serde_json's error text, line and column", () => {
    for (const entry of cases) {
      const parsed = Serde.parse(entry.input);
      assert.strictEqual(Result.isSuccess(parsed), entry.parses, JSON.stringify(entry.input));
      if (entry.type === "Value") {
        assert.strictEqual(Result.isFailure(parsed) ? parsed.failure.message : null, entry.str, JSON.stringify(entry.input));
      }
    }
  });

  it("a typed value is read from text where serde read it, and refused where serde refused it", () => {
    for (const entry of cases) {
      if (entry.type === "Value") continue;
      const what = `${entry.type} from ${JSON.stringify(entry.input)}`;
      const read = Decode.fromStr(TYPES[entry.type]!, entry.input);
      const expected = different(entry) ?? (entry.str === null ? "read" : "refused");
      assert.strictEqual(Result.isSuccess(read) ? "read" : "refused", expected, what);
      // Text that is not JSON is refused as that, in the reader's words; a wrong shape is `data`.
      if (Result.isFailure(read)) assert.strictEqual(read.failure.category === "data", entry.parses, what);
    }
  });

  it("a typed value is read from a `Value` where serde read it, and refused where serde refused it", () => {
    for (const entry of cases) {
      if (entry.type === "Value") continue;
      const parsed = Serde.parse(entry.input);
      if (Result.isFailure(parsed)) continue;
      const read = Decode.fromValue(TYPES[entry.type]!, parsed.success);
      const expected = different(entry) ?? (entry.value === null ? "read" : "refused");
      assert.strictEqual(
        Result.isSuccess(read) ? "read" : "refused",
        expected,
        `${entry.type} from the value ${JSON.stringify(entry.input)}`,
      );
    }
  });
});
