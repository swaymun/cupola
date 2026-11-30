// @effect-diagnostics nodeBuiltinImport:off -- file checks are plain Node.
/**
 * What the computer-session code reads from the Rust host's `AppState`
 * (crates/wonderd/src/lib.rs): the host's identity, whether computer viewing is on and which
 * helper serves it, the store, the supervisor, and the broadcasts. Every function of this module
 * takes it first, as the Rust functions take `state: &AppState`.
 *
 * Parts of the Rust state that belong to groups not ported yet are seams with the Rust host's
 * answer for a host that has none of them: `conversationAllowed` (Projects are T3's), `logger`
 * (the daemon log, group `diagnostics`), `hostName` (group `host-status` owns the route).
 */
import * as NodeFS from "node:fs";

import { State } from "@cupola/module-rpc-core";
import type { Serde } from "@cupola/module-rpc-core";
import { ComputerSessions, Devices, HostName, Push, Sync } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";

import { ComputerSessionSupervisor } from "./supervisor.ts";

/** `std::env::consts::OS` for the platforms the host runs on. */
export type Platform = "linux" | "macos" | "windows";

/** The fields of `AppState` that `main.rs` fills from the environment for computer viewing. */
export interface ComputerConfigShape {
  /**
   * `WONDER_COMPUTER_USE_ENABLED=1` (crates/wonderd/src/main.rs computer_use_enabled): the host flag
   * that turns the computer view on. It gates no agent tool.
   */
  computerUseEnabled: boolean;
  /** `WONDER_COMPUTER_USE_BIN` (computer_use_bin): the computer view's capture helper. */
  computerUseBin: string | undefined;
  /** The host's own environment, which a helper sees only through `helperEnvironment`. */
  env: Readonly<Record<string, string | undefined>>;
  platform: Platform;
}

export class ComputerConfig extends Context.Service<ComputerConfig, ComputerConfigShape>()(
  "@cupola/module-computer-sessions/state/ComputerConfig",
) {}

/** crates/wonderd/src/main.rs: the computer-viewing settings of a host started with `env`. */
export function computerConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  platform: Platform = State.rustOsName() as Platform,
): ComputerConfigShape {
  return {
    computerUseEnabled: env["WONDER_COMPUTER_USE_ENABLED"] === "1",
    computerUseBin: env["WONDER_COMPUTER_USE_BIN"],
    env,
    platform,
  };
}

export const layerConfigFromEnv = Layer.sync(ComputerConfig, () =>
  ComputerConfig.of(computerConfigFromEnv(process.env)),
);

/** crates/wonderd/src/logging.rs JsonlLogger::record, as far as this module's records go. */
export interface LogRecord {
  readonly severity: string;
  readonly event: string;
  readonly fields: Serde.Writable;
}

/** The daemon log. Until `diagnostics` is ported the records are kept here, newest last. */
export class Logger {
  static readonly KEPT = 256;
  readonly records: LogRecord[] = [];

  record(severity: string, event: string, fields: Serde.Writable): void {
    this.records.push({ severity, event, fields });
    if (this.records.length > Logger.KEPT) this.records.shift();
  }
}

/** crates/wonderd/src/lib.rs EventContext, the fields this module sets. */
export interface EventContext {
  readonly requestId?: string;
  readonly conversationId?: string;
}

export interface AppState {
  config: ComputerConfigShape;
  hostInstallationId: string;
  hostEpoch: string;
  readonly store: ComputerSessions.ComputerSessionStore["Service"];
  readonly devices: Devices.DeviceStore["Service"];
  readonly sync: Sync.SyncStore["Service"];
  readonly push: Push.PushStore["Service"];
  /** `state.computer_supervisor` */
  readonly supervisor: ComputerSessionSupervisor;
  /** `state.revocations`: a revoked device's id. */
  readonly revocations: PubSub.PubSub<string>;
  /** `state.events`: every event this module committed, for the `events` group to send on. */
  readonly events: PubSub.PubSub<Sync.HostEventEnvelope>;
  readonly logger: Logger;
  /** crates/wonder-store computer_conversation_allowed: the host view, or a chat of an included Project. */
  conversationAllowed: (conversationId: string) => Effect.Effect<boolean>;
  /** crates/wonderd/src/host_name.rs current */
  hostName: Effect.Effect<string>;
}

export class ComputerState extends Context.Service<ComputerState, AppState>()(
  "@cupola/module-computer-sessions/state/ComputerState",
) {}

/** `Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)` */
export const nowText: Effect.Effect<string> = Effect.map(DateTime.now, DateTime.formatIso);

/** The same for a time in milliseconds since the Unix epoch. */
export const textAt = (millis: number): string => DateTime.formatIso(DateTime.makeUnsafe(millis));

/** `Utc::now()` in milliseconds. */
export const nowMillis: Effect.Effect<number> = Clock.currentTimeMillis;

/** crates/wonder-store/src/computer_sessions.rs computer_conversation_allowed, without Projects (T3's). */
export const hostViewOnly = (conversationId: string): Effect.Effect<boolean> =>
  Effect.succeed(conversationId === ComputerSessions.HOST_VIEW_CONVERSATION_ID);

/**
 * crates/wonder-store/src/computer_sessions.rs computer_conversation_allowed on this host: the host
 * view, or a chat that exists here. Chats are T3's threads (its `orchestration_v2_projection_threads`,
 * in the database Cupola's store shares), so a phone opening the computer view from an open chat
 * sends that thread's id. Before FIX-HOST-LIVE only the host view was allowed, and every chat's view
 * was refused with 404 "conversation is unavailable" (the phone's "could not open computer view").
 * A deleted chat stays refused; a database that cannot answer refuses, and says why in the log.
 */
export const hostViewOrChat =
  (sql: SqlClient.SqlClient) =>
  (conversationId: string): Effect.Effect<boolean> =>
    conversationId === ComputerSessions.HOST_VIEW_CONVERSATION_ID
      ? Effect.succeed(true)
      : sql<{ readonly found: number }>`
          SELECT 1 AS found FROM orchestration_v2_projection_threads
          WHERE thread_id = ${conversationId} AND deleted_at IS NULL
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("computer_view_chat_unreadable").pipe(Effect.annotateLogs({ reason: error.message })),
              false,
            ),
          ),
        );

export interface AppStateIdentity {
  readonly hostInstallationId: string;
  readonly hostEpoch: string;
  readonly revocations: PubSub.PubSub<string>;
  readonly systemHostName: string;
}

/** The state over the store, for a host with this identity. */
export const makeAppStateWith = Effect.fn("computerSessions.makeAppState")(function* (
  identity: AppStateIdentity,
  config: ComputerConfigShape,
) {
  const names = yield* HostName.HostNameStore;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const state: AppState = {
    config: { ...config },
    hostInstallationId: identity.hostInstallationId,
    hostEpoch: identity.hostEpoch,
    store: yield* ComputerSessions.ComputerSessionStore,
    devices: yield* Devices.DeviceStore,
    sync: yield* Sync.SyncStore,
    push: yield* Push.PushStore,
    supervisor: new ComputerSessionSupervisor(),
    revocations: identity.revocations,
    events: yield* PubSub.unbounded<Sync.HostEventEnvelope>(),
    logger: new Logger(),
    conversationAllowed: Option.match(sql, { onNone: () => hostViewOnly, onSome: hostViewOrChat }),
    hostName: names.hostName.pipe(
      Effect.match({
        onSuccess: (chosen) => Option.getOrElse(chosen, () => identity.systemHostName),
        onFailure: () => identity.systemHostName,
      }),
    ),
  };
  return state;
});

/**
 * The live state: the host's own identity and revocation broadcast. The supervisor's helper stops
 * with the host (crates/wonderd/src/main.rs calls `computer_supervisor.shutdown` on its way out).
 */
export const layerState = Layer.effect(
  ComputerState,
  Effect.gen(function* () {
    const host = yield* State.HostState;
    const hostConfig = yield* State.HostConfig;
    const config = yield* ComputerConfig;
    const state = yield* makeAppStateWith(
      {
        hostInstallationId: host.hostInstallationId,
        hostEpoch: host.hostEpoch,
        revocations: host.revocations,
        systemHostName: hostConfig.systemHostName,
      },
      config,
    );
    // crates/wonderd/src/main.rs: a view left "active" by a host that did not stop cleanly has no
    // helper any more, so it is ended before the first request.
    yield* state.supervisor.retireDurableSessions(state);
    yield* Effect.addFinalizer(() => state.supervisor.shutdown(state));
    return ComputerState.of(state);
  }),
);

/** crates/wonderd/src/computer_sessions.rs is_executable (Unix: any execute bit; Windows: a file). */
export function isExecutableFile(path: string, platform: Platform): boolean {
  try {
    const metadata = NodeFS.statSync(path);
    if (!metadata.isFile()) return false;
    return platform === "windows" ? true : (metadata.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** crates/wonderd/src/computer_sessions.rs provider_available */
export function providerAvailable(state: AppState): boolean {
  return (
    state.config.computerUseEnabled &&
    state.config.computerUseBin !== undefined &&
    isExecutableFile(state.config.computerUseBin, state.config.platform)
  );
}
