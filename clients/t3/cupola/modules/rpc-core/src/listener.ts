// @effect-diagnostics nodeBuiltinImport:off -- the listener is a Node HTTP server, as T3's own is.
/**
 * The loopback listener for Cupola's routes (`WONDER_LISTEN_ADDR`): every request goes to
 * `HostRouter.handle`, and an accepted WebSocket handshake to the route's own connection loop.
 *
 * Requests are served by Effect's Node HTTP server, as T3's are (`NodeHttpServer`, its request and
 * response types); the routing is Cupola's own table, which matches and answers as the Rust
 * host's axum router does. WebSocket handshakes are completed here with `ws` (the library Effect
 * and T3 use), because the Rust host's `101` carries its security headers and Effect's sends none.
 *
 * Ported from the serving half of crates/wonderd/src/main.rs (`axum::serve` on the loopback
 * address) and the socket limits of crates/wonderd/src/rpc/server.rs.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Schema from "effect/Schema";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { type ServerOptions, WebSocket, WebSocketServer } from "ws";

import * as Http from "./http.ts";
import { HostRouter } from "./router.ts";

/** The largest request body the listener buffers; a route's own limit is checked on what was read. */
export const MAX_BUFFERED_BODY_BYTES = 16 * 1024 * 1024;
/** RFC 6455 section 1.3: the text a server appends to the client's key before hashing it. */
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** Any 16 bytes in base64: what `ws` requires of `Sec-WebSocket-Key` before it will upgrade. */
const WELL_FORMED_KEY = "AAAAAAAAAAAAAAAAAAAAAA==";
/**
 * How long a closed socket waits for its peer's close frame before the connection is dropped. The
 * Rust host drops the connection when its loop returns (crates/wonderd/src/rpc/server.rs serve), so
 * a peer that stopped reading cannot hold it; `ws` would wait 30 s.
 */
const CLOSE_TIMEOUT_MS = 1_000;
/** Messages a connection may have read ahead of its loop before the socket is paused. */
const READ_AHEAD = 16;

export class ListenError extends Schema.TaggedError<ListenError>()("ListenError", {
  address: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Cupola could not listen on ${this.address}`;
  }
}

export interface ListenAddress {
  readonly host: string;
  readonly port: number;
}

/**
 * `WONDER_LISTEN_ADDR`, default `127.0.0.1:3777`; only a loopback address, as main.rs requires.
 * Returns the refusal's words otherwise.
 */
export function listenAddressFrom(value: string | undefined): ListenAddress | string {
  const text = value ?? "127.0.0.1:3777";
  const bracketed = /^\[([0-9a-fA-F:]+)\]:(\d{1,5})$/.exec(text);
  const plain = /^([^:\s]+):(\d{1,5})$/.exec(text);
  const host = bracketed?.[1] ?? plain?.[1];
  const port = Number(bracketed?.[2] ?? plain?.[2]);
  if (host === undefined || !Number.isInteger(port) || port > 65535) {
    return "WONDER_LISTEN_ADDR must be an address and port";
  }
  const loopback = host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  return loopback ? { host, port } : "WONDER_LISTEN_ADDR must be a loopback address";
}

/**
 * The first value of each header, names in lower case, as `HeaderMap::get(..).to_str().ok()` reads
 * it: a first value that is not visible ASCII (or a tab) is no value at all.
 */
export function firstHeaders(rawHeaders: ReadonlyArray<string>): Record<string, string> {
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!.toLowerCase();
    if (seen.has(name)) continue;
    seen.add(name);
    const value = rawHeaders[index + 1]!;
    if (/^[\t\x20-\x7e]*$/.test(value)) Object.defineProperty(headers, name, { value, enumerable: true });
  }
  return headers;
}

function hostRequest(
  incoming: NodeHttp.IncomingMessage,
  body: Uint8Array,
  options: { readonly bodyTooLarge?: boolean; readonly upgradable?: boolean },
): Http.HostRequest {
  const target = incoming.url ?? "/";
  // An absolute-form request line carries the authority; origin-form (the usual one) does not.
  const absolute = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)(.*)$/i.exec(target);
  const pathAndQuery = absolute === null ? target : absolute[2] === "" ? "/" : absolute[2]!;
  const question = pathAndQuery.indexOf("?");
  return {
    method: (incoming.method ?? "GET").toUpperCase(),
    path: question < 0 ? pathAndQuery : pathAndQuery.slice(0, question),
    query: question < 0 ? undefined : pathAndQuery.slice(question + 1),
    headers: firstHeaders(incoming.rawHeaders),
    body,
    ...(absolute === null ? {} : { authority: absolute[1]! }),
    ...options,
  };
}

/** Reads a request body up to `MAX_BUFFERED_BODY_BYTES`; the rest is drained and reported. */
const readBody = (incoming: NodeHttp.IncomingMessage) =>
  Effect.callback<{ readonly body: Uint8Array; readonly tooLarge: boolean }>((resume) => {
    const chunks: Buffer[] = [];
    let length = 0;
    let tooLarge = false;
    const finish = (): void =>
      resume(Effect.succeed({ body: new Uint8Array(Buffer.concat(chunks)), tooLarge }));
    incoming.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_BUFFERED_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    incoming.once("end", finish);
    incoming.once("error", finish);
    incoming.once("close", finish);
  });

/** An accepted `ws` socket as the connection loop reads and writes it. */
function hostSocket(ws: WebSocket): Http.HostSocket {
  const queue: Http.SocketMessage[] = [];
  let waiting: ((message: Http.SocketMessage) => void) | undefined;
  let closed = false;
  let paused = false;
  const push = (message: Http.SocketMessage): void => {
    if (closed) return;
    if (message._tag === "Closed") closed = true;
    if (waiting !== undefined) {
      const resume = waiting;
      waiting = undefined;
      resume(message);
      return;
    }
    queue.push(message);
    if (queue.length >= READ_AHEAD && !paused && !closed) {
      paused = true;
      ws.pause();
    }
  };
  ws.on("message", (data: Buffer, isBinary: boolean) =>
    push(isBinary ? { _tag: "Binary", bytes: new Uint8Array(data) } : { _tag: "Text", text: data.toString("utf8") }),
  );
  ws.on("ping", () => push({ _tag: "Control" }));
  ws.on("pong", () => push({ _tag: "Control" }));
  ws.on("close", () => push({ _tag: "Closed" }));
  ws.on("error", () => push({ _tag: "Closed" }));
  const written = (run: (done: (error?: Error | null) => void) => void) =>
    Effect.callback<boolean>((resume) => {
      if (ws.readyState !== WebSocket.OPEN) {
        resume(Effect.succeed(false));
        return;
      }
      run((error) => resume(Effect.succeed(error === undefined || error === null)));
    });
  return {
    recv: Effect.callback<Http.SocketMessage>((resume) => {
      const next = queue.shift();
      if (next !== undefined) {
        if (paused && queue.length < READ_AHEAD) {
          paused = false;
          ws.resume();
        }
        resume(Effect.succeed(next));
        return;
      }
      if (closed) {
        resume(Effect.succeed({ _tag: "Closed" }));
        return;
      }
      const waiter = (message: Http.SocketMessage): void => resume(Effect.succeed(message));
      waiting = waiter;
      return Effect.sync(() => {
        if (waiting === waiter) waiting = undefined;
      });
    }),
    send: (frame) =>
      written((done) => ws.send(frame, { binary: typeof frame !== "string", compress: false }, done)),
    ping: written((done) => ws.ping(undefined, undefined, done)),
    close: Effect.sync(() => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    }),
    abort: Effect.sync(() => ws.terminate()),
  };
}

/** A refusal of an upgrade request, written on the raw connection. */
function writeRefusal(socket: NodeStream.Duplex, response: Http.HostResponse): void {
  const reason = NodeHttp.STATUS_CODES[response.status] ?? "";
  const head = [
    `HTTP/1.1 ${response.status} ${reason}`,
    ...response.headers.map(([name, value]) => `${name}: ${value}`),
    `content-length: ${response.body.length}`,
    "connection: close",
  ].join("\r\n");
  socket.on("error", () => socket.destroy());
  socket.end(Buffer.concat([Buffer.from(`${head}\r\n\r\n`, "latin1"), response.body]));
}

export interface ListenOptions {
  /**
   * The server to listen with; plain HTTP by default. The home network route (`lan`) passes its
   * TLS server: crates/wonderd/src/lan.rs serves the same router behind `tokio_rustls`.
   */
  readonly createServer?: () => NodeHttp.Server;
}

/**
 * Starts the listener in the current scope and resolves once it accepts connections. Closing the
 * scope stops accepting, ends every connection and interrupts their loops.
 */
export const listen = Effect.fn("cupola.listen")(function* (address: ListenAddress, options: ListenOptions = {}) {
  const router = yield* HostRouter;
  const scope = yield* Effect.scope;
  const run = yield* FiberSet.makeRuntime<never>();
  const sockets = new Set<WebSocket>();

  const answer = Effect.fn("cupola.answer")(function* (incoming: NodeHttp.IncomingMessage) {
      const read = yield* readBody(incoming);
      const response = yield* router.handle(hostRequest(incoming, read.body, { bodyTooLarge: read.tooLarge }));
      const headers = Object.fromEntries(response.headers);
      return response.body.length === 0
        ? HttpServerResponse.empty({ status: response.status, headers })
        : HttpServerResponse.uint8Array(response.body, {
            status: response.status,
            headers,
            contentType: headers["content-type"] ?? "application/octet-stream",
          });
  });
  // The whole request goes to Cupola's table: it matches paths as the Rust host's router does
  // (any length, no normalization), so there is no second router in front of it.
  const app = Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
    answer(NodeHttpServerRequest.toIncomingMessage(request) as NodeHttp.IncomingMessage),
  );
  const onRequest = yield* NodeHttpServer.makeHandler(app, { scope });

  const sized = new Map<number, WebSocketServer>();
  const acceptor = (maxPayload: number): WebSocketServer => {
    const known = sized.get(maxPayload);
    if (known !== undefined) return known;
    // `closeTimeout` is an option of ws 8.22 that its type package does not list yet.
    const options: ServerOptions & { readonly closeTimeout: number } = {
      noServer: true,
      maxPayload,
      perMessageDeflate: false,
      closeTimeout: CLOSE_TIMEOUT_MS,
    };
    const made = new WebSocketServer(options);
    sized.set(maxPayload, made);
    return made;
  };

  const onUpgrade = (incoming: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head: Buffer): void => {
    run(
      Effect.gen(function* () {
        const response = yield* router.handle(hostRequest(incoming, new Uint8Array(), { upgradable: true }));
        const upgrade = response.upgrade;
        if (upgrade === undefined || socket.destroyed) {
          if (upgrade?.discard !== undefined) yield* upgrade.discard;
          if (!socket.destroyed) writeRefusal(socket, response);
          return;
        }
        const wss = acceptor(upgrade.limits.maxFrameBytes);
        const ws = yield* Effect.callback<WebSocket | undefined>((resume) => {
          const onClose = (): void => resume(Effect.undefined);
          socket.once("close", onClose);
          // tungstenite signs whatever key the client sent; `ws` insists on 16 bytes of base64. So
          // `ws` is shown a well-formed key and the answer is signed for the client's own.
          const key = incoming.headers["sec-websocket-key"] ?? "";
          const accept = NodeCrypto.createHash("sha1").update(key + WEBSOCKET_GUID).digest("base64");
          incoming.headers["sec-websocket-key"] = WELL_FORMED_KEY;
          // `headers` is emitted synchronously while this handshake is written, so it is this one's.
          wss.once("headers", (lines: string[]) => {
            const at = lines.findIndex((line) => line.toLowerCase().startsWith("sec-websocket-accept:"));
            if (at >= 0) lines[at] = `Sec-WebSocket-Accept: ${accept}`;
            for (const [name, value] of response.headers) lines.push(`${name}: ${value}`);
          });
          wss.handleUpgrade(incoming, socket, head, (accepted) => {
            socket.off("close", onClose);
            resume(Effect.succeed(accepted));
          });
        });
        if (ws === undefined) {
          if (upgrade.discard !== undefined) yield* upgrade.discard;
          return;
        }
        sockets.add(ws);
        ws.once("close", () => sockets.delete(ws));
        yield* upgrade.serve(hostSocket(ws)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (ws.readyState === WebSocket.OPEN) ws.close();
            }),
          ),
        );
      }),
    );
  };

  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, ListenError>((resume) => {
      const made = options.createServer?.() ?? NodeHttp.createServer();
      made.on("request", onRequest);
      made.on("upgrade", onUpgrade);
      made.once("error", (cause) =>
        resume(Effect.fail(new ListenError({ address: `${address.host}:${address.port}`, cause }))),
      );
      made.listen(address.port, address.host, () => resume(Effect.succeed(made)));
    }),
    (made) =>
      Effect.callback<void>((resume) => {
        for (const ws of sockets) ws.terminate();
        made.close(() => resume(Effect.void));
        made.closeAllConnections();
      }),
  );
  const bound = server.address();
  return { port: bound !== null && typeof bound === "object" ? bound.port : address.port, host: address.host };
});
