// @effect-diagnostics nodeBuiltinImport:off -- the device store is read with node:sqlite, the log tail and installation id from files.
/**
 * The recovery endpoint a host supervisor serves while its daemon is down.
 *
 * Ported from crates/wonderd/src/rescue.rs. The supervisor (supervisor.ts) owns the process state
 * and the listener; this file owns what a request must prove and what it may do:
 *
 * - The caller is a paired device. The request carries the `wonder-action-v1` signature the
 *   daemon checks for other consequential actions, verified by the same `PairingState` code
 *   against the device store, which is opened read-only for each request, so a device revoked a
 *   moment ago is refused and the daemon need not run.
 * - The request is fresh: `issuedAtMs` is within a minute of now, and its nonce was not used
 *   before. The nonce is claimed only after the signature verified, so an unauthenticated caller
 *   cannot fill the cache.
 * - The command is one of three; nothing in a request names a path, a program or a file.
 *
 * The device store is Cupola's `cupola_devices` table in T3's database file (`storePath`), where
 * Rust read `devices` in `<data dir>/wonder.sqlite3`.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { PairingState } from "@cupola/api/protocol";
import { Decode, Http, Protocol } from "@cupola/module-rpc-core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  errorWire,
  RESCUE_WINDOW_MS,
  type RescueCommand,
  rescueCommandFromName,
  type RescueError,
  type RescueErrorCode,
  RescueRequest,
  type RescueState,
  type RescueStatus,
  rescuePath,
  statusWire,
  transcript,
} from "./protocol.ts";
import { mentionsDevice, Redactor, redactLogLine } from "./redaction.ts";

/**
 * crates/wonderd/src/rescue.rs RESTART_LIMIT: restarts within `RESTART_WINDOW_MS`, all devices
 * together: enough to recover from a transient fault, few enough that a stolen phone cannot keep
 * a broken host in a restart loop.
 */
export const RESTART_LIMIT = 3;
export const RESTART_WINDOW_MS = 10 * 60 * 1000;
/** Status and diagnostics reads, all devices together, per minute. */
const READ_LIMIT = 60;
const READ_WINDOW_MS = 60 * 1000;
/** Remembered nonces. Past this, requests wait for old ones to age out. */
const MAX_NONCES = 4096;
/** crates/wonderd/src/rescue.rs MAX_BODY_BYTES: a request is a few hundred bytes of JSON. */
export const MAX_BODY_BYTES = 2048;
/** Diagnostics: the newest lines of the daemon's log, read from its tail. */
export const DIAGNOSTIC_LINES = 200;
const LOG_TAIL_BYTES = 256 * 1024;

/** crates/wonderd/src/rescue.rs RescueHost: what the supervisor tells the endpoint, and asks of it. */
export interface RescueHost {
  status(): RescueStatus;
  /**
   * Asks the supervisor to (re)start the daemon now and, when it had given up, to forget the
   * crashes that made it. Returns the state the host is in once the request is queued.
   */
  requestRestart(): RescueState;
}

/** crates/wonderd/src/rescue.rs RateLimit: a sliding window of event times. */
export class RateLimit {
  readonly #events: Array<number> = [];
  readonly #limit: number;
  readonly #windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  /** Records an event at `nowMs`, or says in how many ms one more fits. */
  acquire(nowMs: number): Result.Result<void, number> {
    while (this.#events.length > 0 && Math.max(0, nowMs - this.#events[0]!) >= this.#windowMs) {
      this.#events.shift();
    }
    if (this.#events.length >= this.#limit) {
      const oldest = this.#events[0] ?? nowMs;
      return Result.fail(Math.max(1, Math.max(0, oldest + this.#windowMs - nowMs)));
    }
    this.#events.push(nowMs);
    return Result.succeed(undefined);
  }
}

type Refusal = { readonly status: number; readonly error: RescueError };

const refusal = (status: number, error: RescueErrorCode, detail: string, retryAfterSeconds?: bigint): Refusal => ({
  status,
  error: retryAfterSeconds === undefined ? { error, detail } : { error, detail, retryAfterSeconds },
});

const unauthorized = (): Refusal =>
  refusal(401, "unauthorized", "This request was not accepted. Check that this phone is still paired with this computer.");

const refused = (answer: Refusal): Http.HostResponse => Http.json(answer.status, errorWire(answer.error));

/** crates/wonderd/src/rescue.rs PairedDevice */
interface PairedDevice {
  readonly publicKey: { readonly kty: string; readonly crv: string; readonly x: string; readonly y: string };
  readonly revoked: boolean;
  readonly expiresAtMs: bigint | undefined;
}

/** `DevicePublicKeyJwk` as serde reads it (unknown fields ignored). */
const DevicePublicKeyJwk = Schema.Struct({
  kty: Schema.String,
  crv: Schema.String,
  x: Schema.String,
  y: Schema.String,
});

export interface RescueOptions {
  /** Holds `host-installation-id` (Rust: also `wonder.sqlite3`). */
  readonly dataDir: string;
  /** The daemon's log is `wonderd.jsonl` here. */
  readonly logDir: string;
  /** The database file that holds `cupola_devices`: T3's `statev2.sqlite`. */
  readonly storePath: string;
  readonly host: RescueHost;
  /** Milliseconds since the epoch (Rust: `with_clock`); Effect's `Clock` by default. */
  readonly now?: Effect.Effect<number>;
  /** Where `HOSTNAME`, `COMPUTERNAME`, `HOST` and `HOME` are read; `process.env` by default. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** crates/wonderd/src/rescue.rs OMITTED_DEVICE_LINE */
const OMITTED_DEVICE_LINE =
  "<line omitted: it mentions a device and the host could not say which names to hide>";

/** Rust `str::lines`: split on `\n`, one `\r` before it dropped, no line after a final newline. */
function rustLines(text: string): Array<string> {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/**
 * crates/wonderd/src/rescue.rs redacted_log_tail. The newest `maxLines` lines of the log at
 * `path`, redacted as the logger redacts and then by `redactor`; only the last 256 KiB are read.
 * Without the phones' names (`namesKnown` false) a line that mentions a device may hold a name no
 * pattern finds, so it is dropped whole, as the triage file does.
 */
export function redactedLogTail(
  path: string,
  maxLines: number,
  redactor: Redactor,
  namesKnown: boolean,
): ReadonlyArray<string> {
  let bytes: Buffer;
  let start: number;
  try {
    const file = NodeFS.openSync(path, "r");
    try {
      const length = NodeFS.fstatSync(file).size;
      start = Math.max(0, length - LOG_TAIL_BYTES);
      bytes = Buffer.alloc(Math.min(LOG_TAIL_BYTES, length - start));
      let read = 0;
      while (read < bytes.length) {
        const count = NodeFS.readSync(file, bytes, read, bytes.length - read, start + read);
        if (count === 0) break;
        read += count;
      }
      bytes = bytes.subarray(0, read);
    } finally {
      NodeFS.closeSync(file);
    }
  } catch {
    return [];
  }
  let lines = rustLines(new TextDecoder("utf-8").decode(bytes));
  // The first line is probably cut short.
  if (start > 0) lines = lines.slice(1);
  const kept = lines
    .filter((line) => Protocol.rustTrim(line) !== "")
    .map((line) => (!namesKnown && mentionsDevice(line) ? OMITTED_DEVICE_LINE : redactor.scrub(redactLogLine(line))));
  return kept.slice(Math.max(0, kept.length - maxLines));
}

/** Opens the device store read-only (`create_if_missing(false)`, a 2 s busy timeout). */
function openStore(path: string): NodeSqlite.DatabaseSync | undefined {
  try {
    return new NodeSqlite.DatabaseSync(path, { readOnly: true, timeout: 2000, readBigInts: true });
  } catch {
    return undefined;
  }
}

function withStore<A>(path: string, read: (store: NodeSqlite.DatabaseSync) => A): A | undefined {
  const store = openStore(path);
  if (store === undefined) return undefined;
  try {
    return read(store);
  } catch {
    return undefined;
  } finally {
    store.close();
  }
}

/** crates/wonderd/src/rescue.rs Rescue */
export class Rescue {
  readonly #options: RescueOptions;
  readonly #now: Effect.Effect<number>;
  readonly #nonces = new Map<string, bigint>();
  readonly #restarts = new RateLimit(RESTART_LIMIT, RESTART_WINDOW_MS);
  readonly #reads = new RateLimit(READ_LIMIT, READ_WINDOW_MS);

  constructor(options: RescueOptions) {
    this.#options = options;
    this.#now = options.now ?? Clock.currentTimeMillis;
  }

  /**
   * crates/wonderd/src/rescue.rs Rescue::router and handle: `POST /api/v1/rescue/{command}` under
   * a 2 KiB body limit, and nothing else.
   */
  handle(request: Omit<Http.HostRequest, "query">): Effect.Effect<Http.HostResponse> {
    const segments = request.path.split("/");
    const name = segments[4];
    if (segments.length !== 5 || segments.slice(0, 4).join("/") !== "/api/v1/rescue" || name === undefined || name === "") {
      return Effect.succeed(Http.status(404));
    }
    if (request.method !== "POST") return Effect.succeed(Http.status(405, [["allow", "POST"]]));
    const decoded = Http.decodeSegment(name);
    if (decoded === undefined) return Effect.succeed(Http.text(400, "Invalid URL: Invalid UTF-8 in `command`"));
    const body = Http.bytes({ ...request, query: undefined }, MAX_BODY_BYTES);
    if (Result.isFailure(body)) return Effect.succeed(body.failure);
    const command = rescueCommandFromName(decoded);
    if (command === undefined) return Effect.succeed(Http.status(404));
    return Effect.map(Effect.result(this.run(command, body.success)), (answer) =>
      Result.isSuccess(answer) ? answer.success : refused(answer.failure),
    );
  }

  /**
   * crates/wonderd/src/rescue.rs Rescue::authenticate. Checks a request in the order that keeps
   * unauthenticated callers away from every shared resource: shape, freshness, the device, its
   * signature, and only then the replay cache.
   */
  authenticate(command: RescueCommand, request: RescueRequest): Effect.Effect<void, Refusal> {
    return Effect.gen({ self: this }, function* () {
      const nonce = request.actionNonce;
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
        return yield* Effect.fail(
          refusal(400, "bad_request", "The request nonce must be 16 to 128 letters, digits, - or _."),
        );
      }
      const now = yield* this.#now;
      const nowBig = BigInt(now);
      const skew = request.issuedAtMs > nowBig ? request.issuedAtMs - nowBig : nowBig - request.issuedAtMs;
      if (skew > BigInt(RESCUE_WINDOW_MS)) {
        return yield* Effect.fail(refusal(401, "stale", "The request is too old or this phone's clock is wrong."));
      }
      const hostInstallationId = this.#readHostInstallationId();
      if (hostInstallationId === undefined) return yield* Effect.fail(unauthorized());
      const device = this.pairedDevice(request.deviceId);
      if (device === undefined) return yield* Effect.fail(unauthorized());
      if (device.expiresAtMs !== undefined && nowBig >= device.expiresAtMs) return yield* Effect.fail(unauthorized());
      const pairing = new PairingState();
      pairing.restoreDevice(request.deviceId, device.publicKey, device.revoked, Option.fromUndefinedOr(device.expiresAtMs));
      const target = rescuePath(command);
      const signed = transcript(
        command,
        target,
        request.deviceId,
        Protocol.rustTrim(hostInstallationId),
        nonce,
        request.issuedAtMs,
      );
      if (Result.isFailure(pairing.verifyActionSignature(request.deviceId, signed, request.signature))) {
        return yield* Effect.fail(unauthorized());
      }
      // A nonce can be replayed only while its request still verifies.
      const keepUntil = BigInt(2 * RESCUE_WINDOW_MS);
      for (const [known, issued] of this.#nonces) {
        if (!(issued + keepUntil > nowBig)) this.#nonces.delete(known);
      }
      if (this.#nonces.has(nonce)) return yield* Effect.fail(unauthorized());
      if (this.#nonces.size >= MAX_NONCES) {
        return yield* Effect.fail(
          refusal(429, "rate_limited", "Too many recent requests. Try again in a minute.", 60n),
        );
      }
      this.#nonces.set(nonce, request.issuedAtMs);
    });
  }

  #readHostInstallationId(): string | undefined {
    try {
      return NodeFS.readFileSync(NodePath.join(this.#options.dataDir, "host-installation-id"), "utf8");
    } catch {
      return undefined;
    }
  }

  /**
   * crates/wonderd/src/rescue.rs Rescue::redactor. What the diagnostics must not reveal beyond the
   * logger's key-based redaction: the home folder, this computer's names and the phones' names.
   * The flag says whether the phones' names could be read.
   */
  redactor(): { readonly redactor: Redactor; readonly namesKnown: boolean } {
    const env = this.#options.env ?? process.env;
    const home = env["HOME"] ?? NodePath.dirname(this.#options.dataDir);
    const hostnames: Array<string> = [];
    for (const name of ["HOSTNAME", "COMPUTERNAME", "HOST"]) {
      const value = env[name];
      if (value !== undefined) hostnames.push(value);
    }
    const own = Protocol.rustTrim(NodeOS.hostname());
    if (own !== "") hostnames.push(own);
    hostnames.push(...hostnames.map((name) => name.split(".")[0] ?? name));
    const devices = this.deviceLabels();
    return { redactor: new Redactor(home, hostnames, devices ?? []), namesKnown: devices !== undefined };
  }

  /** crates/wonderd/src/rescue.rs Rescue::device_labels: every phone's name, or undefined when unreadable. */
  deviceLabels(): ReadonlyArray<string> | undefined {
    return withStore(this.#options.storePath, (store) =>
      store
        .prepare("SELECT label FROM cupola_devices")
        .all()
        .flatMap((row) => (typeof row["label"] === "string" ? [row["label"]] : [])),
    );
  }

  /**
   * crates/wonderd/src/rescue.rs Rescue::paired_device: the device as the store has it now; undefined
   * when it is unknown, forgotten, or the store cannot be read (no device can be proven then).
   */
  pairedDevice(deviceId: string): PairedDevice | undefined {
    return withStore(this.#options.storePath, (store) => {
      const row = store
        .prepare(
          "SELECT public_key_jwk, revoked_at, session_expires_at_ms FROM cupola_devices " +
            "WHERE id = ? AND role = 'owner' AND is_local = 0 AND forgotten = 0",
        )
        .get(deviceId);
      if (row === undefined) return undefined;
      const jwk = row["public_key_jwk"];
      if (typeof jwk !== "string") return undefined;
      const publicKey = Decode.fromStr(DevicePublicKeyJwk, jwk);
      if (Result.isFailure(publicKey)) return undefined;
      // `Option<i64>` then `u64::try_from`: a REAL, a TEXT or a negative value proves nothing.
      const expires = row["session_expires_at_ms"];
      let expiresAtMs: bigint | undefined;
      if (expires === null) expiresAtMs = undefined;
      else if (typeof expires === "bigint" && expires >= 0n) expiresAtMs = expires;
      else return undefined;
      const revokedAt = row["revoked_at"];
      if (revokedAt !== null && typeof revokedAt !== "string") return undefined;
      return { publicKey: publicKey.success, revoked: revokedAt !== null, expiresAtMs };
    });
  }

  /** crates/wonderd/src/rescue.rs Rescue::run */
  run(command: RescueCommand, body: Uint8Array): Effect.Effect<Http.HostResponse, Refusal> {
    return Effect.gen({ self: this }, function* () {
      const request = Decode.fromSlice(RescueRequest, body);
      if (Result.isFailure(request)) {
        return yield* Effect.fail(refusal(400, "bad_request", "The request body is not a rescue request."));
      }
      yield* this.authenticate(command, request.success);
      const now = yield* this.#now;
      const limited = (waitMs: number, what: string): Refusal =>
        refusal(429, "rate_limited", what, BigInt(Math.ceil(waitMs / 1000)));
      if (command === "restart") {
        const acquired = this.#restarts.acquire(now);
        if (Result.isFailure(acquired)) {
          return yield* Effect.fail(
            limited(acquired.failure, "This computer was asked to restart too often. Wait a few minutes."),
          );
        }
      } else {
        const acquired = this.#reads.acquire(now);
        if (Result.isFailure(acquired)) return yield* Effect.fail(limited(acquired.failure, "Too many recent requests."));
      }
      const host = this.#options.host;
      if (command === "status") return Http.json(200, statusWire(host.status()));
      if (command === "restart") return Http.json(200, { accepted: true, state: host.requestRestart() });
      const { redactor, namesKnown } = this.redactor();
      const logLines = redactedLogTail(
        NodePath.join(this.#options.logDir, "wonderd.jsonl"),
        DIAGNOSTIC_LINES,
        redactor,
        namesKnown,
      );
      return Http.json(200, { status: statusWire(host.status()), generatedAtMs: now, logLines: [...logLines] });
    });
  }
}
