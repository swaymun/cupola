/** src/mime.ts: whether a T3 asset's body is the type it was served as. */
import { assert, describe, it } from "@effect/vitest";

import { Mime } from "../src/index.ts";

const bytes = (...parts: ReadonlyArray<string | ReadonlyArray<number>>): Uint8Array =>
  new Uint8Array(parts.flatMap((part) => (typeof part === "string" ? [...Buffer.from(part, "latin1")] : [...part])));

const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0, 0, 0, 13]);
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0], "JFIF");
const PDF = bytes("%PDF-1.7\n", [0xe2, 0xe3]);
const MP4 = bytes([0, 0, 0, 0x18], "ftypisom", [0, 0, 2, 0]);
const ZIP = bytes([0x50, 0x4b, 0x03, 0x04], [20, 0]);
const HTML = bytes("<!doctype html><p>Hi</p>");

describe("Mime.check", () => {
  // [served as, body, matches]
  const table: ReadonlyArray<readonly [string | undefined, Uint8Array, boolean]> = [
    ["text/html; charset=utf-8", HTML, true],
    ["text/html", bytes("<p>a fragment, no doctype</p>"), true],
    ["text/plain", bytes("ID3 is how this note begins"), true],
    ["application/json", bytes(`{"a":1}`), true],
    ["image/svg+xml", bytes(`<svg xmlns="http://www.w3.org/2000/svg"/>`), true],
    ["image/png", PNG, true],
    ["IMAGE/JPEG", JPEG, true],
    ["application/pdf", PDF, true],
    ["video/quicktime", MP4, true],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ZIP, true],
    ["application/octet-stream", PNG, true],
    ["application/x-tar", bytes("archive.txt", [0, 0, 0]), true],
    ["text/html", PNG, false],
    ["text/plain", bytes("abc", [0], "def"), false],
    ["image/png", HTML, false],
    ["image/png", JPEG, false],
    ["image/png", new Uint8Array(), false],
    ["application/pdf", HTML, false],
    ["video/mp4", PNG, false],
    ["image/bmp", HTML, false],
    ["application/x-tar", PDF, false],
    [undefined, PNG, false],
    ["", HTML, false],
  ];
  it("matches each body to its type", { timeout: 10_000 }, () => {
    for (const [type, body, matches] of table) {
      assert.strictEqual(Mime.check(type, body)._tag, matches ? "Match" : "Mismatch", `${type} with ${Buffer.from(body.slice(0, 12)).toString("latin1")}`);
    }
  });
});
