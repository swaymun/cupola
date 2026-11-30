/**
 * Which origin a request may present, and which route it is bound to. Each way a phone reaches the
 * host (Tailscale, home network, relay, the extension on loopback) has its own origin, and a
 * request is trusted only as the route it actually arrived on.
 *
 * Ported from crates/wonderd/src/lib.rs (TrustedOrigin and the functions around it) and
 * crates/wonderd/src/relay.rs (authority_host, refuses). Pure: the callers read the files.
 */
import type { HostRequest } from "./http.ts";
import * as Serde from "./serde.ts";
import { builtInExtensionIds, isExtensionId } from "./state.ts";

/** crates/wonderd/src/lib.rs OriginKind */
export type OriginKind = "tailscale" | "home" | "relay" | "custom";

/** crates/wonderd/src/lib.rs TrustedOrigin */
export interface TrustedOrigin {
  readonly kind: OriginKind;
  readonly origin: string;
}

const stripPrefix = (text: string, prefix: string): string | undefined =>
  text.startsWith(prefix) ? text.slice(prefix.length) : undefined;

/** Rust `char::is_whitespace` (Unicode `White_Space`). */
const hasWhitespace = (text: string): boolean => /\p{White_Space}/u.test(text);

/** crates/wonderd/src/lib.rs TrustedOrigin::primary */
export function primaryTrustedOrigin(origin: string): TrustedOrigin {
  const hostPort = stripPrefix(origin, "https://");
  const tailnet = hostPort !== undefined && (hostPort.split(":")[0] ?? "").endsWith(".ts.net");
  return { kind: tailnet ? "tailscale" : "custom", origin };
}

/** crates/wonderd/src/lib.rs primary_origin. The relay carries only sealed RPC, so it is never primary. */
export function primaryOrigin(trusted: ReadonlyArray<TrustedOrigin>): string | undefined {
  return trusted.find((entry) => entry.kind !== "relay")?.origin;
}

/** crates/wonderd/src/lib.rs is_valid_public_origin */
export function isValidPublicOrigin(origin: string): boolean {
  const hostPort = stripPrefix(origin, "https://");
  if (hostPort === undefined) return false;
  if (hostPort === "" || hostPort.includes("/") || hostPort.includes("@") || hasWhitespace(hostPort)) {
    return false;
  }
  const host = (hostPort.split(":")[0] ?? "").replace(/^[[\]]+|[[\]]+$/g, "");
  return host !== "" && host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "wonder.invalid";
}

const ORIGIN_KINDS: ReadonlyArray<OriginKind> = ["tailscale", "home", "relay", "custom"];

/**
 * crates/wonderd/src/lib.rs trusted_origins_from_status_log. Reads the newest status line:
 * `origin` is the primary route and the optional `routes` array adds `{kind, origin}` entries.
 */
export function trustedOriginsFromStatusLog(contents: string): ReadonlyArray<TrustedOrigin> {
  let status: Serde.Value | undefined;
  // Rust `str::lines`: split at `\n`, a trailing `\r` dropped.
  const lines = contents.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  for (const line of lines.toReversed()) {
    const parsed = Serde.parse(line);
    if (parsed._tag === "Success") {
      status = parsed.success;
      break;
    }
  }
  const object = (value: Serde.Value | undefined): { readonly [key: string]: Serde.Value } | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Serde.Float)
      ? (value as { readonly [key: string]: Serde.Value })
      : undefined;
  const record = object(status);
  if (record === undefined || record["state"] !== "ready") return [];
  const found: TrustedOrigin[] = [];
  if (typeof record["origin"] === "string") found.push(primaryTrustedOrigin(record["origin"]));
  const routes = record["routes"];
  if (Array.isArray(routes)) {
    for (const route of routes as ReadonlyArray<Serde.Value>) {
      const entry = object(route);
      if (entry === undefined) continue;
      const { kind, origin } = entry;
      if (typeof kind === "string" && typeof origin === "string" && ORIGIN_KINDS.includes(kind as OriginKind)) {
        found.push({ kind: kind as OriginKind, origin });
      }
    }
  }
  const origins: TrustedOrigin[] = [];
  for (const trusted of found) {
    if (isValidPublicOrigin(trusted.origin) && !origins.some((known) => known.origin === trusted.origin)) {
      origins.push(trusted);
    }
  }
  return origins;
}

/**
 * crates/wonderd/src/lib.rs is_trusted_extension_origin, plus the Store item's ID when it is set
 * (`builtIn`, by default `builtInExtensionIds()`).
 */
export function isTrustedExtensionOrigin(
  extensionIds: ReadonlyArray<string>,
  origin: string,
  builtIn: ReadonlyArray<string> = builtInExtensionIds(),
): boolean {
  const id = stripPrefix(origin, "chrome-extension://");
  return id !== undefined && isExtensionId(id) && (builtIn.includes(id) || extensionIds.includes(id));
}

const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (char) => char.toLowerCase());

/**
 * crates/wonderd/src/lib.rs loopback_route_origin. `http://<authority>` when `authority` is a
 * loopback name with an optional port: `127.0.0.1`, `localhost` or `[::1]`, lowercased.
 */
export function loopbackRouteOrigin(authorityText: string): string | undefined {
  const authority = asciiLower(authorityText);
  let host: string;
  let port: string;
  if (authority.startsWith("[::1]")) {
    host = "[::1]";
    port = authority.slice("[::1]".length);
  } else {
    const at = authority.indexOf(":");
    host = at < 0 ? authority : authority.slice(0, at);
    port = at < 0 ? "" : authority.slice(at);
  }
  let portOk: boolean;
  if (port.startsWith(":")) {
    const digits = port.slice(1);
    // `u16::from_str` reads leading zeros, so "00080" is port 80.
    portOk = /^[0-9]{1,5}$/.test(digits) && Number(digits) <= 65535 && Number(digits) !== 0;
  } else {
    portOk = port === "";
  }
  return (host === "127.0.0.1" || host === "localhost" || host === "[::1]") && portOk
    ? `http://${authority}`
    : undefined;
}

/** crates/wonderd/src/lib.rs is_loopback_route_origin */
export function isLoopbackRouteOrigin(origin: string): boolean {
  const authority = stripPrefix(origin, "http://");
  return authority !== undefined && loopbackRouteOrigin(authority) === origin;
}

/** Rust `str::trim` (Unicode `White_Space`). */
const trim = (text: string): string => text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");

/**
 * crates/wonderd/src/relay.rs authority_host. The host part of an HTTP authority, as DNS compares
 * it: lowercase, without a port or a trailing dot.
 */
export function authorityHost(authorityText: string): string {
  const authority = trim(authorityText);
  let host: string;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    host = end < 0 ? authority : authority.slice(0, end + 1);
  } else {
    const at = authority.lastIndexOf(":");
    host = at < 0 ? authority : authority.slice(0, at);
  }
  return asciiLower(host.replace(/\.+$/, ""));
}

/** crates/wonderd/src/lib.rs same_https_authority */
export function sameHttpsAuthority(authority: string, own: string): boolean {
  const port = (text: string): number | undefined => {
    let afterHost: string;
    if (text.startsWith("[")) {
      const end = text.indexOf("]");
      afterHost = end < 0 ? "" : text.slice(end + 1);
    } else {
      const at = text.lastIndexOf(":");
      afterHost = at < 0 ? "" : text.slice(at + 1);
    }
    const digits = afterHost.startsWith(":") ? afterHost.slice(1) : afterHost;
    if (digits === "") return 443;
    // `u16::from_str`: digits (an optional `+` first), at most 65535.
    return /^\+?[0-9]+$/.test(digits) && Number(digits) <= 65535 ? Number(digits) : undefined;
  };
  const named = port(trim(authority));
  return authorityHost(authority) === authorityHost(own) && named !== undefined && named === port(own);
}

/** crates/wonderd/src/relay.rs refuses */
export function relayRefuses(relayHost: string | undefined, host: string | undefined, path: string): boolean {
  if (relayHost === undefined || host === undefined) return false;
  return authorityHost(host) === authorityHost(relayHost) && path !== SEALED_PATH;
}

/** crates/wonderd/src/relay.rs SEALED_PATH: the one path the relay address serves. */
export const SEALED_PATH = "/api/v1/rpc/sealed";

/** crates/wonderd/src/lib.rs matches_public_origin */
export function matchesPublicOrigin(request: HostRequest, publicOrigin: string): boolean {
  const origin = request.headers["origin"];
  if (origin === publicOrigin) return true;
  if (origin !== undefined || request.method !== "GET") return false;
  const publicHost = stripPrefix(publicOrigin, "https://") ?? stripPrefix(publicOrigin, "http://");
  return publicHost !== undefined && request.headers["host"] === publicHost;
}

/** crates/wonderd/src/lib.rs matching_trusted_origin */
export function matchingTrustedOrigin(
  request: HostRequest,
  origins: ReadonlyArray<TrustedOrigin>,
): TrustedOrigin | undefined {
  return origins.find((trusted) => matchesPublicOrigin(request, trusted.origin));
}

/** crates/wonderd/src/lib.rs RequestRoute: what a request says about the route it came in on. */
export interface RequestRoute {
  /** The home network listener's origin, when it arrived on one. */
  readonly home: string | undefined;
  /** Its `Host` header and URI authority. */
  readonly authorities: ReadonlyArray<string>;
}

/** crates/wonderd/src/lib.rs RequestRoute::of */
export function requestRoute(request: HostRequest): RequestRoute {
  return {
    home: request.homeRoute?.origin,
    authorities: [request.headers["host"], request.authority].filter((value) => value !== undefined),
  };
}

/**
 * crates/wonderd/src/lib.rs request_trusted_origins. The origins a request may present: only its
 * own route's; undefined while no route is ready yet. `relayHost` is `relay::relay_host`.
 */
export function requestTrustedOrigins(
  current: ReadonlyArray<TrustedOrigin>,
  relayHost: string | undefined,
  route: RequestRoute,
): ReadonlyArray<TrustedOrigin> | undefined {
  if (route.home !== undefined) return [{ kind: "home", origin: route.home }];
  if (current.length === 0) return undefined;
  const relayHosts = current
    .filter((trusted) => trusted.kind === "relay")
    .flatMap((trusted) => {
      const authority = stripPrefix(trusted.origin, "https://");
      return authority === undefined ? [] : [authorityHost(authority)];
    });
  if (relayHost !== undefined) relayHosts.push(relayHost);
  const viaRelay = route.authorities.some((named) => relayHosts.includes(authorityHost(named)));
  return current.filter((trusted) => trusted.kind !== "home" && (trusted.kind === "relay") === viaRelay);
}

/**
 * crates/wonderd/src/lib.rs extension_route_origin. The route string an extension's request is
 * bound to, from where it arrived (its `Origin` names only the extension). `"starting"` while no
 * public route is ready (Rust `Err(true)`), `"refused"` otherwise (`Err(false)`).
 */
export function extensionRouteOrigin(
  current: ReadonlyArray<TrustedOrigin>,
  relayHost: string | undefined,
  route: RequestRoute,
): { readonly origin: string } | "starting" | "refused" {
  if (route.home !== undefined || route.authorities.length === 0) return "refused";
  const loopback = route.authorities.map(loopbackRouteOrigin);
  const first = loopback[0];
  if (first !== undefined) {
    return loopback.every((other) => other === first) ? { origin: first } : "refused";
  }
  const origins = requestTrustedOrigins(current, relayHost, route);
  if (origins === undefined) return "starting";
  const matched = origins.find((trusted) => {
    const own = stripPrefix(trusted.origin, "https://");
    return own !== undefined && route.authorities.every((authority) => sameHttpsAuthority(authority, own));
  });
  return matched === undefined ? "refused" : { origin: matched.origin };
}

/** crates/wonderd/src/lib.rs published_routes: home network origins first, then the other routes. */
export function publishedRoutes(
  home: ReadonlyArray<string>,
  trusted: ReadonlyArray<TrustedOrigin>,
): ReadonlyArray<{ readonly kind: string; readonly origin: string }> {
  const routes = home.map((origin) => ({ kind: "home", origin }));
  for (const entry of trusted) {
    const kind = entry.kind === "home" ? "home" : entry.kind === "relay" ? "relay" : "tailscale";
    if (!routes.some((route) => route.origin === entry.origin)) routes.push({ kind, origin: entry.origin });
  }
  return routes;
}
