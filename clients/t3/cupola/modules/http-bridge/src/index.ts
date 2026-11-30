/**
 * Cupola's `http-bridge` module: `http.request`: a paired device's own HTTP API calls carried inside the sealed channel.
 *
 * The bridge itself is rpc-core's `dispatchHttp` (README). This module adds T3's assets
 * (`assets.ts`: `GET /api/v1/t3/assets/<token>/<file>`) and attachment uploads (`uploads.ts`:
 * `POST /api/v1/t3/attachments/upload/<token>`, staged in chunks) to it, served while T3's socket is on
 * (the default; `CUPOLA_T3_SOCKET=0`, the `t3-socket` module's switch, turns it off so the host answers
 * exactly as the Rust host does).
 */
import { Router } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "t3/src/config.ts";

import { makeRoute, ROUTE, T3Origin } from "./assets.ts";
import * as Uploads from "./uploads.ts";

export * as Assets from "./assets.ts";
export * as Mime from "./mime.ts";
export * as Uploads from "./uploads.ts";

/** The t3-socket module's switch (`ENABLE_VARIABLE` there): T3 inside the sealed channel. */
export const ENABLE_VARIABLE = "CUPOLA_T3_SOCKET";
export const enabledIn = (env: Record<string, string | undefined>): boolean => env[ENABLE_VARIABLE] !== "0";

/** The asset and upload routes over a given T3 (tests pass a scripted one). */
export const layerOver = <E, R>(origin: Layer.Layer<T3Origin, E, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* Router.HostRouter;
      yield* router.add({ method: "GET", path: ROUTE, handler: yield* makeRoute });
      yield* router.add({ method: "POST", path: Uploads.ROUTE, handler: (yield* Uploads.makeRoute).handler });
    }),
  ).pipe(Layer.provide(origin));

/** T3's HTTP in this process, on loopback, as the t3-socket module dials its `/ws`. */
export const layerT3Origin = Layer.effect(
  T3Origin,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return T3Origin.of({ url: `http://127.0.0.1:${config.port}` });
  }),
);

export const layer = Layer.unwrap(
  Effect.sync(() => (enabledIn(process.env) ? layerOver(layerT3Origin) : Layer.empty)),
);
