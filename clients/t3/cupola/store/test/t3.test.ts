/**
 * The store inside T3's database (src/t3.ts): one connection shared with T3, T3's migration
 * history untouched, and nothing migrated on a second start. Not Rust tests: this is the fork's
 * own contract.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "t3/src/config.ts";
import * as SqlitePersistence from "t3/src/persistence/Sqlite.ts";

import { DeviceStore } from "../src/Devices.ts";
import { MIGRATIONS_TABLE, migrationManifest, runMigrations } from "../src/Migrations.ts";
import * as StoreOnT3 from "../src/t3.ts";

const names = Effect.fn("names")(function* (sql: SqlClient.SqlClient, type: string) {
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = ${type} AND name NOT LIKE 'sqlite_%' ORDER BY name
  `;
  return rows.map((row) => row.name);
});

/** A throwaway T3 home, as `ServerConfig`; removed with the scope. */
const layerConfig = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cupola-store-t3-" });
    return ServerConfig.layerTest(baseDir, baseDir);
  }),
);

describe("the store on T3's database", () => {
  it.effect("T3's server and the store use one connection", () =>
    Effect.gen(function* () {
      const serverClient = yield* Deferred.make<SqlClient.SqlClient>();
      const storeClient = yield* Deferred.make<SqlClient.SqlClient>();
      // What cupola/server does: T3's server is a launched Layer that builds
      // `SqlitePersistence.layerConfig` itself, and the store is provided around it.
      const t3Server = Layer.launch(
        Layer.effectDiscard(
          Effect.gen(function* () {
            yield* Deferred.succeed(serverClient, yield* SqlClient.SqlClient);
          }),
        ).pipe(Layer.provide(SqlitePersistence.layerConfig)),
      );
      const captureStoreClient = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* Deferred.succeed(storeClient, yield* SqlClient.SqlClient);
        }),
      ).pipe(Layer.provide(SqlitePersistence.layerConfig));
      yield* Effect.forkScoped(
        t3Server.pipe(Effect.provide(Layer.merge(StoreOnT3.layer, captureStoreClient))),
      );
      const fromServer = yield* Deferred.await(serverClient);
      const fromStore = yield* Deferred.await(storeClient);
      assert.strictEqual(fromServer, fromStore);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.provideMerge(layerConfig, NodeServices.layer)),
    ),
  );

  it.effect("modules over the store reach T3's own connection (FIX-HOST-LIVE)", () =>
    Effect.gen(function* () {
      const serverClient = yield* Deferred.make<SqlClient.SqlClient>();
      const moduleClient = yield* Deferred.make<SqlClient.SqlClient>();
      const t3Server = Layer.launch(
        Layer.effectDiscard(
          Effect.gen(function* () {
            yield* Deferred.succeed(serverClient, yield* SqlClient.SqlClient);
          }),
        ).pipe(Layer.provide(SqlitePersistence.layerConfig)),
      );
      // A module provided with the store only, as cupola/server provides its modules.
      const aModule = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* Deferred.succeed(moduleClient, yield* SqlClient.SqlClient);
        }),
      ).pipe(Layer.provide(StoreOnT3.layer));
      yield* Effect.forkScoped(t3Server.pipe(Effect.provide(aModule)));
      assert.strictEqual(yield* Deferred.await(moduleClient), yield* Deferred.await(serverClient));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.provideMerge(layerConfig, NodeServices.layer)),
    ),
  );

  it.effect("a fresh database gets Cupola's tables beside T3's; a second run migrates nothing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DeviceStore;

      // Every object Cupola created carries its prefix; T3's own objects never do.
      const tables = yield* names(sql, "table");
      const ours = tables.filter((name) => name.startsWith("cupola_"));
      assert.includeMembers(ours, [
        "cupola_action_nonces",
        "cupola_devices",
        "cupola_events",
        "cupola_migrations",
        "cupola_sessions",
        "cupola_sync_journal",
        "cupola_sync_state",
      ]);
      assert.include(tables, "effect_sql_migrations");
      assert.include(tables, "orchestration_events");
      for (const type of ["index", "trigger"]) {
        const cupolaOwned = yield* sql<{ readonly name: string; readonly tbl_name: string }>`
          SELECT name, tbl_name FROM sqlite_master
          WHERE type = ${type} AND name NOT LIKE 'sqlite_%' AND tbl_name LIKE 'cupola_%'
        `;
        for (const row of cupolaOwned) assert.match(row.name, /^cupola_/, `${type} on ${row.tbl_name}`);
        const t3Owned = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = ${type} AND tbl_name NOT LIKE 'cupola_%'
        `;
        for (const row of t3Owned) assert.notMatch(row.name, /^cupola_/);
      }

      // Cupola's history is its own table; T3's history holds only T3's migrations.
      const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM ${sql(MIGRATIONS_TABLE)} ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        recorded.map((row) => [row.migration_id, row.name]),
        migrationManifest.map(([id, name]) => [id, name]),
      );
      const t3History = yield* sql<{ readonly name: string }>`SELECT name FROM effect_sql_migrations`;
      const cupolaNames = new Set<string>(migrationManifest.map(([, name]) => name));
      assert.isFalse(t3History.some((row) => cupolaNames.has(row.name)));
      assert.isAbove(t3History.length, 50);

      yield* store.upsertOwnerDevice("phone", "Phone", "{}", "now");
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.strictEqual((yield* store.listOwnerDevices).length, 1);
    }).pipe(
      Effect.provide(
        Layer.provideMerge(StoreOnT3.layer, SqlitePersistence.layerConfig).pipe(
          Layer.provideMerge(layerConfig),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});
