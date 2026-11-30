// @effect-diagnostics nodeBuiltinImport:off -- reads the recorded vectors from the repository.
/** Shared by the channel tests and the vector tests: Rust's `unwrap`/`assert_eq!(.., Err(..))`, encodings, files. */
import * as NodeFs from "node:fs";

import { assert } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  type Opener,
  type SealedError,
  type SealedErrorReason,
  type Sealer,
} from "../src/channel.ts";

export const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

export const unbase64Url = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, "base64url"));

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export const unhex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

export const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

export const filled = (byte: number, length: number): Uint8Array =>
  new Uint8Array(length).fill(byte);

/** `result.unwrap()`: the success, or a test failure naming the refusal. */
export const expectOk = <A, E>(result: Result.Result<A, E>, what = "result"): A => {
  if (Result.isFailure(result)) {
    return assert.fail(`${what}: expected Ok, got ${JSON.stringify(result.failure)}`);
  }
  return result.success;
};

/** `assert_eq!(result.err(), Some(SealedError::Reason))` */
export const expectErr = <A>(
  result: Result.Result<A, SealedError>,
  reason: SealedErrorReason,
  what = "result",
): void => {
  if (Result.isSuccess(result)) return assert.fail(`${what}: expected Err(${reason}), got Ok`);
  assert.strictEqual(result.failure.reason, reason, what);
};

export interface Directions {
  readonly sealer: Sealer;
  readonly opener: Opener;
}

/** A file of the repository, by its path from the root (this file is six folders below it). */
export const repositoryFile = (path: string): string =>
  NodeFs.readFileSync(new URL(`../../../../../../${path}`, import.meta.url), "utf8");
