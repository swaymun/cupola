// @effect-diagnostics nodeBuiltinImport:off -- runs the Codex binary's `--version`, as the Rust host's launch does.
/**
 * Whether the host can run work, and the state of each provider: what `/readyz`, host status
 * (`execution`), `GET /api/v1/host/providers` and runtime capabilities report.
 *
 * In the Rust host this is `Ingestion::readiness_report` and `provider_readiness`
 * (crates/wonderd/src/ingestion.rs) and `provider_runtime::report`, fed by its own Codex and Claude
 * runtimes. In the fork the agent runtimes are T3's, so a provider's state is what T3's server knows
 * (`providers.ts`: its provider snapshots), plus one check of the Rust host's own: the Codex binary
 * the host was given (`WONDER_CODEX_BIN`) must answer `--version`
 * (crates/wonder-app-server/src/process.rs), else Codex is a runtime Cupola refuses
 * (`runtime_incompatible`), whatever T3 says.
 *
 * The mapping, provider by provider (Rust family ← T3 snapshot):
 *
 * | Rust runtime state | T3 |
 * | --- | --- |
 * | incompatible | Codex only: `WONDER_CODEX_BIN` fails `--version` |
 * | alive | installed, status `ready` or `warning` |
 * | alive, not set up (signed out) | as alive, with `auth.status` `unauthenticated` |
 * | not alive | installed, status `error` |
 * | no runtime (not in the report) | not installed, disabled, or no snapshot; a Codex binary that passes with no snapshot is "not alive" |
 *
 * Overall, the host is ready when any provider can take work: a family above, or one of T3's
 * agents no Rust family names (ACP agents and the rest, `otherAgents`), which have no row of their
 * own in the report.
 *
 * What the Rust report also folds in and the fork does not have: the chat projector's health
 * (storage, recovery, backlog), which is T3's orchestration in the fork.
 */
import * as NodeChildProcess from "node:child_process";

import { State } from "@cupola/module-rpc-core";
import type { ServerProvider } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  type Family,
  FAMILY_DRIVERS,
  NO_OTHER_AGENTS,
  type OtherAgents,
  otherAgents,
  type ReportedProvider,
  reportedProviders,
  type SetupIssue,
  T3Providers,
} from "./providers.ts";

/** crates/wonderd/src/ingestion.rs ProviderReadiness */
export interface ProviderReadiness {
  readonly id: string;
  readonly ready: boolean;
  readonly detail: string;
  readonly reason: string;
}

/** crates/wonderd/src/ingestion.rs ReadinessReport */
export interface ReadinessReport {
  readonly ready: boolean;
  readonly detail: string;
  readonly reason: string;
  readonly providers: ReadonlyArray<ProviderReadiness>;
}

/** crates/wonderd/src/ingestion.rs CODEX_UNSUPPORTED_DETAIL */
export const CODEX_UNSUPPORTED_DETAIL =
  "Codex was updated to a version Cupola doesn't support yet. Update Cupola on your computer.";
/** crates/wonderd/src/ingestion.rs provider_readiness: no runtime of the provider is alive. */
export const RECONNECTING_DETAIL =
  "This agent is reconnecting. Check its sign-in under Settings → Providers in Cupola on your computer if this continues.";

const READY: { readonly detail: string; readonly reason: string } = { detail: "Ready", reason: "ready" };

/** crates/wonderd/src/lib.rs AgentFamily provider display names. */
const DISPLAY_NAMES: Readonly<Record<Family, string>> = {
  codex: "Codex",
  claude: "Claude",
  opencode: "OpenCode",
  cursor: "Cursor",
};

/** crates/wonderd/src/claude.rs SetupIssue::detail: what the owner can do about it. */
export function setupDetail(family: Family, issue: SetupIssue): string {
  if (family === "opencode") {
    if (issue === "NotInstalled") return "Install OpenCode’s command-line tool on your computer, then reconnect OpenCode.";
    if (issue === "SignedOut" || issue === "NoModels") {
      return "OpenCode has no models set up. Add a model provider in OpenCode on your computer.";
    }
    return "OpenCode couldn’t list its models just now. Cupola will try again shortly.";
  }
  if (family === "cursor") {
    if (issue === "NotInstalled") return "Install Cursor’s command-line tool (agent) on your computer, then reconnect Cursor.";
    if (issue === "SignedOut") return "Sign in to Cursor on your computer (run agent login), then reconnect Cursor.";
    if (issue === "NoModels") return "Cursor listed no models. Check your Cursor account on your computer.";
    return "Cursor couldn’t be checked just now. Cupola will try again shortly.";
  }
  return "This agent isn’t set up on your computer yet.";
}

/** One provider family's runtime state (crates/wonderd/src/ingestion.rs ProviderStatus, as far as it is reported). */
export interface ProviderState {
  readonly family: Family;
  /** Cupola refuses this runtime (`set_runtime_incompatible`). */
  readonly incompatible: boolean;
  /** Its program is there (crates/wonderd/src/claude.rs `available`). */
  readonly installed: boolean;
  /** `RuntimeHealth::is_alive`. */
  readonly running: boolean;
  readonly setup: SetupIssue | undefined;
  /** T3's snapshot, when T3 reported the family. */
  readonly reported: ReportedProvider | undefined;
}

/** The Codex binary the host was given, checked once at start. */
export type CodexBinary = "refused" | "passes" | "none";

/**
 * Each family's state, in the Rust family order: the Codex binary's refusal wins; otherwise what
 * T3 reported for installed providers; a Codex binary that passes with nothing from T3 is a Codex
 * runtime that is not alive.
 */
export function providerStates(
  codexBinary: CodexBinary,
  reported: ReadonlyArray<ReportedProvider>,
): ReadonlyArray<ProviderState> {
  const states: Array<ProviderState> = [];
  for (const family of ["codex", "claude", "opencode", "cursor"] as const) {
    const found = reported.find((provider) => provider.family === family && provider.installed);
    if (family === "codex" && codexBinary === "refused") {
      states.push({ family, incompatible: true, installed: true, running: false, setup: undefined, reported: found });
    } else if (found !== undefined) {
      states.push({
        family,
        incompatible: false,
        installed: true,
        running: found.running,
        setup: found.setup,
        reported: found,
      });
    } else if (family === "codex" && codexBinary === "passes") {
      states.push({ family, incompatible: false, installed: true, running: false, setup: undefined, reported: undefined });
    }
  }
  return states;
}

/** crates/wonderd/src/ingestion.rs provider_readiness for one family. */
function familyReadiness(state: ProviderState): { readonly detail: string; readonly reason: string } {
  if (state.incompatible) return { detail: CODEX_UNSUPPORTED_DETAIL, reason: "runtime_incompatible" };
  if (state.running && state.setup !== undefined) {
    return { detail: setupDetail(state.family, state.setup), reason: "not_set_up" };
  }
  if (!state.running) return { detail: RECONNECTING_DETAIL, reason: "runtime_unavailable" };
  return READY;
}

/** crates/wonderd/src/ingestion.rs readiness_report; `others`: T3's agents with no family row. */
export function readinessReport(states: ReadonlyArray<ProviderState>, others: OtherAgents = NO_OTHER_AGENTS): ReadinessReport {
  // `provider_readiness(None)`: any provider that can take work.
  const available =
    others.available || states.some((state) => !state.incompatible && state.running && state.setup === undefined);
  const healthy = others.running || states.some((state) => !state.incompatible && state.running);
  const overall = available
    ? READY
    : { detail: RECONNECTING_DETAIL, reason: healthy ? "recovering" : "runtime_unavailable" };
  const providers = states
    .toSorted((left, right) => (left.family < right.family ? -1 : left.family > right.family ? 1 : 0))
    .map((state) => {
      const own = familyReadiness(state);
      return { id: state.family, ready: own.reason === "ready", detail: own.detail, reason: own.reason };
    });
  const allRefused =
    !available &&
    (overall.reason === "runtime_unavailable" || overall.reason === "recovering") &&
    providers.length > 0 &&
    providers.every((provider) => provider.reason === "runtime_incompatible");
  const { detail, reason } = allRefused ? { detail: CODEX_UNSUPPORTED_DETAIL, reason: "runtime_incompatible" } : overall;
  return { ready: available, detail, reason, providers };
}

/** A provider's name where T3's snapshot carries none (snapshots written before `displayName`). */
const DRIVER_NAMES: Readonly<Record<string, string>> = {
  codex: "Codex",
  claudeAgent: "Claude",
  opencode: "OpenCode",
  cursor: "Cursor",
};

/** T3's own words, in the product's name: its messages name "T3 Code" where the owner sees Cupola. */
const inCupolasName = (message: string): string => message.replaceAll("T3 Code", "Cupola");

/**
 * One provider T3 has, as `GET /api/v1/host/providers` lists it for the owner at the computer
 * (`cupola status`, `cupola doctor`). The Rust host listed its own Codex and Claude runtimes
 * (crates/wonderd/src/provider_runtime.rs `report`); the fork has none, so a row is T3's snapshot of
 * the provider and what is wrong with it is T3's finding. The Rust row's keys keep their meaning.
 */
export function providerRow(snapshot: ServerProvider, codexBinary: CodexBinary) {
  const name = snapshot.displayName ?? DRIVER_NAMES[snapshot.driver] ?? snapshot.instanceId;
  const enabled = snapshot.enabled && snapshot.status !== "disabled";
  const incompatible = snapshot.driver === "codex" && codexBinary === "refused";
  const checked = snapshot.installed && (snapshot.status === "ready" || snapshot.status === "warning");
  const running = enabled && checked && !incompatible;
  const signedOut = snapshot.auth.status === "unauthenticated";
  const detail = incompatible
    ? CODEX_UNSUPPORTED_DETAIL
    : !enabled && snapshot.message === undefined
      ? "Turned off in Cupola’s settings."
      : snapshot.message !== undefined
        ? inCupolasName(snapshot.message)
        : !snapshot.installed
          ? `${name} is not installed on this computer.`
          : signedOut
            ? `Sign in to ${name} on this computer.`
            : checked
              ? null
              : `${name} could not be checked on this computer.`;
  return {
    id: snapshot.instanceId,
    driver: snapshot.driver,
    name,
    enabled,
    installed: snapshot.installed,
    /** T3's check passed: the provider can start a session. */
    running,
    /** It can take work now: running and not signed out. */
    ready: running && !signedOut,
    // T3 starts a provider's process per session and runs its own updates.
    starting: false,
    incompatible,
    updatePending: false,
    status: snapshot.status,
    signedIn: snapshot.auth.status,
    version: snapshot.version,
    detail,
    checkedAt: snapshot.checkedAt,
  };
}

/**
 * Every provider T3 has reported: the Rust host's four families first, in its order, then T3's
 * other agents by driver; a driver's default instance (named after the driver) before its others.
 * `checked` is false until T3 has written a snapshot (still starting, or not running).
 */
export function providersReport(snapshots: ReadonlyArray<ServerProvider>, codexBinary: CodexBinary) {
  const families: ReadonlyArray<string> = FAMILY_DRIVERS.map(([, driver]) => driver);
  const rank = (snapshot: ServerProvider): number => {
    const at = families.indexOf(snapshot.driver);
    return at === -1 ? families.length : at;
  };
  const text = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
  const isDefault = (snapshot: ServerProvider): boolean => String(snapshot.instanceId) === String(snapshot.driver);
  const ordered = snapshots.toSorted(
    (left, right) =>
      rank(left) - rank(right) ||
      text(left.driver, right.driver) ||
      Number(isDefault(right)) - Number(isDefault(left)) ||
      text(left.instanceId, right.instanceId),
  );
  return { checked: snapshots.length > 0, providers: ordered.map((snapshot) => providerRow(snapshot, codexBinary)) };
}

export class ProviderRuntimes extends Context.Service<
  ProviderRuntimes,
  {
    /** The Codex binary the host was given (`WONDER_CODEX_BIN`), if any. */
    readonly codexBin: string | undefined;
    /** Each family's state now. */
    readonly states: Effect.Effect<ReadonlyArray<ProviderState>>;
    /** T3's agents that no family names, now. */
    readonly others: Effect.Effect<OtherAgents>;
    /** Every provider T3 has reported, now, for the owner at the computer. */
    readonly report: Effect.Effect<ReturnType<typeof providersReport>>;
  }
>()("@cupola/module-host-status/readiness/ProviderRuntimes") {}

export class ExecutionReadiness extends Context.Service<
  ExecutionReadiness,
  { readonly report: Effect.Effect<ReadinessReport> }
>()("@cupola/module-host-status/readiness/ExecutionReadiness") {}

/** crates/wonder-app-server/src/process.rs: `codex --version` must run and succeed. */
const versionRuns = (binary: string) =>
  Effect.callback<boolean>((resume) => {
    const child = NodeChildProcess.execFile(binary, ["--version"], { timeout: 10_000 }, (error) =>
      resume(Effect.succeed(error === null)),
    );
    return Effect.sync(() => void child.kill());
  });

/** The providers: the Codex binary checked once at start, T3's snapshots read on every call. */
export const layerProviderRuntimes: Layer.Layer<ProviderRuntimes, never, State.HostConfig | T3Providers> = Layer.effect(
  ProviderRuntimes,
  Effect.gen(function* () {
    const config = yield* State.HostConfig;
    const t3 = yield* T3Providers;
    const binary = config.codexBin;
    const codexBinary: CodexBinary =
      binary === undefined ? "none" : (yield* versionRuns(binary)) ? "passes" : "refused";
    return ProviderRuntimes.of({
      codexBin: binary,
      states: Effect.map(t3.snapshots, (snapshots) => providerStates(codexBinary, reportedProviders(snapshots))),
      others: Effect.map(t3.snapshots, otherAgents),
      report: Effect.map(t3.snapshots, (snapshots) => providersReport(snapshots, codexBinary)),
    });
  }),
);

export const layerExecutionReadiness: Layer.Layer<ExecutionReadiness, never, ProviderRuntimes> = Layer.effect(
  ExecutionReadiness,
  Effect.gen(function* () {
    const runtimes = yield* ProviderRuntimes;
    return ExecutionReadiness.of({
      report: Effect.zipWith(runtimes.states, runtimes.others, (states, others) => readinessReport(states, others)),
    });
  }),
);
