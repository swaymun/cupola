// @effect-diagnostics nodeBuiltinImport:off -- the helper fixtures are real files and processes, as in the Rust tests.
/**
 * What the source-discovery tests of crates/wonderd/src/computer_sessions.rs build on:
 * `window_snapshot()`, `discovery_helper()` (a real `/bin/sh` worker that logs each start, call
 * and query into its folder), `starts()`, and a few readers of what that worker wrote.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { Serde } from "@cupola/module-rpc-core";
import * as Result from "effect/Result";

/** `serde_json::json!`: plain data as a `Value`. */
export function json(plain: unknown): Serde.Value {
  return Result.getOrThrow(Serde.parse(JSON.stringify(plain)));
}

/** A `Value` (or undefined for `None`) as plain data, to compare with `assert.deepStrictEqual`. */
export function plain(value: Serde.Value | undefined): unknown {
  return value === undefined ? undefined : JSON.parse(Serde.toStringSorted(value));
}

/** computer_sessions tests `window_snapshot()` */
export function windowSnapshot(): Record<string, unknown> {
  return {
    available: true,
    sources: [{ kind: "window", id: "app:com.apple.TextEdit#41", appId: "com.apple.TextEdit", name: "TextEdit — Owned fixture" }],
  };
}

/**
 * computer_sessions tests `discovery_helper()`: answers each query with `snapshot.json`; `fail`
 * makes it exit instead, `hang` makes it wait 30 seconds without answering.
 */
export function discoveryHelper(directory: string, snapshot: unknown): string {
  const helper = NodePath.join(directory, "discovery-helper");
  NodeFS.writeFileSync(NodePath.join(directory, "snapshot.json"), JSON.stringify(snapshot));
  NodeFS.writeFileSync(
    helper,
    [
      "#!/bin/sh",
      'cd "$(dirname "$0")" || exit 1',
      "printf '%s\\n' \"$$\" >> starts",
      "reply() {",
      "  printf '%s\\n' \"$$\" >> calls",
      "  [ ! -e fail ] || exit 1",
      "  if [ -e hang ]; then exec sleep 30; fi",
      "  cat snapshot.json",
      "  printf '\\n'",
      "}",
      'if [ "$1" = --discover-sources ]; then',
      "  while IFS= read -r request; do printf '%s\\n' \"$request\" >> queries; reply; done",
      "else reply; fi",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  NodeFS.chmodSync(helper, 0o755);
  return helper;
}

/** The lines of a file the helper wrote, none when it does not exist. */
export function lines(directory: string, name: string): Array<string> {
  try {
    return NodeFS.readFileSync(NodePath.join(directory, name), "utf8").split("\n").filter((line) => line !== "");
  } catch {
    return [];
  }
}

/** computer_sessions tests `starts()`: the process id of each helper launch. */
export const starts = (directory: string): Array<number> => lines(directory, "starts").map(Number);

/** `libc::kill(pid, 0) == 0` */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Lets queued work run without a clock: several turns of the event loop. */
export async function turns(count = 20): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
