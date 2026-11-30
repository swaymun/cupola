/**
 * Typed reading of JSON: Effect Schema over the `Value` that serde.ts parses.
 *
 * A body, frame or RPC param is parsed to a `Value` first (serde.ts: a syntax error keeps its line
 * and column) and then decoded with a schema. A value of the wrong shape is refused with the
 * schema's own words and the path to the value, `actions[0].x: Expected number`; no line or
 * column, and none of the values sent (an unknown or repeated key is named).
 *
 * Modules write plain `Schema.Struct`, `Schema.String`, `Schema.Array`, `Schema.Literals`, and the
 * few shapes below that JSON from a phone needs: integers by width, a field that may be `null` or
 * absent, a default for an absent field, a struct that refuses keys it does not know.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import * as Serde from "./serde.ts";

/** A schema that reads a `T` from JSON. */
export type De<T> = Schema.Decoder<T>;

/** What a schema reads: `Decode.Type<typeof Request>`. */
export type Type<S extends Schema.Constraint> = S["Type"];

const whole = (expected: string, min: bigint, max: bigint) =>
  Schema.declare(
    (input): input is number | bigint =>
      (typeof input === "bigint" || (typeof input === "number" && Number.isSafeInteger(input))) &&
      BigInt(input) >= min &&
      BigInt(input) <= max,
    { expected },
  );

/** What `schema` reads, then `decode` over it. */
export const map = <S extends Schema.Constraint, B>(schema: S, decode: (value: S["Type"]) => B): De<B> =>
  (schema as unknown as Schema.Codec<S["Type"], unknown>).pipe(
    Schema.decodeTo(
      Schema.declare((_input): _input is B => true),
      SchemaTransformation.transform<B, S["Type"]>({ decode, encode: (value) => value as S["Type"] }),
    ),
  );

/** A whole number from 0 to 65535. */
export const U16: De<number> = map(whole("a whole number from 0 to 65535", 0n, 0xffffn), Number);
/** A whole number from 0 to 4294967295. */
export const U32: De<number> = map(whole("a whole number from 0 to 4294967295", 0n, 0xffff_ffffn), Number);
/** A whole number from 0 to 2^64 - 1, exact, as a `bigint`. */
export const U64: De<bigint> = map(whole("a whole number from 0 to 18446744073709551615", 0n, (1n << 64n) - 1n), BigInt);
/** A whole number from -2^63 to 2^63 - 1, exact, as a `bigint`. */
export const I64: De<bigint> = map(
  whole("a whole number from -9223372036854775808 to 9223372036854775807", -(1n << 63n), (1n << 63n) - 1n),
  BigInt,
);
/** Any JSON number. */
export const F64: De<number> = map(
  Schema.declare((input): input is number | bigint => typeof input === "number" || typeof input === "bigint", {
    expected: "number",
  }),
  Number,
);
/** Any JSON, as it came (a number with a fraction is a plain `number`). */
export const Value: De<Serde.Value> = Schema.declare((input): input is Serde.Value => input !== undefined, {
  expected: "a JSON value",
});

/** A field that may be absent or `null`: both read as `undefined`. */
export const option = <S extends Schema.Constraint>(schema: S): De<S["Type"] | undefined> =>
  Schema.optionalKey(Schema.NullOr(schema as unknown as De<S["Type"]>)).pipe(
    Schema.decodeTo(Schema.UndefinedOr(Schema.toType(schema as unknown as De<S["Type"]>)), {
      decode: SchemaGetter.transformOptional((found: Option.Option<S["Type"] | null>) =>
        Option.some(Option.getOrNull(found) ?? undefined),
      ),
      encode: SchemaGetter.transformOptional((value: Option.Option<S["Type"] | undefined>) =>
        Option.map(value, (item) => item ?? null),
      ),
    }),
  ) as unknown as De<S["Type"] | undefined>;

/** A field where absent and `null` differ: absent reads as `undefined` (leave as is), `null` as `null` (clear). */
export const nullable = <S extends Schema.Constraint>(schema: S): De<S["Type"] | null | undefined> =>
  Schema.optionalKey(Schema.NullOr(schema as unknown as De<S["Type"]>)).pipe(
    Schema.decodeTo(Schema.UndefinedOr(Schema.NullOr(Schema.toType(schema as unknown as De<S["Type"]>))), {
      decode: SchemaGetter.transformOptional((found: Option.Option<S["Type"] | null>) =>
        Option.some(Option.getOrUndefined(found)),
      ),
      encode: SchemaGetter.transformOptional((value: Option.Option<S["Type"] | null | undefined>) =>
        Option.filter(value, (item): item is S["Type"] | null => item !== undefined),
      ),
    }),
  ) as unknown as De<S["Type"] | null | undefined>;

/** A field with a value for when it is absent. `null` is not absent. */
export const withDefault = <S extends Schema.Constraint>(schema: S, fallback: () => S["Type"]): De<S["Type"]> =>
  Schema.withDecodingDefaultTypeKey<Schema.Codec<S["Type"], unknown>>(Effect.sync(fallback))(
    schema as unknown as Schema.Codec<S["Type"], unknown>,
  ) as unknown as De<S["Type"]>;

/** A struct that refuses a key it does not know (a plain `Schema.Struct` drops it). */
export const strict = <const Fields extends Schema.Struct.Fields>(fields: Fields): De<Schema.Struct<Fields>["Type"]> => {
  const known = new Set(Object.keys(fields));
  return Schema.Record(Schema.String, Schema.Unknown)
    .check(
      Schema.makeFilter((input) => {
        const unknown = Object.keys(input).find((key) => !known.has(key));
        return unknown === undefined ? undefined : { path: [unknown], issue: "Unknown field" };
      }),
    )
    .pipe(Schema.decodeTo(Schema.Struct(fields))) as unknown as De<Schema.Struct<Fields>["Type"]>;
};

/**
 * A strict struct whose `flat` fields sit beside its `own` on the wire (a signed action's fields in
 * the request they sign) and are read apart, as `flat`.
 */
export const flattened = <const Own extends Schema.Struct.Fields, const Flat extends Schema.Struct.Fields>(
  own: Own,
  flat: Flat,
): De<Schema.Struct<Own>["Type"] & { readonly flat: Schema.Struct<Flat>["Type"] }> =>
  map(strict({ ...own, ...flat }), (all) => {
    const read = all as Record<string, unknown>;
    const pick = (fields: Schema.Struct.Fields) => Object.fromEntries(Object.keys(fields).map((key) => [key, read[key]]));
    return { ...pick(own), flat: pick(flat) } as Schema.Struct<Own>["Type"] & { readonly flat: Schema.Struct<Flat>["Type"] };
  });

const format = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: (issue) => (issue._tag === "MissingKey" ? "Missing field" : SchemaIssue.defaultLeafHook(issue)),
});

/** `items[0].name`: the path to the refused value. */
const pathText = (path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined): string => {
  let text = "";
  for (const part of path ?? []) {
    const segment = typeof part === "object" ? part.key : part;
    text += typeof segment === "number" ? `[${segment}]` : (text === "" ? "" : ".") + String(segment);
  }
  return text;
};

/** The first thing a schema refused, on one line. */
export const refusal = (issue: SchemaIssue.Issue): Serde.SerdeError => {
  const first = format(issue).issues[0];
  const path = pathText(first?.path);
  const message = (first?.message ?? "Expected a different value").replaceAll(/\s*\n\s*/g, " ");
  return new Serde.SerdeError(path === "" ? message : `${path}: ${message}`, "data");
};

/** Reads a parsed `Value`. */
export function fromValue<T>(schema: De<T>, value: Serde.Value): Result.Result<T, Serde.SerdeError> {
  return Result.mapError(Schema.decodeUnknownResult(schema)(Serde.toPlain(value)), (error) => refusal(error.issue));
}

/** Reads JSON bytes: the whole input is one value. A key given twice in any object is refused. */
export function fromSlice<T>(schema: De<T>, bytes: Uint8Array): Result.Result<T, Serde.SerdeError> {
  return Result.flatMap(Serde.readDocument(bytes), ({ value, repeatedKey }) =>
    repeatedKey === undefined
      ? fromValue(schema, value)
      : Result.fail(new Serde.SerdeError(`${repeatedKey}: Field given twice`, "data")),
  );
}

/** Reads JSON text, as `fromSlice` does. */
export const fromStr = <T>(schema: De<T>, text: string): Result.Result<T, Serde.SerdeError> =>
  fromSlice(schema, new TextEncoder().encode(text));
