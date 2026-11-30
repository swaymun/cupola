/**
 * The automatic upgrade from the Rust host, on every start of Cupola's host
 * (plans/desktop-client/CUTOVER.md, section 1; cupola/migrate/runner.md).
 *
 * Two steps, so a paired phone works at once:
 *
 * 1. **Before any listener** (`layerTables`): the identity files and the non-chat tables (devices,
 *    sessions, push, settings). The host state and every module are built after it, so the old
 *    device's session is there before a request can arrive. A failure stops the start, in the
 *    runner's own words.
 * 2. **In the background** (`layerChats`): the chats and Projects, into T3's event store through T3's
 *    own `EventSinkV2` (the same instance T3's server uses: `RuntimeLayer.layerEventSink` is built
 *    here, before `runServer`, and T3's Layers find it by reference in the memo map). Progress goes
 *    out as the `host_upgrade` host event (cupola/modules/events/src/upgrade.ts). A failure is
 *    logged and published as `failed`; the host keeps serving and the next start continues.
 *
 * Both steps are the runner's (`runUpgrade`), which records each finished half: a second start reads
 * one table and does nothing else, and a start after a crash continues where the last one stopped.
 *
 * The old data directory is `CUPOLA_UPGRADE_FROM`, by default `WONDER_DATA_DIR` (an install keeps
 * the Rust host's folder). Provider runtimes for the history (`ProviderHistory.RuntimeLaunches`) are
 * found as T3 finds its providers (cupola/migrate/src/RuntimeDiscovery.ts: Codex from
 * the login shell's PATH, Claude through the Claude agent SDK), when the chats start to move;
 * `CUPOLA_UPGRADE_LAUNCHES` (JSON) replaces that. A family with no runtime moves from the old
 * database alone.
 */
// @effect-diagnostics nodeBuiltinImport:off -- one existence check of the old store.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerConfig from "t3/src/config.ts";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "t3/src/orchestration-v2/runtimeLayer.ts";
import * as ProviderSessionRuntime from "t3/src/persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "t3/src/persistence/Sqlite.ts";

import type { RuntimeLaunches } from "../../migrate/src/ProviderHistory.ts";
import { runUpgrade, type UpgradeOptions, type UpgradeReport } from "../../migrate/src/runner.ts";
import { discoverLaunches } from "../../migrate/src/RuntimeDiscovery.ts";
import { layerHistoryT3 } from "../../migrate/src/Upgrade.ts";
import * as CupolaEvents from "../../modules/events/src/index.ts";
import { mergeProjects } from "./projects.ts";

export class CupolaUpgradeStartError extends Schema.TaggedError<CupolaUpgradeStartError>()(
  "CupolaUpgradeStartError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Cupola could not move the previous host's data: ${this.reason}`;
  }
}

export interface UpgradeSettings {
  readonly oldDataDir: string;
  readonly dataDir: string;
  /** `CUPOLA_UPGRADE_LAUNCHES`; without it the runtimes are found when the chats start to move. */
  readonly launches: RuntimeLaunches | undefined;
  /** The host's environment, which discovery starts from. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Where to upgrade from and how to read provider history, from the host's environment. */
export function upgradeSettings(
  env: Record<string, string | undefined>,
  dataDir: string,
): UpgradeSettings | CupolaUpgradeStartError {
  const from = env.CUPOLA_UPGRADE_FROM?.trim();
  const oldDataDir = NodePath.resolve(from === undefined || from === "" ? dataDir : from);
  const given = env.CUPOLA_UPGRADE_LAUNCHES?.trim();
  if (given !== undefined && given !== "") {
    try {
      const launches = JSON.parse(given) as unknown;
      if (launches === null || typeof launches !== "object" || Array.isArray(launches)) {
        return new CupolaUpgradeStartError({ reason: "CUPOLA_UPGRADE_LAUNCHES must be a JSON object" });
      }
      return { oldDataDir, dataDir, launches: launches as RuntimeLaunches, env };
    } catch (cause) {
      return new CupolaUpgradeStartError({ reason: "CUPOLA_UPGRADE_LAUNCHES is not JSON", cause });
    }
  }
  return { oldDataDir, dataDir, launches: undefined, env };
}

/** The runtimes the chats are read with: the override, or what discovery finds (logged either way). */
export const resolveLaunches = (settings: UpgradeSettings) =>
  settings.launches !== undefined
    ? Effect.succeed(settings.launches).pipe(
        Effect.tap((launches) =>
          Effect.log("Reading provider history with CUPOLA_UPGRADE_LAUNCHES").pipe(
            Effect.annotateLogs({ families: Object.keys(launches).join(",") }),
          ),
        ),
      )
    : discoverLaunches({ env: settings.env, oldDataDir: settings.oldDataDir }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.tap(({ found }) =>
          Effect.log("Reading provider history from the runtimes found on this computer").pipe(
            Effect.annotateLogs({
              codex: found.codex ?? "not found",
              claude: found.claude ?? "no Claude chats",
            }),
          ),
        ),
        Effect.map(({ launches }) => launches),
      );

/** What the first step found: whether the chats still have to move. */
export class UpgradeStart extends Context.Service<UpgradeStart, { readonly report: UpgradeReport }>()(
  "@cupola/server/upgrade/UpgradeStart",
) {}

/** The first failure's own words (the runner's errors are written for the owner). */
const failureMessage = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

const options = (settings: UpgradeSettings): UpgradeOptions => ({
  oldDataDir: settings.oldDataDir,
  dataDir: settings.dataDir,
});

/**
 * Step 1: the identity files and the tables, on T3's connection. Build it after Cupola's store and
 * before the host state and modules.
 */
export const layerTables = (settings: UpgradeSettings) =>
  Layer.effect(
    UpgradeStart,
    Effect.gen(function* () {
      const report = yield* runUpgrade({ ...options(settings), deferHistory: true }).pipe(Effect.mapError((cause) => new CupolaUpgradeStartError({ reason: cause.message, cause })));
      return UpgradeStart.of({ report });
    }),
  ).pipe(Layer.provide(SqlitePersistence.layerConfig));

/**
 * Step 2: the chats, in a fiber of the host's own lifetime. Needs the host state and the sync store
 * (for the progress events) and T3's `ServerConfig` (the attachment folder).
 */
export const layerChats = (settings: UpgradeSettings) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const start = yield* UpgradeStart;
      if (start.report.state !== "history-pending") return;
      const bus = yield* CupolaEvents.eventBus;
      const publisher = CupolaEvents.makeUpgradePublisher(bus);
      const config = yield* ServerConfig.ServerConfig;
      const t3 = yield* Effect.context<
        | Layer.Success<typeof RuntimeLayer.layerEventSink>
        | Layer.Success<typeof ProjectionStore.layer>
        | Layer.Success<typeof ProjectStore.layer>
        | Layer.Success<typeof ProviderSessionRuntime.layer>
        | Layer.Success<typeof SqlitePersistence.layerConfig>
      >();
      let moved = { done: 0, total: 0 };
      const chats = resolveLaunches(settings).pipe(
        Effect.flatMap((launches) =>
          runUpgrade({
            ...options(settings),
            progress: (half, done, total) => {
              if (half !== "history") return Effect.void;
              moved = { done, total };
              return publisher.moving(done, total);
            },
          }).pipe(Effect.provide(layerHistoryT3({ launches, attachmentsDir: config.attachmentsDir }))),
        ),
        // The old host allowed several Projects on one folder; T3 has one (projects.ts).
        Effect.andThen(mergeProjects),
        Effect.provideContext(t3),
        Effect.andThen(Effect.suspend(() => publisher.finished(moved.done, moved.total))),
        Effect.andThen(Effect.log("Cupola moved the previous host's chats")),
        // Stopped with the host is not a failure: the next start continues.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logError("Moving the previous host's chats stopped; the next start continues", cause).pipe(
              Effect.andThen(publisher.failed(failureMessage(cause))),
            ),
        ),
      );
      yield* Effect.forkScoped(chats);
    }),
  ).pipe(
    // T3's own Layer objects: built here first, the very instances T3's server then uses.
    Layer.provide(
      Layer.mergeAll(
        RuntimeLayer.layerEventSink,
        ProjectionStore.layer,
        ProjectStore.layer,
        ProviderSessionRuntime.layer,
      ).pipe(
        Layer.provideMerge(SqlitePersistence.layerConfig),
      ),
    ),
  );
