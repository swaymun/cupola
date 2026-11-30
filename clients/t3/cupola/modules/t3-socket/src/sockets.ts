/**
 * `t3.open`, `t3.send` and `t3.close` on one sealed connection, and the `t3.frame` and `t3.closed`
 * notifications (docs/protocol/RPC.md, "T3 socket").
 *
 * The RPC server calls a connection's handlers one at a time, in the order it read the requests,
 * so frames reach T3 in that order. Each socket has one fiber that takes T3's frames and queues
 * them as notifications; it waits while the connection's unread answers are at their limit, which
 * stops the reading of that T3 socket.
 */
import { deviceKind } from "@cupola/module-devices";
import { Decode, Protocol, type Server } from "@cupola/module-rpc-core";
import { Devices } from "@cupola/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type { Table } from "./allowList.ts";
import { makeVerifyApproval } from "./approval.ts";
import { inspect } from "./frames.ts";
import {
  MAX_INBOUND_FRAME_BYTES,
  MAX_OUTBOUND_FRAME_BYTES,
  MAX_SOCKETS,
  OPEN_LIMIT_MS,
  ORCHESTRATION_PROTOCOL,
  splitOutbound,
} from "./limits.ts";
import * as Refusals from "./refusals.ts";
import { type DeviceIdentity, T3Upstream, type Upstream } from "./upstream.ts";

type Reply = Protocol.Reply;
const fail = (error: Protocol.RpcError): Reply => Result.fail(error);
const EMPTY: Reply = Result.succeed({});

const OpenParams = Decode.strict({});
const SendParams = Decode.strict({
  id: Schema.String,
  frame: Schema.String,
  more: Decode.withDefault(Schema.Boolean, () => false),
});
const CloseParams = Decode.strict({ id: Schema.String });

interface OpenSocket {
  readonly upstream: Upstream;
  readonly scope: Scope.Closeable;
  readonly pump: Fiber.Fiber<void>;
  /** The parts held of the frame being assembled, and their UTF-8 length. */
  parts: Array<string>;
  heldBytes: number;
  /** A frame passed the limit: its remaining parts are refused. */
  discarding: boolean;
}

interface ConnectionSockets {
  /** The device as the host's records named it when the connection first used the contract. */
  identity: DeviceIdentity | undefined;
  next: number;
  readonly open: Map<string, OpenSocket>;
  /** Sockets T3 ended (`t3.closed`), until the client closes them: a send answers `socket_closed`. */
  readonly ended: Set<string>;
}

/** Ended ids remembered per connection; older ones answer as never opened. */
const MAX_ENDED_REMEMBERED = 64;

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

/** The table of a device kind: a tablet uses the phone's. */
export const tableFor = (model: string | undefined): Table => (deviceKind(model) === "browser" ? "browser" : "phone");

export const METHODS = ["t3.open", "t3.send", "t3.close"] as const;
export const NOTIFICATIONS = ["t3.frame", "t3.closed"] as const;

export const makeSockets = Effect.gen(function* () {
  const upstreams = yield* T3Upstream;
  const devices = yield* Devices.DeviceStore;
  const verifyApproval = yield* makeVerifyApproval;
  // A connection's scope is its identity: it lives exactly as long as the connection.
  const connections = new WeakMap<Scope.Scope, ConnectionSockets>();

  const socketsOf = (connection: Server.Connection): ConnectionSockets => {
    const known = connections.get(connection.scope);
    if (known !== undefined) return known;
    const made: ConnectionSockets = { identity: undefined, next: 0, open: new Map(), ended: new Set() };
    connections.set(connection.scope, made);
    return made;
  };

  /** The paired device of a sealed connection, as the host's records name it; undefined for anyone else. */
  const identify = Effect.fn("t3Socket.identify")(function* (connection: Server.Connection) {
    const device = connection.sealed ? connection.device : undefined;
    if (device === undefined) return undefined;
    // Read once per connection: a device's kind is fixed, and revoking it ends the connection.
    const sockets = socketsOf(connection);
    if (sockets.identity !== undefined) return { device, identity: sockets.identity };
    const stored = yield* Effect.result(devices.listOwnerDevices);
    const found = Result.isSuccess(stored)
      ? stored.success.find((entry) => entry.id === device.deviceId && Option.isNone(entry.revokedAt))
      : undefined;
    if (found === undefined) return undefined;
    const identity: DeviceIdentity = {
      deviceId: found.id,
      label: found.label,
      table: tableFor(Option.getOrUndefined(found.model)),
    };
    sockets.identity = identity;
    return { device, identity };
  });

  /** `initialize`'s `capabilities.t3Socket`, for a paired device's sealed connection only. */
  const capabilities = Effect.fn("t3Socket.capabilities")(function* (connection: Server.Connection) {
    const caller = yield* identify(connection);
    if (caller === undefined) return {};
    return {
      t3Socket: {
        orchestrationProtocol: ORCHESTRATION_PROTOCOL,
        deviceKind: caller.identity.table,
        maxInboundFrameBytes: MAX_INBOUND_FRAME_BYTES,
        maxOutboundFrameBytes: MAX_OUTBOUND_FRAME_BYTES,
        maxSockets: MAX_SOCKETS,
      },
    };
  });

  /** T3's frames for one socket, as notifications, until T3's socket ends. */
  const pump = Effect.fn("t3Socket.pump")(function* (
    connection: Server.Connection,
    sockets: ConnectionSockets,
    id: string,
    upstream: Upstream,
  ) {
    for (;;) {
      const incoming = yield* upstream.take;
      if (incoming._tag === "Closed") {
        sockets.open.delete(id);
        sockets.ended.add(id);
        if (sockets.ended.size > MAX_ENDED_REMEMBERED) {
          for (const oldest of sockets.ended) {
            sockets.ended.delete(oldest);
            break;
          }
        }
        yield* connection.notifyWaiting(
          Protocol.notification("t3.closed", { id, code: incoming.code, reason: incoming.reason }),
        );
        return;
      }
      const parts = splitOutbound(incoming.text);
      for (const [index, part] of parts.entries()) {
        const queued = yield* connection.notifyWaiting(
          Protocol.notification("t3.frame", { id, frame: part, more: index < parts.length - 1 }),
        );
        if (!queued) return;
      }
    }
  });

  const open: Server.ProtocolHandler = Effect.fn("t3Socket.open")(function* (connection, params) {
    const caller = yield* identify(connection);
    if (caller === undefined) return fail(Refusals.notASealedDevice("t3.open"));
    const parsed = Protocol.parse(OpenParams, params ?? {});
    if (Result.isFailure(parsed)) return fail(parsed.failure);
    const sockets = socketsOf(connection);
    if (sockets.open.size >= MAX_SOCKETS) return fail(Refusals.tooManySockets());
    const scope = yield* Scope.fork(connection.scope);
    const dialed = yield* upstreams.dial(caller.identity).pipe(
      Scope.provide(scope),
      Effect.timeoutOption(Duration.millis(OPEN_LIMIT_MS)),
      Effect.result,
    );
    if (Result.isFailure(dialed) || Option.isNone(dialed.success)) {
      yield* Scope.close(scope, Exit.void);
      return fail(Refusals.unavailable());
    }
    const upstream = dialed.success.value;
    sockets.next += 1;
    const id = `t3s_${sockets.next}`;
    const fiber = yield* Effect.forkIn(pump(connection, sockets, id, upstream), scope);
    sockets.open.set(id, { upstream, scope, pump: fiber, parts: [], heldBytes: 0, discarding: false });
    return Result.succeed({ id }) as Reply;
  });

  /** The assembled frame once its last part arrived, undefined while parts are held, or the refusal. */
  const assemble = (socket: OpenSocket, frame: string, more: boolean): string | undefined | Protocol.RpcError => {
    if (socket.discarding) {
      socket.discarding = more;
      return Refusals.frameTooLarge();
    }
    let bytes = socket.heldBytes + byteLength(frame);
    // Parts cut inside a character each count it whole; the joined text has the frame's real length.
    if (bytes > MAX_INBOUND_FRAME_BYTES) bytes = byteLength(`${socket.parts.join("")}${frame}`);
    if (bytes > MAX_INBOUND_FRAME_BYTES) {
      socket.parts = [];
      socket.heldBytes = 0;
      socket.discarding = more;
      return Refusals.frameTooLarge();
    }
    if (more) {
      socket.parts.push(frame);
      socket.heldBytes = bytes;
      return undefined;
    }
    const text = socket.parts.length === 0 ? frame : `${socket.parts.join("")}${frame}`;
    socket.parts = [];
    socket.heldBytes = 0;
    return text;
  };

  const send: Server.ProtocolHandler = Effect.fn("t3Socket.send")(function* (connection, params) {
    const caller = yield* identify(connection);
    if (caller === undefined) return fail(Refusals.notASealedDevice("t3.send"));
    const parsed = Protocol.parse(SendParams, params);
    if (Result.isFailure(parsed)) return fail(parsed.failure);
    const { id, frame, more } = parsed.success;
    const sockets = socketsOf(connection);
    const socket = sockets.open.get(id);
    if (socket === undefined) {
      return fail(sockets.ended.has(id) ? Refusals.socketClosed() : Refusals.socketNotOpen());
    }
    const text = assemble(socket, frame, more);
    if (text === undefined) return EMPTY;
    if (typeof text !== "string") return fail(text);
    const inspected = inspect(caller.identity.table, text);
    if (inspected._tag === "Refused") return fail(inspected.error);
    if (inspected._tag === "Signed") {
      const refusal = yield* verifyApproval(caller.device, inspected.approval);
      if (refusal !== undefined) return fail(refusal);
    }
    const written = yield* socket.upstream.send(inspected.text);
    return written ? EMPTY : fail(Refusals.socketClosed());
  });

  const close: Server.ProtocolHandler = Effect.fn("t3Socket.close")(function* (connection, params) {
    const caller = yield* identify(connection);
    if (caller === undefined) return fail(Refusals.notASealedDevice("t3.close"));
    const parsed = Protocol.parse(CloseParams, params);
    if (Result.isFailure(parsed)) return fail(parsed.failure);
    const sockets = socketsOf(connection);
    const socket = sockets.open.get(parsed.success.id);
    if (socket === undefined) {
      return sockets.ended.delete(parsed.success.id) ? EMPTY : fail(Refusals.socketNotOpen());
    }
    sockets.open.delete(parsed.success.id);
    // The fiber first, so no notification for this id is queued after the answer.
    yield* Fiber.interrupt(socket.pump);
    yield* Scope.close(socket.scope, Exit.void);
    return EMPTY;
  });

  return { open, send, close, capabilities };
});
