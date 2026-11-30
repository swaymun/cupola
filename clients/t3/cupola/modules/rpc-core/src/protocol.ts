/**
 * Cupola RPC: the JSON-RPC 2.0 envelope, the error codes, the method table and the route each
 * routed method calls. Ported from crates/wonderd/src/rpc/mod.rs; the guide is docs/protocol/RPC.md.
 *
 * Every method other than the protocol ones (`initialize`, `auth.challenge`, `events.*`) is one
 * fixed call to an HTTP route, run through the same router and authentication as a phone's request.
 * The table is an allowlist, not a forwarder: params are typed and only the named route is reached.
 *
 * Not ported: the JSON Schema generator (`schema`, `schema_text`, `ResultShape`, the `summary`
 * texts), which writes tests/contracts/rpc/wonder-rpc-v1.schema.json from the Rust types.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Decode from "./decode.ts";
import * as Serde from "./serde.ts";

/** crates/wonderd/src/rpc/mod.rs PROTOCOL_VERSION */
export const PROTOCOL_VERSION = 1;
export const JSONRPC = "2.0";
/** crates/wonderd/src/rpc/mod.rs LOCAL_SENDER: the device ID a send from the local owner carries. */
export const LOCAL_SENDER = "wonder-desktop";
/** crates/wonderd/src/rpc/server.rs MAX_REQUEST_BYTES: the largest request the host reads. */
export const MAX_REQUEST_BYTES = 256 * 1024;

/** crates/wonderd/src/rpc/mod.rs codes */
export const codes = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  /** Any method but `initialize` and `auth.challenge` before `initialize`. */
  NOT_INITIALIZED: -32090,
  ALREADY_INITIALIZED: -32091,
  /** More requests in flight on this connection than the host serves. */
  BUSY: -32092,
  UNSUPPORTED_VERSION: -32093,
  /**
   * crates/wonderd/src/rpc/mod.rs codes::for_http_status. A route refusal: `-32000 - (status - 400)`
   * for 4xx and `-32100 - (status - 500)` for 5xx, so 404 is -32004 and 503 is -32103.
   */
  forHttpStatus(status: number): number {
    if (status >= 400 && status <= 499) return -32000 - (status - 400);
    if (status >= 500 && status <= 599) return -32100 - (status - 500);
    return -32603;
  },
} as const;

/** crates/wonderd/src/rpc/mod.rs RequestId: an `i64` (kept exact) or a string. */
export type RequestId = number | bigint | string;

/** crates/wonderd/src/rpc/mod.rs Request */
export interface Request {
  readonly jsonrpc: string;
  readonly id: RequestId | undefined;
  readonly method: string;
  readonly params: Serde.Value | undefined;
}

/** crates/wonderd/src/rpc/mod.rs ErrorData */
export interface ErrorData {
  /** The status the route answered with, for a route refusal. */
  readonly httpStatus?: number;
  /** The route's JSON error body when it sent one. */
  readonly body?: Serde.Value;
  /** Protocol versions this host speaks, on `UNSUPPORTED_VERSION`. */
  readonly supported?: ReadonlyArray<number>;
}

/** crates/wonderd/src/rpc/mod.rs RpcError */
export class RpcError {
  readonly _tag = "RpcError";
  readonly code: number;
  /** User language; safe to show as is. */
  readonly message: string;
  readonly data: ErrorData | undefined;

  constructor(code: number, message: string, data?: ErrorData) {
    this.code = code;
    this.message = message;
    this.data = data;
  }

  /** crates/wonderd/src/rpc/mod.rs RpcError::invalid_params */
  static invalidParams(detail: string): RpcError {
    return new RpcError(codes.INVALID_PARAMS, `Invalid params: ${detail}`);
  }

  /**
   * crates/wonderd/src/rpc/mod.rs RpcError::from_http. A route refusal; its `detail` (or plain-text
   * body) is already user language.
   */
  static fromHttp(status: number, body: Uint8Array): RpcError {
    const parsed = Serde.parseSlice(body);
    const json = Result.isSuccess(parsed) ? parsed.success : undefined;
    let detail: string;
    if (json !== undefined) {
      const found = isObject(json) ? json["detail"] : undefined;
      detail = typeof found === "string" ? found : "";
    } else {
      detail = rustTrim(Buffer.from(body).toString("utf8"));
    }
    return new RpcError(codes.forHttpStatus(status), detail === "" ? defaultMessage(status) : detail, {
      httpStatus: status,
      ...(json !== undefined && isObject(json) ? { body: json } : {}),
    });
  }

  /** crates/wonderd/src/rpc/mod.rs RpcError::http_status */
  get httpStatus(): number | undefined {
    return this.data?.httpStatus;
  }

  /** The wire form: `code`, `message`, then `data` when there is any (its keys in struct order). */
  toWire(): Serde.Writable {
    const data = this.data;
    return {
      code: this.code,
      message: this.message,
      data:
        data === undefined
          ? undefined
          : {
              httpStatus: data.httpStatus,
              body: data.body === undefined ? undefined : sortedValue(data.body),
              supported: data.supported,
            },
    };
  }
}

const isObject = (value: Serde.Value): value is { readonly [key: string]: Serde.Value } =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Serde.Float);

/** A `Value` with every object's keys in `BTreeMap` order, so it can sit inside an ordered struct. */
export function sortedValue(value: Serde.Value): Serde.Value {
  if (Array.isArray(value)) return (value as ReadonlyArray<Serde.Value>).map(sortedValue);
  if (!isObject(value)) return value;
  const out: Record<string, Serde.Value> = {};
  for (const key of Serde.sortedKeys(value)) {
    Object.defineProperty(out, key, {
      value: sortedValue(value[key]!),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Rust `str::trim`: Unicode `White_Space`, which unlike JavaScript's `trim` leaves U+FEFF alone. */
export function rustTrim(text: string): string {
  const space =
    /^[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu;
  return text.replace(space, "");
}

/** crates/wonderd/src/rpc/mod.rs default_message */
function defaultMessage(status: number): string {
  switch (status) {
    case 401:
      return "This device is not signed in to this computer.";
    case 403:
      return "This action is not allowed from this connection.";
    case 404:
      return "Not found.";
    case 409:
      return "This changed on the computer. Refresh and try again.";
    case 503:
      return "Cupola is busy or still starting. Try again shortly.";
    default:
      return "The request failed.";
  }
}

/** crates/wonderd/src/rpc/mod.rs Incoming: what the host makes of one incoming frame. */
export type Incoming =
  /** A call, answered once under its ID. */
  | { readonly _tag: "Call"; readonly id: RequestId; readonly request: Request }
  /** A client notification, never answered. */
  | { readonly _tag: "Notification" }
  /** Answered once with this error, under the frame's ID when it has a readable one. */
  | { readonly _tag: "Invalid"; readonly id: RequestId | undefined; readonly error: RpcError };

/** crates/wonderd/src/rpc/mod.rs too_large */
export function tooLarge(): RpcError {
  return new RpcError(codes.INVALID_REQUEST, "This request is larger than the host reads.");
}

/** `serde_json::from_value::<RequestId>(..).ok()`: an integer that fits `i64`, or a string. */
function requestId(value: Serde.Value | undefined): RequestId | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") return value;
  if (typeof value === "bigint" && value <= (1n << 63n) - 1n) return value;
  return undefined;
}

/** crates/wonderd/src/rpc/mod.rs read_frame */
export function readFrame(text: string): Incoming {
  if (Buffer.byteLength(text, "utf8") > MAX_REQUEST_BYTES) {
    return { _tag: "Invalid", id: undefined, error: tooLarge() };
  }
  const parsed = Serde.parse(text);
  if (Result.isFailure(parsed)) {
    return {
      _tag: "Invalid",
      id: undefined,
      error: new RpcError(codes.PARSE_ERROR, `Not JSON: ${parsed.failure.message}`),
    };
  }
  const value = parsed.success;
  if (Array.isArray(value)) {
    return {
      _tag: "Invalid",
      id: undefined,
      error: new RpcError(
        codes.INVALID_REQUEST,
        "Batches are not supported; send one request per frame or line.",
      ),
    };
  }
  const id = isObject(value) ? requestId(value["id"]) : undefined;
  const request = readRequest(value);
  if (request !== undefined && request.jsonrpc === JSONRPC) {
    return request.id === undefined ? { _tag: "Notification" } : { _tag: "Call", id: request.id, request };
  }
  return {
    _tag: "Invalid",
    id,
    error: new RpcError(codes.INVALID_REQUEST, "Not a JSON-RPC 2.0 request."),
  };
}

/**
 * `serde_json::from_value::<Request>(value).ok()`. `Request` is not `deny_unknown_fields`; an `id`
 * of `null` is an absent one, and an `id` that is neither an `i64` nor a string fails the request.
 * serde also reads a struct from an array, but `read_frame` has answered arrays already.
 */
function readRequest(value: Serde.Value): Request | undefined {
  if (!isObject(value)) return undefined;
  const { jsonrpc, method } = value;
  if (typeof jsonrpc !== "string" || typeof method !== "string") return undefined;
  const rawId = value["id"];
  let id: RequestId | undefined;
  if (rawId !== undefined && rawId !== null) {
    id = requestId(rawId);
    if (id === undefined) return undefined;
  }
  const params = value["params"];
  return { jsonrpc, id, method, params: params === null ? undefined : params };
}

/** crates/wonderd/src/rpc/mod.rs Authority: who may call a method. The route enforces it; this documents it. */
export type Authority = "any" | "owner" | "pairedSigned" | "ownerOrSigned" | "sealedDevice";

/** crates/wonderd/src/rpc/mod.rs Method */
export interface Method {
  readonly name: string;
  readonly authority: Authority;
  /** `"GET /api/v1/host/status"`, or undefined for a protocol method. */
  readonly route: string | undefined;
  /** Callable before `initialize`. */
  readonly beforeInitialize: boolean;
}

const method = (name: string, route: string | undefined, authority: Authority): Method => ({
  name,
  authority,
  route,
  beforeInitialize: false,
});

/** crates/wonderd/src/rpc/mod.rs METHODS. The method table. Order is the order of the guide and the schema. */
export const METHODS: ReadonlyArray<Method> = [
  { name: "initialize", authority: "any", route: undefined, beforeInitialize: true },
  { name: "auth.challenge", authority: "any", route: "GET /api/v1/events/challenge", beforeInitialize: true },
  method("host.status", "GET /api/v1/host/status", "any"),
  method("host.providers", "GET /api/v1/host/providers", "owner"),
  method("media.orphans", "GET /api/v1/host/media/orphans", "owner"),
  method("media.prune", "POST /api/v1/host/media/orphans/prune", "owner"),
  method("host.name", "GET /api/v1/host/name", "any"),
  method("host.rename", "PUT /api/v1/host/name", "any"),
  method("devices.list", "GET /api/v1/devices", "any"),
  method("devices.revoke", "POST /api/v1/devices/{deviceId}/revoke", "ownerOrSigned"),
  method("devices.rename", "PATCH /api/v1/devices/{deviceId}", "owner"),
  method("devices.forget", "POST /api/v1/devices/{deviceId}/forget", "owner"),
  method("pairing.offer", "POST /api/v1/pairing/offers", "owner"),
  method("pairing.cancel", "POST /api/v1/pairing/offers/{offerId}/cancel", "owner"),
  method("pairing.pending", "GET /api/v1/pairing/pending", "owner"),
  method("pairing.confirm", "POST /api/v1/pairing/pending/{deviceId}/confirm", "owner"),
  method("pairing.reject", "POST /api/v1/pairing/pending/{deviceId}/reject", "owner"),
  method("relay.status", "GET /api/v1/relay", "any"),
  method("relay.set", "PUT /api/v1/relay/settings", "owner"),
  method("relay.enable", "POST /api/v1/relay/enable", "ownerOrSigned"),
  method("providers.list", "GET /api/v1/providers", "any"),
  method("providers.reconnect", "POST /api/v1/host/providers/{provider}/reconnect", "owner"),
  method("voice.status", "GET /api/v1/voice", "any"),
  method("voice.setKey", "PUT /api/v1/voice/openai-key", "any"),
  method("voice.removeKey", "DELETE /api/v1/voice/openai-key", "any"),
  method("voice.dictionary", "GET /api/v1/voice/dictionary", "owner"),
  method("voice.updateDictionary", "PUT /api/v1/voice/dictionary", "owner"),
  method("update.work", "GET /api/v1/host/update/work", "owner"),
  method("update.prepare", "POST /api/v1/host/update/prepare", "owner"),
  method("update.cancel", "POST /api/v1/host/update/cancel", "owner"),
  method("projects.list", "GET /api/v1/projects", "any"),
  method("threads.list", "GET /api/v1/projects/{projectId}/threads", "any"),
  method("models.list", "GET /api/v1/agent-options", "any"),
  method("threads.create", "POST /api/v1/projects/{projectId}/threads", "any"),
  method("threads.attach", "POST /api/v1/projects/{projectId}/threads/attach", "any"),
  method("threads.delegate", "POST /api/v1/conversations/{threadId}/delegations", "any"),
  method("threads.read", "GET /api/v1/conversations/{threadId}", "any"),
  method("threads.notifications", "GET /api/v1/conversations/{threadId}/notifications", "any"),
  method("threads.setNotifications", "PUT /api/v1/conversations/{threadId}/notifications", "any"),
  method("threads.moveToWorktree", "POST /api/v1/project-conversations/{threadId}/worktree", "any"),
  method("threads.send", "POST /api/v1/conversations/{threadId}/messages", "any"),
  method("threads.queue", "GET /api/v1/conversations/{threadId}/queue", "any"),
  method("queue.edit", "POST /api/v1/conversations/{threadId}/queue/{messageId}", "any"),
  method("approvals.list", "GET /api/v1/approvals", "any"),
  method("approvals.resolve", "POST /api/v1/approvals/{approvalId}/resolve", "pairedSigned"),
  method("events.checkpoint", "GET /api/v1/sync/checkpoint", "any"),
  method("events.subscribe", undefined, "any"),
  method("events.unsubscribe", undefined, "any"),
  method("http.request", undefined, "sealedDevice"),
  method("terminal.attach", undefined, "sealedDevice"),
  method("terminal.input", undefined, "sealedDevice"),
  method("terminal.resize", undefined, "sealedDevice"),
  method("terminal.ack", undefined, "sealedDevice"),
  method("terminal.detach", undefined, "sealedDevice"),
];

/** crates/wonderd/src/rpc/mod.rs method */
export function findMethod(name: string): Method | undefined {
  return METHODS.find((entry) => entry.name === name);
}

/** crates/wonderd/src/rpc/mod.rs NOTIFICATIONS: the notifications the host sends. */
export const NOTIFICATIONS: ReadonlyArray<string> = [
  "event",
  "events.ended",
  "events.batch",
  "terminal.output",
  "terminal.grid",
  "terminal.exit",
  "terminal.closed",
];

// ----- Params and results -----

/** crates/wonderd/src/rpc/mod.rs ClientInfo */
export const ClientInfo = Decode.strict({ name: Schema.String, version: Decode.option(Schema.String) });

/** crates/wonderd/src/rpc/mod.rs ClientCapabilities */
export const ClientCapabilities = Decode.strict({ compactView: Decode.withDefault(Schema.Boolean, () => false) });

/** crates/wonderd/src/rpc/mod.rs DeviceAuth: the session proof a paired device gives. */
export const DeviceAuth = Decode.strict({
  deviceId: Schema.String,
  csrfToken: Schema.String,
  challengeId: Schema.String,
  signature: Schema.String,
});

/** crates/wonderd/src/rpc/mod.rs InitializeParams */
export const InitializeParams = Decode.strict({
  protocolVersion: Decode.U32,
  clientInfo: ClientInfo,
  capabilities: Decode.withDefault(ClientCapabilities, () => ({ compactView: false })),
  auth: Decode.option(DeviceAuth),
});

/** crates/wonderd/src/rpc/mod.rs HostRenameParams */
export const HostRenameParams = Decode.strict({ name: Decode.option(Schema.String) });

/** crates/wonderd/src/rpc/mod.rs DeviceParams */
export const DeviceParams = Decode.strict({ deviceId: Schema.String });

/** crates/wonderd/src/rpc/mod.rs DeviceRenameParams */
export const DeviceRenameParams = Decode.strict({ deviceId: Schema.String, label: Schema.String });

/** crates/wonderd/src/rpc/mod.rs SignedAction: `signedActionFields` in the HTTP authority. */
export const SignedAction = Decode.strict({
  actionNonce: Schema.String,
  issuedAtMs: Decode.U64,
  signature: Schema.String,
});

/** crates/wonderd/src/rpc/mod.rs DevicesRevokeParams */
export const DevicesRevokeParams = Decode.strict({ deviceId: Schema.String, signed: Decode.option(SignedAction) });

/** crates/wonderd/src/rpc/mod.rs RelaySetParams */
export const RelaySetParams = Decode.strict({ allowed: Schema.Boolean });

/** crates/wonderd/src/rpc/mod.rs RelayEnableParams */
export const RelayEnableParams = Decode.strict({
  grant: Schema.String,
  label: Schema.String,
  signed: Decode.option(SignedAction),
});

/**
 * `http.request`'s `upload` (RPC.md, "HTTP through `http.request`", Uploads): where this chunk
 * goes in the file, and the whole file's size, SHA-256 (hex) and type. Not in the Rust host, and
 * not a field of `HttpRequestParams`: `parseHttpRequest` reads it apart, so every other params
 * error keeps the Rust host's own text (which names the fields it expects).
 */
export const HttpUploadParams = Decode.strict({
  offset: Decode.U64,
  totalBytes: Decode.U64,
  sha256: Schema.String,
  contentType: Schema.String,
});

/** crates/wonderd/src/rpc/mod.rs HttpRequestParams: one HTTP API call a phone makes through the sealed channel. */
export const HttpRequestParams = Decode.strict({
  responseCompression: Decode.option(Schema.String),
  method: Schema.String,
  path: Schema.String,
  body: Decode.option(Schema.String),
  compact: Decode.withDefault(Schema.Boolean, () => false),
  openFamilies: Decode.withDefault(Schema.Boolean, () => false),
});

/** crates/wonderd/src/rpc/mod.rs PairingOfferRoute */
export const PairingOfferRoute = Schema.Literals(["home"]);

/** crates/wonderd/src/rpc/mod.rs PairingOfferParams */
export const PairingOfferParams = Decode.strict({ route: Decode.option(PairingOfferRoute) });

/**
 * `{"route":"loopback"}`: an offer for a browser on this computer, which needs no connection address
 * (RPC.md, "A browser on this computer"). Cupola's addition, matched before `PairingOfferParams`
 * and only by exactly this body, so any other body gets the Rust host's own answer.
 */
export const LoopbackPairingOfferParams = Decode.strict({ route: Schema.Literals(["loopback"]) });

/** crates/wonderd/src/rpc/mod.rs PairingCancelParams */
export const PairingCancelParams = Decode.strict({ offerId: Schema.String });

/** crates/wonderd/src/rpc/mod.rs PairingConfirmParams (without the `dev-pairing` test feature) */
export const PairingConfirmParams = Decode.strict({ deviceId: Schema.String, code: Schema.String });

/** crates/wonderd/src/rpc/mod.rs ProvidersListParams */
export const ProvidersListParams = Decode.strict({ refresh: Decode.withDefault(Schema.Boolean, () => false) });

/** crates/wonderd/src/rpc/mod.rs ProviderId */
export const ProviderId = Schema.Literals(["codex", "claude", "opencode", "cursor"]);

/** crates/wonderd/src/rpc/mod.rs ProviderParams */
export const ProviderParams = Decode.strict({ provider: ProviderId });

/** crates/wonderd/src/rpc/mod.rs UpdateParams */
export const UpdateParams = Decode.strict({
  requestId: Schema.String,
  consentedRunning: Decode.option(Decode.U64),
});

/** crates/wonderd/src/rpc/mod.rs VoiceSetKeyParams */
export const VoiceSetKeyParams = Decode.strict({ apiKey: Schema.String });

/** crates/wonderd/src/rpc/mod.rs VoiceDictionaryParams */
export const VoiceDictionaryParams = Decode.strict({
  add: Decode.withDefault(Schema.Array(Schema.String), () => []),
  remove: Decode.withDefault(Schema.Array(Schema.String), () => []),
});

/** crates/wonderd/src/media_refs.rs OrphanParams */
export const OrphanParams = Decode.strict({ olderThanDays: Decode.option(Decode.U32) });

/** crates/wonderd/src/rpc/mod.rs Empty */
const Empty = Decode.strict({});

// ----- Routing -----

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** crates/wonderd/src/rpc/mod.rs RouteCall */
export interface RouteCall {
  readonly method: HttpMethod;
  /** Path and query, segments percent-encoded. */
  readonly uri: string;
  /** The JSON body, already as serde_json would write it. */
  readonly body: string | undefined;
}

/** crates/wonderd/src/rpc/mod.rs Caller: who is calling, for the params a route needs from the session. */
export type Caller = { readonly _tag: "Owner" } | { readonly _tag: "Device"; readonly deviceId: string };

/** crates/wonderd/src/rpc/mod.rs parse */
export function parse<T>(de: Decode.De<T>, params: Serde.Value | undefined): Result.Result<T, RpcError> {
  const value = params === undefined || params === null ? {} : params;
  return Result.mapError(Decode.fromValue(de, value), (error) => RpcError.invalidParams(error.message));
}

type DecodedParams<D> = D extends Decode.De<infer T> ? T : never;

/** `http.request`'s params: the Rust host's `HttpRequestParams`, and Cupola's `upload` when the call carries one. */
export function parseHttpRequest(params: Serde.Value | undefined): Result.Result<
  {
    readonly request: DecodedParams<typeof HttpRequestParams>;
    readonly upload: DecodedParams<typeof HttpUploadParams> | undefined;
  },
  RpcError
> {
  const object =
    typeof params === "object" && params !== null && !Array.isArray(params) && !(params instanceof Serde.Float)
      ? (params as { readonly [key: string]: Serde.Value })
      : undefined;
  if (object === undefined || !Object.hasOwn(object, "upload")) {
    return Result.map(parse(HttpRequestParams, params), (request) => ({ request, upload: undefined }));
  }
  const { upload: given, ...rest } = object;
  // `"upload": null` is no upload, as a missing field is.
  if (given === null) return Result.map(parse(HttpRequestParams, rest), (request) => ({ request, upload: undefined }));
  const upload = parse(HttpUploadParams, given);
  if (Result.isFailure(upload)) return Result.fail(upload.failure);
  return Result.map(parse(HttpRequestParams, rest), (request) => ({ request, upload: upload.success }));
}

/** crates/wonderd/src/rpc/mod.rs segment. Percent-encodes one path segment (IDs come from clients). */
export function segment(value: string): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const char = String.fromCharCode(byte);
    out += /^[A-Za-z0-9\-_.~]$/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** crates/wonderd/src/rpc/mod.rs query */
export function query(pairs: ReadonlyArray<readonly [string, string | undefined]>): string {
  const parts = pairs.flatMap(([key, value]) => (value === undefined ? [] : [`${key}=${segment(value)}`]));
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

/** crates/wonderd/src/rpc/mod.rs sender. The device a message is sent as: the session's, never a param. */
export function sender(caller: Caller): string {
  return caller._tag === "Owner" ? LOCAL_SENDER : caller.deviceId;
}

/** The chat methods: T3 serves chats in the fork, so these have no Cupola route to call. */
const CHAT_METHODS: ReadonlySet<string> = new Set([
  "projects.list",
  "threads.list",
  "models.list",
  "threads.create",
  "threads.attach",
  "threads.delegate",
  "threads.read",
  "threads.notifications",
  "threads.setNotifications",
  "threads.moveToWorktree",
  "threads.send",
  "threads.queue",
  "queue.edit",
  "approvals.list",
  "approvals.resolve",
]);

/**
 * crates/wonderd/src/rpc/mod.rs route. The route call for a routed method.
 *
 * Differs from Rust for the chat methods (`CHAT_METHODS`): their params are not read and the answer
 * is the one a missing route gives (404), because the chat routes are not part of this host.
 */
export function route(
  name: string,
  params: Serde.Value | undefined,
  _caller: Caller,
): Result.Result<RouteCall, RpcError> {
  const call = (method: HttpMethod, uri: string, body?: Serde.Writable): Result.Result<RouteCall, RpcError> =>
    Result.succeed({ method, uri, body: body === undefined ? undefined : Serde.toStringSorted(body) });
  const with_ = <T>(
    de: Decode.De<T>,
    then: (parsed: T) => Result.Result<RouteCall, RpcError>,
  ): Result.Result<RouteCall, RpcError> => Result.flatMap(parse(de, params), then);
  switch (name) {
    case "auth.challenge":
      return with_(Empty, () => call("GET", "/api/v1/events/challenge"));
    case "host.status":
      return with_(Empty, () => call("GET", "/api/v1/host/status"));
    case "host.providers":
      return with_(Empty, () => call("GET", "/api/v1/host/providers"));
    case "media.orphans":
      return with_(OrphanParams, (p) =>
        call(
          "GET",
          `/api/v1/host/media/orphans${p.olderThanDays === undefined ? "" : `?olderThanDays=${p.olderThanDays}`}`,
        ),
      );
    case "media.prune":
      return with_(OrphanParams, (p) =>
        call("POST", "/api/v1/host/media/orphans/prune", { olderThanDays: p.olderThanDays ?? null }),
      );
    case "host.name":
      return with_(Empty, () => call("GET", "/api/v1/host/name"));
    case "host.rename":
      return with_(HostRenameParams, (p) => call("PUT", "/api/v1/host/name", { name: p.name ?? null }));
    case "devices.list":
      return with_(Empty, () => call("GET", "/api/v1/devices"));
    case "devices.revoke":
      return with_(DevicesRevokeParams, (p) =>
        call(
          "POST",
          `/api/v1/devices/${segment(p.deviceId)}/revoke`,
          p.signed === undefined ? null : { ...p.signed },
        ),
      );
    case "devices.rename":
      return with_(DeviceRenameParams, (p) =>
        call("PATCH", `/api/v1/devices/${segment(p.deviceId)}`, { label: p.label }),
      );
    case "devices.forget":
      return with_(DeviceParams, (p) => call("POST", `/api/v1/devices/${segment(p.deviceId)}/forget`));
    case "pairing.offer":
      if (Result.isSuccess(parse(LoopbackPairingOfferParams, params))) {
        return call("POST", "/api/v1/pairing/offers", { route: "loopback" });
      }
      return with_(PairingOfferParams, (p) =>
        call("POST", "/api/v1/pairing/offers", p.route === undefined ? undefined : { route: p.route }),
      );
    case "pairing.cancel":
      return with_(PairingCancelParams, (p) =>
        call("POST", `/api/v1/pairing/offers/${segment(p.offerId)}/cancel`),
      );
    case "pairing.pending":
      return with_(Empty, () => call("GET", "/api/v1/pairing/pending"));
    case "pairing.confirm":
      return with_(PairingConfirmParams, (p) =>
        call("POST", `/api/v1/pairing/pending/${segment(p.deviceId)}/confirm`, { code: p.code }),
      );
    case "pairing.reject":
      return with_(DeviceParams, (p) => call("POST", `/api/v1/pairing/pending/${segment(p.deviceId)}/reject`));
    case "relay.status":
      return with_(Empty, () => call("GET", "/api/v1/relay"));
    case "relay.set":
      return with_(RelaySetParams, (p) => call("PUT", "/api/v1/relay/settings", { allowed: p.allowed }));
    case "relay.enable":
      return with_(RelayEnableParams, (p) =>
        call("POST", "/api/v1/relay/enable", {
          grant: p.grant,
          label: p.label,
          ...(p.signed === undefined
            ? {}
            : {
                actionNonce: p.signed.actionNonce,
                issuedAtMs: p.signed.issuedAtMs,
                signature: p.signed.signature,
              }),
        }),
      );
    case "providers.list":
      return with_(ProvidersListParams, (p) =>
        call("GET", `/api/v1/providers${query([["refresh", p.refresh ? "true" : undefined]])}`),
      );
    case "providers.reconnect":
      return with_(ProviderParams, (p) => call("POST", `/api/v1/host/providers/${p.provider}/reconnect`));
    case "update.work":
      return with_(Empty, () => call("GET", "/api/v1/host/update/work"));
    case "update.prepare":
    case "update.cancel":
      return with_(UpdateParams, (p) =>
        call("POST", `/api/v1/host/update/${name.slice("update.".length)}`, {
          requestId: p.requestId,
          consentedRunning: p.consentedRunning,
        }),
      );
    case "voice.status":
      return with_(Empty, () => call("GET", "/api/v1/voice"));
    case "voice.setKey":
      return with_(VoiceSetKeyParams, (p) => call("PUT", "/api/v1/voice/openai-key", { apiKey: p.apiKey }));
    case "voice.dictionary":
      return with_(Empty, () => call("GET", "/api/v1/voice/dictionary"));
    case "voice.updateDictionary":
      return with_(VoiceDictionaryParams, (p) =>
        call("PUT", "/api/v1/voice/dictionary", { add: p.add, remove: p.remove }),
      );
    case "voice.removeKey":
      return with_(Empty, () => call("DELETE", "/api/v1/voice/openai-key"));
    case "events.checkpoint":
      return with_(Empty, () => call("GET", "/api/v1/sync/checkpoint"));
    default:
      if (CHAT_METHODS.has(name)) return Result.fail(RpcError.fromHttp(404, new Uint8Array()));
      return Result.fail(new RpcError(codes.METHOD_NOT_FOUND, `Unknown method \`${name}\`.`));
  }
}

/** crates/wonderd/src/rpc/mod.rs sealed_http_path: the paths `http.request` may reach. */
export function sealedHttpPath(path: string): boolean {
  const resource = path.split("?")[0] ?? "";
  const bytes = Buffer.from(path, "utf8");
  return (
    path.startsWith("/api/v1/") &&
    bytes.every((byte) => byte > 0x20 && byte < 0x7f && byte !== 0x23 && byte !== 0x5c) &&
    !resource.split("/").some((part) => part === ".." || part === ".") &&
    !resource.includes("//") &&
    !["/api/v1/rpc", "/api/v1/rpc/sealed", "/api/v1/events"].includes(resource) &&
    (!resource.startsWith("/api/v1/pairing") ||
      ["/api/v1/pairing/session", "/api/v1/pairing/session/refresh-challenge"].includes(resource)) &&
    !resource.startsWith("/api/v1/mcp") &&
    !resource.endsWith("/socket")
  );
}

// ----- Writing frames -----

/** crates/wonderd/src/rpc/server.rs Reply */
export type Reply = Result.Result<Serde.Value, RpcError>;

/**
 * crates/wonderd/src/rpc/server.rs encode: one response frame. The result is a `Value`, so its
 * object keys are sorted; the envelope's are in `Response`'s order, and `id` is always present.
 */
export function encode(id: RequestId | undefined, reply: Reply): string {
  return Serde.toStringOrdered({
    jsonrpc: JSONRPC,
    id: id ?? null,
    result: Result.isSuccess(reply) ? sortedValue(reply.success) : undefined,
    error: Result.isFailure(reply) ? reply.failure.toWire() : undefined,
  });
}

/** crates/wonderd/src/rpc/server.rs notification */
export function notification(method: string, params: Serde.Value): string {
  return Serde.toStringOrdered({ jsonrpc: JSONRPC, method, params: sortedValue(params) });
}
