// @effect-diagnostics nodeBuiltinImport:off -- the relay's 0600 files, the cloudflared child process and the host key's signature are plain Node.
/**
 * The relay route: one Cloudflare Tunnel per host, run by `cloudflared` and provisioned by
 * Cupola's relay service (`services/push`, `/v1/relay/*`).
 *
 * The host never signs in. A signed-in phone hands it a one-time grant; the host redeems it with a
 * host key signature and gets a tunnel token, which it writes 0600 and passes to `cloudflared` by
 * file, never on the command line. Later connects need only the signature. When `cloudflared`
 * exits the supervisor connects again: the service recreates the tunnel at the same address and
 * returns a fresh token. `410 relay_gone` turns the relay off.
 *
 * State goes to `relay.json` in the data directory; the token goes to `relay-token`. The tunnel
 * ends at the loopback listener, and the relay address carries only sealed RPC: `refuses` answers
 * 404 to every other path there (docs/protocol/RELAY.md).
 *
 * Ported from crates/wonderd/src/relay.rs. This is Cupola's own relay, not T3's hosted one.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { HostKeyFile, Lan } from "@cupola/module-lan";
import type { HostKey } from "@cupola/api/protocol";
import { Decode, Origins, Serde } from "@cupola/module-rpc-core";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as Managed from "./cloudflared.ts";

export const STATUS_FILE = "relay.json";
export const TOKEN_FILE = "relay-token";

/** After `410 relay_gone`: the account signed out, was deleted or disabled this host. */
export const OFF_MESSAGE = "Relay is off for this computer. Turn on Reach from anywhere on your iPhone to use it again.";
export const FULL_MESSAGE =
  "The relay is full right now. Cupola retries every 10 minutes. Tailscale and the home network still work.";
export const RETRYING_MESSAGE = "Can't reach Cupola's relay service right now. Cupola keeps trying.";
export const RECONNECTING_MESSAGE = "Reconnecting to the relay.";
/**
 * `403 invalid_proof` with this computer's clock right: the service holds another key for this
 * label (the data folder was replaced, keeping an older folder's `relay.json`). Only a new grant,
 * which reserves an address for this key, brings the relay back.
 */
export const KEY_MISMATCH_MESSAGE =
  "Cupola's relay service doesn't recognize this computer for its relay address. Turn Reach from anywhere off and on again on your iPhone to get a new address.";
/** `403 grant_required`: the service no longer counts this host as turned on. */
export const GRANT_REQUIRED_MESSAGE =
  "Cupola's relay service needs your iPhone to turn the relay on again. Turn Reach from anywhere off and on again on your iPhone.";
/** `403 invalid_proof` while this computer's clock is off by more than the service's minute. */
export const clockMessage = (offMinutes: number): string =>
  `Cupola's relay service refuses this computer because its clock is off by about ${offMinutes} minute${offMinutes === 1 ? "" : "s"}. Set the clock to update automatically; Cupola keeps trying.`;
/** Any other refusal: what the service said, for the owner to report. */
export const refusedMessage = (status: number, error: string | undefined): string =>
  `Cupola's relay service refused this computer (${status}${error === undefined ? "" : ` ${error}`}). Cupola keeps trying.`;

/** What `cloudflared` prints once the edge accepts a connection. */
const REGISTERED_LINE = "Registered tunnel connection";
const FULL_RETRY_MS = 600_000;
const TEMPORARY_RETRY_MS = 60_000;
/** The relay service's HTTP client: 30 seconds for a request, no redirects followed. */
const WORKER_TIMEOUT_MS = 30_000;
/** The service accepts a proof within 60 seconds of its own clock (services/push `proof`). */
const PROOF_WINDOW_MS = 60_000;

/** crates/wonderd/src/relay.rs RelayState, as `serde(rename_all = "camelCase")` writes it. */
export type RelayState =
  | "off"
  | "starting"
  | "ready"
  /** On, but not reachable right now; `detail` says why. */
  | "unavailable"
  /** On, but this computer's tunnel is not running because Cupola stopped; it reconnects at the same address when Cupola starts. */
  | "stopped";

const RELAY_STATES = ["off", "starting", "ready", "unavailable", "stopped"] as const;

/** crates/wonderd/src/relay.rs RelayStatus. `undefined` is Rust's `None`, `null` in the file. */
export interface RelayStatus {
  readonly enabled: boolean;
  readonly state: RelayState;
  /** The service's label for this host; with the host key it is all a reconnect needs. */
  readonly label: string | undefined;
  /** `https://r-<label>.<zone>`, unchanged across tunnel recreation. */
  readonly origin: string | undefined;
  readonly detail: string | undefined;
}

const RelayStatusDe = Schema.Struct({
  enabled: Schema.Boolean,
  state: Schema.Literals(RELAY_STATES),
  label: Decode.option(Schema.String),
  origin: Decode.option(Schema.String),
  detail: Decode.option(Schema.String),
});

/** `RelayStatus::default()` */
const DEFAULT_STATUS: RelayStatus = { enabled: false, state: "off", label: undefined, origin: undefined, detail: undefined };

/** `std::fs::read(..).ok()` */
function readFile(path: string): Uint8Array | undefined {
  try {
    return NodeFs.readFileSync(path);
  } catch {
    return undefined;
  }
}

/** crates/wonderd/src/relay.rs read_status */
export function readStatus(dataDir: string): RelayStatus {
  const bytes = readFile(NodePath.join(dataDir, STATUS_FILE));
  if (bytes === undefined) return DEFAULT_STATUS;
  const parsed = Decode.fromSlice(RelayStatusDe, bytes);
  return Result.isSuccess(parsed) ? parsed.success : DEFAULT_STATUS;
}

/** The `io::Error` of the relay's file writes. */
export class RelayFileError extends Schema.TaggedError<RelayFileError>()("RelayFileError", {
  message: Schema.String,
}) {}

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** `std::fs::remove_file(..)` with its result dropped. */
function removeFile(path: string): void {
  NodeFs.rmSync(path, { force: true });
}

/** crates/wonderd/src/relay.rs write_private: replaces `name` in `dataDir` atomically with a 0600 file. */
function writePrivateSync(dataDir: string, name: string, bytes: Uint8Array): Result.Result<string, RelayFileError> {
  const path = NodePath.join(dataDir, name);
  const temporary = NodePath.join(dataDir, `.tmp${NodeCrypto.randomBytes(6).toString("hex")}`);
  try {
    const file = NodeFs.openSync(temporary, "wx", 0o600);
    try {
      NodeFs.writeSync(file, bytes);
      NodeFs.fsyncSync(file);
    } finally {
      NodeFs.closeSync(file);
    }
    NodeFs.renameSync(temporary, path);
    return Result.succeed(path);
  } catch (cause) {
    removeFile(temporary);
    return Result.fail(new RelayFileError({ message: messageOf(cause) }));
  }
}

const utf8 = new TextEncoder();

function writeStatusSync(dataDir: string, status: RelayStatus): Result.Result<string, RelayFileError> {
  const text = Serde.toStringOrdered({
    enabled: status.enabled,
    state: status.state,
    label: status.label ?? null,
    origin: status.origin ?? null,
    detail: status.detail ?? null,
  });
  return writePrivateSync(dataDir, STATUS_FILE, utf8.encode(text));
}

/** crates/wonderd/src/relay.rs write_status */
export const writeStatus = (dataDir: string, status: RelayStatus): Effect.Effect<void, RelayFileError> =>
  Effect.suspend(() => Effect.asVoid(Effect.fromResult(writeStatusSync(dataDir, status))));

/** crates/wonderd/src/relay.rs FileStamp: identifies one version of a file; replaced atomically, it gets a new inode. */
interface FileStamp {
  readonly modifiedMs: number;
  readonly length: number;
  readonly inode: number;
}

function fileStamp(path: string): FileStamp | undefined {
  try {
    const metadata = NodeFs.statSync(path);
    return { modifiedMs: metadata.mtimeMs, length: metadata.size, inode: metadata.ino };
  } catch {
    return undefined;
  }
}

const sameStamp = (left: FileStamp | undefined, right: FileStamp | undefined): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.modifiedMs === right.modifiedMs && left.length === right.length && left.inode === right.inode;

const originCache: Array<{ readonly path: string; readonly stamp: FileStamp | undefined; readonly origin: string | undefined }> = [];

/**
 * crates/wonderd/src/relay.rs relay_origin. The relay origin, when the relay is on. Every request
 * through the auth middleware asks, so the parsed file is kept until it changes on disk.
 */
export function relayOrigin(dataDir: string): string | undefined {
  const path = NodePath.join(dataDir, STATUS_FILE);
  const stamp = fileStamp(path);
  const cached = originCache.find((entry) => entry.path === path && sameStamp(entry.stamp, stamp));
  if (cached !== undefined) return cached.origin;
  const status = readStatus(dataDir);
  const origin = status.enabled ? status.origin : undefined;
  for (let index = originCache.length - 1; index >= 0; index -= 1) {
    if (originCache[index]!.path === path) originCache.splice(index, 1);
  }
  // Tests use many data directories; a host uses one.
  if (originCache.length >= 64) originCache.shift();
  originCache.push({ path, stamp, origin });
  return origin;
}

/** crates/wonderd/src/relay.rs authority_host */
export const authorityHost = Origins.authorityHost;

/** crates/wonderd/src/relay.rs relay_host: the relay address's host, when the relay is on. */
export function relayHost(dataDir: string): string | undefined {
  const origin = relayOrigin(dataDir);
  return origin?.startsWith("https://") === true ? authorityHost(origin.slice("https://".length)) : undefined;
}

/** crates/wonderd/src/relay.rs SEALED_PATH: the one path the relay address serves. */
export const SEALED_PATH = Origins.SEALED_PATH;

/** crates/wonderd/src/relay.rs refuses */
export const refuses = Origins.relayRefuses;

/** crates/wonderd/src/relay.rs refuses_on_relay: `refuses` for this host's relay address, checking every authority the request names. */
export function refusesOnRelay(dataDir: string, hosts: ReadonlyArray<string | undefined>, path: string): boolean {
  if (path === SEALED_PATH || hosts.every((host) => host === undefined)) return false;
  const relay = relayHost(dataDir);
  return hosts.some((host) => refuses(relay, host, path));
}

/** crates/wonderd/src/relay.rs worker_host_key: the host key as the service expects it: the raw X9.63 point, base64url (87 characters). */
export function workerHostKey(key: HostKey): string {
  const spki = key.publicKeySpki();
  return Buffer.from(spki.subarray(spki.length - 65)).toString("base64url");
}

/** crates/wonderd/src/relay.rs host_signature: `{ts, nonce, sig}` over `<action>|<subject>|<ts>|<nonce>`, raw `r || s`. */
function hostSignature(
  key: HostKey,
  action: string,
  subject: string,
  nowMs: number,
): Result.Result<{ readonly ts: number; readonly nonce: string; readonly sig: string }, string> {
  try {
    const privateKey = NodeCrypto.createPrivateKey({ key: Buffer.from(Lan.pkcs8Der(key)), format: "der", type: "pkcs8" });
    const nonce = NodeCrypto.randomBytes(32).toString("base64url");
    const ts = Math.trunc(nowMs / 1000);
    const signature = NodeCrypto.sign("sha256", Buffer.from(`${action}|${subject}|${ts}|${nonce}`, "utf8"), {
      key: privateKey,
      dsaEncoding: "ieee-p1363",
    });
    return Result.succeed({ ts, nonce, sig: signature.toString("base64url") });
  } catch {
    return Result.fail("host key cannot sign");
  }
}

/** crates/wonderd/src/relay.rs Connected */
export type Connected =
  | { readonly _tag: "Token"; readonly token: string; readonly origin: string }
  /** `410 relay_gone`: off until a phone hands over a new grant. */
  | { readonly _tag: "Gone" }
  /** `503 relay_full`: existing tunnels keep working; creation waits. */
  | { readonly _tag: "Full"; readonly afterMs: number }
  /** The service refused the grant (expired, used, another key). A lost reply may have redeemed it, so the next try goes without it. */
  | { readonly _tag: "GrantRefused" }
  /** The service refused this host in a way only the owner can fix (a new grant); retrying cannot help. */
  | { readonly _tag: "Refused"; readonly detail: string }
  /** `detail`: what the relay shows meanwhile, when it is more than "can't reach the service". */
  | { readonly _tag: "Retry"; readonly afterMs: number; readonly detail?: string | undefined };

/** crates/wonderd/src/relay.rs Worker::disable's `Err(String)`: what the owner should know. */
export class WorkerError extends Schema.TaggedError<WorkerError>()("WorkerError", {
  message: Schema.String,
}) {}

/** `value.trim().parse::<u64>()` seconds of a `Retry-After`, in milliseconds; undefined when it is not a `u64`. */
export function retryAfterMs(header: string | undefined): number | undefined {
  const value = (header ?? "").trim();
  if (!/^\+?[0-9]+$/.test(value)) return undefined;
  const seconds = BigInt(value);
  return seconds <= 0xffff_ffff_ffff_ffffn ? Number(seconds) * 1000 : undefined;
}

interface WorkerReply {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  /** The service's clock (`Date`), when it sent one. */
  readonly dateMs: number | undefined;
  readonly body: unknown;
}

/** An HTTP `Date` header in milliseconds, or undefined. */
function dateMs(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const parsed = Date.parse(header);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** What a non-200 connect reply means for the supervisor, and what the owner is told meanwhile. */
function refusal(reply: WorkerReply, error: string | undefined, withGrant: boolean, sentMs: number): Connected {
  const retry = (afterMs: number, detail?: string): Connected =>
    detail === undefined ? { _tag: "Retry", afterMs } : { _tag: "Retry", afterMs, detail };
  if (reply.status === 410) return { _tag: "Gone" };
  if (reply.status === 503 && error === "relay_full") return { _tag: "Full", afterMs: reply.retryAfterMs ?? FULL_RETRY_MS };
  // A replayed or concurrent proof is retried with a fresh one.
  if ((reply.status === 403 && error === "replayed_proof") || (reply.status === 503 && error === "relay_busy")) {
    return retry(1000);
  }
  if (reply.status >= 400 && reply.status <= 499 && withGrant) return { _tag: "GrantRefused" };
  if (reply.status === 403 && error === "invalid_proof") {
    // The service checks the signature and that `ts` is within a minute of its clock; its `Date` tells the two apart.
    const offMs = reply.dateMs === undefined ? 0 : Math.abs(sentMs - reply.dateMs);
    if (offMs > PROOF_WINDOW_MS) return retry(TEMPORARY_RETRY_MS, clockMessage(Math.max(1, Math.round(offMs / 60_000))));
    return { _tag: "Refused", detail: KEY_MISMATCH_MESSAGE };
  }
  if (reply.status === 403 && error === "grant_required") return { _tag: "Refused", detail: GRANT_REQUIRED_MESSAGE };
  if (reply.status >= 500 || reply.status === 429) return retry(reply.retryAfterMs ?? TEMPORARY_RETRY_MS);
  return retry(reply.retryAfterMs ?? TEMPORARY_RETRY_MS, refusedMessage(reply.status, error));
}

/** crates/wonderd/src/relay.rs Worker: the relay service's endpoints. */
export class Worker {
  readonly base: string;

  constructor(base: string) {
    this.base = base.replace(/\/+$/, "");
  }

  /** One signed POST; undefined when no answer came. */
  private post(url: string, body: Serde.Writable): Effect.Effect<WorkerReply | undefined> {
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.bodyText(Serde.toStringSorted(body), "application/json"),
    );
    return Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const response = yield* http.execute(request);
      // `response.json().await.unwrap_or_default()`
      const parsed: unknown = yield* Effect.orElseSucceed(response.json, () => null);
      const reply: WorkerReply = {
        status: response.status,
        retryAfterMs: retryAfterMs(response.headers["retry-after"]),
        dateMs: dateMs(response.headers["date"]),
        body: parsed,
      };
      return reply;
    }).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(FetchHttpClient.layer),
      Effect.timeoutOrElse({ duration: WORKER_TIMEOUT_MS, orElse: () => Effect.undefined }),
      Effect.orElseSucceed(() => undefined),
    );
  }

  /** crates/wonderd/src/relay.rs Worker::connect */
  connect(key: HostKey, label: string, grant: string | undefined): Effect.Effect<Connected> {
    return Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
      const signed = hostSignature(key, "relay-connect", label, nowMs);
      const retry = (afterMs: number): Connected => ({ _tag: "Retry", afterMs });
      if (Result.isFailure(signed)) return Effect.succeed(retry(TEMPORARY_RETRY_MS));
      const body = { ...signed.success, ...(grant === undefined ? {} : { grant }) };
      return Effect.flatMap(this.post(`${this.base}/v1/relay/hosts/${label}/connect`, body), (reply) => {
        if (reply === undefined) return Effect.succeed(retry(TEMPORARY_RETRY_MS));
        const field = (name: string): string | undefined => {
          const value =
            typeof reply.body === "object" && reply.body !== null && !Array.isArray(reply.body)
              ? (reply.body as { readonly [key: string]: unknown })[name]
              : undefined;
          return typeof value === "string" ? value : undefined;
        };
        const error = field("error");
        if (reply.status === 200) {
          const token = field("token");
          const origin = field("origin");
          // The address becomes the origin this host trusts for the relay, so only this label's own address is taken from a reply.
          if (token !== undefined && origin !== undefined && token !== "" && ownAddress(label, origin)) {
            return Effect.succeed<Connected>({ _tag: "Token", token, origin });
          }
          return Effect.as(log("Warn", "relay_connect_unusable", { status: 200 }), retry(TEMPORARY_RETRY_MS));
        }
        // Every refusal is logged with its status and error code, never the token or the proof.
        return Effect.as(
          log("Warn", "relay_connect_refused", { status: reply.status, error: error ?? null, grant: grant !== undefined }),
          refusal(reply, error, grant !== undefined, nowMs),
        );
      });
    });
  }

  /** crates/wonderd/src/relay.rs Worker::disable: deletes this host's tunnel and address. Already gone counts as done. */
  disable(key: HostKey, label: string): Effect.Effect<void, WorkerError> {
    return Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
      const signed = hostSignature(key, "relay-disable", label, nowMs);
      if (Result.isFailure(signed)) return Effect.fail(new WorkerError({ message: signed.failure }));
      return Effect.flatMap(this.post(`${this.base}/v1/relay/hosts/${label}/disable`, signed.success), (reply) =>
        reply !== undefined && [200, 404, 410].includes(reply.status)
          ? Effect.void
          : Effect.fail(new WorkerError({ message: RETRYING_MESSAGE })),
      );
    });
  }
}

/** crates/wonderd/src/relay.rs Timing: restart pacing after `cloudflared` exits, and a cap on the service's `Retry-After` (tests shrink both). */
export interface Timing {
  readonly restartMinMs: number;
  readonly restartMaxMs: number;
  /** A run at least this long resets the restart delay. */
  readonly stableAfterMs: number;
  readonly retryCapMs: number;
}

/** `Timing::default()` */
export const defaultTiming = (): Timing => ({
  restartMinMs: 1000,
  restartMaxMs: 60_000,
  stableAfterMs: 60_000,
  retryCapMs: 3_600_000,
});

/** crates/wonderd/src/relay.rs Supervisor */
export interface Supervisor {
  readonly dataDir: string;
  readonly cloudflared: Cloudflared;
  readonly worker: Worker;
  readonly hostKey: HostKey;
  readonly label: string;
  readonly timing: Timing;
  /** Fetches the pinned `cloudflared` once the owner agreed; undefined: the owner installs it (as in Rust). */
  readonly installer?: Managed.Installer | undefined;
}

/** crates/wonderd/src/relay.rs cloudflared_args. The token stays in the 0600 file, out of `ps`. */
export const cloudflaredArgs = (tokenFile: string): ReadonlyArray<string> => [
  "tunnel",
  "--no-autoupdate",
  "run",
  "--token-file",
  tokenFile,
];

/** The supervisor's stop signal: Rust's `watch::Receiver<bool>`, which only ever goes to `true`. */
export type Stop = Deferred.Deferred<void>;
export const makeStop = (): Stop => Deferred.makeUnsafe<void>();
/** `stop.send(true)` */
export const sendStop = (stop: Stop): Effect.Effect<void> => Effect.asVoid(Deferred.succeed(stop, undefined));

/** crates/wonderd/src/relay.rs Supervisor::log */
const log = (severity: "Info" | "Warn", event: string, fields: Record<string, unknown> = {}): Effect.Effect<void> =>
  (severity === "Warn" ? Effect.logWarning(event) : Effect.logInfo(event)).pipe(Effect.annotateLogs(fields));

/** crates/wonderd/src/relay.rs Supervisor::persist */
function persist(
  relay: Supervisor,
  state: RelayState,
  origin: string | undefined,
  detail: string | undefined,
): Result.Result<string, RelayFileError> {
  return writeStatusSync(relay.dataDir, {
    enabled: state !== "off",
    state,
    label: state !== "off" ? relay.label : undefined,
    origin,
    detail,
  });
}

/** crates/wonderd/src/relay.rs Supervisor::publish: a status that could not be written is logged, never fatal. */
const publish = (relay: Supervisor, state: RelayState, origin: string | undefined, detail: string | undefined) =>
  Effect.suspend(() => {
    const written = persist(relay, state, origin, detail);
    return Result.isFailure(written)
      ? log("Warn", "relay_status_write_failed", { error: written.failure.message })
      : Effect.void;
  });

/** Why `cloudflared` could not be started: the `io::Error` of run_tunnel. */
class TunnelError extends Schema.TaggedError<TunnelError>()("TunnelError", { message: Schema.String }) {}

/** How long a replacement `cloudflared` may take to register before the swap is given up and the running one kept. */
const SWAP_TIMEOUT_MS = 120_000;

/** One running `cloudflared`. */
interface Connector {
  readonly binary: string;
  readonly started: number;
  /** Completes once the edge accepted one of its connections. */
  readonly registered: Deferred.Deferred<void>;
  /** Its run time in ms once it exited, or why it could not start. */
  readonly ended: Deferred.Deferred<number, TunnelError>;
  /** SIGKILL, then waits for it to be gone (Rust: `child.kill().await`). */
  readonly kill: Effect.Effect<void>;
}

/** Starts `binary` on the token file; registration writes `ready` there and then (the next thing it does may be to exit). */
const spawnConnector = (
  relay: Supervisor,
  binary: string,
  tokenFile: string,
  origin: string | undefined,
  fork: <A, E>(effect: Effect.Effect<A, E>) => void,
  onRegistered: Effect.Effect<void>,
): Connector => {
  const registered = Deferred.makeUnsafe<void>();
  const ended = Deferred.makeUnsafe<number, TunnelError>();
  const child = NodeChildProcess.spawn(binary, [...cloudflaredArgs(tokenFile)], { stdio: ["ignore", "ignore", "pipe"] });
  const started = performance.now();
  let gone = false;
  child.once("spawn", () => fork(log("Info", "relay_cloudflared_started", { binary })));
  child.once("error", (cause) => {
    gone = true;
    Deferred.doneUnsafe(ended, Exit.fail(new TunnelError({ message: messageOf(cause) })));
  });
  const lines = NodeReadline.createInterface({ input: child.stderr });
  lines.on("line", (line) => {
    if (!Deferred.isDoneUnsafe(registered) && line.includes(REGISTERED_LINE)) {
      const written = persist(relay, "ready", origin, undefined);
      if (Result.isFailure(written)) fork(log("Warn", "relay_status_write_failed", { error: written.failure.message }));
      Deferred.doneUnsafe(registered, Exit.void);
      fork(onRegistered);
    }
  });
  child.once("exit", (code) => {
    gone = true;
    lines.close();
    fork(log("Warn", "relay_cloudflared_exited", { code, binary }));
    Deferred.doneUnsafe(ended, Exit.succeed(performance.now() - started));
  });
  const kill = Effect.callback<void>((killed) => {
    lines.close();
    if (gone) {
      killed(Effect.void);
      return;
    }
    child.once("exit", () => killed(Effect.void));
    child.once("error", () => killed(Effect.void));
    child.kill("SIGKILL");
  });
  return { binary, started, registered, ended, kill };
};

/**
 * crates/wonderd/src/relay.rs Supervisor::run_tunnel. Records the address, writes the token and
 * runs `cloudflared` until it exits (its run time in ms) or `stop` fires (undefined, after killing
 * it). The address is on disk before the tunnel can carry a request, so the relay gate knows it
 * from the first one. Interrupting this kills the child too (Rust: `kill_on_drop`).
 *
 * `upgrade`, when given, completes with a newer `cloudflared`: it is started beside the running one
 * on the same token, and the old one is stopped only once the new one registered, so the relay
 * address never goes without a connector (T3's no-gap swap). A replacement that exits or does not
 * register in time is stopped and the old one keeps running.
 */
const runTunnel = Effect.fn("relay.runTunnel")(function* (
  relay: Supervisor,
  binary: string,
  token: string,
  origin: string | undefined,
  stop: Stop,
  upgrade: Deferred.Deferred<string> | undefined,
  onRegistered: (binary: string) => Effect.Effect<void>,
) {
  const persisted = persist(relay, "starting", origin, undefined);
  if (Result.isFailure(persisted)) return yield* new TunnelError({ message: persisted.failure.message });
  const tokenFile = writePrivateSync(relay.dataDir, TOKEN_FILE, utf8.encode(token));
  if (Result.isFailure(tokenFile)) return yield* new TunnelError({ message: tokenFile.failure.message });
  const run = Effect.runForkWith(yield* Effect.context<never>());
  const fork = <A, E>(effect: Effect.Effect<A, E>): void => {
    run(effect);
  };
  const live = new Set<Connector>();
  const spawn = (path: string): Connector => {
    const connector = spawnConnector(relay, path, tokenFile.success, origin, fork, onRegistered(path));
    live.add(connector);
    return connector;
  };
  const retire = (connector: Connector) =>
    Effect.andThen(connector.kill, Effect.sync(() => live.delete(connector)));
  const stopped = Effect.as(Deferred.await(stop), { _tag: "Stop" } as const);
  return yield* Effect.gen(function* () {
    let active = spawn(binary);
    let pending = upgrade;
    for (;;) {
      const event = yield* Effect.raceFirst(
        Effect.raceFirst(
          Effect.map(Deferred.await(active.ended), (ranMs) => ({ _tag: "Exited", ranMs }) as const),
          stopped,
        ),
        pending === undefined ? Effect.never : Effect.map(Deferred.await(pending), (next) => ({ _tag: "Upgrade", next }) as const),
      );
      if (event._tag === "Stop") return undefined;
      if (event._tag === "Exited") return event.ranMs;
      pending = undefined;
      if (event.next === active.binary) continue;
      const next = spawn(event.next);
      yield* log("Info", "relay_cloudflared_swap_started", { from: active.binary, to: next.binary });
      const swapped = yield* Effect.raceFirst(
        Effect.raceFirst(
          Effect.as(Deferred.await(next.registered), "registered" as const),
          Effect.as(Effect.result(Deferred.await(next.ended)), "failed" as const),
        ),
        Effect.raceFirst(
          Effect.as(Effect.result(Deferred.await(active.ended)), "old-exited" as const),
          Effect.as(stopped, "stop" as const),
        ),
      ).pipe(Effect.timeoutOrElse({ duration: SWAP_TIMEOUT_MS, orElse: () => Effect.succeed("failed" as const) }));
      if (swapped === "stop") return undefined;
      if (swapped === "failed") {
        yield* retire(next);
        yield* log("Warn", "relay_cloudflared_swap_failed", { to: next.binary });
        continue;
      }
      // Registered, or the old one exited while the new one was starting: either way the new one carries on.
      const previous = active;
      active = next;
      yield* retire(previous);
      yield* log("Info", "relay_cloudflared_swapped", { to: next.binary });
    }
  }).pipe(Effect.ensuring(Effect.suspend(() => Effect.forEach([...live], retire, { discard: true }))));
});

/**
 * crates/wonderd/src/relay.rs Supervisor::run. Runs the relay until it is turned off (`410`) or
 * `stop` fires. `grant` is the phone's one-time grant when turning the relay on; a restart passes
 * undefined.
 */
export const run = Effect.fn("relay.run")(function* (relay: Supervisor, initialGrant: string | undefined, stop: Stop) {
  const { timing } = relay;
  let grant = initialGrant;
  let origin = grant === undefined ? readStatus(relay.dataDir).origin : undefined;
  let delayMs = timing.restartMinMs;
  /** The pinned `cloudflared`'s path once it is installed beside an older managed one that is running. */
  let upgrade: Deferred.Deferred<string> | undefined;
  /** Older managed releases are pruned once, after the pinned one registered (T3: only once the pin has connected). */
  let pruned = false;
  yield* publish(relay, "starting", origin, undefined);
  for (;;) {
    if (yield* Deferred.isDone(stop)) break;
    const outcome = yield* Effect.raceFirst(
      Effect.map(relay.worker.connect(relay.hostKey, relay.label, grant), (connected): Connected | undefined => connected),
      Effect.as(Deferred.await(stop), undefined),
    );
    if (outcome === undefined) break;
    let waitMs: number;
    if (outcome._tag === "Token") {
      grant = undefined;
      origin = outcome.origin;
      // Looked up per start, so installing it and running `cupola relay on` again is enough. The
      // address stays recorded, and a retry needs no new grant.
      let found = findCloudflared(relay.cloudflared, relay.installer);
      if (found === undefined) {
        const installer = relay.installer;
        const answer = installer?.asset === undefined ? "decline" : Managed.readAnswer(relay.dataDir);
        if (installer === undefined || answer !== "install") {
          // Asked first: the owner answers on the computer, the phone or the extension (`/api/v1/relay/cloudflared`).
          yield* publish(relay, "unavailable", origin, answer === undefined ? CLOUDFLARED_QUESTION : NO_CLOUDFLARED_MESSAGE);
          yield* log("Warn", "relay_cloudflared_missing", { asked: answer === undefined });
          return readStatus(relay.dataDir);
        }
        yield* publish(relay, "starting", origin, INSTALLING_MESSAGE);
        const installed = yield* Effect.raceFirst(
          Effect.map(Effect.result(installer.install), (result) => ({ _tag: "Done", result }) as const),
          Effect.as(Deferred.await(stop), { _tag: "Stop" } as const),
        );
        if (installed._tag === "Stop") break;
        if (Result.isFailure(installed.result)) {
          yield* log("Warn", "relay_cloudflared_install_failed", { reason: installed.result.failure.reason });
          yield* publish(relay, "unavailable", origin, installFailedMessage(installed.result.failure.message));
          return readStatus(relay.dataDir);
        }
        yield* log("Info", "relay_cloudflared_installed", { version: Managed.PINNED_VERSION });
        found = installed.result.success;
      }
      // An older managed copy runs now; the pinned one is fetched beside it and swapped in once it registers.
      if (upgrade === undefined && relay.installer?.asset !== undefined && isOlderManaged(found)) {
        const next = Deferred.makeUnsafe<string>();
        upgrade = next;
        yield* Effect.forkChild(
          Effect.flatMap(Effect.result(relay.installer.install), (result) =>
            Result.isSuccess(result)
              ? Deferred.succeed(next, result.success.path)
              : log("Warn", "relay_cloudflared_update_failed", { reason: result.failure.reason }),
          ),
        );
      }
      const ran = yield* Effect.result(
        runTunnel(relay, found.path, outcome.token, origin, stop, upgrade, (binary) =>
          Effect.suspend(() => {
            const pinned = relay.installer?.managed();
            if (pruned || relay.installer === undefined || !isPinned(pinned) || binary !== pinned?.path) return Effect.void;
            pruned = true;
            return relay.installer.prune;
          }),
        ),
      );
      if (Result.isFailure(ran)) {
        yield* log("Warn", "relay_cloudflared_failed", { error: ran.failure.message });
        yield* publish(relay, "unavailable", origin, `The relay could not start: ${ran.failure.message}`);
        waitMs = timing.restartMaxMs;
      } else if (ran.success === undefined) {
        break;
      } else {
        if (ran.success >= timing.stableAfterMs) delayMs = timing.restartMinMs;
        waitMs = delayMs;
        delayMs = Math.min(delayMs * 2, timing.restartMaxMs);
        yield* publish(relay, "starting", origin, RECONNECTING_MESSAGE);
      }
    } else if (outcome._tag === "Gone") {
      removeFile(NodePath.join(relay.dataDir, TOKEN_FILE));
      yield* publish(relay, "off", undefined, OFF_MESSAGE);
      yield* log("Info", "relay_gone");
      return readStatus(relay.dataDir);
    } else if (outcome._tag === "Full") {
      yield* publish(relay, "unavailable", origin, FULL_MESSAGE);
      waitMs = outcome.afterMs;
    } else if (outcome._tag === "GrantRefused") {
      grant = undefined;
      waitMs = 0;
    } else if (outcome._tag === "Refused") {
      // Kept on with its label, so `relay.status` says why; the next host start asks once more.
      removeFile(NodePath.join(relay.dataDir, TOKEN_FILE));
      yield* publish(relay, "unavailable", origin, outcome.detail);
      return readStatus(relay.dataDir);
    } else {
      yield* publish(relay, "unavailable", origin, outcome.detail ?? RETRYING_MESSAGE);
      waitMs = outcome.afterMs;
    }
    const stopped = yield* Deferred.await(stop).pipe(
      Effect.as(true),
      Effect.timeoutOrElse({ duration: Math.min(waitMs, timing.retryCapMs), orElse: () => Effect.succeed(false) }),
    );
    if (stopped) break;
  }
  removeFile(NodePath.join(relay.dataDir, TOKEN_FILE));
  yield* publish(relay, "stopped", origin, undefined);
  return readStatus(relay.dataDir);
});

/**
 * crates/wonderd/src/relay.rs SETTINGS_FILE. The owner's choice, made on this computer
 * (`cupola relay on|off`): while it is off the host runs no tunnel and a phone cannot turn the
 * relay on.
 */
export const SETTINGS_FILE = "relay-settings.json";

/** Shown while the owner allowed the relay but no phone has handed over a grant. */
export const WAITING_MESSAGE = "Turn on Reach from anywhere on your iPhone to finish.";
/** A phone tried to turn the relay on before the owner allowed it here. */
export const NOT_ALLOWED_MESSAGE = "The relay is off on this computer. Turn it on in Settings → Connections → Reach from anywhere in Cupola there first.";
export const NO_CLOUDFLARED_MESSAGE =
  "The relay needs Cloudflare's cloudflared on this computer. Install it (for example `brew install cloudflared`), then turn the relay on in Settings → Connections → Reach from anywhere in Cupola.";
/** The one question the owner answers before Cupola downloads anything (`/api/v1/relay/cloudflared`). */
export const CLOUDFLARED_QUESTION =
  `The relay needs Cloudflare's cloudflared on this computer. Download version ${Managed.PINNED_VERSION} from Cloudflare now? Cupola checks it against a known checksum and keeps it in its own folder.`;
export const INSTALLING_MESSAGE = "Downloading Cloudflare's cloudflared for the relay.";
/** The install did not happen; `reason` is the installer's plain-words message. */
export const installFailedMessage = (reason: string): string =>
  `Cupola could not install cloudflared: ${reason}. Try again, or install it yourself and turn the relay on in Settings → Connections → Reach from anywhere in Cupola.`;

/** crates/wonderd/src/relay.rs RelaySettings */
export interface RelaySettings {
  readonly allowed: boolean;
}

const RelaySettingsDe = Schema.Struct({ allowed: Schema.Boolean });

/** crates/wonderd/src/relay.rs read_settings */
export function readSettings(dataDir: string): RelaySettings {
  const bytes = readFile(NodePath.join(dataDir, SETTINGS_FILE));
  if (bytes === undefined) return { allowed: false };
  const parsed = Decode.fromSlice(RelaySettingsDe, bytes);
  return Result.isSuccess(parsed) ? parsed.success : { allowed: false };
}

/**
 * A data folder whose relay was turned on before `relay-settings.json` existed (`relay.json`
 * enabled with a valid label, no settings file) counts as allowed: the file is written once, so an
 * update keeps the relay on. True when it wrote the file.
 */
export function adoptLegacySettings(dataDir: string): Result.Result<boolean, RelayFileError> {
  if (NodeFs.existsSync(NodePath.join(dataDir, SETTINGS_FILE))) return Result.succeed(false);
  const status = readStatus(dataDir);
  if (!status.enabled || status.label === undefined || !validLabel(status.label)) return Result.succeed(false);
  const written = writePrivateSync(dataDir, SETTINGS_FILE, utf8.encode(Serde.toStringOrdered({ allowed: true })));
  return Result.isFailure(written) ? Result.fail(written.failure) : Result.succeed(true);
}

/** crates/wonderd/src/relay.rs write_settings */
export const writeSettings = (dataDir: string, settings: RelaySettings): Effect.Effect<void, RelayFileError> =>
  Effect.suspend(() =>
    Effect.asVoid(
      Effect.fromResult(
        writePrivateSync(dataDir, SETTINGS_FILE, utf8.encode(Serde.toStringOrdered({ allowed: settings.allowed }))),
      ),
    ),
  );

/** crates/wonderd/src/relay.rs RelayView: what `relay.status` reports: the owner's choice and the tunnel's state. */
export interface RelayView {
  readonly allowed: boolean;
  readonly enabled: boolean;
  readonly state: RelayState;
  readonly origin: string | undefined;
  readonly detail: string | undefined;
}

/** crates/wonderd/src/relay.rs view */
export function view(dataDir: string): RelayView {
  const allowed = readSettings(dataDir).allowed;
  const status = readStatus(dataDir);
  return {
    allowed,
    enabled: status.enabled,
    state: status.state,
    origin: status.enabled ? status.origin : undefined,
    detail: status.detail ?? (allowed && !status.enabled ? WAITING_MESSAGE : undefined),
  };
}

/** `Json(view)`: the struct's fields in order, `None` as `null`. */
export const viewWire = (shown: RelayView): Serde.Writable => ({
  allowed: shown.allowed,
  enabled: shown.enabled,
  state: shown.state,
  origin: shown.origin ?? null,
  detail: shown.detail ?? null,
});

/** crates/wonderd/src/relay.rs valid_label: a service label: 26 base32 characters, as `services/push` issues them. */
export function validLabel(label: string): boolean {
  return /^[a-z2-7]{26}$/.test(label);
}

/**
 * crates/wonderd/src/relay.rs own_address. Whether `origin` is the relay address the service
 * issues for `label`: `https://r-<label>.<zone>` with a plain DNS zone, no port, path or userinfo.
 */
export function ownAddress(label: string, origin: string): boolean {
  const prefix = `https://r-${label}.`;
  if (!origin.startsWith(prefix)) return false;
  const zone = origin.slice(prefix.length);
  return (
    validLabel(label) &&
    zone.includes(".") &&
    zone.split(".").every((part) => /^[a-z0-9-]{1,63}$/.test(part) && !part.startsWith("-") && !part.endsWith("-"))
  );
}

/** crates/wonderd/src/relay.rs valid_grant: a one-time grant: 32 random bytes, base64url (the service's `secret`). */
export function validGrant(grant: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(grant);
}

/** `Path::is_file` */
function isFile(path: string): boolean {
  try {
    return NodeFs.statSync(path).isFile();
  } catch {
    return false;
  }
}

/** crates/wonderd/src/relay.rs Cloudflared: where to look for `cloudflared`: one named path, or a list of directories. */
export class Cloudflared {
  private readonly named: string | undefined;
  private readonly dirs: ReadonlyArray<string>;
  private readonly fileName: string;

  private constructor(named: string | undefined, dirs: ReadonlyArray<string>, fileName: string) {
    this.named = named;
    this.dirs = dirs;
    this.fileName = fileName;
  }

  /** `Cloudflared::default()`: nowhere. */
  static none(): Cloudflared {
    return new Cloudflared(undefined, [], "cloudflared");
  }

  /** Exactly this path (`WONDER_CLOUDFLARED`). */
  static at(path: string): Cloudflared {
    return new Cloudflared(path, [], "cloudflared");
  }

  /** The first `cloudflared` (on Windows, `cloudflared.exe`) in these directories. */
  static search(dirs: ReadonlyArray<string>, fileName = "cloudflared"): Cloudflared {
    return new Cloudflared(undefined, dirs, fileName);
  }

  /** Whether one path was named: the owner's choice, never replaced by a download. */
  get isNamed(): boolean {
    return this.named !== undefined;
  }

  /** The binary as it is now on disk. */
  find(): string | undefined {
    if (this.named !== undefined) return isFile(this.named) ? this.named : undefined;
    return this.dirs.filter((dir) => dir !== "").map((dir) => NodePath.join(dir, this.fileName)).find(isFile);
  }
}

/**
 * The `cloudflared` the relay runs: the named one (`WONDER_CLOUDFLARED`) if any, else Cupola's
 * managed copy, else one the owner installed (`PATH`, Homebrew, `/usr/bin`).
 */
export function findCloudflared(cloudflared: Cloudflared, installer: Managed.Installer | undefined): Managed.Found | undefined {
  const own = cloudflared.find();
  if (cloudflared.isNamed) return own === undefined ? undefined : { path: own, source: "override", version: undefined };
  const managed = installer?.managed();
  if (managed !== undefined) return managed;
  return own === undefined ? undefined : { path: own, source: "path", version: undefined };
}

const isPinned = (found: Managed.Found | undefined): boolean =>
  found?.source === "managed" && found.version === Managed.PINNED_VERSION;
const isOlderManaged = (found: Managed.Found): boolean =>
  found.source === "managed" && found.version !== undefined && Managed.compareVersions(found.version, Managed.PINNED_VERSION) < 0;

/** crates/wonderd/src/relay.rs Environment: where the host finds `cloudflared` and the relay service. */
export interface Environment {
  readonly cloudflared: Cloudflared;
  readonly worker: string;
  readonly timing: Timing;
  /**
   * The pinned release for this computer, which the host may download with the owner's agreement.
   * Absent: no download is offered and a missing `cloudflared` is the owner's to install (Rust's
   * behavior; also when `WONDER_CLOUDFLARED` names one). `asset` undefined: none published here.
   */
  readonly install?: { readonly platform: string; readonly arch: string; readonly asset: Managed.ReleaseAsset | undefined } | undefined;
}

/** crates/wonderd/src/relay.rs Environment::disabled: no `cloudflared` and no service, for hosts in tests. */
export const environmentDisabled = (): Environment => ({
  cloudflared: Cloudflared.none(),
  worker: "",
  timing: defaultTiming(),
});

/** crates/wonderd/src/push.rs OFFICIAL_ENDPOINT */
const OFFICIAL_PUSH_ENDPOINT = "https://wonder-push.saimun-shahee.workers.dev";

/** crates/wonderd/src/push.rs endpoint: `WONDER_PUSH_ENDPOINT` or the official one, when it is a bare `https` origin. */
export function pushEndpoint(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const value = env["WONDER_PUSH_ENDPOINT"] ?? OFFICIAL_PUSH_ENDPOINT;
  if (!URL.canParse(value) || value.includes("?") || value.includes("#")) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "" && url.pathname === "/"
    ? value.replace(/\/+$/, "")
    : undefined;
}

/**
 * crates/wonderd/src/relay.rs Environment::from_env. `WONDER_CLOUDFLARED`, else `cloudflared` on
 * `PATH` or where Homebrew and Linux packages install it (a login service has a short `PATH`);
 * the service is the push service's (`WONDER_RELAY_ENDPOINT` overrides it). Unless
 * `WONDER_CLOUDFLARED` names one, the pinned release for this OS and processor may be downloaded
 * with the owner's agreement (src/cloudflared.ts).
 */
export function environmentFromEnv(env: Readonly<Record<string, string | undefined>>): Environment {
  const named = env["WONDER_CLOUDFLARED"];
  const { platform, arch } = process;
  return {
    cloudflared:
      named !== undefined
        ? Cloudflared.at(named)
        : Cloudflared.search(
            [...(env["PATH"] ?? "").split(NodePath.delimiter), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"],
            Managed.executableName(platform),
          ),
    worker: env["WONDER_RELAY_ENDPOINT"] ?? pushEndpoint(env) ?? "",
    timing: defaultTiming(),
    install: named !== undefined ? undefined : { platform, arch, asset: Managed.releaseAsset(platform, arch) },
  };
}

/** Whether the relay has a `cloudflared`, and what the owner can do about it (`GET /api/v1/relay/cloudflared`). */
export type CloudflaredState =
  /** Found; `source` says whose. */
  | "ready"
  | "installing"
  /** The last install failed; `detail` says why, and `question` may be answered again. */
  | "failed"
  /** Missing; `question` waits for the owner. */
  | "needed"
  /** The owner said no; they install it themselves, or answer `question` again. */
  | "declined"
  /** No download is offered here (none published for this computer, or `WONDER_CLOUDFLARED` names one). */
  | "manual";

export interface CloudflaredView {
  readonly state: CloudflaredState;
  readonly source: Managed.Found["source"] | undefined;
  /** The managed copy's release when one is found, else the release a download would fetch. */
  readonly version: string | undefined;
  readonly question: string | undefined;
  readonly detail: string | undefined;
}

export function cloudflaredView(dataDir: string, cloudflared: Cloudflared, installer: Managed.Installer | undefined): CloudflaredView {
  const found = findCloudflared(cloudflared, installer);
  if (found !== undefined) return { state: "ready", source: found.source, version: found.version, question: undefined, detail: undefined };
  const missing = { source: undefined, version: Managed.PINNED_VERSION } as const;
  if (installer?.asset === undefined) return { state: "manual", source: undefined, version: undefined, question: undefined, detail: NO_CLOUDFLARED_MESSAGE };
  const progress = installer.progress();
  if (progress.installing) return { ...missing, state: "installing", question: undefined, detail: INSTALLING_MESSAGE };
  if (progress.failure !== undefined) {
    return { ...missing, state: "failed", question: CLOUDFLARED_QUESTION, detail: installFailedMessage(progress.failure.message) };
  }
  return Managed.readAnswer(dataDir) === "decline"
    ? { ...missing, state: "declined", question: CLOUDFLARED_QUESTION, detail: NO_CLOUDFLARED_MESSAGE }
    : { ...missing, state: "needed", question: CLOUDFLARED_QUESTION, detail: undefined };
}

/** `Json(view)`: the fields in order, `undefined` as `null`. */
export const cloudflaredViewWire = (shown: CloudflaredView): Serde.Writable => ({
  state: shown.state,
  source: shown.source ?? null,
  version: shown.version ?? null,
  question: shown.question ?? null,
  detail: shown.detail ?? null,
});

/** Records the owner's answer (`relay-cloudflared.json`, 0600). */
export const writeAnswer = (dataDir: string, answer: Managed.Answer): Effect.Effect<void, RelayFileError> =>
  Effect.suspend(() =>
    Effect.asVoid(Effect.fromResult(writePrivateSync(dataDir, Managed.ANSWER_FILE, utf8.encode(Serde.toStringOrdered({ answer }))))),
  );

/** crates/wonderd/src/relay.rs EnableError */
export class EnableError extends Schema.TaggedError<EnableError>()("EnableError", {
  /** `NotAllowed`: the owner has not allowed the relay on this computer. */
  reason: Schema.Literals(["NotAllowed", "Invalid"]),
}) {}

/** crates/wonderd/src/relay.rs Manager::set_allowed's `Err(String)`: what the owner should know. */
export class SetAllowedError extends Schema.TaggedError<SetAllowedError>()("SetAllowedError", {
  message: Schema.String,
}) {}

/** crates/wonderd/src/relay.rs Manager: the host's relay: at most one supervisor, started and stopped here only, in the order calls arrive. */
export interface Manager {
  /** At host start: reconnect when the owner allows the relay and this computer already has an address (no grant needed). */
  readonly resume: Effect.Effect<void>;
  /**
   * The owner's choice. Turning it off stops the tunnel and keeps the label, so turning it on
   * reconnects at the same address; turning it on starts a relay that has a label and is not
   * running. The failure is a settings or status file that could not be written.
   */
  readonly setAllowed: (allowed: boolean) => Effect.Effect<RelayView, SetAllowedError>;
  /** A phone's one-time grant for `label`: (re)starts the tunnel with it. */
  readonly enable: (grant: string, label: string) => Effect.Effect<RelayView, EnableError>;
  /** Stops the tunnel, keeping the relay on: it reconnects at the same address when the host starts again. */
  readonly shutdown: Effect.Effect<void>;
  /** Whether a supervisor is running now. */
  readonly running: Effect.Effect<boolean>;
  /** The relay's `cloudflared` and the question about downloading it. */
  readonly cloudflared: Effect.Effect<CloudflaredView>;
  /**
   * The owner's answer to `CLOUDFLARED_QUESTION`. Yes downloads the pinned release: the waiting
   * relay starts and installs it, or, with no relay waiting, it is installed now in the background.
   */
  readonly answerCloudflared: (install: boolean) => Effect.Effect<CloudflaredView, RelayFileError>;
}

/** crates/wonderd/src/relay.rs Running */
interface Running {
  readonly stop: Stop;
  readonly fiber: Fiber.Fiber<RelayStatus>;
}

/**
 * crates/wonderd/src/relay.rs Manager::new. The supervisor runs in a scope of the manager's own;
 * when the surrounding scope closes the tunnel is stopped as `shutdown` stops it.
 */
export const makeManager = Effect.fn("relay.makeManager")(function* (dataDir: string, environment: Environment) {
  const mutex = yield* Semaphore.make(1);
  const tasks = yield* Scope.make();
  const installer =
    environment.install === undefined ? undefined : yield* Managed.makeInstaller({ dataDir, ...environment.install });
  let current: Running | undefined;
  const finished = (running: Running | undefined): boolean => running === undefined || running.fiber.pollUnsafe() !== undefined;

  /** crates/wonderd/src/relay.rs stop */
  const stop = Effect.suspend(() => {
    const running = current;
    current = undefined;
    return running === undefined
      ? Effect.void
      : sendStop(running.stop).pipe(Effect.andThen(Fiber.await(running.fiber)), Effect.asVoid);
  });

  /** crates/wonderd/src/relay.rs Manager::start */
  const start = Effect.fn("relay.start")(function* (label: string, grant: string | undefined) {
    if (!finished(current)) return;
    const hostKey = yield* Effect.result(HostKeyFile.hostKey(dataDir));
    if (Result.isFailure(hostKey)) {
      yield* log("Warn", "relay_host_key_unavailable", { error: hostKey.failure.message });
      return;
    }
    const supervisor: Supervisor = {
      dataDir,
      cloudflared: environment.cloudflared,
      worker: new Worker(environment.worker),
      hostKey: hostKey.success,
      label,
      timing: environment.timing,
      installer,
    };
    const stopSignal = makeStop();
    const fiber = yield* Effect.forkIn(run(supervisor, grant, stopSignal), tasks);
    current = { stop: stopSignal, fiber };
  });

  const resume = Effect.suspend(() => {
    const adopted = adoptLegacySettings(dataDir);
    return Effect.andThen(
      Result.isFailure(adopted)
        ? log("Warn", "relay_settings_adopt_failed", { error: adopted.failure.message })
        : adopted.success
          ? log("Info", "relay_settings_adopted")
          : Effect.void,
      resumeAllowed,
    );
  });

  const resumeAllowed = Effect.suspend(() => {
    const status = readStatus(dataDir);
    // On, or turned off on this computer with its label kept (`setAllowed(false)`); a `410` drops the label.
    if (!readSettings(dataDir).allowed || !(status.enabled || status.state === "off")) return Effect.void;
    const label = status.label;
    return label !== undefined && validLabel(label) ? mutex.withPermits(1)(start(label, undefined)) : Effect.void;
  });

  const setAllowed = Effect.fn("relay.setAllowed")(function* (allowed: boolean) {
    const fail = (message: string) => new SetAllowedError({ message });
    const resumes = yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        yield* Effect.mapError(writeSettings(dataDir, { allowed }), (error) => fail(error.message));
        // Also the retry after a stop the owner can fix, such as a missing `cloudflared`.
        if (allowed) return finished(current);
        yield* stop;
        const status = readStatus(dataDir);
        removeFile(NodePath.join(dataDir, TOKEN_FILE));
        // Off here stops the tunnel and keeps the label, so `cupola relay on` reconnects at the same
        // address without a phone. The service removes an unused tunnel after 10 minutes; turning
        // Reach from anywhere off on the iPhone releases the address (the next connect gets `410`).
        const kept = status.label !== undefined && validLabel(status.label) ? status.label : undefined;
        yield* Effect.mapError(writeStatus(dataDir, { ...DEFAULT_STATUS, label: kept }), (error) => fail(error.message));
        return false;
      }),
    );
    if (resumes) yield* resume;
    const shown = view(dataDir);
    // A supervisor started just now has not written yet: say it is starting, not waiting for a phone.
    return !finished(current) && (shown.state === "off" || shown.state === "stopped")
      ? { ...shown, enabled: true, state: "starting" as const, detail: undefined }
      : shown;
  });

  const enable = Effect.fn("relay.enable")(function* (grant: string, label: string) {
    if (!validGrant(grant) || !validLabel(label)) return yield* new EnableError({ reason: "Invalid" });
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        if (!readSettings(dataDir).allowed) return yield* new EnableError({ reason: "NotAllowed" });
        yield* stop;
        yield* start(label, grant);
        const shown = view(dataDir);
        // The stopped supervisor's last write is not the new one's state: say it is starting, not that it waits for a host start.
        return !finished(current) && shown.state === "stopped" ? { ...shown, enabled: true, state: "starting" as const, detail: undefined } : shown;
      }),
    );
  });

  const cloudflared = Effect.sync(() => cloudflaredView(dataDir, environment.cloudflared, installer));

  /** The owner said yes: the pinned release is installed, then a waiting relay starts with it (or says why not). */
  const installThenResume = (managed: Managed.Installer) =>
    Effect.flatMap(Effect.result(managed.install), (installed) => {
      if (Result.isSuccess(installed)) return Effect.andThen(log("Info", "relay_cloudflared_installed", { version: Managed.PINNED_VERSION }), resume);
      const failure = installed.failure;
      return Effect.andThen(
        log("Warn", "relay_cloudflared_install_failed", { reason: failure.reason }),
        mutex.withPermits(1)(
          Effect.suspend(() => {
            const status = readStatus(dataDir);
            return status.enabled && finished(current)
              ? Effect.ignore(writeStatus(dataDir, { ...status, state: "unavailable", detail: installFailedMessage(failure.message) }))
              : Effect.void;
          }),
        ),
      );
    });

  const answerCloudflared = Effect.fn("relay.answerCloudflared")(function* (install: boolean) {
    yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        yield* writeAnswer(dataDir, install ? "install" : "decline");
        yield* log("Info", "relay_cloudflared_answered", { install });
        const status = readStatus(dataDir);
        if (!install) {
          if (status.detail === CLOUDFLARED_QUESTION) yield* writeStatus(dataDir, { ...status, detail: NO_CLOUDFLARED_MESSAGE });
          return;
        }
        if (installer?.asset === undefined || findCloudflared(environment.cloudflared, installer) !== undefined) return;
        // A relay waiting for it says so now; it starts once the release is in place.
        const waiting = readSettings(dataDir).allowed && status.enabled && finished(current);
        if (waiting) yield* writeStatus(dataDir, { ...status, state: "starting", detail: INSTALLING_MESSAGE });
        yield* Effect.forkIn(installThenResume(installer), tasks, { startImmediately: true });
      }),
    );
    return cloudflaredView(dataDir, environment.cloudflared, installer);
  });

  const shutdown = mutex.withPermits(1)(stop);
  yield* Effect.addFinalizer(() => shutdown.pipe(Effect.andThen(Scope.close(tasks, Exit.void))));
  const manager: Manager = {
    resume,
    setAllowed,
    enable,
    shutdown,
    running: Effect.sync(() => !finished(current)),
    cloudflared,
    answerCloudflared,
  };
  return manager;
});
