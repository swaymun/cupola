import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** A migration that runs fixed statements in order (a trigger body holds `;`, so no splitting). */
export const statements = Effect.fn("cupola.store.migration")(function* (
  list: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of list) yield* sql.unsafe(statement).raw;
});
