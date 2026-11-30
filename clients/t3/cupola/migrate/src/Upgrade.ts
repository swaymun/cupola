/**
 * The whole upgrade: the runner (runner.ts) with the chat half (Migration.ts) as its
 * `UpgradeHistory`, so one start moves the tables and then the chats.
 *
 * - `layerHistory` is the chat half behind the runner's service. The runner records the half as
 *   finished when `run` returns, and never calls it again, so `run` returns only once every chat
 *   has moved. A chat whose provider cannot be read is tried again in the same call until the
 *   migration moves it from the old database alone (`providerAttempts`). If chats still wait after
 *   that (their write failed), `run` fails, the half stays unrecorded, and the next start
 *   continues from the cursor.
 * - `layer` is what the server builds: after T3's stores, before any module.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { type DiskSpaceOptions, providerHomes } from "./DiskSpace.ts";
import { HistoryMigration, type HistoryMigrationSummary, layer as layerMigration } from "./Migration.ts";
import * as ProviderHistory from "./ProviderHistory.ts";
import { layer as layerRunner, UpgradeHistory, UpgradeHistoryError, type UpgradeOptions } from "./runner.ts";

/** Where the Rust host kept chat files, inside its data directory. */
export const OLD_MEDIA_DIR = "project-media";
const DEFAULT_PROVIDER_ATTEMPTS = 3;

export interface HistoryOptions {
  /** T3's attachment folder (`ServerConfig.attachmentsDir`). Without it, attachments are named but have no bytes. */
  readonly attachmentsDir?: string;
  /** Failed provider reads before a chat moves from the old database alone. Default 3. */
  readonly providerAttempts?: number;
  /**
   * The runtimes the history is read with: the free-space check looks for their history files in
   * the homes their environments name (src/DiskSpace.ts).
   */
  readonly launches?: ProviderHistory.RuntimeLaunches;
  /** Overrides for the free-space check: the free bytes (a test fakes them) and the provider homes. */
  readonly diskSpace?: DiskSpaceOptions;
}

/** What the runner keeps in `cupola_upgrade` for the history half: totals over every start it took. */
export interface HistoryReport {
  readonly projects: number;
  /** Chats the owner sees in a list; helper chats moved with their parents. */
  readonly chats: number;
  /** Turn items, helper chats' included. */
  readonly items: number;
  /** Calls of the migration the finishing start needed; more than one when a provider could not be read. */
  readonly passes: number;
}

export const layerHistory = (
  options: HistoryOptions = {},
): Layer.Layer<UpgradeHistory, never, HistoryMigration> =>
  Layer.effect(
    UpgradeHistory,
    Effect.gen(function* () {
      const migration = yield* HistoryMigration;
      const attempts = Math.max(1, options.providerAttempts ?? DEFAULT_PROVIDER_ATTEMPTS);
      return UpgradeHistory.of({
        run: Effect.fn("UpgradeHistory.run")(function* (input) {
          // "Moving your chats… n of m"; nothing is said before m is known.
          const watcher = yield* migration.changes.pipe(
            Stream.filter((progress) => progress.phase === "chats"),
            Stream.runForEach((progress) => input.progress(progress.chatsMoved, progress.chatsTotal)),
            Effect.forkChild,
          );
          const summaries: Array<HistoryMigrationSummary> = [];
          const moved = Effect.gen(function* () {
            for (let pass = 0; pass < attempts; pass += 1) {
              const summary = yield* migration.run({
                oldDatabasePath: input.oldStorePath,
                oldMediaDir: NodePath.join(input.oldDataDir, OLD_MEDIA_DIR),
                providerAttempts: attempts,
                diskSpace: {
                  ...options.diskSpace,
                  homes: options.diskSpace?.homes ?? providerHomes(options.launches ?? {}, input.oldDataDir),
                },
                ...(options.attachmentsDir === undefined ? {} : { attachmentsDir: options.attachmentsDir }),
              });
              summaries.push(summary);
              if (summary.complete) return summary;
            }
            const waiting = summaries.at(-1)?.waiting ?? [];
            const first = waiting[0];
            return yield* new UpgradeHistoryError({
              reason: `${waiting.length} ${waiting.length === 1 ? "chat" : "chats"} could not be moved${first === undefined ? "" : ` (${first.conversationId}: ${first.reason})`}. They are tried again on the next start.`,
            });
          }).pipe(
            // Not enough disk: nothing moved, the half stays unrecorded and the next start checks again.
            Effect.catchTags({
              HistoryMigrationError: (cause) => Effect.fail(new UpgradeHistoryError({ reason: cause.message, cause })),
              NotEnoughSpaceError: (cause) => Effect.fail(new UpgradeHistoryError({ reason: cause.message, cause })),
            }),
            Effect.ensuring(Fiber.interrupt(watcher)),
          );
          yield* moved;
          const end = yield* migration.progress;
          yield* input.progress(end.chatsMoved, end.chatsTotal);
          return {
            projects: end.projectsMoved,
            chats: end.chatsMoved,
            items: end.itemsMoved,
            passes: summaries.length,
          } satisfies HistoryReport;
        }),
      });
    }),
  );

export interface WholeUpgradeOptions extends UpgradeOptions, HistoryOptions {
  /** How to start each provider's runtime; a family without one moves from the old database alone. */
  readonly launches: ProviderHistory.RuntimeLaunches;
}

/** `UpgradeHistory` over T3's stores: `SqlClient`, `EventSinkV2` and `ProviderSessionRuntimeRepository`. */
export const layerHistoryT3 = (options: HistoryOptions & Pick<WholeUpgradeOptions, "launches">) =>
  layerHistory(options).pipe(
    Layer.provide(layerMigration),
    Layer.provide(ProviderHistory.layer(options.launches)),
  );

/**
 * The runner with both halves, as a Layer for the server. Needs T3's `SqlClient`, `EventSinkV2`
 * and `ProviderSessionRuntimeRepository`. A failure stops the start with the error's own words.
 */
export const layer = (options: WholeUpgradeOptions) =>
  layerRunner(options).pipe(Layer.provide(layerHistoryT3(options)));
