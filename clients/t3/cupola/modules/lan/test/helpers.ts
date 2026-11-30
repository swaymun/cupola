// @effect-diagnostics nodeBuiltinImport:off -- pinned TLS clients and scratch folders for the listener tests.
/**
 * What the Rust tests of the home network route share (crates/wonderd/src/lan.rs `mod tests`):
 * `PinVerifier`, `pinned_tls`, `https_get`, `held_port` and a listener served in its own scope.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import type { HostKey } from "@cupola/api/protocol";
import type { Http } from "@cupola/module-rpc-core";
import { assert, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import * as Lan from "../src/lan.ts";

export const ip = (text: string): Lan.IpAddr => Lan.parseIp(text) ?? assert.fail(`${text} is not an address`);

export const LOOPBACK = ip("127.0.0.1");

export const tempDir = (): string => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-lan-"));

export const until = <T>(probe: () => T | Promise<T>, timeoutMs = 10_000, intervalMs = 10): Promise<T> =>
  vi.waitFor(probe, { timeout: timeoutMs, interval: intervalMs });

export const tlsOf = (hostKey: HostKey): Lan.TlsConfig => {
  const config = Lan.tlsConfig(hostKey);
  return Result.isSuccess(config) ? config.success : assert.fail(config.failure);
};

/** The pin of a certificate: base64url SHA-256 of its public key (SPKI), as a phone computes it. */
const pinOf = (socket: NodeTls.TLSSocket): string | undefined => {
  const certificate = socket.getPeerX509Certificate();
  if (certificate === undefined) return undefined;
  const spki = certificate.publicKey.export({ type: "spki", format: "der" });
  return NodeCrypto.createHash("sha256").update(spki).digest("base64url");
};

/**
 * crates/wonderd/src/lan.rs tests::pinned_tls. A TLS connection that trusts only the certificate
 * with `pin`, as a phone does; rejects with the reason otherwise.
 */
export function pinnedTls(port: number, pin: string): Promise<NodeTls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = NodeTls.connect({
      host: "127.0.0.1",
      port,
      servername: "wonder.invalid",
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
    });
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("closed before the handshake finished")));
    socket.once("secureConnect", () => {
      if (pinOf(socket) !== pin) {
        socket.destroy();
        reject(new Error("pin mismatch"));
        return;
      }
      resolve(socket);
    });
  });
}

/** crates/wonderd/src/lan.rs tests::https_get: the status and the whole reply, or the reason there is none. */
export async function httpsGet(
  port: number,
  pin: string,
  path: string,
  origin: string | undefined,
): Promise<Result.Result<{ readonly status: number; readonly reply: string }, string>> {
  let tls: NodeTls.TLSSocket;
  try {
    tls = await pinnedTls(port, pin);
  } catch (error) {
    return Result.fail(String(error));
  }
  const reply = await new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    tls.on("data", (chunk: Buffer) => chunks.push(chunk));
    const done = (): void => resolve(Buffer.concat(chunks).toString("utf8"));
    tls.once("end", done);
    tls.once("close", done);
    tls.once("error", done);
    tls.write(
      `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${origin === undefined ? "" : `Origin: ${origin}\r\n`}Connection: close\r\n\r\n`,
    );
  });
  tls.destroy();
  const status = Number(reply.split(" ")[1] ?? "0");
  return Result.succeed({ status: Number.isInteger(status) ? status : 0, reply });
}

export const got = async (
  port: number,
  pin: string,
  path: string,
  origin?: string,
): Promise<{ readonly status: number; readonly reply: string }> => {
  const answer = await httpsGet(port, pin, path, origin);
  return Result.isSuccess(answer) ? answer.success : assert.fail(`no reply: ${answer.failure}`);
};

/** A TCP connection that is only opened. */
export function tcpConnect(port: number): Promise<NodeNet.Socket> {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      socket.on("error", () => socket.destroy());
      resolve(socket);
    });
  });
}

/** crates/wonderd/src/lan.rs tests::held_port: a loopback port another program holds. */
export function heldPort(): Promise<{ readonly port: number; readonly release: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      resolve({ port, release: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}

export interface Served {
  readonly port: number;
  readonly origin: string;
  /** `task.abort()` */
  readonly abort: () => Promise<void>;
}

/** `tokio::spawn(serve(listener, acceptor, router, origin))` on a free loopback port. */
export async function served(
  hostKey: HostKey,
  router: (request: Http.HostRequest) => Effect.Effect<Http.HostResponse>,
): Promise<Served> {
  const scope = await Effect.runPromise(Scope.make());
  const bound = await Effect.runPromise(
    Lan.serve({ ip: LOOPBACK, port: 0 }, tlsOf(hostKey), router).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  return {
    port: bound.address.port,
    origin: Lan.origin(bound.address.ip, bound.address.port),
    abort: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}
