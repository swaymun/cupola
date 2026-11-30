/**
 * requests.json: one frame per allowed tag and command type for each device kind, and the refused
 * frames, each with what the host writes to T3 or answers.
 */
import { assert, describe, it } from "@effect/vitest";

import { inspect } from "../src/frames.ts";
import * as Vectors from "./vectors.ts";

const vectors = Vectors.requests();

describe("requests.json: what the host does with one frame", () => {
  it("holds the contract's 421 vectors, each with a unique name", () => {
    assert.strictEqual(vectors.length, 421);
    assert.strictEqual(new Set(vectors.map((vector) => vector.name)).size, vectors.length);
  });

  for (const vector of vectors) {
    it(vector.name, () => {
      const inspected = inspect(vector.deviceKind, vector.frame);
      if ("error" in vector.expect) {
        assert.strictEqual(inspected._tag, "Refused");
        if (inspected._tag !== "Refused") return;
        assert.deepStrictEqual(JSON.parse(JSON.stringify(inspected.error.toWire())), vector.expect.error);
        return;
      }
      // No vector here is a signed command: those are approval.json's.
      assert.strictEqual(inspected._tag, "Forward");
      if (inspected._tag !== "Forward") return;
      const sentHeaders = (JSON.parse(vector.frame) as { readonly headers?: ReadonlyArray<unknown> }).headers;
      if (sentHeaders === undefined || sentHeaders.length === 0) {
        // Byte for byte.
        assert.strictEqual(inspected.text, vector.expect.forward);
        assert.strictEqual(inspected.text, vector.frame);
      } else {
        // Rewritten without the client's headers: the same JSON, whatever the spacing.
        assert.deepStrictEqual(JSON.parse(inspected.text), JSON.parse(vector.expect.forward));
        assert.deepStrictEqual((JSON.parse(inspected.text) as { readonly headers: unknown }).headers, []);
      }
    });
  }
});
