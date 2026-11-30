import { describe, expect, test } from "bun:test";

import { addressFrom } from "./address.ts";

describe("addressFrom", () => {
  test.each([
    ["example.com", "https://example.com/"],
    ["  example.com/path?q=1 ", "https://example.com/path?q=1"],
    ["sub.example.co.uk", "https://sub.example.co.uk/"],
    ["http://example.com", "http://example.com/"],
    ["HTTPS://Example.com/a", "https://example.com/a"],
    ["localhost:3000", "http://localhost:3000/"],
    ["localhost", "http://localhost/"],
    ["127.0.0.1:8080/hello", "http://127.0.0.1:8080/hello"],
    ["[::1]:5173", "http://[::1]:5173/"],
    ["xn--bcher-kva.example", "https://xn--bcher-kva.example/"],
  ])("%p is an address", (typed, address) => {
    expect(addressFrom(typed)).toBe(address);
  });

  test.each([
    "",
    "   ",
    "what is a cupola",
    "cupola",
    "example.com is down",
    "javascript:alert(1)",
    "mailto:someone@example.com",
    "chrome://settings",
    "file.123",
    "user:secret@example.com",
    "999.1.1.1",
    "-bad.com",
  ])("%p is a search", (typed) => {
    expect(addressFrom(typed)).toBeUndefined();
  });
});
