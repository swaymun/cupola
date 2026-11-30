/**
 * The live `T3Upstream`: T3's own WebSocket (`/ws`) of the T3 server in this process, dialed on
 * loopback with a T3 session the host holds for the device.
 *
 * Why a loopback socket and not T3's `RpcServer` protocol handler in-process: T3 exports its
 * server as one Layer (`runServer`), and the services its RPC handlers need are composed inside
 * it, out of reach without editing upstream. Its WebSocket route is the public seam, and through
 * it T3 authenticates the session and checks its own scopes on every request.
 *
 * The session comes from T3's own `SessionStore` (the Layer T3's server builds, on T3's database
 * and signing key), one per paired device, so the device never holds a T3 credential.
 */
import { AuthStandardClientScopes } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as SessionStore from "t3/src/auth/SessionStore.ts";
import * as ServerSecretStore from "t3/src/auth/ServerSecretStore.ts";
import * as ServerConfig from "t3/src/config.ts";
import * as ServerEnvironment from "t3/src/environment/ServerEnvironment.ts";
import * as SqlitePersistence from "t3/src/persistence/Sqlite.ts";
import { WebSocket } from "ws";

import { MAX_OUTBOUND_FRAME_BYTES, OPEN_LIMIT_MS, ORCHESTRATION_PROTOCOL } from "./limits.ts";
import { type DeviceIdentity, type Incoming, T3Unavailable, T3Upstream, type Upstream } from "./upstream.ts";

/** The subject of a paired device's T3 session. */
export const sessionSubject = (deviceId: string): string => `cupola-device:${deviceId}`;

/** Frames held from T3 before its socket is paused, and the count at which it is read again. */
const PAUSE_AT = 8;
const RESUME_AT = 2;

/**
 * One open T3 socket as an `Upstream`. Frames T3 sent wait here until taken; past `PAUSE_AT` the
 * socket is paused, so T3 waits for a device that reads slowly.
 */
export function upstreamOver(socket: WebSocket): Upstream {
  const held: Array<Incoming> = [];
  let waiting: ((incoming: Incoming) => void) | undefined;
  let closed: Incoming | undefined;
  let tooLarge = false;
  let paused = false;

  const deliver = (incoming: Incoming): void => {
    const waiter = waiting;
    if (waiter !== undefined) {
      waiting = undefined;
      waiter(incoming);
      return;
    }
    held.push(incoming);
    if (!paused && held.length >= PAUSE_AT && socket.readyState === WebSocket.OPEN) {
      paused = true;
      socket.pause();
    }
  };
  socket.on("message", (data: Buffer) => deliver({ _tag: "Frame", text: data.toString("utf8") }));
  socket.on("error", (error: Error & { readonly code?: string }) => {
    if (error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") tooLarge = true;
  });
  socket.on("close", (code: number, reason: Buffer) => {
    if (closed !== undefined) return;
    closed = tooLarge
      ? { _tag: "Closed", code: 1009, reason: "frame_too_large" }
      : { _tag: "Closed", code, reason: reason.toString("utf8") };
    deliver(closed);
  });

  return {
    send: (text) =>
      Effect.callback<boolean>((resume) => {
        if (socket.readyState !== WebSocket.OPEN) {
          resume(Effect.succeed(false));
          return;
        }
        socket.send(text, (error) => resume(Effect.succeed(error === undefined || error === null)));
      }),
    take: Effect.callback<Incoming>((resume) => {
      const next = held.shift();
      if (next !== undefined) {
        if (paused && held.length <= RESUME_AT) {
          paused = false;
          socket.resume();
        }
        resume(Effect.succeed(next));
        return;
      }
      // After `Closed` was taken nothing more arrives; the caller stops there.
      waiting = (incoming) => resume(Effect.succeed(incoming));
      return Effect.sync(() => {
        waiting = undefined;
      });
    }),
  };
}

/** Dials `url`; the socket is closed with code 1000 when the scope ends. */
export const dialWebSocket = (url: string) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly socket: WebSocket; readonly upstream: Upstream }, T3Unavailable>((resume) => {
      const socket = new WebSocket(url, {
        perMessageDeflate: false,
        maxPayload: MAX_OUTBOUND_FRAME_BYTES,
        handshakeTimeout: OPEN_LIMIT_MS,
      });
      // Listening from the start: a frame T3 sends as it accepts is not missed.
      const upstream = upstreamOver(socket);
      socket.once("open", () => resume(Effect.succeed({ socket, upstream })));
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        socket.terminate();
        resume(Effect.fail(new T3Unavailable({ reason: `the upgrade was answered with ${response.statusCode}` })));
      });
      socket.once("error", (error) => resume(Effect.fail(new T3Unavailable({ reason: error.message }))));
      return Effect.sync(() => socket.terminate());
    }),
    ({ socket }) =>
      Effect.sync(() => {
        if (socket.readyState === WebSocket.OPEN) socket.close(1000);
        else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      }),
  ).pipe(Effect.map(({ upstream }) => upstream));

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const sessions = yield* SessionStore.SessionStore;
  /** The session issued for each device since this host started. */
  const held = new Map<string, { readonly sessionId: SessionStore.IssuedSession["sessionId"]; readonly token: string }>();

  const unavailable = (reason: string) => (): T3Unavailable => new T3Unavailable({ reason });

  /** Ends every T3 session of the device, also ones a previous run of the host issued. */
  const revoke = Effect.fn("t3Socket.revokeSession")(function* (deviceId: string) {
    held.delete(deviceId);
    const active = yield* Effect.result(sessions.listActive());
    if (Result.isFailure(active)) return;
    for (const session of active.success) {
      if (session.subject === sessionSubject(deviceId)) yield* Effect.ignore(sessions.revoke(session.sessionId));
    }
  });

  // One at a time: two connections of one device must not each replace the other's new session.
  const issuing = yield* Semaphore.make(1);
  const sessionFor = Effect.fn("t3Socket.sessionFor")(function* (device: DeviceIdentity) {
    const known = held.get(device.deviceId);
    if (known !== undefined && Result.isSuccess(yield* Effect.result(sessions.verify(known.token)))) {
      return known.sessionId;
    }
    // One session per device: whatever an earlier run left for it ends here.
    yield* revoke(device.deviceId);
    const label = device.label.trim();
    const issued = yield* sessions
      .issue({
        method: "bearer-access-token",
        subject: sessionSubject(device.deviceId),
        scopes: AuthStandardClientScopes,
        client: {
          ...(label === "" ? {} : { label }),
          deviceType: device.table === "browser" ? "desktop" : "mobile",
        },
      })
      .pipe(Effect.mapError(unavailable("no T3 session could be issued for the device")));
    held.set(device.deviceId, { sessionId: issued.sessionId, token: issued.token });
    return issued.sessionId;
  });

  const dial = Effect.fn("t3Socket.dial")(function* (device: DeviceIdentity) {
    const sessionId = yield* Semaphore.withPermit(issuing)(sessionFor(device));
    const ticket = yield* sessions
      .issueWebSocketToken(sessionId, { audience: "rpc" })
      .pipe(Effect.mapError(unavailable("no WebSocket ticket could be issued for the device's session")));
    const url = new URL(`ws://127.0.0.1:${config.port}/ws`);
    url.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL));
    url.searchParams.set("wsTicket", ticket.token);
    return yield* dialWebSocket(url.href);
  });

  return T3Upstream.of({ dial, revoke });
});

/**
 * The live upstream. Needs T3's `ServerConfig` and the platform services, as `@cupola/store/t3`
 * does; the session store, its signing key and its database connection are T3's own Layers.
 */
export const layer = Layer.effect(T3Upstream, make).pipe(
  Layer.provide(SessionStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(SqlitePersistence.layerConfig),
);
