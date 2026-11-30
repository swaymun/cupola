/**
 * Cupola's `rescue` module: the recovery endpoint a host supervisor serves while its daemon is
 * down: signed, fresh, one of three commands.
 *
 * The endpoint is the supervisor's, not the daemon's: it has its own listener and router
 * (`Rescue.handle`, `startEndpoint`), so this module adds no route to the daemon's table and its
 * `layer` is empty. See README.md for what is ported and what waits for the supervisor and the
 * home network listener.
 */
import * as Layer from "effect/Layer";

export * as Protocol from "./protocol.ts";
export * as Redaction from "./redaction.ts";
export * as Rescue from "./rescue.ts";
export * as Supervisor from "./supervisor.ts";

export const layer: Layer.Layer<never> = Layer.empty;
