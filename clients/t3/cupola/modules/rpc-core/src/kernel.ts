/**
 * The session core every Cupola module builds on: the host's state, the pairing state, the route
 * table with its authentication, and the protocol-method registry. `cupola/server` provides this
 * under the modules' Layers; a module's own `layer` only adds its routes.
 *
 * Needs `HostConfig` (the Rust host's environment) and the store.
 */
import * as PairingState from "./pairingState.ts";
import * as Layer from "effect/Layer";

import * as Router from "./router.ts";
import { layerRpcMethods } from "./server.ts";
import { layerHostState, layerNoHomeRoutes, layerNoRelay } from "./state.ts";

/** The seams of groups that are not ported yet, each at its "off" default. */
export const layerUnportedSeams = Layer.mergeAll(layerNoRelay, layerNoHomeRoutes);

/** The session core over the given seams (a unit that ports `relay` or `lan` passes its own). */
export const layerWith = <E, R>(seams: Layer.Layer<Layer.Success<typeof layerUnportedSeams>, E, R>) =>
  Layer.mergeAll(Router.layer, layerRpcMethods).pipe(
    Layer.provideMerge(Layer.mergeAll(layerHostState, PairingState.layer).pipe(Layer.provideMerge(seams))),
  );

export const layer = layerWith(layerUnportedSeams);
