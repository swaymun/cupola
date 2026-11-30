// The Rust host's route table (host-routes.json) and the RPC method table of docs/protocol/RPC.md.
import * as FS from "node:fs";
import * as Path from "node:path";

export const REPO = Path.resolve(import.meta.dirname, "../../..");

export interface Route {
  /** `GET`, `POST`, … */
  readonly method: string;
  /** The axum template, e.g. `/api/v1/devices/{device_id}/revoke`. */
  readonly path: string;
}

/**
 * The Rust host's route table and the names its `initialize` advertised, read from its source
 * (`.route(…)` in lib.rs, uploads.rs, mcp_http.rs and rescue.rs; `METHODS` in rpc/mod.rs) when the
 * Rust host was retired. The recordings were made against these routes, so the table is fixed.
 */
const FROZEN = JSON.parse(FS.readFileSync(Path.join(import.meta.dirname, "host-routes.json"), "utf8")) as {
  readonly routes: ReadonlyArray<string>;
  readonly rpcMethods: ReadonlyArray<string>;
};

/** Every route the Rust host served. */
export function hostRoutes(): Route[] {
  return FROZEN.routes.map((route) => {
    const [method, path] = route.split(" ");
    return { method: method!, path: path! };
  });
}

export interface RpcMethod {
  readonly name: string;
  /** The route the method calls, as RPC.md writes it, or `null` for a method served in the connection. */
  readonly route: string | null;
}

/** The method table of docs/protocol/RPC.md ("## Methods"). */
export function rpcMethods(): RpcMethod[] {
  const text = FS.readFileSync(Path.join(REPO, "docs/protocol/RPC.md"), "utf8");
  const start = text.indexOf("| Method | Authority | Route |");
  const methods: RpcMethod[] = [];
  for (const line of text.slice(start).split("\n").slice(2)) {
    if (!line.startsWith("|")) break;
    const cells = line.split("|").map((cell) => cell.trim());
    const name = cells[1]!.replace(/`/g, "");
    const route = cells[3]!.replace(/`/g, "");
    methods.push({ name, route: route === "—" ? null : route });
  }
  return methods;
}

/** What the Rust host's `initialize` advertised. */
export function servedRpcMethods(): string[] {
  return [...FROZEN.rpcMethods];
}

/** A template as a matcher for a concrete path (query dropped). */
export function templateMatcher(template: string): RegExp {
  const pattern = template
    .split("/")
    .map((part) =>
      part.startsWith("{*") ? ".*" : part.startsWith("{") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("/");
  return new RegExp(`^${pattern}$`);
}
