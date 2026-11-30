/**
 * Cupola's `relay` module: the relay route: one Cloudflare Tunnel per host via `cloudflared`,
 * provisioned with a phone's one-time grant.
 *
 * `layer` adds the group's three routes (`relay.status`, `relay.set` and `relay.enable` are routed
 * to them), owns the host's relay manager and reconnects at start; `layerRelayRoute` is the host's
 * `RelayRoute` seam, which the authentication middleware asks on every request.
 *
 * Ported from crates/wonderd/src/relay.rs and crates/wonderd/src/lib.rs (relay_status,
 * relay_settings, relay_enable). Only the sealed socket is served on the relay address.
 */
import { Decode, Http, Router, State } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { RelayEnableRequest } from "./enableRequest.ts";
import * as Relay from "./relay.ts";
import { actionBodySha256, makeVerifySignedAction } from "./signedAction.ts";

export * as Relay from "./relay.ts";
export * as Cloudflared from "./cloudflared.ts";
export * as SignedAction from "./signedAction.ts";

/**
 * The host's `RelayRoute`: its own relay tunnel while it is on (`relay.json`,
 * crates/wonderd/src/relay.rs relay_origin). `cupola/server` provides it under the session core.
 */
export const layerRelayRoute = Layer.effect(
  State.RelayRoute,
  Effect.map(State.HostConfig, (config) =>
    State.RelayRoute.of({ origin: Effect.sync(() => Option.fromUndefinedOr(Relay.relayOrigin(config.dataDir))) }),
  ),
);

/** crates/wonderd/src/lib.rs RelaySettingsRequest */
const RelaySettingsRequest = Decode.strict({ allowed: Schema.Boolean });

/** The owner's answer to `Relay.CLOUDFLARED_QUESTION`. */
const RelayCloudflaredRequest = Decode.strict({ install: Schema.Boolean });

const routes = Effect.fn("relay.routes")(function* (environment: Relay.Environment) {
    const router = yield* Router.HostRouter;
    const config = yield* State.HostConfig;
    const verifySignedAction = yield* makeVerifySignedAction;
    const manager = yield* Relay.makeManager(config.dataDir, environment);

    // crates/wonderd/src/lib.rs relay_status
    yield* router.add({
      method: "GET",
      path: "/api/v1/relay",
      handler: ({ authority }) =>
        Effect.sync(() =>
          authority.owner
            ? Http.json(200, Relay.viewWire(Relay.view(config.dataDir)), [["cache-control", "no-store"]])
            : Http.missingExtension("wonderd::OwnerAuthority"),
        ),
    });

    // crates/wonderd/src/lib.rs relay_settings. The owner's choice, on this computer only: a phone cannot allow the relay.
    yield* router.add({
      method: "PUT",
      path: "/api/v1/relay/settings",
      handler: Effect.fn("relay.relaySettings")(function* ({ request, authority }: Router.RouteContext) {
        const body = Http.jsonBody(request, RelaySettingsRequest);
        if (Result.isFailure(body)) return body.failure;
        if (!authority.localOwner) return Http.text(403, "turn the relay on or off on the computer");
        const shown = yield* Effect.result(manager.setAllowed(body.success.allowed));
        return Result.isSuccess(shown)
          ? Http.json(200, Relay.viewWire(shown.success))
          : Http.text(503, shown.failure.message);
      }),
    });

    /**
     * crates/wonderd/src/lib.rs relay_enable. A signed-in phone hands over the service's one-time
     * grant for this computer's host key, signed with its device key (`relay.enable`).
     */
    yield* router.add({
      method: "POST",
      path: "/api/v1/relay/enable",
      handler: Effect.fn("relay.relayEnable")(function* ({ request, authority }: Router.RouteContext) {
        if (!authority.owner) return Http.missingExtension("wonderd::OwnerAuthority");
        const body = Http.jsonBody(request, RelayEnableRequest);
        if (Result.isFailure(body)) return body.failure;
        const { grant, label, ...action } = body.success;
        const device = authority.device;
        if (device === undefined && !authority.localOwner) return Http.text(401, "paired device required");
        if (device !== undefined) {
          const verified = yield* verifySignedAction(
            device,
            "relay.enable",
            "/api/v1/relay/enable",
            actionBodySha256({ grant, label }),
            action,
            "allowed",
          );
          if (Result.isFailure(verified)) return Http.text(401, verified.failure);
        }
        const shown = yield* Effect.result(manager.enable(grant, label));
        if (Result.isSuccess(shown)) return Http.json(200, Relay.viewWire(shown.success));
        return shown.failure.reason === "NotAllowed"
          ? Http.text(403, Relay.NOT_ALLOWED_MESSAGE)
          : Http.text(400, "not a relay grant for this computer");
      }),
    });

    /**
     * Cupola's own: the relay's `cloudflared` and the one question before Cupola downloads it. An
     * owner answers: on this computer (`cupola relay cloudflared`), or a paired phone or the
     * extension through `http.request`.
     */
    yield* router.add({
      method: "GET",
      path: "/api/v1/relay/cloudflared",
      handler: ({ authority }) =>
        authority.owner
          ? Effect.map(manager.cloudflared, (shown) =>
              Http.json(200, Relay.cloudflaredViewWire(shown), [["cache-control", "no-store"]]),
            )
          : Effect.succeed(Http.missingExtension("wonderd::OwnerAuthority")),
    });

    yield* router.add({
      method: "POST",
      path: "/api/v1/relay/cloudflared",
      handler: Effect.fn("relay.relayCloudflared")(function* ({ request, authority }: Router.RouteContext) {
        if (!authority.owner) return Http.missingExtension("wonderd::OwnerAuthority");
        const body = Http.jsonBody(request, RelayCloudflaredRequest);
        if (Result.isFailure(body)) return body.failure;
        const shown = yield* Effect.result(manager.answerCloudflared(body.success.install));
        return Result.isSuccess(shown)
          ? Http.json(200, Relay.cloudflaredViewWire(shown.success))
          : Http.text(503, `The answer could not be saved: ${shown.failure.message}`);
      }),
    });

    // crates/wonderd/src/main.rs: the tunnel ends at the host's listener, so it resumes as the host starts.
    yield* manager.resume;
});

/** The module over a given relay environment (tests pass stand-ins for the service and `cloudflared`). */
export const layerWith = (environment: Relay.Environment) => Layer.effectDiscard(routes(environment));

export const layer = Layer.unwrap(Effect.sync(() => layerWith(Relay.environmentFromEnv(process.env))));
