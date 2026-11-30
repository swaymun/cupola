// @effect-diagnostics nodeBuiltinImport:off -- the public-origin status log is read as the Rust host reads it.
/**
 * Cupola's route table and the authentication every request passes, whether it came from the
 * network or from inside an RPC connection.
 *
 * Ported from crates/wonderd/src/lib.rs: `router` (the table and its fallbacks, as axum and
 * matchit behave), `route_auth` and `require_loopback_capability` (the middleware). Each group's
 * module adds its own routes with `HostRouter.add`; a path nobody added answers as an unknown
 * route does in the Rust host.
 */
import * as NodeFS from "node:fs";

import { Pairing, nowMs } from "./pairingState.ts";
import { Devices } from "@cupola/store";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Http from "./http.ts";
import * as Origins from "./origins.ts";
import { rustTrim } from "./protocol.ts";
import { HostConfig, RelayRoute } from "./state.ts";

export type RouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RouteContext {
  readonly request: Http.HostRequest;
  /** The `{name}` segments of the matched path, still percent-encoded (see `pathParam`). */
  readonly params: Readonly<Record<string, string>>;
  readonly authority: Http.Authority;
}

export type Handler = (context: RouteContext) => Effect.Effect<Http.HostResponse>;

export interface Route {
  readonly method: RouteMethod;
  /** axum's template: `/api/v1/devices/{device_id}`. */
  readonly path: string;
  readonly handler: Handler;
}

export class RouteConflict extends Schema.TaggedError<RouteConflict>()("RouteConflict", {
  route: Schema.String,
}) {
  override get message(): string {
    return `Two modules add ${this.route}`;
  }
}

/** axum `Path<String>`: the segment percent-decoded, or its refusal for bytes that are not UTF-8. */
export function pathParam(context: RouteContext, name: string): Http.Extracted<string> {
  const decoded = Http.decodeSegment(context.params[name] ?? "");
  return decoded === undefined
    ? Result.fail(Http.text(400, `Invalid URL: Invalid UTF-8 in \`${name}\``))
    : Result.succeed(decoded);
}

/** crates/wonderd/src/lib.rs RouteAuth */
export type RouteAuth = "Public" | "PublicPairing" | "ProtectedApi" | "NotFound";

/** crates/wonderd/src/lib.rs is_public_pairing_path */
export function isPublicPairingPath(path: string): boolean {
  return (
    path === "/api/v1/pairing/claim" ||
    path === "/api/v1/pairing/code" ||
    // Cupola-only: a browser on this computer, allowed by the owner's click (pairing localApproval.ts).
    path === "/api/v1/pairing/local" ||
    path === "/api/v1/pairing/session" ||
    path === "/api/v1/pairing/session/refresh-challenge"
  );
}

/** crates/wonderd/src/lib.rs route_auth */
export function routeAuth(path: string): RouteAuth {
  if (path === "/healthz" || path === "/readyz" || path === "/pair") return "Public";
  // Origin-checked only: a sealed RPC client proves its session inside the channel, and a phone
  // checks the host proof before it sends a session at all.
  if (isPublicPairingPath(path) || path === "/api/v1/rpc/sealed" || path === "/api/v1/host/proof") {
    return "PublicPairing";
  }
  return path.startsWith("/api/") ? "ProtectedApi" : "NotFound";
}

interface Matched {
  readonly route: Route | undefined;
  /** The methods of the matched path, for `allow`, in the order added. */
  readonly allow: ReadonlyArray<string>;
  readonly params: Readonly<Record<string, string>>;
}

const segments = (path: string): ReadonlyArray<string> => path.split("/");

/** matchit: a literal segment wins over a `{param}` at the same place; every segment must match. */
function matchPath(template: string, path: string): Readonly<Record<string, string>> | undefined {
  const wanted = segments(template);
  const given = segments(path);
  if (wanted.length !== given.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, part] of wanted.entries()) {
    const value = given[index]!;
    if (part.startsWith("{") && part.endsWith("}")) {
      if (value === "") return undefined;
      Object.defineProperty(params, part.slice(1, -1), { value, enumerable: true });
    } else if (part !== value) {
      return undefined;
    }
  }
  return params;
}

const literalCount = (template: string): number =>
  segments(template).filter((part) => !part.startsWith("{")).length;

export class HostRouter extends Context.Service<
  HostRouter,
  {
    /** Adds a route. Two modules adding the same method and path is a defect at start. */
    readonly add: (route: Route) => Effect.Effect<void>;
    /** One request through the middleware and its route: the whole of the Rust host's `router`. */
    readonly handle: (request: Http.HostRequest) => Effect.Effect<Http.HostResponse>;
    /** crates/wonderd/src/lib.rs current_trusted_origins: every origin a paired phone may use, primary first. */
    readonly trustedOrigins: Effect.Effect<ReadonlyArray<Origins.TrustedOrigin>>;
    /** `"GET /api/v1/devices"` for every route added, for tests and the registry check. */
    readonly routes: Effect.Effect<ReadonlyArray<string>>;
  }
>()("@cupola/module-rpc-core/router/HostRouter") {}

export const make = Effect.gen(function* () {
  const config = yield* HostConfig;
  const pairing = yield* Pairing;
  const devices = yield* Devices.DeviceStore;
  const relay = yield* RelayRoute;
  const table: Route[] = [];

  const add = (route: Route): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (table.some((known) => known.method === route.method && known.path === route.path)) {
        return Effect.die(new RouteConflict({ route: `${route.method} ${route.path}` }));
      }
      table.push(route);
      return Effect.void;
    });

  const match = (method: string, path: string): Matched => {
    const candidates = table
      .map((route) => ({ route, params: matchPath(route.path, path) }))
      .filter((entry) => entry.params !== undefined)
      .toSorted((left, right) => literalCount(right.route.path) - literalCount(left.route.path));
    const template = candidates[0]?.route.path;
    const same = candidates.filter((entry) => entry.route.path === template);
    // axum serves HEAD from a GET handler and lists it after GET.
    const allow = same.flatMap((entry) => (entry.route.method === "GET" ? ["GET", "HEAD"] : [entry.route.method]));
    const wanted = method === "HEAD" ? "GET" : method;
    const found = same.find((entry) => entry.route.method === wanted);
    return { route: found?.route, allow, params: found?.params ?? {} };
  };

  /** crates/wonderd/src/lib.rs current_trusted_origins: every origin a paired phone may use, primary first. */
  const currentTrustedOrigins = Effect.gen(function* () {
    let origins: Origins.TrustedOrigin[];
    if (config.publicOriginFile !== undefined) {
      const file = config.publicOriginFile;
      const contents = yield* Effect.sync(() => {
        try {
          return NodeFS.readFileSync(file, "utf8");
        } catch {
          return undefined;
        }
      });
      origins = contents === undefined ? [] : [...Origins.trustedOriginsFromStatusLog(contents)];
    } else {
      const origin = rustTrim(config.publicOrigin);
      origins = Origins.isValidPublicOrigin(origin) ? [Origins.primaryTrustedOrigin(origin)] : [];
    }
    const relayOrigin = Option.getOrUndefined(yield* relay.origin);
    if (
      relayOrigin !== undefined &&
      Origins.isValidPublicOrigin(relayOrigin) &&
      !origins.some((known) => known.origin === relayOrigin)
    ) {
      origins.push({ kind: "relay", origin: relayOrigin });
    }
    return origins as ReadonlyArray<Origins.TrustedOrigin>;
  });

  /** crates/wonderd/src/relay.rs relay_host */
  const relayHost = Effect.map(relay.origin, (origin) => {
    const authority = Option.getOrUndefined(origin);
    return authority?.startsWith("https://") === true
      ? Origins.authorityHost(authority.slice("https://".length))
      : undefined;
  });

  const starting = (): Http.HostResponse => Http.text(503, "Cupola is still starting");
  const rejected = (): Http.HostResponse => Http.text(403, "origin rejected");

  /** The route's own answer: 404 for an unknown path, 405 for a known path's other methods. */
  const next = (request: Http.HostRequest, authority: Http.Authority): Effect.Effect<Http.HostResponse> => {
    const matched = match(request.method, request.path);
    if (matched.route === undefined) {
      return Effect.succeed(
        matched.allow.length === 0 ? Http.status(404) : Http.status(405, [["allow", matched.allow.join(",")]]),
      );
    }
    const answer = matched.route.handler({ request, params: matched.params, authority });
    return request.method === "HEAD"
      ? Effect.map(answer, (response) => ({ ...response, body: new Uint8Array() }))
      : answer;
  };

  const secured = (request: Http.HostRequest, authority: Http.Authority) =>
    Effect.map(next(request, authority), Http.applySecurityHeaders);

  /**
   * The whole of the Rust host's router for one request. axum applies the middleware to each
   * route's method router, which names the path's methods in `allow` on any answer to a method
   * the path does not serve, the middleware's own refusals included.
   */
  const handle = Effect.fn("HostRouter.handle")(function* (request: Http.HostRequest) {
    const response = yield* authenticated(request);
    const matched = match(request.method, request.path);
    return matched.route === undefined && matched.allow.length > 0 && Http.header(response, "allow") === undefined
      ? Http.setHeader(response, "allow", matched.allow.join(","))
      : response;
  });

  /** crates/wonderd/src/lib.rs require_loopback_capability */
  const authenticated = Effect.fn("HostRouter.authenticated")(function* (request: Http.HostRequest) {
    const path = request.path;
    const auth = routeAuth(path);
    const host = request.headers["host"];
    const origin = request.headers["origin"];
    // A relay's edge forwards the Origin it was sent, so it names the route too.
    const originHost = origin?.startsWith("https://") === true ? origin.slice("https://".length) : undefined;
    // A call routed from inside a sealed channel was decrypted here; on the network the relay
    // address carries the sealed channel only.
    const sealedCall = request.sealedCall === true;
    const ownRelayHost = yield* relayHost;
    if (
      !sealedCall &&
      [host, request.authority, originHost].some((named) => Origins.relayRefuses(ownRelayHost, named, path))
    ) {
      return Http.applySecurityHeaders(Http.status(404));
    }
    if (auth === "NotFound") return Http.applySecurityHeaders(Http.status(404));
    if (auth === "Public") return yield* secured(request, Http.NO_AUTHORITY);

    const route = Origins.requestRoute(request);
    if (auth === "PublicPairing") {
      // The Cupola extension: its Origin names the extension, never the route, so the route
      // comes from the address the request arrived on.
      if (origin !== undefined && Origins.isTrustedExtensionOrigin(config.extensionIds, origin)) {
        const bound = Origins.extensionRouteOrigin(yield* currentTrustedOrigins, ownRelayHost, route);
        if (bound === "starting") return starting();
        if (bound === "refused") return rejected();
        return yield* secured(request, { ...Http.NO_AUTHORITY, matchedOrigin: bound.origin });
      }
      const origins = Origins.requestTrustedOrigins(yield* currentTrustedOrigins, ownRelayHost, route);
      if (origins === undefined) return starting();
      const matched = origins.find((trusted) => origin === trusted.origin);
      if (matched === undefined) return rejected();
      return yield* secured(request, { ...Http.NO_AUTHORITY, matchedOrigin: matched.origin });
    }

    const provided = request.headers["x-wonder-loopback-capability"];
    const local = provided === config.loopbackCapability;
    if ((path.startsWith("/api/v1/pairing/offers") || path.startsWith("/api/v1/pairing/pending")) && !local) {
      return Http.text(403, "Confirm device connections on your computer.");
    }
    if (local) {
      return yield* secured(request, {
        localOwner: true,
        owner: true,
        device: undefined,
        matchedOrigin: undefined,
      });
    }
    // A call from inside a sealed channel the extension opened on loopback names that loopback
    // route, which no network request can present here (it is never a trusted origin).
    let matchedOrigin: string;
    if (sealedCall && origin !== undefined && Origins.isLoopbackRouteOrigin(origin)) {
      matchedOrigin = origin;
    } else {
      const origins = Origins.requestTrustedOrigins(yield* currentTrustedOrigins, ownRelayHost, route);
      if (origins === undefined) return starting();
      const matched = Origins.matchingTrustedOrigin(request, origins);
      if (matched === undefined) return rejected();
      matchedOrigin = matched.origin;
    }
    const session = Http.cookieValue(request.headers, "__Host-wonder_session");
    const csrf = request.headers["x-wonder-csrf"];
    if (request.method !== "GET" && csrf === undefined) {
      return Http.text(401, "Cupola CSRF token required");
    }
    if (session === undefined) return Http.text(401, "Cupola session required");
    const now = yield* nowMs;
    const verified = yield* pairing.use((state) =>
      state.protocol.verifySession(session, Option.fromUndefinedOr(csrf), now),
    );
    if (Result.isFailure(verified)) return Http.text(401, "Cupola session required");
    const device: Http.AuthenticatedDevice = { deviceId: verified.success, sessionBinding: csrf ?? "" };
    const touched = yield* Effect.result(devices.touchOwnerDevice(device.deviceId, String(yield* nowMs)));
    if (Result.isFailure(touched)) return Http.text(500, "device state unavailable");
    return yield* secured(request, { localOwner: false, owner: true, device, matchedOrigin });
  });

  return HostRouter.of({
    add,
    handle,
    trustedOrigins: currentTrustedOrigins,
    routes: Effect.sync(() => table.map((route) => `${route.method} ${route.path}`)),
  });
});

export const layer = Layer.effect(HostRouter, make);
