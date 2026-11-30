/**
 * Cupola's `t3-socket` module: T3 Code's own protocol inside the sealed channel
 * (docs/protocol/RPC.md, "T3 socket"). A paired phone or browser opens a T3 connection with
 * `t3.open`, sends T3's frames with `t3.send` and reads T3's with `t3.frame`; the host forwards
 * only the request tags and command types its kind may send, and checks and removes the device's
 * signature on an approval before T3 sees it.
 *
 * Served wherever the host runs (`layer`): phones and the extension read their chats through it.
 * `CUPOLA_T3_SOCKET=0` turns it off, so `initialize` and the `t3.*` methods answer exactly as the
 * Rust host does; only the oracle replay, which compares against Rust recordings, needs that.
 */
import { Server, State } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";

import * as Dialer from "./dialer.ts";
import { makeSockets, METHODS, NOTIFICATIONS } from "./sockets.ts";
import { T3Upstream } from "./upstream.ts";

export * as AllowList from "./allowList.ts";
export * as Dialer from "./dialer.ts";
export * as Frames from "./frames.ts";
export * as Limits from "./limits.ts";
export * as Refusals from "./refusals.ts";
export * as Sockets from "./sockets.ts";
export * as Upstream from "./upstream.ts";

/** The environment switch: `0` turns the contract off (Rust parity for the oracle replay). */
export const ENABLE_VARIABLE = "CUPOLA_T3_SOCKET";
export const enabledIn = (env: Record<string, string | undefined>): boolean => env[ENABLE_VARIABLE] !== "0";

const serve = Effect.gen(function* () {
  const methods = yield* Server.RpcMethods;
  const state = yield* State.HostState;
  const upstreams = yield* T3Upstream;
  const sockets = yield* makeSockets;
  yield* methods.register("t3.open", sockets.open);
  yield* methods.register("t3.send", sockets.send);
  yield* methods.register("t3.close", sockets.close);
  yield* methods.advertise({ methods: METHODS, notifications: NOTIFICATIONS, capabilities: sockets.capabilities });
  // Revoking a device also ends its T3 session (its connection, and with it its sockets, ends in rpc-core).
  const revocations = yield* PubSub.subscribe(state.revocations);
  yield* Effect.forkScoped(Effect.forever(Effect.flatMap(PubSub.take(revocations), upstreams.revoke)));
});

/** The module over a given upstream (tests pass a scripted T3). */
export const layerOver = <E, R>(upstream: Layer.Layer<T3Upstream, E, R>) =>
  Layer.effectDiscard(serve).pipe(Layer.provide(upstream));

/** The module over this process's T3 server, unless the switch turns it off. */
export const layer = Layer.unwrap(
  Effect.sync(() => (enabledIn(process.env) ? layerOver(Dialer.layer) : Layer.empty)),
);
