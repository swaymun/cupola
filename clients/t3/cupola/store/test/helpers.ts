// @effect-diagnostics nodeBuiltinImport:off -- a throwaway directory for the reopen cases.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A database file path in a directory removed when the test's scope closes (Rust:
 * `tempfile::tempdir`). Open it with `layerFile(path)`; provide that again to reopen the store.
 */
export const temporaryDatabase = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-store-"))),
  (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
).pipe(Effect.map((directory) => NodePath.join(directory, "wonder.sqlite3")));

/** `SELECT COUNT(*)`, for the raw checks the Rust tests make with `sqlx::query_scalar`. */
export const count = Effect.fn("count")(function* (table: string, where = "1=1") {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly n: number }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`,
  );
  return rows[0]!.n;
});
