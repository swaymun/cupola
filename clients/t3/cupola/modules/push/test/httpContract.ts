// @effect-diagnostics nodeBuiltinImport:off -- the HTTP contract is a file in the repository.
/**
 * crates/wonderd/src/lib.rs tests::validate_http_contract: a value against one definition of
 * packages/protocol/schemas/wonder-http-v1.json. The Rust test uses the `jsonschema` crate; this
 * checks the JSON Schema keywords those definitions use, and fails on one it does not know.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

type Schema = { readonly [keyword: string]: unknown };

const AUTHORITY = NodePath.resolve(
  import.meta.dirname,
  "../../../../../../packages/protocol/schemas/wonder-http-v1.json",
);
const definitions = (JSON.parse(NodeFS.readFileSync(AUTHORITY, "utf8")) as { readonly $defs: Record<string, Schema> }).$defs;

const KNOWN = new Set([
  "$ref", "type", "required", "properties", "additionalProperties", "enum", "const", "pattern", "minLength",
  "maxLength", "minimum", "maximum", "items", "format", "description", "minItems", "maxItems", "oneOf", "anyOf",
]);

const typeOf = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;

const matchesType = (value: unknown, wanted: string): boolean =>
  typeOf(value) === wanted || (wanted === "number" && typeOf(value) === "integer");

function check(schema: Schema, value: unknown, at: string, errors: string[]): void {
  for (const keyword of Object.keys(schema)) {
    if (!KNOWN.has(keyword)) errors.push(`${at}: this check does not know the keyword ${keyword}`);
  }
  const ref = schema["$ref"];
  if (typeof ref === "string") {
    const target = definitions[ref.replace("#/$defs/", "")];
    if (target === undefined) errors.push(`${at}: unknown definition ${ref}`);
    else check(target, value, at, errors);
  }
  const type = schema["type"];
  if (type !== undefined) {
    const wanted = Array.isArray(type) ? (type as ReadonlyArray<string>) : [String(type)];
    if (!wanted.some((name) => matchesType(value, name))) errors.push(`${at}: ${typeOf(value)} is not ${wanted.join(" or ")}`);
  }
  if (Array.isArray(schema["enum"]) && !(schema["enum"] as ReadonlyArray<unknown>).includes(value)) {
    errors.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema["enum"])}`);
  }
  if ("const" in schema && schema["const"] !== value) errors.push(`${at}: ${JSON.stringify(value)} is not ${JSON.stringify(schema["const"])}`);
  for (const many of ["oneOf", "anyOf"]) {
    const options = schema[many];
    if (!Array.isArray(options)) continue;
    const passing = (options as ReadonlyArray<Schema>).filter((option) => {
      const found: string[] = [];
      check(option, value, at, found);
      return found.length === 0;
    }).length;
    if (many === "oneOf" ? passing !== 1 : passing === 0) errors.push(`${at}: ${passing} of ${many} match`);
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema["pattern"] === "string" && !new RegExp(schema["pattern"], "u").test(value)) {
      errors.push(`${at}: does not match ${schema["pattern"]}`);
    }
    if (typeof schema["minLength"] === "number" && length < schema["minLength"]) errors.push(`${at}: shorter than ${schema["minLength"]}`);
    if (typeof schema["maxLength"] === "number" && length > schema["maxLength"]) errors.push(`${at}: longer than ${schema["maxLength"]}`);
  }
  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) errors.push(`${at}: below ${schema["minimum"]}`);
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) errors.push(`${at}: above ${schema["maximum"]}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) errors.push(`${at}: fewer than ${schema["minItems"]} items`);
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) errors.push(`${at}: more than ${schema["maxItems"]} items`);
    const items = schema["items"];
    if (typeof items === "object" && items !== null) {
      for (const [index, item] of value.entries()) check(items as Schema, item, `${at}[${index}]`, errors);
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const object = value as { readonly [key: string]: unknown };
    const properties = (schema["properties"] ?? {}) as Record<string, Schema>;
    for (const name of (schema["required"] ?? []) as ReadonlyArray<string>) {
      if (!Object.hasOwn(object, name)) errors.push(`${at}: ${name} is required`);
    }
    for (const [name, entry] of Object.entries(object)) {
      const known = properties[name];
      if (known !== undefined) check(known, entry, `${at}.${name}`, errors);
      else if (schema["additionalProperties"] === false) errors.push(`${at}: ${name} is not allowed`);
    }
  }
}

/** The errors of `value` against `#/$defs/<definition>`; empty when it conforms. */
export function validateHttpContract(definition: string, value: unknown): ReadonlyArray<string> {
  const schema = definitions[definition];
  if (schema === undefined) return [`unknown definition ${definition}`];
  const errors: string[] = [];
  check(schema, value, definition, errors);
  return errors;
}
