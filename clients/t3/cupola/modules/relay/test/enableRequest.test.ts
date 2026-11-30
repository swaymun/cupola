// @effect-diagnostics nodeBuiltinImport:off -- the recorded serde_json cases are a file.
/**
 * `RelayEnableRequest` against what the Rust host read. `serde-flatten.cases.tsv` holds, per line, a
 * body and what `serde_json::from_str::<RelayEnableRequest>` answered it (`ok`, or
 * `ERR <category> <message>`), printed by real serde_json (the host's versions). The schema reads
 * and refuses the same bodies, in the same category (`Data` is a 422, `Syntax` and `Eof` a 400);
 * the message is the schema's own.
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { Decode, Serde } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { RelayEnableRequest } from "../src/enableRequest.ts";

const cases = NodeFs.readFileSync(NodePath.join(import.meta.dirname, "serde-flatten.cases.tsv"), "utf8")
  .split("\n")
  .filter((line) => line !== "")
  .map((line) => {
    const tab = line.indexOf("\t");
    return { body: line.slice(0, tab), answer: line.slice(tab + 1) };
  });

describe("RelayEnableRequest (crates/wonderd/src/lib.rs)", () => {
  it("reads and refuses every recorded body as serde_json did, in the same category", () => {
    assert.isAtLeast(cases.length, 27);
    for (const { body, answer } of cases) {
      const read = Decode.fromStr(RelayEnableRequest, body);
      const category = (error: Serde.SerdeError): string => `${error.category[0]!.toUpperCase()}${error.category.slice(1)}`;
      const got = Result.isSuccess(read) ? "ok" : `ERR ${category(read.failure)}`;
      assert.strictEqual(got, answer.split(" ").slice(0, 2).join(" "), body);
    }
  });

  it("keeps the signed fields it read", () => {
    const read = Decode.fromStr(
      RelayEnableRequest,
      '{"actionNonce":"n","grant":"g","issuedAtMs":18446744073709551615,"label":"l","signature":"s","other":[1]}',
    );
    assert.deepStrictEqual(Result.isSuccess(read) ? read.success : undefined, {
      grant: "g",
      label: "l",
      actionNonce: "n",
      issuedAtMs: 18446744073709551615n,
      signature: "s",
    });
  });
});
