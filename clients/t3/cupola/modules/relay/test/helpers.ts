// @effect-diagnostics nodeBuiltinImport:off -- a stand-in relay service, a stand-in cloudflared and scratch folders.
/**
 * What the Rust tests of the relay share (crates/wonderd/src/relay.rs `mod tests`): the stand-in
 * Worker (`stub_worker`), the stand-in `cloudflared` (`fake_cloudflared`), the fast timing, a
 * supervisor, a manager and `verify`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { HostKey } from "@cupola/api/protocol";
import { assert, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import * as Relay from "../src/relay.ts";

/** `(status, Retry-After seconds, body, extra headers)` */
export type Reply = readonly [status: number, retryAfter: number | undefined, body: unknown, headers?: Readonly<Record<string, string>>];

export interface Stub {
  readonly base: string;
  /** `"<action> <label>"` and the request body, in the order they arrived. */
  readonly requests: Array<readonly [path: string, body: Record<string, unknown>]>;
  readonly close: () => Promise<void>;
}

/** crates/wonderd/src/relay.rs tests::stub_worker: answers scripted replies in order and records each request body. */
export function stubWorker(replies: ReadonlyArray<Reply>): Promise<Stub> {
  const queue = [...replies];
  const requests: Stub["requests"] = [];
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const matched = /^\/v1\/relay\/hosts\/([^/]+)\/([^/]+)$/.exec(request.url ?? "");
      if (matched === null || request.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      requests.push([`${matched[2]} ${matched[1]}`, JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>]);
      const [status, retryAfter, body, headers] = queue.shift() ?? [503, 0, { error: "exhausted" }];
      response
        .writeHead(status, {
          "content-type": "application/json",
          ...(retryAfter === undefined ? {} : { "retry-after": String(retryAfter) }),
          ...headers,
        })
        .end(JSON.stringify(body));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      resolve({
        base: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

/**
 * crates/wonderd/src/relay.rs tests::fake_cloudflared: records its argv, the token file's mode and
 * contents, announces a registered connection, then exits 1 after `runMs` or, with undefined, runs
 * until killed.
 */
export function fakeCloudflared(dir: string, runMs: number | undefined): { readonly binary: string; readonly record: string } {
  const record = NodePath.join(dir, "cloudflared-runs.log");
  const binary = NodePath.join(dir, "cloudflared");
  const script =
    "#!/bin/sh\n" +
    'token_file="$5"\n' +
    'if [ -n "$(find "$token_file" -perm 600)" ]; then mode=600; ' +
    'else mode=$(ls -l "$token_file" | cut -c1-10); fi\n' +
    `printf 'argv=%s|%s|%s|%s|%s mode=%s token=%s\\n' "$1" "$2" "$3" "$4" "$5" ` +
    `"$mode" "$(cat "$token_file")" >> '${record}'\n` +
    "echo 'INF Registered tunnel connection connIndex=0 protocol=quic' >&2\n" +
    `${runMs === undefined ? "exec sleep 600" : `sleep ${runMs / 1000}\nexit 1`}\n`;
  NodeFs.writeFileSync(binary, script, { mode: 0o755 });
  return { binary, record };
}

/** crates/wonderd/src/relay.rs tests::fast */
export const fast = (): Relay.Timing => ({
  restartMinMs: 20,
  restartMaxMs: 80,
  stableAfterMs: 60_000,
  retryCapMs: 50,
});

export const LABEL = "k7xq2abcdefghijklmnopqrstu";
export const GRANT = "grant-secret-grant-secret-grant-secret-0123";
export const ORIGIN = "https://r-k7xq2abcdefghijklmnopqrstu.getcupola.app";

/** crates/wonderd/src/relay.rs tests::supervisor */
export const supervisor = (dir: string, cloudflared: string, base: string, key: HostKey): Relay.Supervisor => ({
  dataDir: dir,
  cloudflared: Relay.Cloudflared.at(cloudflared),
  worker: new Relay.Worker(base),
  hostKey: key,
  label: LABEL,
  timing: fast(),
});

/** crates/wonderd/src/relay.rs tests::token */
export const token = (value: string): Reply => [200, undefined, { token: value, origin: ORIGIN, label: LABEL }];

/** The fixed SubjectPublicKeyInfo header of a P-256 key, before its 65-byte point. */
const SPKI_HEADER = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

/** crates/wonderd/src/relay.rs tests::verify: the body's signature, checked with the key the Worker holds. */
export function verify(key: HostKey, action: string, label: string, body: Record<string, unknown>): void {
  const point = Buffer.from(Relay.workerHostKey(key), "base64url");
  const verifying = NodeCrypto.createPublicKey({ key: Buffer.concat([SPKI_HEADER, point]), format: "der", type: "spki" });
  assert.strictEqual(typeof body["ts"], "number");
  const nonce = String(body["nonce"]);
  const transcript = `${action}|${label}|${String(body["ts"])}|${nonce}`;
  const signature = Buffer.from(String(body["sig"]), "base64url");
  assert.strictEqual(signature.length, 64);
  assert.isTrue(
    NodeCrypto.verify("sha256", Buffer.from(transcript, "utf8"), { key: verifying, dsaEncoding: "ieee-p1363" }, signature),
    "the host signature verifies",
  );
  assert.strictEqual(nonce.length, 43);
}

export const tempDir = (): string => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-relay-"));

export const generatedKey = (): HostKey => HostKey.generate();

export const sameKey = (key: HostKey): HostKey => {
  const copy = HostKey.fromSecretBytes(key.toSecretBytes());
  return Result.isSuccess(copy) ? copy.success : assert.fail("the host key did not copy");
};

/** Polls until `probe` holds (it may assert); the Rust tests loop with a deadline the same way. */
export const until = <T>(probe: () => T | Promise<T>, timeoutMs = 10_000, intervalMs = 5): Promise<T> =>
  vi.waitFor(probe, { timeout: timeoutMs, interval: intervalMs });

/** crates/wonderd/src/relay.rs tests::until_ready */
export const untilReady = (dir: string): Promise<void> =>
  until(() => {
    const status = Relay.readStatus(dir);
    assert.strictEqual(status.state, "ready", `never ready: ${JSON.stringify(status)}`);
  });

export const lines = (path: string): ReadonlyArray<string> =>
  NodeFs.readFileSync(path, "utf8").split("\n").filter((line) => line !== "");

/** A started supervisor: its outcome, and the sender of its stop signal (`watch::channel(false)`). */
export interface Run {
  readonly finished: Promise<Relay.RelayStatus>;
  readonly stop: () => Promise<void>;
}

/** `tokio::spawn(relay.run(grant, stop))` */
export function run(relay: Relay.Supervisor, grant: string | undefined): Run {
  const stop = Relay.makeStop();
  const finished = Effect.runPromise(Relay.run(relay, grant, stop));
  return { finished, stop: () => Effect.runPromise(Relay.sendStop(stop)) };
}

/** A manager in its own scope; `close` is the daemon ending. crates/wonderd/src/relay.rs tests::manager */
export async function manager(
  dir: string,
  cloudflared: Relay.Cloudflared,
  base: string,
  install?: Relay.Environment["install"],
): Promise<{ readonly relay: Relay.Manager; readonly close: () => Promise<void> }> {
  const scope = await Effect.runPromise(Scope.make());
  const relay = await Effect.runPromise(
    Relay.makeManager(dir, { cloudflared, worker: base, timing: fast(), install }).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  return { relay, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

/** A stand-in for Cloudflare's release downloads: serves `bytes` at `/cloudflared` and counts the requests. */
export interface Downloads {
  readonly url: string;
  readonly requests: Array<string>;
  readonly close: () => Promise<void>;
}

export function downloadServer(bytes: Uint8Array): Promise<Downloads> {
  const requests: Array<string> = [];
  const server = NodeHttp.createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.url !== "/cloudflared") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytes.length) }).end(bytes);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/cloudflared`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

/**
 * A stand-in `cloudflared` of release `version`: `version` prints it as the real one does; a run
 * records `start <version> <pid>`, waits `registerAfterS` seconds, records `registered <version>
 * <pid>`, announces the registration and runs until killed (as one process, so `pid` is what the
 * relay kills). With `exitBeforeRegistering` it records `exit` and exits 1 instead.
 */
export function versionedCloudflared(
  version: string,
  record: string,
  options: { readonly registerAfterS?: number; readonly exitBeforeRegistering?: boolean } = {},
): string {
  return (
    "#!/bin/sh\n" +
    `if [ "$1" = "version" ]; then echo 'cloudflared version ${version} (built 2026-10-01-0000 UTC)'; exit 0; fi\n` +
    `echo "start ${version} $$" >> '${record}'\n` +
    (options.exitBeforeRegistering === true
      ? `echo "exit ${version} $$" >> '${record}'\nexit 1\n`
      : `${options.registerAfterS === undefined ? "" : `sleep ${options.registerAfterS}\n`}` +
        `echo "registered ${version} $$" >> '${record}'\n` +
        "echo 'INF Registered tunnel connection connIndex=0 protocol=quic' >&2\n" +
        "exec sleep 600\n")
  );
}

export const sha256 = (bytes: Uint8Array | string): string => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** Whether `pid` is a live process (signal 0 checks without sending anything). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
