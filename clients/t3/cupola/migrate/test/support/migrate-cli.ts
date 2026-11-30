/**
 * Runs the migration in its own process, for the tests that kill it and for trying it by hand:
 *
 *   node test/support/migrate-cli.ts '<json>'
 *
 * json: { oldDatabasePath, t3DatabasePath, oldMediaDir?, attachmentsDir?, launches,
 *         killAfterItems? }. Prints one `PROGRESS {json}` line per change and `SUMMARY {json}` at
 * the end. With `killAfterItems` it kills itself (SIGKILL, no cleanup) once that many items moved.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { HistoryMigration, type HistoryMigrationInput } from "../../src/Migration.ts";
import type { RuntimeLaunches } from "../../src/ProviderHistory.ts";
import { layerT3 } from "./harness.ts";

interface Arguments extends HistoryMigrationInput {
  readonly t3DatabasePath: string;
  readonly launches: RuntimeLaunches;
  readonly killAfterItems?: number;
}

const input = JSON.parse(process.argv[2] ?? "{}") as Arguments;
const print = (label: string, value: unknown) => {
  process.stdout.write(`${label} ${JSON.stringify(value)}\n`);
};

const program = Effect.gen(function* () {
  const migration = yield* HistoryMigration;
  yield* migration.changes.pipe(
    Stream.runForEach((progress) =>
      Effect.sync(() => {
        print("PROGRESS", progress);
        if (input.killAfterItems !== undefined && progress.itemsMoved >= input.killAfterItems) {
          process.kill(process.pid, "SIGKILL");
        }
      }),
    ),
    Effect.forkScoped,
  );
  yield* Effect.yieldNow;
  const summary = yield* migration.run(input);
  print("SUMMARY", summary);
});

Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(layerT3(input.t3DatabasePath, input.launches))),
).then(
  () => process.exit(0),
  (cause: unknown) => {
    process.stderr.write(`${String(cause)}\n`);
    process.exit(1);
  },
);
