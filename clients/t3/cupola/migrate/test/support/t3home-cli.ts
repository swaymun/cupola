/**
 * Makes a T3 Code home for tests outside this package (Cupola for Chrome's browser tests), with
 * upstream T3's orchestrator and its test provider (t3importFixture.ts; recorded sessions, no
 * model calls):
 *
 *   node test/support/t3home-cli.ts build <home> [variant label...]
 *   node test/support/t3home-cli.ts later <home> <variants already built>
 *   node test/support/t3home-cli.ts compact <home>
 *   node test/support/t3home-cli.ts old-import <home> <Cupola's statev2.sqlite>
 *   node test/support/t3home-cli.ts preview <home>
 *
 * `build` replays the named variants (`multi_turn/codex`, …; every variant when none is named) into
 * `<home>/userdata/statev2.sqlite`, beside what the database already has (a home T3's own server
 * wrote). `later` adds one more chat in a new Project, as if the person kept using T3 Code; pass
 * how many variants `build` replayed, so no seed repeats. Each prints `T3HOME {json}`: the Projects
 * and threads it added.
 *
 * `compact` prunes the home's event log as a running T3 Code does after a day (`compactT3Home`).
 * `old-import` makes a Cupola store what the import left before it read T3 Code's projections
 * (`seedOldImport`). Both print `T3HOME {json}` with their counts.
 *
 * `preview` asks the importer what it would bring from a T3 Code home into an empty Cupola store
 * (a throwaway one, deleted afterwards) and prints the offer: counts and reasons only, no thread
 * id, title or text. The home is only read, through the importer's own copy, so it may be a real
 * one. An empty store has no chat of its own, so `linked`, `in-cupola` and a session Cupola
 * already continues never show here.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";

import * as T3Import from "../../src/t3import.ts";

import {
  compactT3Home,
  cupolaLayer,
  extendT3Home,
  LATER_VARIANT,
  seedOldImport,
  type T3Home,
  T3_HOME_VARIANTS,
} from "./t3importFixture.ts";

const [command, home, ...rest] = process.argv.slice(2);
const labelOf = (variant: (typeof T3_HOME_VARIANTS)[number]) =>
  `${variant.label ?? variant.fixture}/${variant.driver}`;

/** The threads a home's database already has, so only the new ones' Projects are filed. */
function existingThreads(home: string): T3Home {
  const databasePath = NodePath.join(home, "userdata", "statev2.sqlite");
  const attachmentsDir = NodePath.join(home, "userdata", "attachments");
  if (!NodeFs.existsSync(databasePath)) return { home, attachmentsDir, databasePath, projects: [], threads: [] };
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  const rows = database.prepare("SELECT thread_id, project_id FROM orchestration_v2_projection_threads").all() as Array<{
    thread_id: string;
    project_id: string;
  }>;
  database.close();
  const threads = rows.map((row) => ({
    threadId: ThreadId.make(row.thread_id),
    projectId: ProjectId.make(row.project_id),
    variant: "already there",
  }));
  return { home, attachmentsDir, databasePath, projects: [], threads };
}

const program = Effect.gen(function* () {
  if (home === undefined) return yield* Effect.die("usage: t3home-cli.ts build|later <home> …");
  if (command === "build") {
    const variants = rest.length === 0 ? T3_HOME_VARIANTS : T3_HOME_VARIANTS.filter((v) => rest.includes(labelOf(v)));
    if (rest.length > 0 && variants.length !== rest.length) {
      return yield* Effect.die(`unknown variant among ${rest.join(", ")}; known: ${T3_HOME_VARIANTS.map(labelOf).join(", ")}`);
    }
    return yield* extendT3Home(existingThreads(home), variants, 0);
  }
  if (command === "later") {
    return yield* extendT3Home(existingThreads(home), [LATER_VARIANT], Number(rest[0] ?? "0"));
  }
  if (command === "compact") {
    // The day between T3 Code's two passes goes by on a test clock.
    const { pruned } = yield* compactT3Home(existingThreads(home)).pipe(Effect.provide(TestClock.layer()));
    return { projects: [], threads: [], deletedEvents: pruned.deletedEventCount };
  }
  if (command === "old-import") {
    const cupolaDatabase = rest[0];
    if (cupolaDatabase === undefined) return yield* Effect.die("usage: t3home-cli.ts old-import <home> <database>");
    NodeFs.mkdirSync(NodePath.dirname(cupolaDatabase), { recursive: true });
    const seeded = yield* seedOldImport(existingThreads(home)).pipe(
      Effect.provide(cupolaLayer(cupolaDatabase)),
      Effect.scoped,
    );
    return { projects: [], threads: [], seeded };
  }
  if (command === "preview") {
    const scratch = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-t3home-preview-"))),
      (dir) => Effect.sync(() => NodeFs.rmSync(dir, { recursive: true, force: true })),
    );
    const started = yield* Clock.currentTimeMillis;
    const offer = yield* Effect.gen(function* () {
      const importer = yield* T3Import.T3Import;
      return yield* importer.preview({ t3Home: home, scratchDir: scratch });
    }).pipe(Effect.provide(cupolaLayer(NodePath.join(scratch, "cupola.sqlite"))));
    return { ...offer, milliseconds: (yield* Clock.currentTimeMillis) - started };
  }
  return yield* Effect.die(`unknown command ${command}`);
});

Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer))).then(
  (built) => {
    process.stdout.write(`T3HOME ${JSON.stringify(built)}\n`);
    process.exit(0);
  },
  (cause: unknown) => {
    process.stderr.write(`${String(cause)}\n`);
    process.exit(1);
  },
);
