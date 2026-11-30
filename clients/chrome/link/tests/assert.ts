// A tiny assertion set shared by the bun and Chromium runs, so both execute the same cases.
import { toHex } from "../src/encoding.ts";

export class AssertionError extends Error {
  override name = "AssertionError";
}

export function ok(value: unknown, message = "expected a truthy value"): asserts value {
  if (!value) throw new AssertionError(message);
}

export function equal<T>(actual: T, expected: T, message = ""): void {
  if (actual !== expected) throw new AssertionError(`${message} expected ${String(expected)}, got ${String(actual)}`);
}

export function bytesEqual(actual: Uint8Array, expected: Uint8Array, message = ""): void {
  equal(toHex(actual), toHex(expected), message);
}

export function deepEqual(actual: unknown, expected: unknown, message = ""): void {
  equal(JSON.stringify(actual), JSON.stringify(expected), message);
}

/** Runs `run` and checks it throws an error of `type` (and `reason`, when given). */
export async function rejects(
  run: () => unknown,
  type: abstract new (...args: never[]) => Error,
  reason?: string,
  message = "",
): Promise<void> {
  try {
    await run();
  } catch (error) {
    ok(error instanceof type, `${message} expected ${type.name}, got ${String(error)}`);
    if (reason !== undefined) equal((error as { reason?: string }).reason, reason, `${message} reason`);
    return;
  }
  throw new AssertionError(`${message} expected ${type.name} to be thrown`);
}

export interface Case {
  name: string;
  run: () => Promise<void> | void;
}
