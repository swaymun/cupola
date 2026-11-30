/**
 * The requests and answers of Cupola's own routes, and what axum 0.8 makes of a handler's
 * arguments and return value. The Rust host's routes are axum handlers; a phone sees axum's own
 * words when an extractor refuses (`Failed to deserialize the JSON body into the target type: …`),
 * so those texts and statuses are reproduced here.
 *
 * A request reaches a route from the listener (`listener.ts`) or from inside an RPC connection
 * (`server.ts`, as `Router::oneshot` in Rust); both build a `HostRequest`.
 */
import type * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { rustTrim } from "./protocol.ts";
import * as Decode from "./decode.ts";
import * as Serde from "./serde.ts";

/** crates/wonderd/src/lan.rs HomeRoute: the home network listener a request arrived on. */
export interface HomeRoute {
  readonly origin: string;
}

export interface HostRequest {
  /** Upper case. */
  readonly method: string;
  /** The path, percent-encoded as it arrived, without the query. */
  readonly path: string;
  /** The text after `?`, or undefined. */
  readonly query: string | undefined;
  /** Header names in lower case. A repeated header keeps its first value, as `HeaderMap::get`. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  /** The body was longer than the listener reads (the route's limit applies to `body` otherwise). */
  readonly bodyTooLarge?: boolean;
  /** `request.uri().authority()`: only an absolute-form request line has one. */
  readonly authority?: string;
  /** crates/wonderd/src/rpc/server.rs SealedCall: routed from inside a sealed channel. */
  readonly sealedCall?: boolean;
  readonly homeRoute?: HomeRoute;
  /** A WebSocket handshake the listener can complete (axum's `OnUpgrade` request extension). */
  readonly upgradable?: boolean;
}

/** crates/wonderd/src/lib.rs AuthenticatedDevice */
export interface AuthenticatedDevice {
  readonly deviceId: string;
  readonly sessionBinding: string;
}

/** The request extensions the authentication middleware adds (lib.rs require_loopback_capability). */
export interface Authority {
  /** `LocalOwnerAuthority`: the loopback capability was presented. */
  readonly localOwner: boolean;
  /** `OwnerAuthority`: the owner at the computer, or one of the owner's paired devices. */
  readonly owner: boolean;
  readonly device: AuthenticatedDevice | undefined;
  /** `MatchedOrigin`: the trusted origin the request matched. */
  readonly matchedOrigin: string | undefined;
}

export const NO_AUTHORITY: Authority = {
  localOwner: false,
  owner: false,
  device: undefined,
  matchedOrigin: undefined,
};

export type HeaderList = ReadonlyArray<readonly [name: string, value: string]>;

/** One message of an accepted socket. */
export type SocketMessage =
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "Binary"; readonly bytes: Uint8Array }
  /** A ping or pong: nothing to answer (the socket answers pings itself), but the peer is alive. */
  | { readonly _tag: "Control" }
  /** A close frame, an error, or the end of the stream. */
  | { readonly _tag: "Closed" };

export interface SocketLimits {
  /** tungstenite `max_message_size` and `max_frame_size`: a longer frame ends the connection. */
  readonly maxFrameBytes: number;
}

export interface HostResponse {
  readonly status: number;
  /** Lower-case names, in the order written. */
  readonly headers: HeaderList;
  readonly body: Uint8Array;
  /** Present on a 101: the listener completes the handshake and runs this with the socket. */
  readonly upgrade?: Upgrade;
}

/** An accepted WebSocket, as the connection loop uses it (axum's `WebSocket`). */
export interface HostSocket {
  /** The next message. Interrupting a wait loses nothing. */
  readonly recv: Effect.Effect<SocketMessage>;
  /** Writes one text or binary message; false when the peer is gone. */
  readonly send: (frame: string | Uint8Array) => Effect.Effect<boolean>;
  readonly ping: Effect.Effect<boolean>;
  /** Sends a close frame and ends the connection. */
  readonly close: Effect.Effect<void>;
  /** Drops the connection at once, unsent frames included (Rust: the socket is dropped). */
  readonly abort: Effect.Effect<void>;
}

export interface Upgrade {
  readonly limits: SocketLimits;
  /** Runs for the life of the connection; the listener closes the socket when it returns. */
  readonly serve: (socket: HostSocket) => Effect.Effect<void>;
  /** Runs instead of `serve` when the handshake could not be completed (Rust drops the closure). */
  readonly discard?: Effect.Effect<void>;
}

const utf8 = new TextEncoder();

const withHeader = (headers: HeaderList, name: string, value: string): HeaderList => [
  ...headers.filter(([known]) => known !== name),
  [name, value],
];

/** `StatusCode::X.into_response()`: no body, no content type. */
export const status = (code: number, headers: HeaderList = []): HostResponse => ({
  status: code,
  headers,
  body: new Uint8Array(),
});

/** `(StatusCode, [headers], &str).into_response()` */
export const text = (code: number, body: string, headers: HeaderList = []): HostResponse => ({
  status: code,
  headers: [["content-type", "text/plain; charset=utf-8"], ...headers],
  body: utf8.encode(body),
});

/** `(StatusCode, [headers], Json(value))` where `value` is a struct: keys in the order given. */
export const json = (code: number, value: Serde.Writable, headers: HeaderList = []): HostResponse => ({
  status: code,
  headers: [["content-type", "application/json"], ...headers],
  body: utf8.encode(Serde.toStringOrdered(value)),
});

/** The same for a `serde_json::Value` (`json!`): every object's keys sorted. */
export const jsonValue = (code: number, value: Serde.Writable, headers: HeaderList = []): HostResponse => ({
  status: code,
  headers: [["content-type", "application/json"], ...headers],
  body: utf8.encode(Serde.toStringSorted(value)),
});

/** `headers_mut().insert(name, value)` */
export const setHeader = (response: HostResponse, name: string, value: string): HostResponse => ({
  ...response,
  headers: withHeader(response.headers, name, value),
});

export const header = (response: HostResponse, name: string): string | undefined =>
  response.headers.find(([known]) => known === name)?.[1];

/** crates/wonderd/src/lib.rs apply_security_headers */
export function applySecurityHeaders(response: HostResponse): HostResponse {
  let headers = response.headers;
  headers = withHeader(headers, "cache-control", "no-store");
  headers = withHeader(headers, "referrer-policy", "no-referrer");
  headers = withHeader(
    headers,
    "content-security-policy",
    "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; connect-src 'self'; img-src 'self' data: blob:",
  );
  headers = withHeader(headers, "x-frame-options", "DENY");
  headers = withHeader(headers, "x-content-type-options", "nosniff");
  return { ...response, headers };
}

/** crates/wonderd/src/lib.rs cookie_value */
export function cookieValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const cookies = headers["cookie"];
  if (cookies === undefined) return undefined;
  const prefix = `${name}=`;
  for (const cookie of cookies.split(";")) {
    const trimmed = rustTrim(cookie);
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length);
  }
  return undefined;
}

// ----- axum extractors -----

/** axum's default request body limit (`DefaultBodyLimit`, 2 MiB) where a route sets none. */
export const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;

/** A refused extractor: the answer axum sends in the handler's place. */
export type Extracted<T> = Result.Result<T, HostResponse>;

/** axum_core `LengthLimitError` through `FailedToBufferBody`. */
export const bodyTooLarge = (): HostResponse =>
  text(413, "Failed to buffer the request body: length limit exceeded");

/** axum `Bytes` under a `DefaultBodyLimit`. */
export function bytes(request: HostRequest, limit: number = DEFAULT_BODY_LIMIT): Extracted<Uint8Array> {
  if (request.bodyTooLarge === true || request.body.length > limit) return Result.fail(bodyTooLarge());
  return Result.succeed(request.body);
}

/** axum/src/json.rs json_content_type: `application/json` or `application/*+json`, as the `mime` crate reads it. */
export function jsonContentType(headers: Readonly<Record<string, string>>): boolean {
  const contentType = headers["content-type"];
  if (contentType === undefined) return false;
  const essence = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  const slash = essence.indexOf("/");
  if (slash <= 0 || slash === essence.length - 1 || /[^!#$&\-^_.+a-z0-9/]/.test(essence)) return false;
  const type = essence.slice(0, slash);
  const subtype = essence.slice(slash + 1);
  if (subtype.includes("/")) return false;
  return type === "application" && (subtype === "json" || subtype.endsWith("+json"));
}

/**
 * axum `Json<T>`: the content type, then the body under the limit, then the body read with `de`.
 * A syntax error is 400, a value of the wrong shape 422.
 */
export function jsonBody<T>(
  request: HostRequest,
  de: Decode.De<T>,
  limit: number = DEFAULT_BODY_LIMIT,
): Extracted<T> {
  if (!jsonContentType(request.headers)) {
    return Result.fail(text(415, "Expected request with `Content-Type: application/json`"));
  }
  const body = bytes(request, limit);
  if (Result.isFailure(body)) return Result.fail(body.failure);
  const parsed = Decode.fromSlice(de, body.success);
  if (Result.isSuccess(parsed)) return Result.succeed(parsed.success);
  const error = parsed.failure;
  return Result.fail(
    error.category === "data"
      ? text(422, `Failed to deserialize the JSON body into the target type: ${error.message}`)
      : text(400, `Failed to parse the request body as JSON: ${error.message}`),
  );
}

/** percent-decodes one path segment as axum's `Path<String>` does; undefined when it is not UTF-8. */
export function decodeSegment(segment: string): string | undefined {
  if (!segment.includes("%")) return segment;
  const out: number[] = [];
  const raw = Buffer.from(segment, "utf8");
  for (let index = 0; index < raw.length; index += 1) {
    const byte = raw[index]!;
    const hex = byte === 0x25 ? raw.subarray(index + 1, index + 3).toString("latin1") : "";
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      out.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      out.push(byte);
    }
  }
  const bytesOut = Buffer.from(out);
  const decoded = bytesOut.toString("utf8");
  return Buffer.from(decoded, "utf8").equals(bytesOut) ? decoded : undefined;
}

/** `serde_urlencoded` pairs of a query string, in order (`+` is a space). */
export function queryPairs(query: string | undefined): ReadonlyArray<readonly [string, string]> {
  if (query === undefined || query === "") return [];
  const decode = (part: string): string => {
    const spaced = part.replaceAll("+", " ");
    return decodeSegment(spaced) ?? spaced;
  };
  return query
    .split("&")
    .filter((pair) => pair !== "")
    .map((pair) => {
      const at = pair.indexOf("=");
      return at < 0 ? ([decode(pair), ""] as const) : ([decode(pair.slice(0, at)), decode(pair.slice(at + 1))] as const);
    });
}

/** axum `Query<T>`'s refusal. */
export const queryRejected = (detail: string): HostResponse =>
  text(400, `Failed to deserialize query string: ${detail}`);

/** axum `Extension<T>` for a type the middleware did not add. */
export const missingExtension = (rustType: string): HostResponse =>
  text(
    500,
    `Missing request extension: Extension of type \`${rustType}\` was not found. Perhaps you forgot to add it? See \`axum::Extension\`.`,
  );

/** axum/src/extract/ws.rs `WebSocketUpgrade::from_request_parts` for HTTP/1.1, in its order. */
export function webSocketUpgrade(request: HostRequest): Extracted<void> {
  const headers = request.headers;
  const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (char) => char.toLowerCase());
  if (request.method !== "GET") return Result.fail(text(405, "Request method must be `GET`"));
  // `header_contains`: the text anywhere in the header, not a token of it.
  if (!asciiLower(headers["connection"] ?? "").includes("upgrade")) {
    return Result.fail(text(400, "Connection header did not include 'upgrade'"));
  }
  if (asciiLower(headers["upgrade"] ?? "") !== "websocket") {
    return Result.fail(text(400, "`Upgrade` header did not include 'websocket'"));
  }
  if (headers["sec-websocket-key"] === undefined) {
    return Result.fail(text(400, "`Sec-WebSocket-Key` header missing"));
  }
  if (headers["sec-websocket-version"] !== "13") {
    return Result.fail(text(400, "`Sec-WebSocket-Version` header did not include '13'"));
  }
  if (request.upgradable !== true) {
    return Result.fail(
      text(426, "WebSocket request couldn't be upgraded since no upgrade state was present"),
    );
  }
  return Result.succeed(undefined);
}
