/**
 * The store on T3's own database connection.
 *
 * `SqlitePersistence.layerConfig` is the very Layer object T3's server builds its `SqlClient` from.
 * Effect memoizes a Layer by reference, and a Layer provided around `runServer` hands its memo map
 * down (`Layer.CurrentMemoMap`), so T3 reuses the connection built here instead of opening a second
 * one: one writer, T3's pragmas, T3's migrations first, then Cupola's. test/t3.test.ts proves it.
 *
 * Import this only after `applyCupolaEnvironment` ran (it loads upstream modules).
 */
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "t3/src/persistence/Sqlite.ts";

import * as Store from "./layer.ts";

/**
 * Every store service, on T3's connection, and that connection (`SqlClient`) itself, for a module
 * that reads one of T3's tables (computer-sessions: whether a chat exists). Needs T3's
 * `ServerConfig` and the platform services.
 */
export const layer = Store.layer.pipe(Layer.provideMerge(SqlitePersistence.layerConfig));
