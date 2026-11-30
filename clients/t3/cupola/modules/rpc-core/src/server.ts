/**
 * The host side of Cupola RPC on `/api/v1/rpc`, and the same protocol inside a sealed channel on
 * `/api/v1/rpc/sealed`.
 *
 * A routed method becomes one internal request to the host's own router, carrying the
 * connection's credentials: the authentication middleware and the route decide exactly as they do
 * for the phone's HTTP request, on every call (so a revoked or expired session stops working
 * mid-connection).
 *
 * Ported from crates/wonderd/src/rpc/server.rs. The event subscriptions of that file belong to the
 * `events` group: they attach through `RpcMethods`. Its terminals are T3's now (`terminal.*` through
 * `t3.socket`); the table still names the five terminal methods, which answer 404.
 */
import { hostKey as loadHostKey } from "./hostKey.ts";
import { challengeWire, csrfTokenHash, NEVER_EXPIRES_AT_MS, sessionTokenHash } from "@cupola/api/protocol";
import { Pairing, nowMs } from "./pairingState.ts";
import * as Sealed from "@cupola/module-sealed/channel";
import { Devices } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import * as Http from "./http.ts";
import { logDeviceAuthRefusal, idPrefix, pairingRefusalReason } from "./refusals.ts";
import * as Protocol from "./protocol.ts";
import { HostRouter, type RouteContext } from "./router.ts";
import * as Decode from "./decode.ts";
import * as Serde from "./serde.ts";
import * as UploadHeaders from "./uploadHeaders.ts";
import { HostConfig, HostState, RELEASE_VERSION, RelayRoute } from "./state.ts";

const { codes, RpcError } = Protocol;
type RpcError = Protocol.RpcError;
type Reply = Protocol.Reply;
type RequestId = Protocol.RequestId;
type Decoded<D> = D extends Decode.De<infer T> ? T : never;

/** crates/wonderd/src/rpc/server.rs MAX_REQUEST_BYTES. The largest request the host reads. */
export const MAX_REQUEST_BYTES = Protocol.MAX_REQUEST_BYTES;
/** The largest route body passed back as a result, as the route wrote it. */
export const MAX_RESULT_BYTES = 16 * 1024 * 1024;
/** The largest reply frame the host sends, sealing tag included. */
export const MAX_RESPONSE_WIRE_BYTES = 24 * 1024 * 1024;
export const TOO_LARGE = "This is too large to send to your device.";
export const TOO_LARGE_FOR_RELAY =
  "This is too large to open over Reach from anywhere. Connect on the home network or Tailscale, then try again.";
/** The largest frame either socket reads; the frame cap is set with the message cap. */
export const MAX_PLAIN_FRAME_BYTES = MAX_REQUEST_BYTES + 1024;
export const MAX_SEALED_FRAME_BYTES = MAX_PLAIN_FRAME_BYTES + Sealed.TAG_BYTES;
export const MAX_IN_FLIGHT = 32;
/** Reply bytes that may wait in a connection's queue for a peer that reads slowly or not at all. */
export const MAX_QUEUED_REPLY_BYTES = 128 * 1024 * 1024;
/** Replies at most this long are never counted, so an error always has room. */
export const UNCOUNTED_REPLY_BYTES = 16 * 1024;
const QUEUE_UNIT = 1024;
/** Frames the outgoing queue holds (Rust: `mpsc::channel::<Outgoing>(256)`). */
export const OUTGOING_PLACES = 256;
const PING_AFTER = Duration.seconds(15);
/** A peer that sends nothing (not even a pong) for this long is gone. */
const IDLE_LIMIT_MS = 45_000;
const CLOSE_GRACE = Duration.seconds(1);
/** A sealed client has this long to finish its handshake and send its session. */
const HANDSHAKE_LIMIT = Duration.seconds(10);

const utf8 = new TextEncoder();
const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

/** crates/wonderd/src/rpc/server.rs Credentials: what the upgrade request proved, replayed on each routed call. */
export type Credentials =
  | { readonly _tag: "Owner"; readonly capability: string }
  | {
      readonly _tag: "Device";
      readonly deviceId: string;
      readonly session: string;
      readonly origin: string;
      /** Set by `initialize`; non-GET routes require it. */
      csrf: string | undefined;
      readonly homeRoute: Http.HomeRoute | undefined;
      /** Arrived over `/api/v1/rpc/sealed`: its routed calls are already decrypted. */
      readonly sealed: boolean;
    };

/** What a protocol method of another group sees of the connection it is called on. */
export interface Connection {
  readonly caller: Protocol.Caller;
  /** A paired device's sealed connection. */
  readonly sealed: boolean;
  /** `initialize` asked for the compact view. */
  readonly compact: boolean;
  /** Lives as long as the connection: fork subscriptions into it. */
  readonly scope: Scope.Scope;
  /** Queues one notification frame behind the replies already queued; false once the connection ended. */
  readonly notify: (text: string) => Effect.Effect<boolean>;
  /**
   * As `notify`, for a frame that must not be lost: while the connection's unread answers are at
   * their limit it waits for the peer to read instead of answering `BUSY`. False once the
   * connection ended.
   */
  readonly notifyWaiting: (text: string) => Effect.Effect<boolean>;
  /** The paired device and its session's CSRF token, as a route's signed action is checked against. */
  readonly device: Http.AuthenticatedDevice | undefined;
}

/**
 * What a group outside the method table adds to `initialize`'s answer while it serves its
 * methods: their names, its notifications, and its entries in `capabilities` for this connection.
 */
export interface Advert {
  readonly methods: ReadonlyArray<string>;
  readonly notifications: ReadonlyArray<string>;
  readonly capabilities: (connection: Connection) => Effect.Effect<Readonly<Record<string, Serde.Value>>>;
}

/** A protocol method another group serves on the connection (`events.subscribe`, …). */
export type ProtocolHandler = (
  connection: Connection,
  params: Serde.Value | undefined,
) => Effect.Effect<Reply>;

/**
 * The protocol methods of groups other than this one. A method of the table nobody registered
 * answers as a route nobody added does: 404, "Not found.".
 */
export class RpcMethods extends Context.Service<
  RpcMethods,
  {
    readonly register: (name: string, handler: ProtocolHandler) => Effect.Effect<void>;
    readonly find: (name: string) => ProtocolHandler | undefined;
    /** Lists a group's methods outside the table in `initialize`; each still needs `register`. */
    readonly advertise: (advert: Advert) => Effect.Effect<void>;
    readonly adverts: () => ReadonlyArray<Advert>;
  }
>()("@cupola/module-rpc-core/server/RpcMethods") {}

export const layerRpcMethods = Layer.sync(RpcMethods, () => {
  const handlers = new Map<string, ProtocolHandler>();
  const adverts: Array<Advert> = [];
  return RpcMethods.of({
    advertise: Effect.fn("RpcMethods.advertise")((advert: Advert) =>
      Effect.sync(() => void adverts.push(advert)),
    ),
    adverts: () => adverts,
    register: Effect.fn("RpcMethods.register")((name: string, handler: ProtocolHandler) =>
      Effect.sync(() => void handlers.set(name, handler)),
    ),
    find: (name) => handlers.get(name),
  });
});

/** The methods `RpcMethods` may serve: the table's protocol methods that are not this group's. */
const EXTENSION_METHODS: ReadonlySet<string> = new Set([
  "events.subscribe",
  "events.unsubscribe",
  "terminal.attach",
  "terminal.input",
  "terminal.resize",
  "terminal.ack",
  "terminal.detach",
]);

/** crates/wonderd/src/rpc/server.rs too_large: a routed call's answer that does not fit. */
export function tooLarge(): Reply {
  return Result.fail(RpcError.fromHttp(413, utf8.encode(Serde.toStringSorted({ detail: TOO_LARGE }))));
}

/** crates/wonderd/src/rpc/server.rs http_too_large: an HTTP 413 inside the channel, so the connection stays up. */
export function httpTooLarge(): Reply {
  return Result.succeed({
    status: 413,
    contentType: "application/json",
    body: Buffer.from(Serde.toStringSorted({ detail: TOO_LARGE_FOR_RELAY }), "utf8").toString("base64"),
  });
}

/** crates/wonderd/src/rpc/server.rs capped */
export function capped(id: RequestId | undefined, reply: Reply, oversized: () => Reply): string {
  const text = Protocol.encode(id, reply);
  return byteLength(text) + Sealed.TAG_BYTES <= MAX_RESPONSE_WIRE_BYTES ? text : Protocol.encode(id, oversized());
}

const busy = (message: string): RpcError => new RpcError(codes.BUSY, message);
const TOO_MANY_IN_FLIGHT = "Too many requests at once on this connection. Wait for some to finish.";
const refusedSignIn = (): RpcError =>
  new RpcError(codes.forHttpStatus(401), "This device is not signed in to this computer. Pair it again.");

/** One frame waiting for the writer, with its share of the queue budget, or the writer's own steps. */
type Outgoing =
  | { readonly _tag: "Frame"; readonly text: string; readonly units: number }
  | { readonly _tag: "Ping" }
  | { readonly _tag: "End" };

/**
 * The places of the outgoing queue (Rust: the bounded `mpsc` and its `OwnedPermit`s). A frame is
 * read only once its reply has a place, and the place returns when the writer takes the reply.
 */
class Places {
  #free: number;
  readonly #waiting: Array<() => void> = [];
  readonly #idle: Array<() => void> = [];
  readonly #capacity: number;

  constructor(capacity: number) {
    this.#capacity = capacity;
    this.#free = capacity;
  }

  /** Waits for a place. Interrupting the wait takes none. */
  readonly acquire: Effect.Effect<void> = Effect.callback<void>((resume) => {
    if (this.#free > 0) {
      this.#free -= 1;
      resume(Effect.void);
      return;
    }
    const waiter = (): void => {
      this.#free -= 1;
      resume(Effect.void);
    };
    this.#waiting.push(waiter);
    return Effect.sync(() => {
      const at = this.#waiting.indexOf(waiter);
      if (at >= 0) this.#waiting.splice(at, 1);
    });
  });

  release(): void {
    this.#free += 1;
    this.#waiting.shift()?.();
    if (this.#free === this.#capacity) for (const waiter of this.#idle.splice(0)) waiter();
  }

  /** Resolves once every place is back: no call is running and the writer has taken every reply. */
  readonly idle: Effect.Effect<void> = Effect.callback<void>((resume) => {
    if (this.#free === this.#capacity) {
      resume(Effect.void);
      return;
    }
    const waiter = (): void => resume(Effect.void);
    this.#idle.push(waiter);
    return Effect.sync(() => {
      const at = this.#idle.indexOf(waiter);
      if (at >= 0) this.#idle.splice(at, 1);
    });
  });
}

export const makeServer = Effect.gen(function* () {
  const config = yield* HostConfig;
  const state = yield* HostState;
  const router = yield* HostRouter;
  const pairing = yield* Pairing;
  const devices = yield* Devices.DeviceStore;
  const relay = yield* RelayRoute;
  const methods = yield* RpcMethods;

  /** crates/wonderd/src/rpc/server.rs builder: a router request carrying the connection's credentials. */
  const builder = (
    credentials: Credentials,
    compact: boolean,
    method: string,
    uri: string,
    body: string | undefined,
    extra: Readonly<Record<string, string>> = {},
  ): Http.HostRequest => {
    const question = uri.indexOf("?");
    const headers: Record<string, string> = { ...extra };
    if (credentials._tag === "Owner") {
      headers["host"] = "localhost";
      headers["x-wonder-loopback-capability"] = credentials.capability;
    } else {
      // The call names the route the socket was accepted on (a relay origin is trusted only for its own address).
      headers["host"] = credentials.origin.startsWith("https://")
        ? credentials.origin.slice("https://".length)
        : "localhost";
      headers["cookie"] = `__Host-wonder_session=${credentials.session}`;
      headers["origin"] = credentials.origin;
      if (credentials.csrf !== undefined) headers["x-wonder-csrf"] = credentials.csrf;
    }
    if (compact) headers["x-wonder-history-view"] = "compact";
    if (body !== undefined) headers["content-type"] = "application/json";
    return {
      method,
      path: question < 0 ? uri : uri.slice(0, question),
      query: question < 0 ? undefined : uri.slice(question + 1),
      headers,
      body: body === undefined ? new Uint8Array() : utf8.encode(body),
      ...(credentials._tag === "Device" && credentials.homeRoute !== undefined
        ? { homeRoute: credentials.homeRoute }
        : {}),
      ...(credentials._tag === "Device" && credentials.sealed ? { sealedCall: true } : {}),
    };
  };

  /** crates/wonderd/src/rpc/server.rs dispatch: one route call through the router with the connection's credentials. */
  const dispatch = Effect.fn("rpc.dispatch")(function* (
    credentials: Credentials,
    compact: boolean,
    call: Protocol.RouteCall,
  ) {
    const response = yield* router.handle(builder(credentials, compact, call.method, call.uri, call.body));
    if (response.body.length > MAX_RESULT_BYTES) return tooLarge();
    if (response.status < 200 || response.status > 299) {
      return Result.fail(RpcError.fromHttp(response.status, response.body)) as Reply;
    }
    if (response.body.length === 0) return Result.succeed({}) as Reply;
    return Result.mapError(
      Serde.parseSlice(response.body),
      () => new RpcError(codes.INTERNAL_ERROR, "The host answered with something other than JSON."),
    ) as Reply;
  });

  /**
   * crates/wonderd/src/rpc/server.rs dispatch_http. `http.request`: one of the device's HTTP API
   * calls, answered with its status, error code and body whatever the status. History compression
   * applies only to stored chat history, which this host does not serve, so no body is compressed.
   */
  const dispatchHttp = Effect.fn("rpc.dispatchHttp")(function* (
    credentials: Credentials,
    params: Decoded<typeof Protocol.HttpRequestParams>,
    upload?: Decoded<typeof Protocol.HttpUploadParams>,
  ) {
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(params.method)) {
      return Result.fail(RpcError.invalidParams("not an HTTP method")) as Reply;
    }
    if (!Protocol.sealedHttpPath(params.path)) {
      return Result.fail(
        new RpcError(codes.forHttpStatus(404), "This isn't available through the relay."),
      ) as Reply;
    }
    if (params.responseCompression !== undefined && params.responseCompression !== "deflate-raw") {
      return Result.fail(RpcError.invalidParams("unsupported response compression")) as Reply;
    }
    let request = builder(
      credentials,
      params.compact,
      params.method,
      params.path,
      upload === undefined ? params.body : undefined,
      params.openFamilies ? { "x-wonder-agent-families": "open" } : {},
    );
    if (upload !== undefined) {
      // One chunk of a staged upload (http-bridge `uploads.ts`): `body` is the chunk in base64, and
      // the route reads where it goes from these headers. Only the upload path takes one.
      const chunk = UploadHeaders.chunkBytes(params.body);
      if (!UploadHeaders.isUploadPath(params.method, request.path) || chunk === undefined) {
        return Result.fail(
          RpcError.invalidParams(
            chunk === undefined ? "an upload's body is its chunk in base64" : "upload is only for an attachment upload",
          ),
        ) as Reply;
      }
      request = { ...request, headers: { ...request.headers, ...UploadHeaders.fromParams(upload) }, body: chunk };
    }
    const response = yield* router.handle(request);
    // A route's own word that the call was malformed (the upload path without `upload`).
    const invalid = Http.header(response, UploadHeaders.INVALID_PARAMS);
    if (invalid !== undefined) return Result.fail(RpcError.invalidParams(invalid)) as Reply;
    if (response.body.length > MAX_RESULT_BYTES) return httpTooLarge();
    const staged = Http.header(response, UploadHeaders.STAGED);
    return Result.succeed({
      status: response.status,
      contentType: Http.header(response, "content-type") ?? null,
      errorCode: Http.header(response, "x-wonder-error") ?? null,
      previewSha256: Http.header(response, "x-wonder-preview-sha256") ?? null,
      // A T3 asset's own SHA-256 (http-bridge `assets.ts`); no Rust route sets it.
      sha256: Http.header(response, "x-cupola-sha256") ?? null,
      // Bytes of a staged upload the host holds (http-bridge `uploads.ts`); upload calls only.
      staged: staged === undefined ? null : Number(staged),
      body: Buffer.from(response.body).toString("base64"),
    }) as Reply;
  });

  /** `skip_serializing_if = "Option::is_none"` for the `http.request` result. */
  const withoutNulls = (reply: Reply): Reply =>
    Result.map(reply, (value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof Serde.Float) {
        return value;
      }
      return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null));
    });

  /**
   * crates/wonderd/src/rpc/server.rs serve: one connection, from its first frame to its close.
   * `channel` is the sealed channel of `/api/v1/rpc/sealed`.
   */
  const serve = (
    socket: Http.HostSocket,
    credentials: Credentials,
    channel: { readonly sealer: Sealed.Sealer; readonly opener: Sealed.Opener } | undefined,
  ): Effect.Effect<void> =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        // Subscribe before anything else so a revocation cannot slip between the upgrade and the first call.
        const revocations = yield* PubSub.subscribe(state.revocations);
        const outgoing = yield* Queue.unbounded<Outgoing>();
        const places = new Places(OUTGOING_PLACES);
        const writerEnded = yield* Deferred.make<void>();
        let queuedUnits = 0;
        /** `notifyWaiting` callers waiting for the peer to read. */
        const budgetWaiters: Array<() => void> = [];
        let inFlight = 0;
        let initialized = false;
        let compact = false;
        let ended = false;

        const deviceId = credentials._tag === "Device" ? credentials.deviceId : undefined;
        const caller: Protocol.Caller =
          credentials._tag === "Owner" ? { _tag: "Owner" } : { _tag: "Device", deviceId: credentials.deviceId };

        const writer = yield* Effect.forkScoped(
          Effect.gen(function* () {
            for (;;) {
              const next = yield* Queue.take(outgoing);
              if (next._tag === "End") break;
              if (next._tag === "Ping") {
                if (!(yield* socket.ping)) break;
                continue;
              }
              places.release();
              // One writer seals every frame, so nonces follow send order.
              let frame: string | Uint8Array = next.text;
              if (channel !== undefined) {
                const sealed = channel.sealer.seal(utf8.encode(next.text));
                if (Result.isFailure(sealed)) break;
                frame = sealed.success;
              }
              const sent = yield* socket.send(frame);
              // The reply leaves the queue budget once it is written.
              queuedUnits -= next.units;
              if (next.units > 0) for (const waiter of budgetWaiters.splice(0)) waiter();
              if (!sent) break;
            }
            yield* socket.close;
          }).pipe(Effect.ensuring(Deferred.succeed(writerEnded, undefined))),
        );
        yield* Effect.forkScoped(
          Effect.forever(Effect.andThen(Effect.sleep(PING_AFTER), Queue.offer(outgoing, { _tag: "Ping" }))),
        );

        /** crates/wonderd/src/rpc/server.rs Slot::send: answers into a held place without waiting. */
        const send = (id: RequestId | undefined, text: string): void => {
          const length = byteLength(text);
          if (length <= UNCOUNTED_REPLY_BYTES) {
            Queue.offerUnsafe(outgoing, { _tag: "Frame", text, units: 0 });
            return;
          }
          const units = Math.min(Math.ceil(length / QUEUE_UNIT), 0xffff_ffff);
          if (queuedUnits + units <= MAX_QUEUED_REPLY_BYTES / QUEUE_UNIT) {
            queuedUnits += units;
            Queue.offerUnsafe(outgoing, { _tag: "Frame", text, units });
            return;
          }
          const refused = Protocol.encode(
            id,
            Result.fail(
              busy(
                "Too many answers are waiting for this connection to read them. Read what has arrived, then ask again.",
              ),
            ),
          );
          Queue.offerUnsafe(outgoing, { _tag: "Frame", text: refused, units: 0 });
        };
        /** crates/wonderd/src/rpc/server.rs reply, reply_or */
        const reply = (id: RequestId | undefined, answer: Reply, oversized: () => Reply = tooLarge): void =>
          send(id, capped(id, answer, oversized));

        const budgetFreed: Effect.Effect<void> = Effect.callback<void>((resume) => {
          const waiter = (): void => resume(Effect.void);
          budgetWaiters.push(waiter);
          return Effect.sync(() => {
            const at = budgetWaiters.indexOf(waiter);
            if (at >= 0) budgetWaiters.splice(at, 1);
          });
        });
        const notifyWaiting = Effect.fn("rpc.notifyWaiting")(function* (text: string) {
          const length = byteLength(text);
          const units = length <= UNCOUNTED_REPLY_BYTES ? 0 : Math.min(Math.ceil(length / QUEUE_UNIT), 0xffff_ffff);
          // A frame alone in the budget always fits, so one larger than the budget is not stuck.
          const fits = (): boolean =>
            units === 0 || queuedUnits === 0 || queuedUnits + units <= MAX_QUEUED_REPLY_BYTES / QUEUE_UNIT;
          for (;;) {
            if (ended) return false;
            if (!fits()) {
              yield* budgetFreed;
              continue;
            }
            yield* places.acquire;
            // Rechecked: another sender may have taken the room while this one waited for a place.
            if (!ended && fits()) break;
            places.release();
          }
          queuedUnits += units;
          Queue.offerUnsafe(outgoing, { _tag: "Frame", text, units });
          return true;
        });
        const connection = (): Connection => ({
          caller,
          sealed: credentials._tag === "Device" && credentials.sealed,
          compact,
          scope,
          notify: Effect.fn("rpc.notify")(function* (text: string) {
            if (ended) return false;
            yield* places.acquire;
            send(undefined, text);
            return true;
          }),
          notifyWaiting,
          device:
            credentials._tag === "Device" && credentials.csrf !== undefined
              ? { deviceId: credentials.deviceId, sessionBinding: credentials.csrf }
              : undefined,
        });

        /** crates/wonderd/src/rpc/server.rs deadline_after: a session deadline as a clock time. */
        const deadlineAfter = (remainingMs: bigint) =>
          Effect.map(Clock.currentTimeMillis, (now) => now + Number(remainingMs > 0n ? remainingMs : 0n));

        /** crates/wonderd/src/rpc/server.rs Session::initialize */
        const initialize = Effect.fn("rpc.initialize")(function* (params: Serde.Value | undefined) {
          const failed = (error: RpcError) => ({ answer: Result.fail(error) as Reply, deadline: undefined });
          if (initialized) {
            return failed(new RpcError(codes.ALREADY_INITIALIZED, "This connection is already initialized."));
          }
          const parsed = Protocol.parse(Protocol.InitializeParams, params);
          if (Result.isFailure(parsed)) return failed(parsed.failure);
          const request = parsed.success;
          if (request.protocolVersion !== Protocol.PROTOCOL_VERSION) {
            return failed(
              new RpcError(
                codes.UNSUPPORTED_VERSION,
                `This computer speaks Cupola RPC version ${Protocol.PROTOCOL_VERSION}. Update Cupola on this computer or the client so they match.`,
                { supported: [Protocol.PROTOCOL_VERSION] },
              ),
            );
          }
          let deadline: number | undefined;
          if (credentials._tag === "Device") {
            // The same proof `/api/v1/events` asks for: the session with its CSRF token, then a
            // signature over a fresh one-time challenge.
            const auth = request.auth;
            if (auth === undefined) {
              return failed(RpcError.invalidParams("a paired device must send `auth` (see auth.challenge)"));
            }
            const now = yield* nowMs;
            const again = yield* nowMs;
            const expires = yield* pairing.use((held) => {
              const verified = held.protocol.verifySession(credentials.session, Option.some(auth.csrfToken), now);
              if (Result.isFailure(verified)) return undefined;
              if (verified.success !== credentials.deviceId || auth.deviceId !== credentials.deviceId) {
                return undefined;
              }
              const fresh = held.protocol.verifyFreshChallenge(
                auth.challengeId,
                credentials.deviceId,
                auth.signature,
                again,
              );
              if (Result.isFailure(fresh)) return undefined;
              return { at: held.protocol.sessionExpiresAtMs(credentials.session) };
            });
            if (expires === undefined) return failed(refusedSignIn());
            if (Option.isSome(expires.at)) {
              deadline = yield* deadlineAfter(expires.at.value > now ? expires.at.value - now : 0n);
            }
            credentials.csrf = auth.csrfToken;
          }
          initialized = true;
          compact = request.capabilities.compactView;
          const adverts = methods.adverts();
          let advertised: Readonly<Record<string, Serde.Value>> = {};
          for (const advert of adverts) advertised = { ...advertised, ...(yield* advert.capabilities(connection())) };
          const result: Serde.Value = {
            protocolVersion: Protocol.PROTOCOL_VERSION,
            serverInfo: { name: "wonderd", version: RELEASE_VERSION, apiVersion: "v1" },
            authority: credentials._tag === "Owner" ? "owner" : "device",
            ...(deviceId === undefined ? {} : { deviceId }),
            hostEpoch: state.hostEpoch,
            hostInstallationId: state.hostInstallationId,
            methods: [...Protocol.METHODS.map((entry) => entry.name), ...adverts.flatMap((advert) => advert.methods)],
            notifications: [...Protocol.NOTIFICATIONS, ...adverts.flatMap((advert) => advert.notifications)],
            capabilities: {
              ...advertised,
              compactView: true,
              eventBatches: true,
              historyCompression: ["deflate-raw"],
              openAgentFamilies: true,
              maxInFlight: MAX_IN_FLIGHT,
              maxRequestBytes: MAX_REQUEST_BYTES,
            },
          };
          return { answer: Result.succeed(result) as Reply, deadline };
        });

        /** crates/wonderd/src/rpc/server.rs Session::session_deadline: the next deadline, or `false` once the session ended. */
        const sessionDeadline = Effect.gen(function* () {
          if (credentials._tag !== "Device") return undefined;
          const now = yield* nowMs;
          const expires = yield* pairing.use((held) =>
            Result.isFailure(held.protocol.verifySession(credentials.session, Option.none(), now))
              ? undefined
              : { at: held.protocol.sessionExpiresAtMs(credentials.session) },
          );
          if (expires === undefined) return false as const;
          if (Option.isNone(expires.at)) return undefined;
          const remaining = expires.at.value > now ? expires.at.value - now : 0n;
          return yield* deadlineAfter(remaining > 1n ? remaining : 1n);
        });

        /** A call that keeps its place while it runs, so its answer never waits (Rust: `tokio::spawn`). */
        const spawn = (id: RequestId, answer: Effect.Effect<Reply>, oversized: () => Reply = tooLarge) => {
          inFlight += 1;
          return Effect.forkIn(
            answer.pipe(
              Effect.map((result) => reply(id, result, oversized)),
              Effect.onInterrupt(() => Effect.sync(() => places.release())),
              Effect.ensuring(Effect.sync(() => void (inFlight -= 1))),
            ),
            scope,
          );
        };

        /**
         * crates/wonderd/src/rpc/server.rs Session::handle. Handles one frame, answering into the
         * held place without waiting. Returns a new session deadline after `initialize`.
         */
        const handle = Effect.fn("rpc.handle")(function* (text: string) {
          const incoming = Protocol.readFrame(text);
          // No client notifications are defined; ignore them, as JSON-RPC asks.
          if (incoming._tag === "Notification") {
            places.release();
            return undefined;
          }
          if (incoming._tag === "Invalid") {
            reply(incoming.id, Result.fail(incoming.error));
            return undefined;
          }
          const { id, request } = incoming;
          const method = Protocol.findMethod(request.method);
          if (method === undefined) {
            // A method outside the table that a group advertised and registered (`RpcMethods`).
            const advertised = methods.adverts().some((advert) => advert.methods.includes(request.method))
              ? methods.find(request.method)
              : undefined;
            if (advertised === undefined) {
              reply(id, Result.fail(new RpcError(codes.METHOD_NOT_FOUND, `Unknown method \`${request.method}\`.`)));
            } else if (!initialized) {
              reply(id, Result.fail(new RpcError(codes.NOT_INITIALIZED, "Call `initialize` first.")));
            } else {
              reply(id, yield* advertised(connection(), request.params));
            }
            return undefined;
          }
          if (method.name === "initialize") {
            const { answer, deadline } = yield* initialize(request.params);
            reply(id, answer);
            return Result.isSuccess(answer) ? { deadline } : undefined;
          }
          if (!initialized && !method.beforeInitialize) {
            reply(id, Result.fail(new RpcError(codes.NOT_INITIALIZED, "Call `initialize` first.")));
            return undefined;
          }
          if (method.name === "auth.challenge" && deviceId === undefined) {
            reply(
              id,
              Result.fail(
                new RpcError(
                  codes.forHttpStatus(403),
                  "Only a paired device signs in with a challenge. This computer is already signed in as its owner.",
                ),
              ),
            );
            return undefined;
          }
          if (EXTENSION_METHODS.has(method.name)) {
            const handler = methods.find(method.name);
            const answer =
              handler === undefined
                ? (Result.fail(RpcError.fromHttp(404, new Uint8Array())) as Reply)
                : yield* handler(connection(), request.params);
            reply(id, answer);
            return undefined;
          }
          if (method.name === "http.request") {
            if (!(credentials._tag === "Device" && credentials.sealed)) {
              reply(
                id,
                Result.fail(
                  new RpcError(
                    codes.forHttpStatus(403),
                    "Only a paired phone's sealed connection can use `http.request`.",
                  ),
                ),
              );
              return undefined;
            }
            const params = Protocol.parseHttpRequest(request.params);
            if (Result.isFailure(params)) {
              reply(id, Result.fail(params.failure));
              return undefined;
            }
            if (inFlight >= MAX_IN_FLIGHT) {
              reply(id, Result.fail(busy(TOO_MANY_IN_FLIGHT)));
              return undefined;
            }
            yield* spawn(id, Effect.map(dispatchHttp(credentials, params.success.request, params.success.upload), withoutNulls), httpTooLarge);
            return undefined;
          }
          if (inFlight >= MAX_IN_FLIGHT) {
            reply(id, Result.fail(busy(TOO_MANY_IN_FLIGHT)));
            return undefined;
          }
          const call = Protocol.route(method.name, request.params, caller);
          const callCompact = compact;
          yield* spawn(
            id,
            Result.isFailure(call)
              ? Effect.succeed(Result.fail(call.failure) as Reply)
              : dispatch(credentials, callCompact, call.success),
          );
          return undefined;
        });

        type Wake =
          | { readonly _tag: "Frame"; readonly message: Http.SocketMessage }
          | { readonly _tag: "Revoked"; readonly deviceId: string }
          | { readonly _tag: "Expiry" }
          | { readonly _tag: "Idle" }
          | { readonly _tag: "WriterEnded" };

        let placeHeld = false;
        let deadline: number | undefined;
        let lastReceived = yield* Clock.currentTimeMillis;
        // A frame is read only once its reply has a place in the outgoing queue, so a peer that
        // stops reading stalls its own requests and never this loop: revocation, expiry and the
        // idle limit stay live.
        const nextFrame: Effect.Effect<Wake> = Effect.gen(function* () {
          if (!placeHeld) {
            yield* Effect.uninterruptibleMask((restore) =>
              Effect.andThen(
                restore(places.acquire),
                Effect.sync(() => void (placeHeld = true)),
              ),
            );
          }
          return { _tag: "Frame", message: yield* socket.recv };
        });
        const sleepUntil = (at: number) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Duration.millis(Math.max(0, at - now))));

        for (;;) {
          const wake: Wake = yield* Effect.raceAll([
            nextFrame,
            Effect.map(PubSub.take(revocations), (revoked): Wake => ({ _tag: "Revoked", deviceId: revoked })),
            deadline === undefined
              ? Effect.never
              : Effect.as(sleepUntil(deadline), { _tag: "Expiry" } satisfies Wake),
            Effect.as(sleepUntil(lastReceived + IDLE_LIMIT_MS), { _tag: "Idle" } satisfies Wake),
            Effect.as(Deferred.await(writerEnded), { _tag: "WriterEnded" } satisfies Wake),
          ]);
          if (wake._tag === "Idle" || wake._tag === "WriterEnded") break;
          if (wake._tag === "Revoked") {
            if (deviceId === wake.deviceId) break;
            continue;
          }
          if (wake._tag === "Expiry") {
            // Recheck the pairing state rather than trusting the timer.
            const again = yield* sessionDeadline;
            if (again === false) break;
            deadline = again;
            continue;
          }
          lastReceived = yield* Clock.currentTimeMillis;
          const message = wake.message;
          if (message._tag === "Closed") break;
          if (message._tag === "Control") continue;
          let text: string;
          if (channel !== undefined) {
            // On a sealed connection only frames that open are read; anything else (altered,
            // replayed, plaintext) ends it.
            if (message._tag !== "Binary") break;
            const opened = channel.opener.open(message.bytes);
            if (Result.isFailure(opened)) break;
            const plain = Buffer.from(opened.success);
            const decoded = plain.toString("utf8");
            if (!Buffer.from(decoded, "utf8").equals(plain)) break;
            text = decoded;
          } else if (message._tag === "Binary") {
            placeHeld = false;
            reply(
              undefined,
              Result.fail(new RpcError(codes.INVALID_REQUEST, "Send each request as one JSON text frame.")),
            );
            continue;
          } else {
            text = message.text;
          }
          placeHeld = false;
          const handled = yield* handle(text);
          if (handled !== undefined) deadline = handled.deadline;
        }
        ended = true;
        if (placeHeld) places.release();
        // Answers already on their way get a moment; calls still running (a provider sign-in)
        // must not hold a closed or revoked socket open.
        const drained = Effect.gen(function* () {
          yield* places.idle;
          yield* Queue.offer(outgoing, { _tag: "End" });
          yield* Fiber.join(writer);
        });
        const finished = yield* Effect.timeoutOption(drained, CLOSE_GRACE);
        if (Option.isNone(finished)) {
          yield* Fiber.interrupt(writer);
          yield* socket.abort;
        }
      }),
    );

  /** crates/wonderd/src/rpc/server.rs next_message */
  const nextMessage = (socket: Http.HostSocket): Effect.Effect<Http.SocketMessage> =>
    Effect.gen(function* () {
      for (;;) {
        const message = yield* socket.recv;
        if (message._tag !== "Control") return message;
      }
    });

  /** crates/wonderd/src/rpc/server.rs read_sealed: the next handshake frame, which must open. */
  const readSealed = (socket: Http.HostSocket, opener: Sealed.Opener) =>
    Effect.map(nextMessage(socket), (message) => {
      if (message._tag !== "Binary") return undefined;
      const opened = opener.open(message.bytes);
      return Result.isSuccess(opened) ? opened.success : undefined;
    });

  const sendSealed = (socket: Http.HostSocket, sealer: Sealed.Sealer, text: string) => {
    const frame = sealer.seal(utf8.encode(text));
    return Result.isFailure(frame) ? Effect.succeed(false) : socket.send(frame.success);
  };

  /** crates/wonderd/src/rpc/server.rs log_renewal_refusal */
  const logRenewalRefusal = (subject: string, reason: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const words = pairingRefusalReason(reason);
      if (words !== undefined) logDeviceAuthRefusal("relay session renewal", subject, words, now);
    });

  type Verified = Result.Result<{ deviceId: string; session: string }, RpcError | undefined>;

  /**
   * crates/wonderd/src/rpc/server.rs renew_sealed. Renews an ended session inside the handshake:
   * the same proof as `POST /api/v1/pairing/session`, for the origin this socket arrived on. A
   * failure of `undefined` is the ordinary refusal.
   */
  const renewSealed = Effect.fn("rpc.renewSealed")(function* (
    socket: Http.HostSocket,
    origin: string,
    renewDeviceId: string,
    sealer: Sealed.Sealer,
    opener: Sealed.Opener,
  ) {
    const refused: Verified = Result.fail(undefined);
    const subject = `device ${idPrefix(renewDeviceId)}`;
    const issuedAt = yield* nowMs;
    const issued = yield* pairing.use((held) =>
      held.protocol.issueFreshChallenge(renewDeviceId, origin, state.hostInstallationId, issuedAt),
    );
    if (Result.isFailure(issued)) {
      yield* logRenewalRefusal(subject, issued.failure.reason);
      return refused;
    }
    const challenge = issued.success;
    const challengeText = Serde.toStringOrdered(challengeWire(challenge));
    if (!(yield* sendSealed(socket, sealer, Sealed.renewalChallenge(challengeText)))) return refused;
    const frame = yield* readSealed(socket, opener);
    if (frame === undefined) return refused;
    const answer = Sealed.parseRenewAnswer(frame);
    if (Result.isFailure(answer)) return refused;
    // Only the challenge issued on this connection, never one from elsewhere.
    if (answer.success.challengeId !== challenge.challengeId) return refused;
    const outcome = yield* pairing.withLock((held) =>
      Effect.gen(function* () {
        const now = yield* nowMs;
        const verified = held.protocol.verifyChallenge(answer.success.challengeId, answer.success.signature, now);
        if (Result.isFailure(verified)) return { _tag: "Refused" as const, reason: verified.failure.reason };
        const session = verified.success;
        const stored = yield* Effect.result(
          devices.insertSession(
            sessionTokenHash(session.sessionToken),
            session.deviceId,
            csrfTokenHash(session.csrfToken),
            Number(session.expiresAtMs),
            String(yield* nowMs),
          ),
        );
        if (Result.isFailure(stored)) {
          held.protocol.rollbackSession(answer.success.challengeId, session);
          return { _tag: "Unsaved" as const };
        }
        return { _tag: "Renewed" as const, session };
      }),
    );
    if (outcome._tag === "Refused") {
      yield* logRenewalRefusal(subject, outcome.reason);
      return refused;
    }
    if (outcome._tag === "Unsaved") {
      return Result.fail(
        new RpcError(codes.forHttpStatus(503), "This computer could not sign this device in just now. Try again."),
      ) as Verified;
    }
    const session = outcome.session;
    const renewed = Sealed.renewalRenewed({
      sessionToken: session.sessionToken,
      csrfToken: session.csrfToken,
      deviceId: session.deviceId,
      hostInstallationId: session.hostInstallationId,
      expiresAtMs: session.expiresAtMs === NEVER_EXPIRES_AT_MS ? undefined : session.expiresAtMs,
    });
    if (!(yield* sendSealed(socket, sealer, renewed))) return refused;
    return Result.succeed({ deviceId: session.deviceId, session: session.sessionToken }) as Verified;
  });

  /**
   * crates/wonderd/src/rpc/server.rs open_sealed. Runs the sealed handshake, then reads the
   * session from the first sealed frame, or renews it. `undefined` ends the connection; a client
   * whose session is not valid is told so, sealed, first.
   */
  const openSealed = Effect.fn("rpc.openSealed")(function* (
    socket: Http.HostSocket,
    origin: string,
    homeRoute: Http.HomeRoute | undefined,
  ) {
    const hello = yield* nextMessage(socket);
    if (hello._tag !== "Text") return undefined;
    const hostKey = yield* Effect.result(loadHostKey(config.dataDir));
    if (Result.isFailure(hostKey)) return undefined;
    const accepted = Sealed.accept(hello.text, hostKey.success, origin);
    if (Result.isFailure(accepted)) return undefined;
    const { welcome, sealer, opener } = accepted.success;
    if (!(yield* socket.send(welcome))) return undefined;
    const first = yield* readSealed(socket, opener);
    if (first === undefined) return undefined;
    const opening = Sealed.parseOpening(first);
    if (Result.isFailure(opening)) return undefined;
    let verified: Verified;
    if (opening.success._tag === "Session") {
      const session = opening.success.session;
      const now = yield* nowMs;
      const known = yield* pairing.use((held) => held.protocol.verifySession(session, Option.none(), now));
      verified = Result.isSuccess(known)
        ? Result.succeed({ deviceId: known.success, session })
        : Result.fail(undefined);
    } else {
      verified = yield* renewSealed(socket, origin, opening.success.deviceId, sealer, opener);
    }
    if (Result.isFailure(verified)) {
      const refusal = Protocol.encode(undefined, Result.fail(verified.failure ?? refusedSignIn()));
      yield* sendSealed(socket, sealer, refusal);
      return undefined;
    }
    const credentials: Credentials = {
      _tag: "Device",
      deviceId: verified.success.deviceId,
      session: verified.success.session,
      origin,
      csrf: undefined,
      homeRoute,
      sealed: true,
    };
    return { credentials, channel: { sealer, opener } };
  });

  /** crates/wonderd/src/rpc/server.rs socket: `GET /api/v1/rpc`. */
  const socketRoute = (context: RouteContext): Effect.Effect<Http.HostResponse> =>
    Effect.sync(() => {
      const upgrade = Http.webSocketUpgrade(context.request);
      if (Result.isFailure(upgrade)) return upgrade.failure;
      const { authority, request } = context;
      let credentials: Credentials;
      if (authority.localOwner) {
        credentials = { _tag: "Owner", capability: config.loopbackCapability };
      } else if (authority.device !== undefined) {
        // The middleware already matched the origin and verified the session; keep exactly what it accepted.
        const session = Http.cookieValue(request.headers, "__Host-wonder_session");
        // Replay the trusted origin this socket arrived on, so a challenge names the route the
        // phone used even when it sent no Origin.
        if (session === undefined || authority.matchedOrigin === undefined) return Http.status(401);
        credentials = {
          _tag: "Device",
          deviceId: authority.device.deviceId,
          session,
          origin: authority.matchedOrigin,
          csrf: undefined,
          homeRoute: request.homeRoute,
          sealed: false,
        };
      } else {
        return Http.status(401);
      }
      return {
        ...Http.status(101),
        upgrade: {
          limits: { maxFrameBytes: MAX_PLAIN_FRAME_BYTES },
          serve: (socket) => serve(socket, credentials, undefined),
        },
      };
    });

  /**
   * crates/wonderd/src/rpc/server.rs sealed_socket: `GET /api/v1/rpc/sealed`. The middleware
   * matched the Origin to a trusted route and nothing else; the device proves itself inside.
   */
  const sealedSocketRoute = (context: RouteContext): Effect.Effect<Http.HostResponse> =>
    Effect.gen(function* () {
      const upgrade = Http.webSocketUpgrade(context.request);
      if (Result.isFailure(upgrade)) return upgrade.failure;
      const origin = context.authority.matchedOrigin;
      if (origin === undefined) return Http.status(401);
      // Believed only on the relay address, where Cloudflare sets it; on the home network or
      // Tailscale a peer could write anyone's address there.
      const relayOrigin = Option.getOrUndefined(yield* relay.origin);
      const client = relayOrigin === origin ? context.request.headers["cf-connecting-ip"] : undefined;
      const slot = state.sealedHandshakes.tryAcquire(client);
      if (slot === undefined) {
        return Http.text(503, "Too many connections are starting. Try again shortly.", [["retry-after", "5"]]);
      }
      const homeRoute = context.request.homeRoute;
      return {
        ...Http.status(101),
        upgrade: {
          limits: { maxFrameBytes: MAX_SEALED_FRAME_BYTES },
          discard: Effect.sync(() => slot.release()),
          serve: Effect.fn("rpc.serveSealed")(function* (socket: Http.HostSocket) {
            const opened = yield* openSealed(socket, origin, homeRoute).pipe(
              Effect.timeoutOption(HANDSHAKE_LIMIT),
              Effect.ensuring(Effect.sync(() => slot.release())),
            );
            if (Option.isSome(opened) && opened.value !== undefined) {
              yield* serve(socket, opened.value.credentials, opened.value.channel);
            } else {
              yield* socket.close;
            }
          }),
        },
      } satisfies Http.HostResponse;
    });

  return { serve, socketRoute, sealedSocketRoute, dispatch, dispatchHttp };
});
