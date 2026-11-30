/**
 * What every store service needs from T3's SQLite client, in the Rust store's terms:
 * `rows_affected`, `fetch_optional`, `query_scalar`, typed rows, and its error kinds.
 */
// @effect-diagnostics preferTypedSchemaDecoder:off -- rows come from the driver untyped; the Schema is the check.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import { StoreDecodeError, type StoreError, StoreSqlError } from "./Errors.ts";

/** Maps the driver's error to `StoreSqlError`; the store's own errors pass through. */
export const sqlError =
  (operation: string) =>
  (cause: SqlError.SqlError | StoreError): StoreError =>
    cause._tag === "SqlError" ? new StoreSqlError({ operation, cause }) : cause;

/** Runs a statement for its effect: sqlx `execute`, result discarded. */
export const execute = (
  operation: string,
  statement: Statement.Statement<unknown>,
): Effect.Effect<void, StoreError> =>
  statement.raw.pipe(Effect.asVoid, Effect.mapError(sqlError(operation)));

const RunResult = Schema.Struct({ changes: Schema.Union([Schema.Number, Schema.BigInt]) });
const decodeRunResult = Schema.decodeUnknownEffect(RunResult);

/** Runs a statement that returns no rows and gives sqlx's `rows_affected()`. */
export const affected = (
  operation: string,
  statement: Statement.Statement<unknown>,
): Effect.Effect<number, StoreError> =>
  statement.raw.pipe(
    Effect.mapError(sqlError(operation)),
    Effect.flatMap((result) =>
      decodeRunResult(result).pipe(
        Effect.map(({ changes }) => Number(changes)),
        Effect.mapError((cause) => new StoreDecodeError({ operation, cause })),
      ),
    ),
  );

/** sqlx `fetch_all` into a typed row: every row is decoded by `schema`. */
export const all = <S extends Schema.Top>(
  operation: string,
  schema: S,
  statement: Statement.Statement<unknown>,
): Effect.Effect<ReadonlyArray<S["Type"]>, StoreError, S["DecodingServices"]> =>
  statement.pipe(
    Effect.mapError(sqlError(operation)),
    Effect.flatMap((rows) =>
      Schema.decodeUnknownEffect(Schema.Array(schema))(rows).pipe(
        Effect.mapError((cause) => new StoreDecodeError({ operation, cause })),
      ),
    ),
  );

/** sqlx `fetch_optional` into a typed row. */
export const optional = <S extends Schema.Top>(
  operation: string,
  schema: S,
  statement: Statement.Statement<unknown>,
): Effect.Effect<Option.Option<S["Type"]>, StoreError, S["DecodingServices"]> =>
  all(operation, schema, statement).pipe(Effect.map((rows) => Option.fromUndefinedOr(rows[0])));

/** A row of one column named `value`: write `SELECT ... AS value`. */
export const scalarRow = <S extends Schema.Top>(schema: S) => Schema.Struct({ value: schema });

/** sqlx `query_scalar(...).fetch_optional`: the statement selects one column `AS value`. */
export const scalarOptional = <S extends Schema.Top>(
  operation: string,
  schema: S,
  statement: Statement.Statement<unknown>,
): Effect.Effect<Option.Option<S["Type"]>, StoreError, S["DecodingServices"]> =>
  optional(operation, scalarRow(schema), statement).pipe(
    Effect.map(Option.map((row) => (row as { readonly value: S["Type"] }).value)),
  );

/** sqlx `query_scalar(...).fetch_all`: the statement selects one column `AS value`. */
export const scalarAll = <S extends Schema.Top>(
  operation: string,
  schema: S,
  statement: Statement.Statement<unknown>,
): Effect.Effect<ReadonlyArray<S["Type"]>, StoreError, S["DecodingServices"]> =>
  all(operation, scalarRow(schema), statement).pipe(
    Effect.map((rows) => rows.map((row) => (row as { readonly value: S["Type"] }).value)),
  );

/** SQLite stores booleans as 0 and 1. */
export const SqliteBoolean = Schema.Literals([0, 1]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value === 1),
    encode: SchemaGetter.transform((value) => (value ? 1 : 0)),
  }),
);

/**
 * sqlx `pool.begin()` ... `commit()`: the body commits as a whole or not at all (a failure or an
 * interruption rolls it back). T3's client begins every transaction with `BEGIN IMMEDIATE`, so
 * Rust's `begin_with("BEGIN IMMEDIATE")` is the same call.
 */
export const transaction = <A, R>(
  sql: SqlClient.SqlClient,
  operation: string,
  body: Effect.Effect<A, StoreError, R>,
): Effect.Effect<A, StoreError, R> =>
  sql.withTransaction(body).pipe(Effect.mapError(sqlError(operation)));
