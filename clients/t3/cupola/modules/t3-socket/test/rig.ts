// @effect-diagnostics globalTimers:off -- the vectors' fixed clock still sleeps in real time.
// @effect-diagnostics globalTimersInEffect:off
// @effect-diagnostics globalJsonInEffect:off -- frames on the wire are JSON text.
/**
 * One sealed connection of a paired device, as the socket handlers see it, over a scripted T3:
 * the handlers are called as the RPC server calls them (one at a time, in order), notifications
 * are collected as the frames the device would read, and the host's clock, installation id and
 * the device's key are the vectors' (`approval.json` `context`).
 */
import { Pairing, layerEmpty as layerPairing } from "@cupola/module-rpc-core/pairingState";
import { type Http, type Protocol, type Serde, type Server, State } from "@cupola/module-rpc-core";
import { Devices } from "@cupola/store";
import * as StoreTesting from "@cupola/store/testing";
import { assert, vi } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import type { Table } from "../src/allowList.ts";
import { makeSockets } from "../src/sockets.ts";
import { type DeviceIdentity, type Incoming, T3Unavailable, T3Upstream } from "../src/upstream.ts";
import * as Vectors from "./vectors.ts";

export const CONTEXT = Vectors.approval().context;

/** One connection the host dialed to the scripted T3. */
export interface Dial {
  readonly device: DeviceIdentity;
  /** The frames the host wrote, in order. */
  readonly sent: Array<string>;
  /** A frame from T3. */
  readonly push: (text: string) => void;
  /** T3's socket ends. */
  readonly end: (code: number, reason: string) => void;
  /** The host closed the socket (its scope ended). */
  closedByHost: boolean;
  /** How many frames the host has taken from T3. */
  taken: number;
}

export interface ScriptedT3 {
  readonly dials: Array<Dial>;
  /** What the next dials do instead of connecting. */
  mode: "accept" | "refuse" | "hang";
  readonly revoked: Array<string>;
  readonly layer: Layer.Layer<T3Upstream>;
}

export function scriptedT3(): ScriptedT3 {
  const dials: Array<Dial> = [];
  const revoked: Array<string> = [];
  const t3: ScriptedT3 = {
    dials,
    mode: "accept",
    revoked,
    layer: Layer.succeed(
      T3Upstream,
      T3Upstream.of({
        revoke: Effect.fn("scriptedT3.revoke")((deviceId: string) =>
          Effect.sync(() => void revoked.push(deviceId)),
        ),
        dial: Effect.fn("scriptedT3.dial")(function* (device: DeviceIdentity) {
          if (t3.mode === "refuse") return yield* new T3Unavailable({ reason: "scripted refusal" });
          if (t3.mode === "hang") return yield* Effect.never;
          const incoming = yield* Queue.unbounded<Incoming>();
          let ended = false;
          const dial: Dial = {
            device,
            sent: [],
            push: (text) => void Queue.offerUnsafe(incoming, { _tag: "Frame", text }),
            end: (code, reason) => {
              ended = true;
              Queue.offerUnsafe(incoming, { _tag: "Closed", code, reason });
            },
            closedByHost: false,
            taken: 0,
          };
          yield* Effect.addFinalizer(() => Effect.sync(() => void (dial.closedByHost = true)));
          dials.push(dial);
          return {
            send: (text: string) =>
              Effect.sync(() => {
                if (ended || dial.closedByHost) return false;
                dial.sent.push(text);
                return true;
              }),
            take: Effect.tap(Queue.take(incoming), () => Effect.sync(() => void (dial.taken += 1))),
          };
        }),
      }),
    ),
  };
  return t3;
}

/** The P-256 JWK of an uncompressed point (`04 || x || y`, hex). */
export function jwkFromX963(hex: string): { kty: string; crv: string; x: string; y: string } {
  const point = Buffer.from(hex, "hex");
  assert.strictEqual(point.length, 65);
  return {
    kty: "EC",
    crv: "P-256",
    x: point.subarray(1, 33).toString("base64url"),
    y: point.subarray(33, 65).toString("base64url"),
  };
}

/** The models the Rust host's `device_kind` reads as each kind. */
export const MODEL: Readonly<Record<"phone" | "tablet" | "browser", string>> = {
  phone: "iPhone15,2",
  tablet: "iPad14,3",
  browser: "Chrome",
};

const fixedClock = (ms: number): Clock.Clock => ({
  currentTimeMillisUnsafe: () => ms,
  currentTimeMillis: Effect.succeed(ms),
  currentTimeNanosUnsafe: () => BigInt(ms) * 1_000_000n,
  currentTimeNanos: Effect.succeed(BigInt(ms) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(ms) * 1_000_000n,
  monotonicTimeNanos: Effect.succeed(BigInt(ms) * 1_000_000n),
  sleep: (duration) =>
    Effect.callback<void>((resume) => {
      const timer = setTimeout(() => resume(Effect.void), Duration.toMillis(duration));
      return Effect.sync(() => clearTimeout(timer));
    }),
});

/** A reply as it goes on the wire: the result, or the error object. */
export type Answer = { readonly result: unknown } | { readonly error: Vectors.WireError };

export const wire = (reply: Protocol.Reply): Answer =>
  JSON.parse(
    Result.isSuccess(reply)
      ? JSON.stringify({ result: reply.success })
      : JSON.stringify({ error: reply.failure.toWire() }),
  ) as Answer;

export interface Rig {
  readonly t3: ScriptedT3;
  /** The notifications queued for the device, parsed, in order. */
  readonly notifications: Array<{
    readonly jsonrpc: string;
    readonly method: string;
    readonly params: Record<string, unknown>;
  }>;
  /** While `stalled` the device does not read: `notifyWaiting` waits. */
  readonly flow: { stalled: boolean };
  readonly call: (method: "t3.open" | "t3.send" | "t3.close", params?: unknown, as?: Server.Connection) => Promise<Answer>;
  /** `t3.open`, expecting an id. */
  readonly open: () => Promise<string>;
  readonly send: (id: string, frame: string, more?: boolean) => Promise<Answer>;
  readonly capabilities: (as?: Server.Connection) => Promise<unknown>;
  readonly connection: Server.Connection;
  /** Another connection to the same host, for the connection-scoped rules. */
  readonly connect: (given?: Partial<Server.Connection>) => Promise<Server.Connection>;
  /** Ends a connection, as the RPC server does when its socket closes. */
  readonly disconnect: (connection?: Server.Connection) => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface RigOptions {
  readonly kind: "phone" | "tablet" | "browser";
  /** The host's clock; the vectors' by default. */
  readonly nowMs?: number;
}

export async function makeRig(options: RigOptions): Promise<Rig> {
  const t3 = scriptedT3();
  const hostState = Layer.effect(
    State.HostState,
    Effect.gen(function* () {
      return State.HostState.of({
        hostInstallationId: CONTEXT.hostInstallationId,
        hostEpoch: "epoch",
        startedAt: "0",
        revocations: yield* PubSub.unbounded<string>(),
        sealedHandshakes: new State.HandshakeSlots(),
      });
    }),
  );
  const services = Layer.mergeAll(t3.layer, hostState, layerPairing).pipe(
    Layer.provideMerge(StoreTesting.layerMemory),
  );
  const runtime = ManagedRuntime.make(services);
  const clock = fixedClock(options.nowMs ?? CONTEXT.nowMs);
  const run = <A>(effect: Effect.Effect<A, never, Layer.Success<typeof services>>): Promise<A> =>
    runtime.runPromise(Effect.provideService(effect, Clock.Clock, clock));

  const jwk = jwkFromX963(CONTEXT.publicKeyX963Hex);
  const sockets = await run(
    Effect.gen(function* () {
      const devices = yield* Devices.DeviceStore;
      const pairing = yield* Pairing;
      yield* Effect.orDie(devices.upsertOwnerDevice(CONTEXT.deviceId, "Test device", JSON.stringify(jwk), "now"));
      yield* Effect.orDie(devices.setOwnerDeviceModel(CONTEXT.deviceId, MODEL[options.kind]));
      yield* pairing.use((state) => state.protocol.restoreDevice(CONTEXT.deviceId, jwk, false, Option.none()));
      return yield* makeSockets;
    }),
  );

  const notifications: Rig["notifications"] = [];
  const flow = { stalled: false };
  const scopes = new Map<Server.Connection, Scope.Closeable>();
  const device: Http.AuthenticatedDevice = { deviceId: CONTEXT.deviceId, sessionBinding: CONTEXT.sessionBinding };
  // Interruptible while it waits, as the RPC server's `notifyWaiting` is: an interrupted one queues nothing.
  const notify = Effect.fn("rig.notify")(function* (text: string) {
    while (flow.stalled) yield* Effect.sleep(Duration.millis(2));
    notifications.push(JSON.parse(text));
    return true;
  });
  const connect: Rig["connect"] = async (given = {}) => {
    const scope = await run(Scope.make());
    const connection: Server.Connection = {
      caller: { _tag: "Device", deviceId: CONTEXT.deviceId },
      sealed: true,
      compact: false,
      scope,
      notify,
      notifyWaiting: notify,
      device,
      ...given,
    };
    scopes.set(connection, scope);
    return connection;
  };
  const first = await connect();
  const call: Rig["call"] = async (method, params, as = first) => {
    const handler = method === "t3.open" ? sockets.open : method === "t3.send" ? sockets.send : sockets.close;
    return wire(await run(handler(as, params as Serde.Value | undefined)));
  };
  return {
    t3,
    notifications,
    flow,
    connection: first,
    connect,
    disconnect: async (connection = first) => {
      const scope = scopes.get(connection);
      if (scope !== undefined) await run(Scope.close(scope, Exit.void));
    },
    call,
    open: async () => {
      const answer = await call("t3.open", {});
      const id = "result" in answer ? (answer.result as { readonly id?: unknown }).id : undefined;
      return typeof id === "string" ? id : assert.fail(`t3.open answered ${JSON.stringify(answer)}`);
    },
    send: (id, frame, more) => call("t3.send", more === undefined ? { id, frame } : { id, frame, more }),
    capabilities: (as = first) => run(sockets.capabilities(as)),
    close: async () => {
      for (const scope of scopes.values()) await run(Scope.close(scope, Exit.void));
      await runtime.dispose();
    },
  };
}

/** Waits until `probe` holds (it may assert). */
export const until = <T>(probe: () => T | Promise<T>, timeoutMs = 10_000): Promise<T> =>
  vi.waitFor(probe, { timeout: timeoutMs, interval: 2 });

export const OK: Answer = { result: {} };
