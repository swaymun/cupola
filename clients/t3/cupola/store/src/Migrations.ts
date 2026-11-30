/**
 * Cupola's own migrations for the tables it keeps in T3's database.
 *
 * T3's migration list (`upstream/apps/server/src/persistence/Migrations.ts`) is a fixed array with
 * no registration point, and T3 warns about any id in its `effect_sql_migrations` table that its
 * build does not know. So Cupola runs the same Effect `Migrator` on the same connection with its own
 * bookkeeping table, `cupola_migrations`: T3's history stays exactly what T3 wrote, and a newer T3
 * can add migrations without colliding with ours. Every table, index and trigger created here is
 * named `cupola_*`.
 *
 * One migration per table family, so families can change independently. Never edit a migration
 * that has shipped; add a new one with the next id.
 */
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";

import Migration0001 from "./Migrations/001_Sync.ts";
import Migration0002 from "./Migrations/002_Devices.ts";
import Migration0003 from "./Migrations/003_Push.ts";
import Migration0004 from "./Migrations/004_ComputerSessions.ts";
import Migration0005 from "./Migrations/005_Voice.ts";
import Migration0006 from "./Migrations/006_HostName.ts";
import Migration0007 from "./Migrations/007_Settings.ts";
import Migration0008 from "./Migrations/008_ChatDetailOverrides.ts";

export const MIGRATIONS_TABLE = "cupola_migrations";

const migrationEntries = [
  [1, "Sync", Migration0001],
  [2, "Devices", Migration0002],
  [3, "Push", Migration0003],
  [4, "ComputerSessions", Migration0004],
  [5, "Voice", Migration0005],
  [6, "HostName", Migration0006],
  [7, "Settings", Migration0007],
  [8, "ChatDetailOverrides", Migration0008],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

const loader = Migrator.fromRecord(
  Object.fromEntries(migrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration])),
);

const run = Migrator.make({});

/** Runs the pending Cupola migrations; returns the ones it ran (`[]` when the schema is current). */
export const runMigrations = Effect.fn("cupola.store.runMigrations")(function* () {
  const executed = yield* run({ loader, table: MIGRATIONS_TABLE });
  const migrations = executed.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Cupola's tables are current")
    : Effect.log("Cupola migrations ran").pipe(Effect.annotateLogs({ migrations }));
  return executed;
});
