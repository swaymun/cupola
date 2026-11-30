// @effect-diagnostics nodeBuiltinImport:off -- reads the provider snapshots T3's server writes to its cache folder.
/**
 * What T3's server knows about its providers, as the Rust host's provider families see them.
 *
 * T3's `ProviderRegistry` (upstream/apps/server/src/provider/ProviderRegistry.ts) keeps one
 * `ServerProvider` snapshot per provider instance and writes each change to
 * `<providerStatusCacheDir>/<instanceId>.json` (`persistProvider`, `writeProviderStatusCache`). Cupola's
 * host is not inside T3's server Layer, so it reads those files, decoded with T3's own schema, as
 * T3's own startup does (`readProviderStatusCache`). Nothing upstream is changed.
 *
 * The Rust host's families are Codex, Claude, OpenCode and Cursor
 * (crates/wonderd/src/provider_runtime.rs `family`); T3's other drivers have no Rust counterpart
 * and are not reported.
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { ServerProvider } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ServerConfig from "t3/src/config.ts";

/** crates/wonderd/src/lib.rs AgentFamily::as_str, for the families the Rust host runs. */
export type Family = "codex" | "claude" | "opencode" | "cursor";

/** T3's driver for each family (upstream/apps/server/src/provider/builtInDrivers.ts). */
export const FAMILY_DRIVERS: ReadonlyArray<readonly [Family, string]> = [
  ["codex", "codex"],
  ["claude", "claudeAgent"],
  ["opencode", "opencode"],
  ["cursor", "cursor"],
];

/** crates/wonderd/src/claude.rs SetupIssue: why a running provider cannot take work. */
export type SetupIssue = "NotInstalled" | "SignedOut" | "NoModels" | "CheckFailed";

/** One family as T3 last reported it. */
export interface ReportedProvider {
  readonly family: Family;
  /** T3 found its program. */
  readonly installed: boolean;
  /** T3's check passed (`ready` or `warning`): the provider can start a session. */
  readonly running: boolean;
  readonly setup: SetupIssue | undefined;
  readonly snapshot: ServerProvider;
}

const decodeSnapshot = Schema.decodeUnknownResult(Schema.fromJsonString(ServerProvider));

/**
 * The snapshots in T3's cache folder that decode, as T3's `readProviderStatusCache` reads one
 * file (trimmed, empty is none, undecodable is skipped).
 */
export function readSnapshots(dir: string): ReadonlyArray<ServerProvider> {
  let names: ReadonlyArray<string>;
  try {
    names = NodeFs.readdirSync(dir).filter((name) => name.endsWith(".json")).toSorted();
  } catch {
    return [];
  }
  const snapshots: Array<ServerProvider> = [];
  for (const name of names) {
    let text: string;
    try {
      text = NodeFs.readFileSync(NodePath.join(dir, name), "utf8").trim();
    } catch {
      continue;
    }
    if (text === "") continue;
    const decoded = decodeSnapshot(text);
    if (Result.isSuccess(decoded)) snapshots.push(decoded.success);
  }
  return snapshots;
}

/**
 * T3's snapshot of a family: its enabled instances, the driver's default instance (named after the
 * driver) first, then by instance id.
 */
function familySnapshot(snapshots: ReadonlyArray<ServerProvider>, driver: string): ServerProvider | undefined {
  const enabled = snapshots
    .filter((snapshot) => snapshot.driver === driver && snapshot.enabled && snapshot.status !== "disabled")
    .toSorted((left, right) => left.instanceId.localeCompare(right.instanceId));
  return enabled.find((snapshot) => snapshot.instanceId === driver) ?? enabled[0];
}

/**
 * A T3 snapshot as the Rust host's runtime state: `ready` and `warning` run work, `error` does not;
 * a provider T3 reports signed out runs but is not set up (`SetupIssue::SignedOut`), as a Rust
 * runtime that started but whose account check failed.
 */
export function reportedProvider(family: Family, snapshot: ServerProvider): ReportedProvider {
  const running = snapshot.installed && (snapshot.status === "ready" || snapshot.status === "warning");
  const setup: SetupIssue | undefined = !snapshot.installed
    ? "NotInstalled"
    : snapshot.auth.status === "unauthenticated"
      ? "SignedOut"
      : undefined;
  return { family, installed: snapshot.installed, running, setup, snapshot };
}

/** Every Rust family T3 reports enabled, in the Rust host's family order. */
export function reportedProviders(snapshots: ReadonlyArray<ServerProvider>): ReadonlyArray<ReportedProvider> {
  return FAMILY_DRIVERS.flatMap(([family, driver]) => {
    const snapshot = familySnapshot(snapshots, driver);
    return snapshot === undefined ? [] : [reportedProvider(family, snapshot)];
  });
}

/** Whether any of T3's other agents can take work, or runs at all. */
export interface OtherAgents {
  /** One is installed, checked `ready` or `warning`, and not signed out. */
  readonly available: boolean;
  /** One is installed and checked `ready` or `warning` (signed out or not). */
  readonly running: boolean;
}

export const NO_OTHER_AGENTS: OtherAgents = { available: false, running: false };

/**
 * T3's agents that no Rust family names: ACP agents (`acpRegistry`), Grok, Pi and the rest. The
 * phone's readiness contract has no row for them (provider ids are the four families), but a host
 * whose only agent is one of them can still take work, so they count toward the overall report.
 * Instances of a family's driver do not: that family's row decides for them, so a Codex Cupola
 * refuses is not made ready by a second Codex instance.
 */
export function otherAgents(snapshots: ReadonlyArray<ServerProvider>): OtherAgents {
  const familyDrivers = new Set(FAMILY_DRIVERS.map(([, driver]) => driver));
  const running = snapshots.filter(
    (snapshot) =>
      !familyDrivers.has(snapshot.driver) &&
      snapshot.enabled &&
      snapshot.status !== "disabled" &&
      reportedProvider("codex", snapshot).running,
  );
  return {
    available: running.some((snapshot) => snapshot.auth.status !== "unauthenticated"),
    running: running.length > 0,
  };
}

export class T3Providers extends Context.Service<
  T3Providers,
  {
    /** T3's current snapshots; none when T3 has written none (still starting) or is not running. */
    readonly snapshots: Effect.Effect<ReadonlyArray<ServerProvider>>;
  }
>()("@cupola/module-host-status/providers/T3Providers") {}

/** The snapshots in `dir`, read on every call (T3 rewrites a file on each change), or none. */
export const layerFromCacheDir = (dir: string | undefined): Layer.Layer<T3Providers> =>
  Layer.succeed(
    T3Providers,
    T3Providers.of({ snapshots: dir === undefined ? Effect.succeed([]) : Effect.sync(() => readSnapshots(dir)) }),
  );

/** T3's own cache folder, when Cupola's host runs inside T3's server (`ServerConfig`). */
export const layer: Layer.Layer<T3Providers> = Layer.unwrap(
  Effect.map(Effect.serviceOption(ServerConfig.ServerConfig), (config) =>
    layerFromCacheDir(Option.getOrUndefined(Option.map(config, (held) => held.providerStatusCacheDir))),
  ),
);
