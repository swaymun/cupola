// @effect-diagnostics globalTimers:off globalDate:off -- the socket tests wait on a real listener with wall-clock timers, as the Rust tests do.
/**
 * What the Rust event tests share (crates/wonderd/src/sync.rs tests, crates/wonderd/src/rpc/tests.rs):
 * the fixture host with the event routes, `connect` / `connect_with` on `/api/v1/events`,
 * `receive` / `receive_frame`, `publish_ready`, and an RPC client that reads notifications
 * (crates/wonderd/src/rpc/client.rs `notification`).
 */
import { layer as pairingLayer } from "@cupola/module-pairing";
import * as RpcCore from "@cupola/module-rpc-core";
import { makeTestHost, TEST_CAPABILITY, type TestHost } from "@cupola/module-rpc-core/testing";
import { Devices, type Sync } from "@cupola/store";
import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { WebSocket } from "ws";

import * as Events from "../src/index.ts";

/** Every wait in these tests is bounded by this (the Rust tests' `within` and `timeout(10 s)`). */
export const WAIT_MS = 10_000;

/** crates/wonderd/src/sync.rs tests TEST_KEEPALIVE */
export const TEST_KEEPALIVE: Events.Keepalive = { probeAfterMs: 100, responseTimeoutMs: 10_000 };

/** A wire event: `HostEventEnvelope` as JSON. */
export interface WireEvent {
  readonly eventId: string;
  readonly hostEpoch: string;
  readonly sequence: number;
  readonly conversationId: string | null;
  readonly event: { readonly type: string; readonly data: { readonly [key: string]: unknown } };
}

/** crates/wonderd/src/ingestion.rs tests::fixture with the routes of rpc-core, pairing and events. */
export async function fixture(keepalive?: Events.Keepalive): Promise<TestHost> {
  return makeTestHost({
    modules: [
      RpcCore.layer,
      pairingLayer,
      keepalive === undefined ? Events.layer : Events.layerWith({ keepalive }),
    ],
  });
}

/** crates/wonderd/src/lib.rs publish_event */
export const publish = (
  host: TestHost,
  event: Sync.WonderEvent,
  context: Events.EventContext = {},
): Promise<Sync.HostEventEnvelope> =>
  host.run(
    Effect.gen(function* () {
      const bus = yield* Events.eventBus;
      return yield* Effect.orDie(bus.publish(event, context));
    }),
  );

/** crates/wonderd/src/sync.rs tests publish_ready */
export const publishReady = (host: TestHost): Promise<Sync.HostEventEnvelope> =>
  publish(host, { type: "host_status", data: { state: "ready" } });

/** `state.store.committed_sequence(epoch)` */
export const committed = (host: TestHost): Promise<number> =>
  host.run(
    Effect.gen(function* () {
      const bus = yield* Events.eventBus;
      return yield* Effect.orDie(bus.committedSequence);
    }),
  );

/**
 * A projection write that sends no broadcast: the Rust tests' `bind_project_thread`. Cupola's
 * tables that the journal triggers watch are the device rows, so a device stands in for the chat.
 */
export const projectionWrite = (host: TestHost, id: string): Promise<void> =>
  host.run(
    Effect.gen(function* () {
      const devices = yield* Devices.DeviceStore;
      yield* Effect.orDie(devices.upsertOwnerDevice(id, "Projection", "{}", "now"));
    }),
  );

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One message of the event socket, as tungstenite shows it. */
export type SocketMessage =
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "Ping" }
  | { readonly _tag: "Pong"; readonly data: Buffer }
  | { readonly _tag: "Closed" };

/** A WebSocket client that queues what arrives, so a test reads it in order. */
export class SocketClient {
  readonly socket: WebSocket;
  readonly #queue: Array<SocketMessage> = [];
  readonly #waiters: Array<(message: SocketMessage) => void> = [];
  closed = false;

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (data: Buffer, isBinary: boolean) =>
      this.#push(isBinary ? { _tag: "Closed" } : { _tag: "Text", text: data.toString("utf8") }),
    );
    socket.on("ping", () => this.#push({ _tag: "Ping" }));
    socket.on("pong", (data: Buffer) => this.#push({ _tag: "Pong", data }));
    socket.on("close", () => {
      this.closed = true;
      this.#push({ _tag: "Closed" });
    });
    socket.on("error", () => {
      this.closed = true;
      this.#push({ _tag: "Closed" });
    });
  }

  #push(message: SocketMessage): void {
    const waiter = this.#waiters.shift();
    if (waiter === undefined) this.#queue.push(message);
    else waiter(message);
  }

  /** crates/wonderd/src/sync.rs tests receive_message: the next message of any kind, within `ms`. */
  next(ms: number = WAIT_MS): Promise<SocketMessage> {
    const queued = this.#queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve({ _tag: "Closed" });
    return new Promise((resolve, reject) => {
      const waiter = (message: SocketMessage): void => {
        clearTimeout(timer);
        resolve(message);
      };
      const timer = setTimeout(() => {
        const at = this.#waiters.indexOf(waiter);
        if (at >= 0) this.#waiters.splice(at, 1);
        reject(new Error(`nothing arrived within ${ms} ms`));
      }, ms);
      this.#waiters.push(waiter);
    });
  }

  /** The next text frame, skipping probes: one deadline covers the whole wait. */
  async text(ms: number = WAIT_MS): Promise<string> {
    const deadline = Date.now() + ms;
    for (;;) {
      const message = await this.next(Math.max(1, deadline - Date.now()));
      if (message._tag === "Text") return message.text;
      if (message._tag === "Closed") return assert.fail("the socket closed before an event arrived");
    }
  }

  /** crates/wonderd/src/sync.rs tests receive: the next event. */
  async receive(ms: number = WAIT_MS): Promise<WireEvent> {
    return JSON.parse(await this.text(ms)) as WireEvent;
  }

  /** crates/wonderd/src/sync.rs tests receive_frame: a batching client's next frame. */
  async frame(ms: number = WAIT_MS): Promise<ReadonlyArray<WireEvent>> {
    return JSON.parse(await this.text(ms)) as ReadonlyArray<WireEvent>;
  }

  /** Resolves true once the server has closed the socket, false if it is still open after `ms`. */
  async closes(ms: number = WAIT_MS): Promise<boolean> {
    const deadline = Date.now() + ms;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      let message: SocketMessage;
      try {
        message = await this.next(left);
      } catch {
        return false;
      }
      if (message._tag === "Closed") return true;
    }
  }

  send(text: string): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.socket.readyState !== WebSocket.OPEN) {
        resolve(false);
        return;
      }
      this.socket.send(text, (error) => resolve(error === undefined || error === null));
    });
  }

  close(): void {
    this.socket.terminate();
  }
}

/** Opens a WebSocket; `autoPong: false` keeps the client from answering probes. */
export function openSocket(
  url: string,
  headers: Readonly<Record<string, string>>,
  options: { readonly autoPong?: boolean } = {},
): Promise<SocketClient> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers: { ...headers },
      perMessageDeflate: false,
      autoPong: options.autoPong ?? true,
    });
    const client = new SocketClient(socket);
    socket.once("open", () => resolve(client));
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      socket.terminate();
      reject(new Error(`the upgrade was refused with ${response.statusCode}`));
    });
    socket.once("error", reject);
  });
}

/**
 * crates/wonderd/src/sync.rs tests connect / connect_with: the owner's event socket with its
 * subscription sent.
 */
export async function connect(
  host: TestHost,
  epoch: string,
  cursor: number | bigint | string,
  options: { readonly batch?: boolean; readonly autoPong?: boolean } = {},
): Promise<SocketClient> {
  const { port } = await host.listen();
  const client = await openSocket(
    `ws://127.0.0.1:${port}/api/v1/events`,
    { "x-wonder-loopback-capability": TEST_CAPABILITY },
    options,
  );
  const subscription = `{"deviceId":"test-device","hostEpoch":${JSON.stringify(epoch)},"lastSequence":${String(cursor)},"batch":${options.batch === true}}`;
  assert.isTrue(await client.send(subscription));
  return client;
}

/** A notification the RPC client read (crates/wonderd/src/rpc/client.rs `Notification`). */
export interface Notification {
  readonly method: string;
  readonly params: { readonly [key: string]: unknown };
}

export type Outcome =
  | { readonly _tag: "Ok"; readonly result: unknown }
  | { readonly _tag: "Rpc"; readonly code: number; readonly message: string }
  | { readonly _tag: "Closed" };

/** crates/wonderd/src/rpc/client.rs Client: calls, and the notifications in arrival order. */
export class RpcClient {
  readonly client: SocketClient;
  #next = 1;
  readonly #pending = new Map<number, (outcome: Outcome) => void>();
  readonly #notifications: Array<Notification> = [];
  readonly #waiters: Array<(notification: Notification) => void> = [];

  constructor(client: SocketClient) {
    this.client = client;
    client.socket.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString("utf8")) as {
        id?: number;
        method?: string;
        params?: Notification["params"];
        result?: unknown;
        error?: { code: number; message: string };
      };
      if (typeof frame.id === "number" && this.#pending.has(frame.id)) {
        const resolve = this.#pending.get(frame.id);
        this.#pending.delete(frame.id);
        resolve?.(
          frame.error === undefined
            ? { _tag: "Ok", result: frame.result ?? null }
            : { _tag: "Rpc", code: frame.error.code, message: frame.error.message },
        );
        return;
      }
      if (frame.method !== undefined) {
        const notification = { method: frame.method, params: frame.params ?? {} };
        const waiter = this.#waiters.shift();
        if (waiter === undefined) this.#notifications.push(notification);
        else waiter(notification);
      }
    });
    client.socket.on("close", () => {
      for (const resolve of this.#pending.values()) resolve({ _tag: "Closed" });
      this.#pending.clear();
    });
  }

  call(method: string, params?: unknown): Promise<Outcome> {
    const id = this.#next;
    this.#next += 1;
    return new Promise((resolve) => {
      this.#pending.set(id, resolve);
      const text = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
      void this.client.send(text).then((sent) => {
        if (sent) return;
        this.#pending.delete(id);
        resolve({ _tag: "Closed" });
      });
    });
  }

  async ok(method: string, params?: unknown): Promise<unknown> {
    const outcome = await this.call(method, params);
    return outcome._tag === "Ok" ? outcome.result : assert.fail(`${method}: ${JSON.stringify(outcome)}`);
  }

  async code(method: string, params?: unknown): Promise<number> {
    const outcome = await this.call(method, params);
    return outcome._tag === "Rpc" ? outcome.code : assert.fail(`${method}: expected an error, got ${JSON.stringify(outcome)}`);
  }

  /** crates/wonderd/src/rpc/client.rs Client::notification, within `ms`. */
  notification(ms: number = WAIT_MS): Promise<Notification> {
    const queued = this.#notifications.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const waiter = (notification: Notification): void => {
        clearTimeout(timer);
        resolve(notification);
      };
      const timer = setTimeout(() => {
        const at = this.#waiters.indexOf(waiter);
        if (at >= 0) this.#waiters.splice(at, 1);
        reject(new Error(`no notification within ${ms} ms`));
      }, ms);
      this.#waiters.push(waiter);
    });
  }

  close(): void {
    this.client.close();
  }
}

/** crates/wonderd/src/rpc/tests.rs owner: the owner's plain RPC socket, initialized. */
export async function owner(host: TestHost): Promise<RpcClient> {
  const { port } = await host.listen();
  const client = new RpcClient(
    await openSocket(`ws://127.0.0.1:${port}/api/v1/rpc`, { "x-wonder-loopback-capability": TEST_CAPABILITY }),
  );
  return client;
}

/** `initialize` of crates/wonderd/src/rpc/client.rs: returns the result. */
export const initialize = (client: RpcClient, name: string): Promise<unknown> =>
  client.ok("initialize", { protocolVersion: 1, clientInfo: { name, version: "1" } });

/** `value["a"]["b"]`, undefined where the path does not lead. */
export function at(value: unknown, ...path: ReadonlyArray<string | number>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as { readonly [key: string]: unknown })[String(key)];
  }
  return current;
}
