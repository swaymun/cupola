/**
 * The store's errors. The Rust store returns `sqlx::Error` everywhere; its callers tell four kinds
 * apart, and those are the classes here.
 */
import * as Schema from "effect/Schema";

/** `sqlx::Error::Database` and every other driver failure (a refused constraint, a busy database). */
export class StoreSqlError extends Schema.TaggedError<StoreSqlError>()("StoreSqlError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `SQL error in ${this.operation}`;
  }
}

/** `sqlx::Error::RowNotFound`: a row the operation requires is missing. */
export class StoreRowNotFoundError extends Schema.TaggedError<StoreRowNotFoundError>()(
  "StoreRowNotFoundError",
  { operation: Schema.String },
) {
  override get message(): string {
    return `No row found in ${this.operation}`;
  }
}

/** `sqlx::Error::Protocol(reason)`: the store refused the request; callers match on `reason`. */
export class StoreProtocolError extends Schema.TaggedError<StoreProtocolError>()(
  "StoreProtocolError",
  { operation: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** `sqlx::Error::Decode` / `ColumnDecode`: a stored value is not what the row type allows. */
export class StoreDecodeError extends Schema.TaggedError<StoreDecodeError>()("StoreDecodeError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Decode error in ${this.operation}`;
  }
}

export type StoreError =
  | StoreSqlError
  | StoreRowNotFoundError
  | StoreProtocolError
  | StoreDecodeError;
