// @effect-diagnostics globalDate:off -- the host log stamps local wall-clock time, as the Rust supervisor did.
// @effect-diagnostics nodeBuiltinImport:off -- the supervisor's stderr is the host log under a service.
/**
 * The host's two logs.
 *
 * - The host log: the supervisor's stderr, one time-stamped line per message (crates/wonderd/src/
 *   headless/main.rs `host_log`, `stamped_lines`, `log_stamp`). Under a service it is
 *   `<data>/logs/wonder.log`; `cupola status --logs N` shows it. Each host start keeps at most
 *   `HOST_LOG_MAX_BYTES` of it and one older file (`rotateHostLog`).
 * - The daemon's JSONL log, `<data>/logs/wonderd.jsonl` (crates/wonderd/src/logging.rs
 *   `JsonlLogger`): the supervisor records each daemon start and exit there, and each line the
 *   daemon prints, redacted as the Rust logger redacts. The recovery route's diagnostics read it.
 */
import * as NodeFS from "node:fs";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

import { Redaction } from "@cupola/module-rescue";
import { type Json, jsonlLog } from "@cupola/module-voice/log";
import * as Effect from "effect/Effect";

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

/** crates/wonderd/src/headless/main.rs log_stamp: local time with its offset, `%Y-%m-%d %H:%M:%S%.3f %z`. */
export function logStamp(now: Date = new Date()): string {
  const offset = -now.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const absolute = Math.abs(offset);
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)} ` +
    `${sign}${pad(Math.floor(absolute / 60))}${pad(absolute % 60)}`
  );
}

/**
 * crates/wonderd/src/headless/main.rs stamped_lines: `message` with `stamp` before each of its
 * lines, so an error carrying a tool's multi-line output still gives every log line a time.
 */
export function stampedLines(stamp: string, message: string): string {
  const trimmed = message.replace(/[\r\n]+$/, "");
  return trimmed
    .split("\n")
    .map((line) => `${stamp} ${line.replace(/\r+$/, "")}\n`)
    .join("");
}

/** Where host log lines go: stderr, or a test's collector. */
export type HostLog = (message: string) => void;

/** crates/wonderd/src/headless/main.rs host_log */
export const hostLog: HostLog = (message) => {
  process.stderr.write(stampedLines(logStamp(), message));
};

/** What the host log may hold when a host starts; more is moved aside first (T3's own logs rotate at this size too). */
export const HOST_LOG_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Keeps the host log bounded: at a host's start, a log over `maxBytes` is copied to `<log>.1`
 * (replacing the one before) and emptied in place. In place, because the service manager (systemd's
 * `append:`, launchd, the Mac app's launcher, `cupola start`) already holds the file open for
 * appending and keeps writing to that same file. Returns whether it rotated; a log that cannot be
 * rotated is left as it is.
 */
export function rotateHostLog(path: string, maxBytes: number = HOST_LOG_MAX_BYTES): boolean {
  try {
    if (NodeFS.statSync(path).size <= maxBytes) return false;
    NodeFS.copyFileSync(path, `${path}.1`);
    NodeFS.chmodSync(`${path}.1`, 0o600);
    NodeFS.truncateSync(path, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * V8's collector as a function, for the supervisor's idle trim (server/src/idleMemory.ts), without
 * a `--expose-gc` in every service definition already installed: the flag is set now and read from
 * a fresh context. Undefined when this Node does not allow it.
 */
export function exposedGc(): NodeJS.GCFunction | undefined {
  if (typeof globalThis.gc === "function") return globalThis.gc;
  try {
    NodeV8.setFlagsFromString("--expose-gc");
    const collect: unknown = NodeVM.runInNewContext("gc");
    return typeof collect === "function" ? (collect as NodeJS.GCFunction) : undefined;
  } catch {
    return undefined;
  }
}

/** The daemon's JSONL log, as `JsonlLogger::record` writes it. A record that cannot be written is dropped. */
export interface DaemonLog {
  readonly record: (severity: "info" | "warn" | "error", event: string, fields: Readonly<Record<string, Json>>) => void;
}

export function daemonLog(path: string): DaemonLog {
  const log = jsonlLog(path);
  return {
    record: (severity, event, fields) => Effect.runSync(log.record(severity, event, fields)),
  };
}

/** crates/wonderd/src/headless/process.rs LOG_LINE_LIMIT: a longer line continues on the next. */
export const LOG_LINE_LIMIT = 64 * 1024;

/**
 * Splits a child's output into lines (process.rs `relay_lines`): each complete line goes to the
 * host log with a stamp, and to the daemon's JSONL log as one `host_output` record. A line the
 * daemon wrote as a JSON object keeps its fields; any other line is redacted as text first
 * (logging.rs `redact_log_line`), since the logger's key-based redaction cannot see into it.
 */
export class LineRelay {
  #carry = "";
  readonly #stream: "stdout" | "stderr";
  readonly #log: HostLog | undefined;
  readonly #daemon: DaemonLog | undefined;

  constructor(stream: "stdout" | "stderr", log: HostLog | undefined, daemon: DaemonLog | undefined) {
    this.#stream = stream;
    this.#log = log;
    this.#daemon = daemon;
  }

  push(chunk: string): void {
    this.#carry += chunk;
    for (;;) {
      const newline = this.#carry.indexOf("\n");
      if (newline < 0) {
        if (this.#carry.length >= LOG_LINE_LIMIT) {
          const line = this.#carry.slice(0, LOG_LINE_LIMIT);
          this.#carry = this.#carry.slice(LOG_LINE_LIMIT);
          this.#line(line);
          continue;
        }
        return;
      }
      const line = this.#carry.slice(0, newline);
      this.#carry = this.#carry.slice(newline + 1);
      this.#line(line);
    }
  }

  /** The pipe closed: a last line without its newline still counts. */
  end(): void {
    if (this.#carry !== "") this.#line(this.#carry);
    this.#carry = "";
  }

  #line(line: string): void {
    const text = line.replace(/\r$/, "");
    this.#log?.(text);
    if (this.#daemon === undefined || text.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const fields: Record<string, Json> =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? { stream: this.#stream, output: parsed as Json }
        : { stream: this.#stream, message: Redaction.redactLogLine(text) };
    this.#daemon.record(this.#stream === "stderr" ? "warn" : "info", "host_output", fields);
  }
}
