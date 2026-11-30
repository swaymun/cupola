// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 for the fixture's CSRF hash, the status log file, raw TCP for frames no client sends.
/**
 * What the Rust socket tests share (crates/wonderd/src/rpc/tests.rs): the fixture host with its
 * routes, `paired_phone`, `signed_challenge`, the RPC client of crates/wonderd/src/rpc/client.rs
 * as far as the tests use it, and `raw_upgrade`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { sessionTokenHash } from "@cupola/api/protocol";
import { Initiator, type Opener, type Sealer } from "@cupola/module-sealed/channel";
import { Devices } from "@cupola/store";
import { assert } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { WebSocket } from "ws";

import { layer as devicesLayer } from "../../devices/src/index.ts";
import { layer as hostStatusLayer } from "../../host-status/src/index.ts";
import { publicJwk, signChallenge, type SigningKey } from "../../../api/test/helpers.ts";
import { layer as pairingLayer } from "../../pairing/src/index.ts";
import * as RelayModule from "../../relay/src/index.ts";
import * as RpcCore from "../src/index.ts";
import { makeTestHost, type TestHost, type TestHostOptions } from "../src/testing.ts";

export const SESSION_COOKIE = "__Host-wonder_session=session-token";

const utf8 = new TextEncoder();

/** `value["a"]["b"]` of serde_json: undefined where the path does not lead. */
export function at(value: unknown, ...path: ReadonlyArray<string | number>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as { readonly [key: string]: unknown })[String(key)];
  }
  return current;
}

export const text = (value: unknown): string =>
  typeof value === "string" ? value : assert.fail(`expected a string, got ${JSON.stringify(value)}`);

/** `state.store.upsert_owner_device(id, label, "{}", "now")` */
export const upsertDevice = (host: TestHost, id: string, label: string): Promise<void> =>
  host.run(
    Effect.gen(function* () {
      const devices = yield* Devices.DeviceStore;
      yield* Effect.orDie(devices.upsertOwnerDevice(id, label, "{}", "now"));
    }),
  );

/**
 * crates/wonderd/src/ingestion.rs tests::fixture, as far as the session core reads it: every
 * ported group's routes, and the "owner" device the fixture stores.
 */
export async function fixture(options: Pick<TestHostOptions, "config"> = {}): Promise<TestHost> {
  const host = await makeTestHost({
    // `state.relay` of the Rust fixture: `Manager::new(.., Environment::disabled(), None)`.
    modules: [
      RpcCore.layer,
      pairingLayer,
      devicesLayer,
      hostStatusLayer,
      RelayModule.layerWith(RelayModule.Relay.environmentDisabled()),
    ],
    ...options,
  });
  await upsertDevice(host, "owner", "Owner");
  return host;
}

/** The tunnel's status log in its own folder, as the Rust tests write `origin-status.jsonl`. */
export function statusLog(line: string): {
  readonly path: string;
  readonly write: (line: string) => void;
  readonly remove: () => void;
} {
  const folder = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-origin-"));
  const path = NodePath.join(folder, "origin-status.jsonl");
  NodeFs.writeFileSync(path, line);
  return {
    path,
    write: (next) => NodeFs.writeFileSync(path, next),
    remove: () => NodeFs.rmSync(folder, { recursive: true, force: true }),
  };
}

/** crates/wonderd/src/rpc/tests.rs paired_phone */
export async function pairedPhone(host: TestHost): Promise<SigningKey> {
  const key: SigningKey = { scalar: new Uint8Array(32).fill(21) };
  const expires = BigInt(await host.run(Clock.currentTimeMillis)) + 600_000n;
  await host.run(
    host.pairing.use((state) => {
      state.protocol.restoreDevice("phone", publicJwk(key.scalar), false, Option.none());
      state.protocol.restoreSession(
        sessionTokenHash("session-token"),
        "phone",
        new Uint8Array(NodeCrypto.createHash("sha256").update("csrf-token").digest()),
        expires,
      );
    }),
  );
  await upsertDevice(host, "phone", "Phone");
  return key;
}

/** crates/wonderd/src/rpc/tests.rs signed_challenge */
export function signedChallenge(key: SigningKey, challenge: unknown): { [key: string]: string } {
  const field = (name: string): string => text(at(challenge, name));
  const ms = (name: string): bigint => BigInt(Number(at(challenge, name)));
  const signature = signChallenge(key, {
    challengeId: field("challengeId"),
    deviceId: "phone",
    nonce: field("nonce"),
    origin: field("origin"),
    hostInstallationId: field("hostInstallationId"),
    offerId: field("offerId"),
    issuedAtMs: ms("issuedAtMs"),
    expiresAtMs: ms("expiresAtMs"),
  });
  return { deviceId: "phone", csrfToken: "csrf-token", challengeId: field("challengeId"), signature };
}

export interface RpcFailure {
  readonly code: number;
  readonly message: string;
  readonly data: unknown;
}

/** crates/wonderd/src/rpc/client.rs `Result<Value, CallError>` */
export type CallOutcome =
  | { readonly _tag: "Ok"; readonly result: unknown }
  | { readonly _tag: "Rpc"; readonly error: RpcFailure }
  | { readonly _tag: "Closed" };

/** `.unwrap()` of a call. */
export function ok(outcome: CallOutcome): unknown {
  return outcome._tag === "Ok" ? outcome.result : assert.fail(`expected a result, got ${JSON.stringify(outcome)}`);
}

/** crates/wonderd/src/rpc/tests.rs code */
export function code(outcome: CallOutcome): number {
  return outcome._tag === "Rpc"
    ? outcome.error.code
    : assert.fail(`expected an RPC error, got ${JSON.stringify(outcome)}`);
}

export function rpcError(outcome: CallOutcome): RpcFailure {
  return outcome._tag === "Rpc" ? outcome.error : assert.fail(`expected an RPC error, got ${JSON.stringify(outcome)}`);
}

export interface Client {
  /** crates/wonderd/src/rpc/client.rs Client::call: `params` of `null` or undefined is left out. */
  readonly call: (method: string, params?: unknown) => Promise<CallOutcome>;
  /** Resolves when the connection has ended. */
  readonly closed: Promise<void>;
  readonly socket: WebSocket;
}

export type Headers = Readonly<Record<string, string>>;

interface Channel {
  readonly sealer: Sealer;
  readonly opener: Opener;
}

/** The outcome of an upgrade request: the open socket, or the status that refused it. */
function open(url: string, headers: Headers): Promise<WebSocket | number> {
  return new Promise((resolve, reject) => {
    // A home network listener's certificate is self-signed; a test that dials one checks its pin itself.
    const socket = new WebSocket(url, { headers: { ...headers }, perMessageDeflate: false, rejectUnauthorized: false });
    socket.once("open", () => resolve(socket));
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      socket.terminate();
      resolve(response.statusCode ?? 0);
    });
    socket.once("error", reject);
  });
}

/** crates/wonderd/src/rpc/client.rs Client::over */
function over(socket: WebSocket, channel: Channel | undefined): Client {
  const pending = new Map<number, (outcome: CallOutcome) => void>();
  let nextId = 1;
  let ended = false;
  const end = (): void => {
    ended = true;
    for (const resolve of pending.values()) resolve({ _tag: "Closed" });
    pending.clear();
  };
  const closed = new Promise<void>((resolve) => {
    socket.once("close", () => {
      end();
      resolve();
    });
  });
  socket.on("error", end);
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    let frame: string;
    if (channel === undefined) {
      if (isBinary) return;
      frame = data.toString("utf8");
    } else {
      const opened = isBinary ? channel.opener.open(new Uint8Array(data)) : undefined;
      if (opened === undefined || Result.isFailure(opened)) {
        socket.terminate();
        return;
      }
      frame = Buffer.from(opened.success).toString("utf8");
    }
    const response: unknown = JSON.parse(frame);
    const id = at(response, "id");
    const resolve = typeof id === "number" ? pending.get(id) : undefined;
    if (typeof id !== "number" || resolve === undefined) {
      // A frame with no known id is a notification; no test here reads one.
      return;
    }
    pending.delete(id);
    const error = at(response, "error");
    if (error !== undefined) {
      resolve({
        _tag: "Rpc",
        error: { code: Number(at(error, "code")), message: text(at(error, "message")), data: at(error, "data") },
      });
    } else {
      resolve({ _tag: "Ok", result: at(response, "result") ?? null });
    }
  });
  const call = (method: string, params?: unknown): Promise<CallOutcome> =>
    new Promise((resolve) => {
      if (ended || socket.readyState !== WebSocket.OPEN) {
        resolve({ _tag: "Closed" });
        return;
      }
      const id = nextId;
      nextId += 1;
      const request = JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params === undefined || params === null ? {} : { params }),
      });
      let frame: string | Uint8Array = request;
      if (channel !== undefined) {
        const sealed = channel.sealer.seal(utf8.encode(request));
        if (Result.isFailure(sealed)) {
          resolve({ _tag: "Closed" });
          return;
        }
        frame = sealed.success;
      }
      pending.set(id, resolve);
      socket.send(frame, (error) => {
        if (error === undefined || error === null) return;
        pending.delete(id);
        resolve({ _tag: "Closed" });
      });
    });
  return { call, closed, socket };
}

/** crates/wonderd/src/rpc/client.rs Client::connect: the client, or the status that refused the upgrade. */
export async function connect(url: string, headers: Headers): Promise<Client | number> {
  const socket = await open(url, headers);
  return typeof socket === "number" ? socket : over(socket, undefined);
}

/** `Client::connect(..).await.unwrap()` */
export async function connected(url: string, headers: Headers): Promise<Client> {
  const client = await connect(url, headers);
  return typeof client === "number" ? assert.fail(`the upgrade was refused with ${client}`) : client;
}

/** `assert!(Client::connect(..).await.is_err())`: the status that refused the upgrade. */
export async function refused(url: string, headers: Headers): Promise<number> {
  const client = await connect(url, headers);
  if (typeof client !== "number") {
    client.socket.terminate();
    return assert.fail(`the upgrade was accepted with ${JSON.stringify(headers)}`);
  }
  return client;
}

/**
 * crates/wonderd/src/rpc/client.rs Client::connect_sealed. The client, or why there is none: the
 * status that refused the upgrade, or `"handshake"` when the host's proof did not verify.
 */
export async function connectSealed(
  url: string,
  origin: string,
  pin: string,
  session: string,
): Promise<Client | number | "handshake"> {
  const authority = origin.startsWith("https://") ? origin.slice("https://".length) : undefined;
  const socket = await open(url, { origin, ...(authority === undefined ? {} : { host: authority }) });
  if (typeof socket === "number") return socket;
  const initiator = Initiator.make();
  if (Result.isFailure(initiator)) return assert.fail("no ephemeral key");
  const welcome = new Promise<string | undefined>((resolve) => {
    socket.once("message", (data: Buffer, isBinary: boolean) => resolve(isBinary ? undefined : data.toString("utf8")));
    socket.once("close", () => resolve(undefined));
  });
  socket.send(initiator.success.hello());
  const answer = await welcome;
  const channel = answer === undefined ? undefined : initiator.success.finish(answer, pin, origin);
  if (channel === undefined || Result.isFailure(channel)) {
    socket.terminate();
    return "handshake";
  }
  const opening = channel.success.sealer.seal(utf8.encode(JSON.stringify({ session })));
  if (Result.isFailure(opening)) return assert.fail("the opening did not seal");
  const client = over(socket, channel.success);
  socket.send(opening.success);
  return client;
}

/**
 * crates/wonderd/src/rpc/tests.rs raw_upgrade. Upgrades a raw TCP connection to `path` with
 * `headers`, so a test can send WebSocket frames a conforming client never would.
 */
export function rawUpgrade(port: number, path: string, headers: Headers): Promise<NodeNet.Socket> {
  return new Promise((resolve, reject) => {
    const tcp = NodeNet.connect(port, "127.0.0.1");
    tcp.once("error", reject);
    tcp.once("connect", () => {
      let request =
        `GET ${path} HTTP/1.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\n` +
        "sec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
      if (!Object.hasOwn(headers, "host")) request += `host: 127.0.0.1:${port}\r\n`;
      for (const [name, value] of Object.entries(headers)) request += `${name}: ${value}\r\n`;
      tcp.write(`${request}\r\n`);
      let head = Buffer.alloc(0);
      const onData = (chunk: Buffer): void => {
        head = Buffer.concat([head, chunk]);
        if (!head.includes("\r\n\r\n")) return;
        tcp.off("data", onData);
        tcp.pause();
        assert.isTrue(head.toString("latin1").startsWith("HTTP/1.1 101"), head.toString("latin1"));
        resolve(tcp);
      };
      tcp.on("data", onData);
    });
  });
}

/** crates/wonderd/src/rpc/tests.rs frame_header: a masked binary frame header that promises `length` payload bytes. */
export function frameHeader(length: bigint): Uint8Array {
  const header = new Uint8Array(14);
  header[0] = 0x82;
  header[1] = 0x80 | 127;
  new DataView(header.buffer).setBigUint64(2, length, false);
  return header;
}
