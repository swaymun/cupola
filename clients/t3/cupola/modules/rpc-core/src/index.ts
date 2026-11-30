/**
 * Cupola's `rpc-core` module: the Cupola RPC socket: the JSON envelope, `initialize`,
 * authentication per transport, the method allowlist and the error codes.
 *
 * `layer` adds this group's routes to the host's table (`GET /api/v1/rpc`, the sealed socket's
 * upgrade, and `GET /api/v1/events/challenge`, the route `auth.challenge` calls). The table, the
 * authentication middleware and the host's state are `kernel.ts`, which `cupola/server` provides.
 */
import { challengeWire } from "@cupola/api/protocol";
import { Pairing, nowMs } from "./pairingState.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as Http from "./http.ts";
import { HostRouter, type RouteContext } from "./router.ts";
import { makeServer } from "./server.ts";
import { HostState } from "./state.ts";

export * as HostKeyFile from "./hostKey.ts";
export * as PairingProtocol from "@cupola/api/protocol";
export * as PairingState from "./pairingState.ts";
export * as Http from "./http.ts";
export * as Kernel from "./kernel.ts";
export * as Listener from "./listener.ts";
export * as Origins from "./origins.ts";
export * as Protocol from "./protocol.ts";
export * as Refusals from "./refusals.ts";
export * as Router from "./router.ts";
export * as Decode from "./decode.ts";
export * as Serde from "./serde.ts";
export * as Server from "./server.ts";
export * as State from "./state.ts";
export * as UploadHeaders from "./uploadHeaders.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HostRouter;
    const state = yield* HostState;
    const pairing = yield* Pairing;
    const server = yield* makeServer;

    /**
     * crates/wonderd/src/lib.rs event_challenge. The owner signs in with the loopback capability,
     * never a challenge.
     */
    const eventChallenge = Effect.fn("rpcCore.eventChallenge")(function* ({ authority }: RouteContext) {
        const { device, matchedOrigin } = authority;
        if (device === undefined || matchedOrigin === undefined) {
          return Http.text(403, "Only a paired device signs in with a challenge.");
        }
        const now = yield* nowMs;
        const issued = yield* pairing.use((held) =>
          held.protocol.issueFreshChallenge(device.deviceId, matchedOrigin, state.hostInstallationId, now),
        );
        return Result.isSuccess(issued)
          ? Http.json(200, challengeWire(issued.success))
          : Http.text(401, "paired device required");
    });

    yield* router.add({ method: "GET", path: "/api/v1/rpc", handler: server.socketRoute });
    yield* router.add({ method: "GET", path: "/api/v1/rpc/sealed", handler: server.sealedSocketRoute });
    yield* router.add({ method: "GET", path: "/api/v1/events/challenge", handler: eventChallenge });
  }),
);
