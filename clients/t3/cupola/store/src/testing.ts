/**
 * Throwaway databases for tests of the store and of the modules that use it. The Rust tests open
 * `Store::connect("sqlite::memory:")` or a file in a scratch directory; these are the same two.
 */
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Store from "./layer.ts";

// The pragmas T3's own setup applies that change what a statement does (`persistence/Sqlite.ts`).
const layerPragmas = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    // Not T3's: a test's database is thrown away, and no test here survives a power loss. Without an
    // fsync per commit a test's time follows its own work, not a shared disk's flush queue.
    yield* sql`PRAGMA synchronous = OFF;`;
  }),
);

const layerClient = (filename: string) =>
  Layer.provideMerge(layerPragmas, NodeSqliteClient.layer({ filename }));

/** A fresh in-memory database with Cupola's tables; also gives the `SqlClient` for raw checks. */
export const layerMemory = Store.layer.pipe(Layer.provideMerge(layerClient(":memory:")));

/** A database file with Cupola's tables. Build it again on the same path to reopen the store. */
export const layerFile = (filename: string) =>
  Store.layer.pipe(Layer.provideMerge(layerClient(filename)));
