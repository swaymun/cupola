/**
 * JSON as the host reads and writes it: text to a `Value` and back.
 *
 * Reading follows serde_json 1.0 (`src/de.rs`, `src/read.rs`, `src/error.rs`), which the retired
 * Rust host used: the same grammar checks in the same order, and a syntax error with its line and
 * column (`Not JSON: expected ident at line 1 column 2`). Integers stay exact up to `u64`, and a
 * number written with a fraction stays a `Float`, so a value is written back as it came. Built
 * without `preserve_order`: a `Value`'s object keys are written sorted.
 *
 * Reading a `Value` into a typed request is decode.ts (Effect Schema).
 */
import * as Result from "effect/Result";

/** A JSON number with a fraction or exponent, or an integer outside `i64`/`u64` (serde_json `N::Float`). */
export class Float {
  readonly value: number;

  constructor(value: number) {
    this.value = value;
  }
}

/**
 * `serde_json::Value`. An integer is a `number` when it is exact as one, else a `bigint`
 * (`u64` up to 2^64 - 1, `i64` down to -2^63); anything else numeric is a `Float`.
 */
export type Value =
  | null
  | boolean
  | number
  | bigint
  | Float
  | string
  | ReadonlyArray<Value>
  | { readonly [key: string]: Value };

/** serde_json `Category` of an error; axum answers 400 for `syntax` and `eof`, 422 for `data`. */
export type Category = "syntax" | "eof" | "data";

export class SerdeError {
  readonly _tag = "SerdeError";
  /** The message without its position. */
  readonly code: string;
  readonly category: Category;
  /** 0 when the error has no position (a value of the wrong shape, decode.ts). */
  line: number;
  column: number;
  constructor(code: string, category: Category, line = 0, column = 0) {
    this.code = code;
    this.category = category;
    this.line = line;
    this.column = column;
  }

  /** serde_json `Display for Error`. */
  get message(): string {
    return this.line === 0 ? this.code : `${this.code} at line ${this.line} column ${this.column}`;
  }
}

const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);

// ----- serde_json `read.rs` and `de.rs` -----

const SPACE = 0x20;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const isDigit = (byte: number | undefined): boolean => byte !== undefined && byte >= 0x30 && byte <= 0x39;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** serde_json's recursion limit: the 128th nested array or object is refused. */
const RECURSION_LIMIT = 128;

/** serde_json `Deserializer<SliceRead>`: a cursor over the bytes. Throws `SerdeError`. */
class Reader {
  index = 0;
  private remainingDepth = RECURSION_LIMIT;
  /** The first key an object gave twice, if any. The object keeps the last value. */
  repeatedKey: string | undefined;
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  /** serde_json `position_of_index`. */
  private positionOf(index: number): { line: number; column: number } {
    let line = 1;
    let start = 0;
    for (let at = 0; at < index; at += 1) {
      if (this.bytes[at] === LF) {
        line += 1;
        start = at + 1;
      }
    }
    return { line, column: index - start };
  }

  /** serde_json `Deserializer::error`: at what has been read. */
  error(code: string, category: Category = "syntax"): SerdeError {
    const { line, column } = this.positionOf(this.index);
    return new SerdeError(code, category, line, column);
  }

  /** serde_json `Deserializer::peek_error`: as if the peeked byte had been read. */
  peekError(code: string, category: Category = "syntax"): SerdeError {
    const { line, column } = this.positionOf(Math.min(this.bytes.length, this.index + 1));
    return new SerdeError(code, category, line, column);
  }

  peek(): number | undefined {
    return this.bytes[this.index];
  }

  parseWhitespace(): number | undefined {
    for (;;) {
      const byte = this.bytes[this.index];
      if (byte === SPACE || byte === TAB || byte === LF || byte === CR) this.index += 1;
      else return byte;
    }
  }

  /** serde_json `parse_ident`: the rest of `null`, `true` or `false`. */
  parseIdent(rest: string): void {
    for (let at = 0; at < rest.length; at += 1) {
      const next = this.bytes[this.index];
      if (next === undefined) throw this.error("EOF while parsing a value", "eof");
      this.index += 1;
      if (next !== rest.charCodeAt(at)) throw this.error("expected ident");
    }
  }

  /** serde_json `parse_integer` and what follows it: the number after an optional minus sign. */
  parseAnyNumber(positive: boolean): number | bigint | Float {
    const start = this.index;
    const first = this.bytes[this.index];
    if (first === undefined) throw this.error("EOF while parsing a value", "eof");
    this.index += 1;
    if (first === 0x30) {
      if (isDigit(this.peek())) throw this.peekError("invalid number");
    } else if (first >= 0x31 && first <= 0x39) {
      while (isDigit(this.peek())) this.index += 1;
    } else {
      throw this.error("invalid number");
    }
    const integerEnd = this.index;
    let float = false;
    if (this.peek() === 0x2e) {
      float = true;
      this.index += 1;
      if (!isDigit(this.peek())) {
        throw this.peek() === undefined
          ? this.peekError("EOF while parsing a value", "eof")
          : this.peekError("invalid number");
      }
      while (isDigit(this.peek())) this.index += 1;
    }
    if (this.peek() === 0x65 || this.peek() === 0x45) {
      float = true;
      this.index += 1;
      if (this.peek() === 0x2b || this.peek() === 0x2d) this.index += 1;
      const next = this.bytes[this.index];
      if (next === undefined) throw this.error("EOF while parsing a value", "eof");
      this.index += 1;
      if (!isDigit(next)) throw this.error("invalid number");
      while (isDigit(this.peek())) this.index += 1;
    }
    const digits = Buffer.from(this.bytes.subarray(start, integerEnd)).toString("latin1");
    if (!float) {
      const magnitude = BigInt(digits);
      const integer = positive ? magnitude : -magnitude;
      // serde_json reads `-0` as the float -0.0.
      if (!positive && magnitude === 0n) return new Float(-0);
      if (integer >= I64_MIN && integer <= U64_MAX) {
        return Number.isSafeInteger(Number(integer)) ? Number(integer) : integer;
      }
    }
    const text = Buffer.from(this.bytes.subarray(start, this.index)).toString("latin1");
    const value = Number(text);
    if (!Number.isFinite(value)) throw this.error("number out of range");
    return new Float(positive ? value : -value);
  }

  /** serde_json `SliceRead::parse_str`: the string after its opening quote. */
  parseStr(): string {
    const pieces: string[] = [];
    let start = this.index;
    const flush = (): void => {
      if (this.index === start) return;
      try {
        pieces.push(utf8.decode(this.bytes.subarray(start, this.index)));
      } catch {
        invalidUtf8 = true;
      }
    };
    let invalidUtf8 = false;
    for (;;) {
      const byte = this.bytes[this.index];
      if (byte === undefined) throw this.error("EOF while parsing a string", "eof");
      if (byte === QUOTE) {
        flush();
        this.index += 1;
        if (invalidUtf8) throw this.error("invalid unicode code point");
        return pieces.join("");
      }
      if (byte === BACKSLASH) {
        flush();
        this.index += 1;
        pieces.push(this.parseEscape());
        start = this.index;
      } else if (byte < 0x20) {
        this.index += 1;
        throw this.error("control character (\\u0000-\\u001F) found while parsing a string");
      } else {
        this.index += 1;
      }
    }
  }

  /** serde_json `parse_escape`. */
  private parseEscape(): string {
    const byte = this.bytes[this.index];
    if (byte === undefined) throw this.error("EOF while parsing a string", "eof");
    this.index += 1;
    switch (byte) {
      case QUOTE:
        return '"';
      case BACKSLASH:
        return "\\";
      case 0x2f:
        return "/";
      case 0x62:
        return "\b";
      case 0x66:
        return "\f";
      case 0x6e:
        return "\n";
      case 0x72:
        return "\r";
      case 0x74:
        return "\t";
      case 0x75:
        return this.parseUnicodeEscape();
      default:
        throw this.error("invalid escape");
    }
  }

  /** serde_json `decode_hex_escape`. */
  private decodeHexEscape(): number {
    if (this.index + 4 > this.bytes.length) {
      this.index = this.bytes.length;
      throw this.error("EOF while parsing a string", "eof");
    }
    let value = 0;
    for (let at = 0; at < 4; at += 1) {
      const digit = Number.parseInt(String.fromCharCode(this.bytes[this.index + at]!), 16);
      if (Number.isNaN(digit)) {
        this.index += 4;
        throw this.error("invalid escape");
      }
      value = value * 16 + digit;
    }
    this.index += 4;
    return value;
  }

  /** serde_json `parse_unicode_escape`: one code point, or a surrogate pair. */
  private parseUnicodeEscape(): string {
    const first = this.decodeHexEscape();
    if (first >= 0xdc00 && first <= 0xdfff) throw this.error("lone leading surrogate in hex escape");
    if (first < 0xd800 || first > 0xdbff) return String.fromCharCode(first);
    // serde_json discards the byte that is not `\` or `u` before it reports it.
    for (const expected of [BACKSLASH, 0x75]) {
      const next = this.peek();
      if (next === undefined) throw this.error("EOF while parsing a string", "eof");
      this.index += 1;
      if (next !== expected) throw this.error("unexpected end of hex escape");
    }
    const second = this.decodeHexEscape();
    if (second < 0xdc00 || second > 0xdfff) throw this.error("lone leading surrogate in hex escape");
    return String.fromCharCode(first, second);
  }

  enter(): void {
    this.remainingDepth -= 1;
    if (this.remainingDepth === 0) throw this.peekError("recursion limit exceeded");
  }

  leave(): void {
    this.remainingDepth += 1;
  }

  /** serde_json `SeqAccess::next_element_seed` up to the element: false at the closing bracket. */
  seqHasNext(first: boolean): boolean {
    let peek = this.parseWhitespace();
    if (peek === 0x5d) return false;
    if (peek === 0x2c && !first) {
      this.index += 1;
      peek = this.parseWhitespace();
    } else if (peek !== undefined) {
      if (!first) throw this.peekError("expected `,` or `]`");
    } else {
      throw this.peekError("EOF while parsing a list", "eof");
    }
    if (peek === 0x5d) throw this.peekError("trailing comma");
    if (peek === undefined) throw this.peekError("EOF while parsing a value", "eof");
    return true;
  }

  /** serde_json `end_seq`. */
  endSeq(): void {
    const peek = this.parseWhitespace();
    if (peek === 0x5d) {
      this.index += 1;
    } else if (peek === 0x2c) {
      this.index += 1;
      throw this.parseWhitespace() === 0x5d
        ? this.peekError("trailing comma")
        : this.peekError("trailing characters");
    } else if (peek === undefined) {
      throw this.peekError("EOF while parsing a list", "eof");
    } else {
      throw this.peekError("trailing characters");
    }
  }

  /** serde_json `MapAccess::next_key_seed` up to the key: the key, or undefined at the closing brace. */
  mapNextKey(first: boolean): string | undefined {
    let peek = this.parseWhitespace();
    if (peek === 0x7d) return undefined;
    if (peek === 0x2c && !first) {
      this.index += 1;
      peek = this.parseWhitespace();
    } else if (peek !== undefined) {
      if (!first) throw this.peekError("expected `,` or `}`");
    } else {
      throw this.peekError("EOF while parsing an object", "eof");
    }
    if (peek === QUOTE) {
      this.index += 1;
      return this.parseStr();
    }
    if (peek === 0x7d) throw this.peekError("trailing comma");
    if (peek === undefined) throw this.peekError("EOF while parsing a value", "eof");
    throw this.peekError("key must be a string");
  }

  /** serde_json `parse_object_colon`. */
  mapColon(): void {
    const peek = this.parseWhitespace();
    if (peek === 0x3a) this.index += 1;
    else if (peek === undefined) throw this.peekError("EOF while parsing an object", "eof");
    else throw this.peekError("expected `:`");
  }

  /** serde_json `end_map`. */
  endMap(): void {
    const peek = this.parseWhitespace();
    if (peek === 0x7d) this.index += 1;
    else if (peek === 0x2c) throw this.peekError("trailing comma");
    else if (peek === undefined) throw this.peekError("EOF while parsing an object", "eof");
    else throw this.peekError("trailing characters");
  }

  /** serde_json `Deserializer::end`: nothing but whitespace may follow the value. */
  end(): void {
    if (this.parseWhitespace() !== undefined) throw this.peekError("trailing characters");
  }
}

/**
 * serde_json runs `end_seq`/`end_map` even after an element failed, and then reports the element's
 * error.
 */
function endAfter(reader: Reader, failure: SerdeError | undefined, end: () => void): void {
  if (failure === undefined) {
    end();
    return;
  }
  try {
    end();
  } catch (error) {
    if (!(error instanceof SerdeError)) throw error;
  }
  throw failure;
}

/** A new object with `key` set as an own property, whatever the key is (`__proto__` included). */
function setOwn(target: Record<string, Value>, key: string, item: Value): void {
  Object.defineProperty(target, key, { value: item, enumerable: true, writable: true, configurable: true });
}

/** serde_json `deserialize_any` into a `Value`. */
function readValue(reader: Reader): Value {
  const peek = reader.parseWhitespace();
  if (peek === undefined) throw reader.peekError("EOF while parsing a value", "eof");
  if (peek === 0x6e) {
    reader.index += 1;
    reader.parseIdent("ull");
    return null;
  }
  if (peek === 0x74) {
    reader.index += 1;
    reader.parseIdent("rue");
    return true;
  }
  if (peek === 0x66) {
    reader.index += 1;
    reader.parseIdent("alse");
    return false;
  }
  if (peek === 0x2d) {
    reader.index += 1;
    return reader.parseAnyNumber(false);
  }
  if (isDigit(peek)) return reader.parseAnyNumber(true);
  if (peek === QUOTE) {
    reader.index += 1;
    return reader.parseStr();
  }
  if (peek === 0x5b) {
    reader.enter();
    reader.index += 1;
    const items: Value[] = [];
    let failure: SerdeError | undefined;
    try {
      while (reader.seqHasNext(items.length === 0)) items.push(readValue(reader));
    } catch (error) {
      if (!(error instanceof SerdeError)) throw error;
      failure = error;
    }
    reader.leave();
    endAfter(reader, failure, () => reader.endSeq());
    return items;
  }
  if (peek === 0x7b) {
    reader.enter();
    reader.index += 1;
    const object: Record<string, Value> = {};
    let failure: SerdeError | undefined;
    try {
      for (let first = true; ; first = false) {
        const key = reader.mapNextKey(first);
        if (key === undefined) break;
        reader.mapColon();
        if (Object.hasOwn(object, key)) reader.repeatedKey ??= key;
        setOwn(object, key, readValue(reader));
      }
    } catch (error) {
      if (!(error instanceof SerdeError)) throw error;
      failure = error;
    }
    reader.leave();
    endAfter(reader, failure, () => reader.endMap());
    return object;
  }
  throw reader.peekError("expected value");
}

/** The whole input as one value, and the first key an object in it gave twice (the value keeps the last). */
export function readDocument(
  bytes: Uint8Array,
): Result.Result<{ readonly value: Value; readonly repeatedKey: string | undefined }, SerdeError> {
  try {
    const reader = new Reader(bytes);
    const value = readValue(reader);
    reader.end();
    return Result.succeed({ value, repeatedKey: reader.repeatedKey });
  } catch (error) {
    if (error instanceof SerdeError) return Result.fail(error);
    throw error;
  }
}

/** `serde_json::from_slice::<Value>`: the whole input is one value. A key given twice keeps its last value. */
export const parseSlice = (bytes: Uint8Array): Result.Result<Value, SerdeError> =>
  Result.map(readDocument(bytes), (document) => document.value);

/** `serde_json::from_str::<Value>`. */
export const parse = (text: string): Result.Result<Value, SerdeError> => parseSlice(new TextEncoder().encode(text));

// ----- Writing -----

/** Rust `str` order: by UTF-8 bytes, which is by code point (JavaScript's default is by UTF-16 unit). */
export function compareStr(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

export function sortedKeys(object: { readonly [key: string]: unknown }): string[] {
  return Object.keys(object).toSorted(compareStr);
}

/** serde_json's float text: the shortest digits that round-trip, `1.0` for an integer, `1e+16` from 1e16 up. */
function formatFloat(value: number): string {
  if (!Number.isFinite(value)) return "null";
  if (Object.is(value, -0)) return "-0.0";
  if (value === 0) return "0.0";
  const [mantissa = "", exponentText = "0"] = value.toExponential().split("e");
  const negative = mantissa.startsWith("-");
  const digits = mantissa.replace("-", "").replace(".", "");
  const exponent = Number(exponentText);
  // The decimal point sits after `point` digits.
  const point = exponent + 1;
  let body: string;
  if (point > 16 || point < -4) {
    body = `${digits[0]}${digits.length > 1 ? `.${digits.slice(1)}` : ""}e${exponent < 0 ? "" : "+"}${exponent}`;
  } else if (point <= 0) {
    body = `0.${"0".repeat(-point)}${digits}`;
  } else if (point >= digits.length) {
    body = `${digits}${"0".repeat(point - digits.length)}.0`;
  } else {
    body = `${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  return (negative ? "-" : "") + body;
}

/**
 * What can be written: a `Value`, plus `undefined` object fields, which are left out
 * (`skip_serializing_if = "Option::is_none"`).
 */
export type Writable =
  | Value
  | ReadonlyArray<Writable>
  | { readonly [key: string]: Writable | undefined };

function write(item: Writable, sort: boolean): string {
  if (item === null) return "null";
  if (typeof item === "string") return JSON.stringify(item);
  if (typeof item === "boolean") return item ? "true" : "false";
  if (typeof item === "bigint") return item.toString();
  if (typeof item === "number") return Number.isInteger(item) ? String(BigInt(item)) : formatFloat(item);
  if (item instanceof Float) return formatFloat(item.value);
  if (Array.isArray(item)) return `[${(item as ReadonlyArray<Writable>).map((entry) => write(entry, sort)).join(",")}]`;
  const object = item as { readonly [key: string]: Writable | undefined };
  const keys = sort ? sortedKeys(object) : Object.keys(object);
  const parts: string[] = [];
  for (const key of keys) {
    const entry = object[key];
    if (entry !== undefined) parts.push(`${JSON.stringify(key)}:${write(entry, sort)}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * `serde_json::to_string` of a struct: object keys in the order given (the struct's declaration
 * order), `bigint` as bare digits. A JavaScript `number` that is an integer is written as one.
 */
export const toStringOrdered = (item: Writable): string => write(item, false);

/**
 * `serde_json::to_string` of a `Value` (also what `json!` builds, and any struct that went through
 * `to_value`): every object's keys sorted.
 */
export const toStringSorted = (item: Writable): string => write(item, true);

/** A `Value` as plain JavaScript data: `Float` unwrapped. A `bigint` stays one. */
export function toPlain(item: Value): unknown {
  if (item instanceof Float) return item.value;
  if (Array.isArray(item)) return (item as ReadonlyArray<Value>).map(toPlain);
  if (item !== null && typeof item === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(item)) {
      Object.defineProperty(out, key, { value: toPlain(entry), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return item;
}
