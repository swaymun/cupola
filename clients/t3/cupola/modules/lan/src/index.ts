/**
 * Cupola's `lan` module: the home-network route: a TLS listener on each private address,
 * certificate self-signed by the host key, pinned by SPKI.
 *
 * `layer` starts the route when `WONDER_LAN_PORT` is set (crates/wonderd/src/main.rs), and
 * `layerHomeRoutes` is the host's `HomeRoutes` seam: what host status and home pairing offers read.
 * The host key file (rpc-core's `hostKey.ts`, re-exported here as `HostKeyFile`) is read by pairing offers,
 * host proofs and the sealed handshake.
 */
import { Router, State } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Lan from "./lan.ts";

export * as HostKeyFile from "@cupola/module-rpc-core/hostKey";
export * as Lan from "./lan.ts";

/** The listeners' own record behind each `HomeRoutes` seam this module made. */
const published = new WeakMap<object, Lan.HomeRoutes>();

/**
 * The host's `HomeRoutes` (crates/wonderd/src/lib.rs AppState `home_routes`): the origins the
 * listeners serve now and the pin they present. `cupola/server` provides it under the session core.
 */
export const layerHomeRoutes = Layer.sync(State.HomeRoutes, () => {
  const routes = new Lan.HomeRoutes();
  const seam = State.HomeRoutes.of({
    origins: Effect.sync(() => routes.origins()),
    hostKeyPin: Effect.sync(() => Option.fromUndefinedOr(routes.hostKeyPin())),
  });
  published.set(seam, routes);
  return seam;
});

export interface LanOptions {
  /** `WONDER_LAN_PORT`; undefined leaves the home network route off. */
  readonly port: number | undefined;
  /** The addresses to listen on at each scan; this computer's home addresses by default. */
  readonly addresses?: () => ReadonlyArray<Lan.IpAddr>;
}

/** crates/wonderd/src/main.rs: `WONDER_LAN_PORT` as a `u16`, or the words the host stops with. */
export function lanOptionsFromEnv(env: Readonly<Record<string, string | undefined>>): LanOptions | State.HostStartError {
  const value = env["WONDER_LAN_PORT"];
  if (value === undefined) return { port: undefined };
  return /^\+?[0-9]+$/.test(value) && Number(value) <= 65535
    ? { port: Number(value) }
    : new State.HostStartError({ reason: "WONDER_LAN_PORT must be a port number" });
}

/**
 * crates/wonderd/src/main.rs: the home network route is opt-in; with a port it is spawned over the
 * host's router and publishes into the host's `HomeRoutes`. A host that cannot start it stops.
 */
export const layerWith = (options: LanOptions | State.HostStartError) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (Schema.is(State.HostStartError)(options)) return yield* Effect.die(options);
      if (options.port === undefined) return;
      const router = yield* Router.HostRouter;
      const config = yield* State.HostConfig;
      const routes = published.get(yield* State.HomeRoutes) ?? new Lan.HomeRoutes();
      yield* Effect.orDie(Lan.spawn(router.handle, config.dataDir, options.port, routes, options.addresses));
    }),
  );

export const layer = Layer.unwrap(Effect.sync(() => layerWith(lanOptionsFromEnv(process.env))));
