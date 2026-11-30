/**
 * Cupola's `diagnostics` module: content-free diagnostics batches from paired developer builds;
 * never chat history.
 *
 * `layer` adds `POST /api/v1/diagnostics/batches` (crates/wonderd/src/lib.rs: `diagnostics::ingest`
 * under `DefaultBodyLimit::max(MAX_BATCH)`). See diagnostics.ts.
 */
import { Http, Router, State } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { ingest, MAX_BATCH } from "./diagnostics.ts";

export * from "./diagnostics.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* Router.HostRouter;
    const config = yield* State.HostConfig;
    yield* router.add({
      method: "POST",
      path: "/api/v1/diagnostics/batches",
      handler: ({ request, authority }) => {
        // axum reads the body (under the route's limit) before the handler runs.
        const body = Http.bytes(request, MAX_BATCH);
        if (Result.isFailure(body)) return Effect.succeed(body.failure);
        return ingest(config.dataDir, authority.device, body.success);
      },
    });
  }),
);
