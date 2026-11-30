// Which canonical group owns each route and RPC method of the Rust host. `chat` marks what the
// T3 fork's own server replaces (conversations, Projects, providers, agent tools): outside this
// oracle. Every route and method must match a rule; `coverage.ts` fails on one that does not.
import { templateMatcher } from "./routes.ts";

/** The canonical group ids (W0-ORACLE-REC brief), in report order. */
export const GROUPS = [
  "rpc-core",
  "sealed",
  "events",
  "http-bridge",
  "pairing",
  "devices",
  "lan",
  "relay",
  "host-status",
  "push",
  "presence",
  "live-activity",
  "computer-sessions",
  "computer-signaling",
  "computer-screens",
  "computer-dock",
  "mac-dialogs",
  "simulators",
  "secrets-store",
  "voice",
  "terminal",
  "rescue",
  "host-update",
  "diagnostics",
  "settings",
] as const;
export type Group = (typeof GROUPS)[number] | "chat";

/** Route templates (axum syntax) by group; first match wins, so specific rules come first. */
const HTTP_RULES: ReadonlyArray<readonly [RegExp, Group]> = [
  // Retired (owner, 2026-11-17): which computer-use tools an agent gets is its own harness's, an
  // agent tool like the rest of this class; Cupola serves no setting for it.
  [/^\w+ \/api\/v1\/settings\/computer-use$/, "chat"],
  // Retired (owner, 2026-11-17): T3's own services replace them on the TypeScript host. Secrets an
  // agent asks for are T3's secret requests, usage is `server.getUsageSummary`, connected apps are
  // `mcpApps.*`, and a Project's dev servers open in T3's streamed preview.
  [/^GET \/api\/v1\/account\/usage$/, "chat"],
  [/^\w+ \/api\/v1\/connected-apps$/, "chat"],
  [/^\w+ \/api\/v1\/projects\/[^/]+\/preview\//, "chat"],
  [/^\w+ \/api\/v1\/(secrets|secret-requests)(\/|$)/, "chat"],
  [/^GET \/api\/v1\/rpc$/, "rpc-core"],
  [/^GET \/api\/v1\/rpc\/sealed$/, "sealed"],
  [/^GET \/api\/v1\/(events|sync\/checkpoint|events\/challenge)$/, "events"],
  [/^\w+ \/api\/v1\/pairing\//, "pairing"],
  [/^GET \/pair$/, "pairing"],
  [/^\w+ \/api\/v1\/devices(\/|$)/, "devices"],
  [/^GET \/api\/v1\/host\/proof$/, "lan"],
  [/^\w+ \/api\/v1\/relay(\/|$)/, "relay"],
  [/^GET \/(healthz|readyz)$/, "host-status"],
  [/^\w+ \/api\/v1\/host\/(status|name)$/, "host-status"],
  [/^GET \/api\/v1\/runtime\/capabilities$/, "host-status"],
  [/^\w+ \/api\/v1\/host\/update\//, "host-update"],
  [/^POST \/api\/v1\/push\/presence$/, "presence"],
  [/^POST \/api\/v1\/push\/live-activity$/, "live-activity"],
  [/^\w+ \/api\/v1\/push\//, "push"],
  [/^\w+ \/api\/v1\/voice(\/|$)/, "voice"],
  [/^\w+ \/api\/v1\/computer\/sessions\/[^/]+\/signaling(\/|$)/, "computer-signaling"],
  [/^\w+ \/api\/v1\/computer\/sessions\/[^/]+\/apps\/open$/, "computer-dock"],
  [/^\w+ \/api\/v1\/computer\/(dock|apps)(\/|$)/, "computer-dock"],
  [/^\w+ \/api\/v1\/computer\/sources\/simulators$/, "simulators"],
  [/^\w+ \/api\/v1\/simulators(\/|$)/, "simulators"],
  [/^\w+ \/api\/v1\/computer\/(sources\/windows|streams)(\/|$)/, "computer-screens"],
  [/^\w+ \/api\/v1\/computer\/(sessions|takeover-requests)(\/|$)/, "computer-sessions"],
  [/^\w+ \/api\/v1\/settings\//, "settings"],
  [/^\w+ \/api\/v1\/terminals\//, "terminal"],
  [/^\w+ \/api\/v1\/conversations\/[^/]+\/terminals$/, "terminal"],
  [/^POST \/api\/v1\/diagnostics\/batches$/, "diagnostics"],
  // The supervisor's recovery listener (crates/wonderd/src/rescue.rs), not the daemon's router.
  [/^\w+ \/api\/v1\/rescue(\/|$)/, "rescue"],
  // Everything below is the conversation product, which the fork's own server provides.
  [/^\w+ \/api\/v1\/(conversations|project-conversations|projects|threads|t3-code|automations|messages)(\/|$)/, "chat"],
  [/^\w+ \/api\/v1\/(search|filesystem|questions|approvals|agent-options|workspace\/reset)(\/|$)/, "chat"],
  [/^\w+ \/api\/v1\/(providers|host\/providers|host\/media)(\/|$)/, "chat"],
  [/^\w+ \/(mcp|oauth\/mcp\/|\.well-known\/|api\/v1\/mcp\/)/, "chat"],
];

const RPC_RULES: ReadonlyArray<readonly [RegExp, Group]> = [
  [/^(initialize|auth\.challenge)$/, "rpc-core"],
  [/^events\./, "events"],
  [/^http\.request$/, "http-bridge"],
  [/^pairing\./, "pairing"],
  [/^devices\./, "devices"],
  [/^relay\./, "relay"],
  [/^host\.(status|name|rename)$/, "host-status"],
  [/^voice\./, "voice"],
  [/^update\./, "host-update"],
  [/^terminal\./, "terminal"],
  [/^(projects|threads|models|queue|approvals|providers|media)\./, "chat"],
  [/^host\.providers$/, "chat"],
  [/^t3\.relay\./, "chat"],
];

/** The group of an HTTP route template or concrete path, or `null` when no rule names it. */
export function httpGroup(method: string, path: string): Group | null {
  const bare = `${method} ${path.split("?")[0]}`;
  for (const [pattern, group] of HTTP_RULES) if (pattern.test(bare)) return group;
  return null;
}

export function rpcGroup(method: string): Group | null {
  for (const [pattern, group] of RPC_RULES) if (pattern.test(method)) return group;
  return null;
}

let templates: ReadonlyArray<{ readonly key: string; readonly method: string; readonly matcher: RegExp }> | undefined;

/** Set by the tools that know the host's routes, so a record names its route template. */
export function useRoutes(routes: ReadonlyArray<{ readonly method: string; readonly path: string }>): void {
  templates = routes.map((route) => ({
    key: `${route.method} ${route.path}`,
    method: route.method,
    matcher: templateMatcher(route.path),
  }));
}

/** The route template a concrete request matched (`METHOD /template`), or `null`. */
export function routeOf(method: string, path: string): string | null {
  const bare = path.split("?")[0]!;
  const found = (templates ?? []).filter(
    (route) => (route.method === method || route.method === "ANY") && route.matcher.test(bare),
  );
  if (found.length === 0) return null;
  // The most literal template wins, as in the router (`/files/uploads` over `/files/{file_id}`).
  return found.reduce((best, route) =>
    route.key.split("{").length < best.key.split("{").length ? route : best,
  ).key;
}

export function groupOfHttp(method: string, path: string): { group: string; route: string | null } {
  return { group: httpGroup(method, path) ?? "unclassified", route: routeOf(method, path) };
}

/** An RPC record's group; an `http.request` belongs to the group of the route it carries. */
export function groupOfRpc(method: string, params: { [key: string]: unknown } | null): string {
  if (method === "http.request" && params !== null && typeof params.path === "string") {
    const inner = httpGroup(String(params.method ?? "GET"), params.path);
    return inner === null || inner === "chat" ? "http-bridge" : inner;
  }
  return rpcGroup(method) ?? "unclassified";
}
