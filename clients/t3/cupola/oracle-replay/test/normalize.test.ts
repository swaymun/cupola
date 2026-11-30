import { describe, expect, it } from "vite-plus/test";

import { line, normalize } from "../../../../../tests/oracle/tools/normalize.ts";

/** An offer nobody claims, then the code typed for it: what a host recorder writes for both. */
const offerThenTypedCode = (secret: string): string[] => [
  JSON.stringify({
    seq: 1,
    kind: "http",
    caller: "owner",
    method: "POST",
    path: "/api/v1/pairing/offers",
    requestHeaders: {},
    requestBody: null,
    status: 201,
    responseHeaders: {},
    responseBody: {
      json: {
        humanCode: secret.slice(0, 10),
        url: `https://host.invalid/pair#secret=${secret}&offerId=offer&hostInstallationId=host&hostKey=pin-of-the-host-key`,
      },
    },
  }),
  JSON.stringify({
    seq: 2,
    kind: "http",
    caller: "none",
    method: "POST",
    path: "/api/v1/pairing/code",
    requestHeaders: {},
    requestBody: { json: { humanCode: secret.slice(0, 10).toUpperCase() } },
    status: 200,
    responseHeaders: {},
    responseBody: null,
  }),
];

describe("the normalizer and a pairing link's secret", () => {
  // The secret is 32 random bytes as base64url. The shapes below are the ones that used to change
  // a recording from run to run: a remainder with no digit, one made of word-like pieces, and
  // first ten characters with and without a lower-case letter.
  const secrets = [
    "aB3dE6gH9jKlMnOpQrStUvWxYz0123456789-_AbCdE",
    "ABCDEFGHIJklmnopqrstuvwxyzabcdefghijklmnopq",
    "ABCDEFGHIJ-abc-def-ghi-jkl-mno-pqr-stu-vwx0",
    "abcdefghijKLMNOPQRSTUVWXYZABCDEFGHIJKLMNOPQ",
    "0123456789_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_",
  ];

  it("gives every secret the same records, whatever it looks like", () => {
    const normalized = secrets.map((secret) => normalize(offerThenTypedCode(secret)).map(line));
    for (const lines of normalized) expect(lines).toEqual(normalized[0]);
  });

  it("names the link's secret as one placeholder and the code as one, however it is cased", () => {
    const [offer, typed] = normalize(offerThenTypedCode(secrets[0]!));
    expect(offer!.responseBody).toEqual({
      json: {
        humanCode: "<secret:1>",
        url: "https://host.invalid/pair#secret=<secret:2>&offerId=offer&hostInstallationId=host&hostKey=pin-of-the-host-key",
      },
    });
    expect(typed!.requestBody).toEqual({ json: { humanCode: "<secret:1>" } });
  });
});

describe("the normalizer and a device key's coordinates", () => {
  const claim = (y: string): string =>
    JSON.stringify({
      seq: 1,
      kind: "http",
      caller: "none",
      method: "POST",
      path: "/api/v1/pairing/claim",
      requestHeaders: {},
      requestBody: { json: { publicKey: { kty: "EC", crv: "P-256", x: "aB3dE6gH9jKlMnOpQrStUvWxYz0123456789-_AbCdE", y } } },
      status: 200,
      responseHeaders: {},
      responseBody: null,
    });

  it("binds a coordinate with no digit, `-` or `_` like any other (a replay saw one)", () => {
    const [letters] = normalize([claim("QpPLCXzXdVNkSWqobSoJUqcFIfsdmMPytVmIjHnUrDE")]);
    const [mixed] = normalize([claim("Qp9LCXzXdVNkSWq_bSoJUqcFIfsdmMPytVmIjHnUrDE")]);
    expect(line(letters!)).toEqual(line(mixed!));
  });

  it("keeps identifiers and a repeated fixture pattern as written", () => {
    for (const kept of ["someVeryLongCamelCaseIdentifierName", "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"]) {
      const [record] = normalize([claim(kept)]);
      expect(line(record!)).toContain(kept);
    }
  });
});
