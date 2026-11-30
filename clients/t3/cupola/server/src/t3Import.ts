/**
 * Import chats from T3 Code, served to paired devices: Cupola for Chrome's first run, its empty
 * chat list and Settings → Threads, and the phone, all through the sealed channel's `http.request`
 * (rpc-core's `sealedHttpPath` admits these paths for every paired device kind).
 *
 *     GET  /api/v1/t3-code/import   what an import would bring now, or how far the running one is
 *     POST /api/v1/t3-code/import   starts one in the background (202); a second POST joins it
 *
 * Answers (clients/chrome/extension/CONTROL.md, "Upgrade and import"):
 *
 *     { state: "unavailable", reason }                      no T3 Code database on this computer
 *     { state: "ready", newChats, updatedChats, runningChats }
 *                                                           something to bring: newChats not in Cupola yet
 *                                                           ("Import N chats from T3 Code"), updatedChats
 *                                                           brought before that T3 Code has added turns to
 *                                                           ("N chats have new messages")
 *     { state: "running", done, total }                     chats finished of the chats it set out to bring
 *     { state: "done", imported, updated, skipped, runningChats }
 *                                                           nothing to bring; the last run's counts when one ran
 *     { state: "failed", reason, imported, updated, skipped }
 *                                                           the last run stopped, or some chats did not come
 *
 * The import itself is `@cupola/migrate`'s T3Import (src/t3import.ts) on T3's own stores: its
 * `EventSinkV2` is the very Layer T3's runtime builds (`RuntimeLayer.layerEventSink`, memoized by
 * reference, as `@cupola/store/t3` shares T3's connection), so an imported chat reaches T3's live
 * streams and shows in the chat list without a reload.
 *
 * On start, chats an earlier import brought are corrected once to what T3 Code records
 * (`T3Import.repair`): T3 Code prunes its event log, and an import that read the log alone left
 * finished runs "running". Nothing new is imported by that; importing stays a person's choice.
 * The correction is written before T3's server starts, never beside its start: T3's startup recovery
 * cancels every run it finds "running" and, since T3 Code v0.1.10, leaves a "Server restarted" notice
 * under each, from a read it made earlier; a correction written meanwhile was overwritten with
 * "cancelled". Corrected first, those runs are finished when the recovery reads them. A correction
 * that needs longer than `CORRECTION_BUDGET` stops and goes on once T3 is serving, which is after
 * that recovery (serving.ts): those chats get their runs right and keep the notice.
 */
// @effect-diagnostics nodeBuiltinImport:off -- the old store's path is plain Node.
import * as NodePath from "node:path";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerConfig from "t3/src/config.ts";
import * as RuntimeLayer from "t3/src/orchestration-v2/runtimeLayer.ts";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import * as ProviderSessionRuntime from "t3/src/persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "t3/src/persistence/Sqlite.ts";

import * as T3Import from "../../migrate/src/t3import.ts";
import * as Http from "../../modules/rpc-core/src/http.ts";
import * as Router from "../../modules/rpc-core/src/router.ts";
import { HostConfig } from "../../modules/rpc-core/src/state.ts";
import { waitUntilServing } from "./serving.ts";

/** Where T3's server listens (server.ts refuses any other host). */
const HOST = "127.0.0.1";

export const T3_IMPORT_PATH = "/api/v1/t3-code/import";
/** The Rust host's store; its `t3_code_threads` map names T3 Code threads a moved chat already is. */
export const OLD_STORE_FILE = "wonder.sqlite3";

const NO_T3_CODE = "T3 Code has no chats on this computer.";
const STOPPED = "The import stopped before it finished. Try again; chats already imported are skipped.";

/** How long a start waits for the correction of earlier imports before T3's server starts. */
export const CORRECTION_BUDGET = Duration.seconds(20);

/** Skip reasons that mean "Cupola already has this chat". */
const ALREADY_HERE: ReadonlySet<T3Import.T3ImportSkipReason> = new Set(["linked", "in-cupola", "same-session"]);

type LastRun =
  | { readonly _tag: "None" }
  | { readonly _tag: "Running"; done: number; total: number }
  | { readonly _tag: "Finished"; readonly summary: T3Import.T3ImportSummary }
  | { readonly _tag: "Stopped"; readonly reason: string };

/** What one finished run means to a person: how many came, were already here, could not come. */
export function tally(summary: T3Import.T3ImportSummary) {
  const chats = (reason: (value: T3Import.T3ImportSkipReason) => boolean) =>
    // A helper thread's skip repeats its parent's; only chats are counted.
    summary.skipped.filter((entry) => reason(entry.reason) && !entry.helper).length;
  return {
    imported: summary.chatsImported,
    updated: summary.chatsUpdated,
    skipped: chats((reason) => ALREADY_HERE.has(reason)),
    failed: chats((reason) => reason === "failed"),
  };
}

/**
 * The routes over a `T3Import`. `input` names this computer's paths; a caller never does.
 */
export const layerRoutes = (
  input: T3Import.T3ImportInput,
  /** Ends once T3's startup recovery is over; a correction that outran its budget goes on then. */
  afterT3Started: Effect.Effect<void> = Effect.void,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* Router.HostRouter;
      const importer = yield* T3Import.T3Import;
      const scope = yield* Effect.scope;
      let last: LastRun = { _tag: "None" };

      const start = Effect.gen(function* () {
        if (last._tag === "Running") return;
        const running: LastRun = { _tag: "Running", done: 0, total: 0 };
        last = running;
        yield* importer
          .run(input, (progress) =>
            Effect.sync(() => {
              running.done = progress.done;
              running.total = progress.total;
            }),
          )
          .pipe(
            // A defect too (a thrown exception): unobserved in this background fiber, it left the
            // answer at "running" for good, with nothing in the log.
            Effect.catchDefect((defect) =>
              Effect.logError("The import from T3 Code stopped on an unexpected error", defect).pipe(
                Effect.andThen(Effect.fail({ message: "The import hit an unexpected error." })),
              ),
            ),
            Effect.match({
              onSuccess: (summary): LastRun => ({ _tag: "Finished", summary }),
              onFailure: (error): LastRun => ({ _tag: "Stopped", reason: `${error.message} ${STOPPED}` }),
            }),
            Effect.tap((ended) => Effect.sync(() => void (last = ended))),
            Effect.onInterrupt(() => Effect.sync(() => void (last = { _tag: "Stopped", reason: STOPPED }))),
            // The run belongs to the server, not to the request that started it.
            Effect.forkIn(scope),
          );
      });

      const answer = Effect.gen(function* () {
        if (last._tag === "Running") {
          return Http.json(200, { state: "running", done: last.done, total: last.total });
        }
        if (last._tag === "Stopped") {
          return Http.json(200, { state: "failed", reason: last.reason });
        }
        const preview = yield* Effect.result(importer.preview(input));
        if (preview._tag === "Failure") {
          yield* Effect.logWarning("Could not count the T3 Code chats to import", preview.failure);
          return Http.json(200, { state: "failed", reason: preview.failure.message });
        }
        const { source, newChats, updatedChats, runningChats } = preview.success;
        if (source === "missing") return Http.json(200, { state: "unavailable", reason: NO_T3_CODE });
        const counts =
          last._tag === "Finished" ? tally(last.summary) : { imported: 0, updated: 0, skipped: 0, failed: 0 };
        if (counts.failed > 0) {
          return Http.json(200, {
            state: "failed",
            reason: `${counts.failed} ${counts.failed === 1 ? "chat" : "chats"} could not be imported. ${STOPPED}`,
            imported: counts.imported,
            updated: counts.updated,
            skipped: counts.skipped,
          });
        }
        if (newChats > 0 || updatedChats > 0) {
          return Http.json(200, { state: "ready", newChats, updatedChats, runningChats });
        }
        return Http.json(200, {
          state: "done",
          imported: counts.imported,
          updated: counts.updated,
          skipped: counts.skipped,
          runningChats,
        });
      });

      // Any paired device may ask and start: the import only reads this computer's T3 Code data
      // and adds chats, and it is safe to run again (rpc-core's middleware has signed the caller in).
      yield* router.add({ method: "GET", path: T3_IMPORT_PATH, handler: () => answer });
      const begin: Router.Handler = Effect.fn("t3Import.begin")(function* () {
        // A failed run is forgotten once a person asks again.
        if (last._tag === "Stopped") last = { _tag: "None" };
        yield* start;
        const response = yield* answer;
        return { ...response, status: 202 };
      });
      yield* router.add({ method: "POST", path: T3_IMPORT_PATH, handler: begin });

      const correct = importer.repair(input).pipe(
        Effect.tap((repaired) =>
          repaired.threadsRepaired > 0
            ? Effect.logInfo("Corrected chats imported from T3 Code to what T3 Code records", repaired)
            : Effect.void,
        ),
        Effect.catch((error) =>
          Effect.logWarning("Could not correct chats imported from T3 Code", { reason: error.message }),
        ),
      );
      // With nothing left to check this is one query. An import asked for meanwhile runs after it.
      const early = yield* correct.pipe(Effect.timeoutOption(CORRECTION_BUDGET));
      if (Option.isNone(early)) {
        yield* Effect.logInfo("Correcting chats imported from T3 Code goes on once the server has started");
        yield* afterT3Started.pipe(Effect.andThen(correct), Effect.forkIn(scope));
      }
    }),
  );

/**
 * The importer on T3's own stores and connection, with this computer's paths: T3 Code's home
 * (`~/.t3`), the Rust host's store in Cupola's data directory, and T3's attachment folder.
 */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const host = yield* HostConfig;
    const importer = T3Import.layer.pipe(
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
    return layerRoutes(
      {
        oldDatabasePath: NodePath.join(host.dataDir, OLD_STORE_FILE),
        attachmentsDir: config.attachmentsDir,
      },
      // A T3 that never serves corrects nothing; the next start looks again.
      waitUntilServing(`http://${HOST}:${config.port}`).pipe(
        Effect.catch(() =>
          Effect.logWarning("T3's server did not start; chats imported from T3 Code were not checked").pipe(
            Effect.andThen(Effect.never),
          ),
        ),
      ),
    ).pipe(Layer.provide(importer));
  }),
);
