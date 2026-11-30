// @effect-diagnostics nodeBuiltinImport:off -- reads the recorded Rust vectors from the repository.
/**
 * Loading and reading tests/oracle/crypto/*.json (format: tests/oracle/crypto/README.md). Every
 * accessor fails the test on a missing or mistyped field, so a format drift cannot pass silently.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";

import { assert } from "@effect/vitest";

import { type DevicePublicKeyJwk } from "../src/protocol.ts";
import { publicJwk, unhex } from "./helpers.ts";

const ORACLE = new URL("../../../../../tests/oracle/crypto/", import.meta.url);

export type Fields = Readonly<Record<string, unknown>>;

export const record = (value: unknown, what: string): Fields => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return assert.fail(`${what}: expected an object, got ${JSON.stringify(value)}`);
  }
  return Object.fromEntries(Object.entries(value));
};

export const list = (value: unknown, what: string): ReadonlyArray<unknown> => {
  if (!Array.isArray(value)) {
    return assert.fail(`${what}: expected an array, got ${JSON.stringify(value)}`);
  }
  return value;
};

/** A list that must have entries: an empty kind means the file's format moved. */
export const entries = (value: unknown, what: string): ReadonlyArray<Fields> => {
  const items = list(value, what).map((item, index) => record(item, `${what}[${index}]`));
  assert.isAbove(items.length, 0, `${what}: no entries`);
  return items;
};

export const text = (value: unknown, what: string): string => {
  if (typeof value !== "string") {
    return assert.fail(`${what}: expected a string, got ${JSON.stringify(value)}`);
  }
  return value;
};

/** A JSON number the vectors promise is exact (below 2^53), as the port's `bigint`. */
export const integer = (value: unknown, what: string): bigint => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return assert.fail(`${what}: expected an exact unsigned integer, got ${JSON.stringify(value)}`);
  }
  return BigInt(value);
};

/** A decimal string, how the vectors give a `u64` above 2^53. */
export const decimal = (value: unknown, what: string): bigint => {
  const digits = text(value, what);
  if (!/^(0|[1-9][0-9]*)$/.test(digits)) return assert.fail(`${what}: not a decimal: ${digits}`);
  return BigInt(digits);
};

export const flag = (value: unknown, what: string): boolean => {
  if (typeof value !== "boolean") {
    return assert.fail(`${what}: expected a boolean, got ${JSON.stringify(value)}`);
  }
  return value;
};

/** Fails on a key the test does not read, so a new vector field cannot go unchecked. */
export const onlyKeys = (fields: Fields, allowed: ReadonlyArray<string>, what: string): void => {
  for (const key of Object.keys(fields)) {
    assert.isTrue(allowed.includes(key), `${what}: unexpected field ${key}`);
  }
};

export const loadVectors = (file: string): Fields => {
  const parsed: unknown = JSON.parse(NodeFs.readFileSync(new URL(file, ORACLE), "utf8"));
  const root = record(parsed, file);
  const header = record(root["header"], `${file} header`);
  assert.strictEqual(header["format"], "cupola-crypto-oracle-v1", `${file} format`);
  assert.strictEqual(header["file"], file, `${file} header.file`);
  return root;
};

export const jwk = (value: unknown, what: string): DevicePublicKeyJwk => {
  const fields = record(value, what);
  onlyKeys(fields, ["kty", "crv", "x", "y"], what);
  return {
    kty: text(fields["kty"], `${what}.kty`),
    crv: text(fields["crv"], `${what}.crv`),
    x: text(fields["x"], `${what}.x`),
    y: text(fields["y"], `${what}.y`),
  };
};

export interface VectorDevice {
  readonly label: string;
  readonly scalar: Uint8Array;
  readonly publicJwk: DevicePublicKeyJwk;
}

/** The files' `devices`: each private key must give the public JWK recorded beside it. */
export const devices = (value: unknown, what: string): ReadonlyMap<string, VectorDevice> => {
  const byLabel = new Map<string, VectorDevice>();
  for (const [index, entry] of entries(value, what).entries()) {
    const at = `${what}[${index}]`;
    const label = text(entry["label"], `${at}.label`);
    const scalar = unhex(text(entry["privateKeyHex"], `${at}.privateKeyHex`));
    assert.strictEqual(scalar.length, 32, `${at}.privateKeyHex`);
    // README "Fixed inputs": scalar(label) = SHA-256("cupola-crypto-oracle-v1/" || label).
    assert.deepStrictEqual(
      scalar,
      Uint8Array.from(
        NodeCrypto.createHash("sha256").update(`cupola-crypto-oracle-v1/${label}`).digest(),
      ),
      `${at} seed rule`,
    );
    const recorded = jwk(entry["publicJwk"], `${at}.publicJwk`);
    assert.deepStrictEqual(publicJwk(scalar), recorded, `${at}.publicJwk`);
    byLabel.set(label, { label, scalar, publicJwk: recorded });
  }
  return byLabel;
};

export const device = (
  byLabel: ReadonlyMap<string, VectorDevice>,
  label: string,
  what: string,
): VectorDevice => byLabel.get(label) ?? assert.fail(`${what}: unknown device ${label}`);

export const sha256Hex = (bytes: Uint8Array | string): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
