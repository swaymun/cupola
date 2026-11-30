// @effect-diagnostics nodeBuiltinImport:off -- the owner-visible JSONL log under the data folder.
/**
 * The host's owner-visible JSONL log, as far as voice writes to it: crates/wonderd/src/logging.rs
 * `JsonlLogger::record` with its conservative redaction (`redact`), written to
 * `<data folder>/logs/wonderd.jsonl` and rotated at 100 MiB. Rust also applied the vault's
 * `secrets::redact_json`; Cupola has no secret vault on T3 (T3's own secret requests replace it),
 * so there are no vault values to redact.
 *
 * The rest of logging.rs (`redact_log_line`, the log reader) belongs to `diagnostics`; when that
 * group is ported this service moves there and voice imports it.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { State } from "@cupola/module-rpc-core";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** A plain JSON value, as `serde_json::Value` holds it. */
export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json };

/** crates/wonderd/src/logging.rs MAX_LOG_BYTES */
const MAX_LOG_BYTES = 100 * 1024 * 1024;

/** crates/wonderd/src/logging.rs SENSITIVE_KEYS: key fragments whose values are never logged. */
const SENSITIVE_KEYS = [
  "token",
  "secret",
  "cookie",
  "privatekey",
  "authorization",
  "credential",
  "password",
  "prompt",
  "audio",
  "verification",
  "challenge",
  "nonce",
];

const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (char) => char.toLowerCase());

/** crates/wonderd/src/logging.rs redact */
export function redact(value: Json): Json {
  if (typeof value === "string") {
    return value.includes("#secret=") || value.includes("Bearer ") || value.includes("authorization=")
      ? "[REDACTED]"
      : value;
  }
  if (Array.isArray(value)) return (value as ReadonlyArray<Json>).map(redact);
  if (value !== null && typeof value === "object") {
    const out: Record<string, Json> = {};
    for (const [key, entry] of Object.entries(value as { readonly [key: string]: Json })) {
      const lowered = asciiLower(key);
      const hidden =
        SENSITIVE_KEYS.some((needle) => lowered.includes(needle)) ||
        ["code", "phonecode", "phone_code"].includes(lowered);
      Object.defineProperty(out, key, { value: hidden ? "[REDACTED]" : redact(entry), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

/** serde_json's `Value` text: object keys sorted (a `Map` without `preserve_order`). */
function sortedJson(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${(value as ReadonlyArray<Json>).map(sortedJson).join(",")}]`;
  const object = value as { readonly [key: string]: Json };
  return `{${Object.keys(object)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${sortedJson(object[key]!)}`)
    .join(",")}}`;
}

export class HostLog extends Context.Service<
  HostLog,
  {
    /** crates/wonderd/src/logging.rs JsonlLogger::record. A failed write is dropped, as `let _ =` does. */
    readonly record: (severity: string, event: string, fields: { readonly [key: string]: Json }) => Effect.Effect<void>;
  }
>()("@cupola/module-voice/log/HostLog") {}

/** The log at `path`, rotated to `<name>.jsonl.1` at 100 MiB. */
export function jsonlLog(path: string): HostLog["Service"] {
  return HostLog.of({
    record: Effect.fn("HostLog.record")(function* (severity, event, fields) {
      const now = yield* DateTime.now;
      yield* Effect.sync(() => {
        const record: Record<string, Json> = {
          timestamp: DateTime.formatIso(now),
          severity,
          subsystem: "wonderd",
          event,
        };
        const redacted = redact(fields);
        if (redacted !== null && typeof redacted === "object" && !Array.isArray(redacted)) {
          for (const [key, value] of Object.entries(redacted as { readonly [key: string]: Json })) {
            Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
          }
        }
        // The line break travels with its record, written in one append.
        const line = `${sortedJson(record)}\n`;
        try {
          NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
          if (NodeFS.existsSync(path) && NodeFS.statSync(path).size >= MAX_LOG_BYTES) {
            NodeFS.rmSync(`${path}.1`, { force: true });
            NodeFS.renameSync(path, `${path}.1`);
          }
          NodeFS.appendFileSync(path, line);
        } catch {
          // `let _ = state.logger.record(...)`: a log line that cannot be written is dropped.
          return;
        }
      });
    }),
  });
}

/** The host's log: `<data folder>/logs/wonderd.jsonl` (crates/wonderd/src/main.rs). */
export const layer = Layer.effect(
  HostLog,
  Effect.gen(function* () {
    const config = yield* State.HostConfig;
    return jsonlLog(NodePath.join(config.dataDir, "logs", "wonderd.jsonl"));
  }),
);
