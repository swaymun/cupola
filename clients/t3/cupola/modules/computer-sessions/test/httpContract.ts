// @effect-diagnostics nodeBuiltinImport:off -- reads the HTTP contract from the repository.
/**
 * The Rust tests' `assert_http_contract` (crates/wonderd/src/test_support.rs) and
 * `validate_http_contract` (crates/wonderd/src/lib.rs `mod tests`): a value against one definition
 * of `packages/protocol/schemas/wonder-http-v1.json`. The Rust host uses the `jsonschema` crate;
 * this reads the JSON Schema keywords the computer definitions use and reports any other keyword
 * as an error, so a definition that grows a keyword cannot pass unchecked.
 */
import * as NodeFs from "node:fs";

import { assert } from "@effect/vitest";

type Schema = { readonly [keyword: string]: unknown };
type Defs = { readonly [name: string]: unknown };

const isObject = (value: unknown): value is { readonly [key: string]: unknown } =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const typeOf = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
};

const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

const resolve = (rule: unknown, defs: Defs): Schema | undefined => {
  const target = defs[String(rule).replace("#/$defs/", "")];
  return isObject(target) ? target : undefined;
};

/** The property names a schema's `properties` name, through `$ref` and `allOf` (for `unevaluatedProperties`). */
function evaluated(schema: Schema, defs: Defs, names: Set<string>): void {
  if (isObject(schema["properties"])) for (const name of Object.keys(schema["properties"])) names.add(name);
  if (schema["$ref"] !== undefined) {
    const target = resolve(schema["$ref"], defs);
    if (target !== undefined) evaluated(target, defs, names);
  }
  if (Array.isArray(schema["allOf"])) {
    for (const part of schema["allOf"]) if (isObject(part)) evaluated(part, defs, names);
  }
}

function check(schema: Schema, value: unknown, at: string, defs: Defs, errors: string[]): void {
  for (const [keyword, rule] of Object.entries(schema)) {
    switch (keyword) {
      case "description":
      case "then":
        break;
      case "$ref": {
        const target = resolve(rule, defs);
        if (target === undefined) errors.push(`${at}: no definition ${String(rule)}`);
        else check(target, value, at, defs, errors);
        break;
      }
      case "type": {
        const allowed = Array.isArray(rule) ? rule.map(String) : [String(rule)];
        const actual = typeOf(value);
        if (!allowed.includes(actual) && !(actual === "integer" && allowed.includes("number"))) {
          errors.push(`${at}: ${actual} is not ${allowed.join(" or ")}`);
        }
        break;
      }
      case "const":
        if (!sameJson(value, rule)) errors.push(`${at}: not ${JSON.stringify(rule)}`);
        break;
      case "enum":
        if (!Array.isArray(rule) || !rule.some((allowed) => sameJson(allowed, value))) {
          errors.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(rule)}`);
        }
        break;
      case "required":
        for (const name of Array.isArray(rule) ? rule.map(String) : []) {
          if (isObject(value) && !Object.hasOwn(value, name)) errors.push(`${at}: ${name} is required`);
        }
        break;
      case "properties":
        if (isObject(value) && isObject(rule)) {
          for (const [name, property] of Object.entries(rule)) {
            if (Object.hasOwn(value, name) && isObject(property)) {
              check(property, value[name], `${at}.${name}`, defs, errors);
            }
          }
        }
        break;
      case "additionalProperties":
        if (rule !== false) errors.push(`${at}: additionalProperties other than false is not read here`);
        else if (isObject(value)) {
          const known = isObject(schema["properties"]) ? Object.keys(schema["properties"]) : [];
          for (const name of Object.keys(value)) {
            if (!known.includes(name)) errors.push(`${at}: unexpected ${name}`);
          }
        }
        break;
      case "unevaluatedProperties":
        if (rule !== false) errors.push(`${at}: unevaluatedProperties other than false is not read here`);
        else if (isObject(value)) {
          const known = new Set<string>();
          evaluated(schema, defs, known);
          for (const name of Object.keys(value)) {
            if (!known.has(name)) errors.push(`${at}: unexpected ${name}`);
          }
        }
        break;
      case "allOf":
        for (const part of Array.isArray(rule) ? rule : []) {
          if (isObject(part)) check(part, value, at, defs, errors);
        }
        break;
      case "anyOf": {
        const parts = Array.isArray(rule) ? rule.filter(isObject) : [];
        const fits = parts.some((part) => {
          const found: string[] = [];
          check(part, value, at, defs, found);
          return found.length === 0;
        });
        if (!fits) errors.push(`${at}: fits none of anyOf`);
        break;
      }
      case "oneOf": {
        const parts = Array.isArray(rule) ? rule.filter(isObject) : [];
        const fitting = parts.filter((part) => {
          const found: string[] = [];
          check(part, value, at, defs, found);
          return found.length === 0;
        }).length;
        if (fitting !== 1) errors.push(`${at}: fits ${fitting} of oneOf, not exactly one`);
        break;
      }
      case "contains":
        if (Array.isArray(value) && isObject(rule)) {
          const some = value.some((item) => {
            const found: string[] = [];
            check(rule, item, at, defs, found);
            return found.length === 0;
          });
          if (!some) errors.push(`${at}: contains no matching item`);
        }
        break;
      case "minItems":
        if (Array.isArray(value) && value.length < Number(rule)) errors.push(`${at}: too few items`);
        break;
      case "uniqueItems":
        if (rule === true && Array.isArray(value)) {
          const seen = new Set(value.map((item) => JSON.stringify(item)));
          if (seen.size !== value.length) errors.push(`${at}: items repeat`);
        }
        break;
      case "if": {
        const found: string[] = [];
        if (isObject(rule)) check(rule, value, at, defs, found);
        const consequence = schema["then"];
        if (found.length === 0 && isObject(consequence)) check(consequence, value, at, defs, errors);
        break;
      }
      case "items":
        if (Array.isArray(value) && isObject(rule)) {
          for (const [index, item] of value.entries()) check(rule, item, `${at}[${index}]`, defs, errors);
        }
        break;
      case "maxItems":
        if (Array.isArray(value) && value.length > Number(rule)) errors.push(`${at}: too many items`);
        break;
      case "minLength":
        if (typeof value === "string" && [...value].length < Number(rule)) errors.push(`${at}: too short`);
        break;
      case "maxLength":
        if (typeof value === "string" && [...value].length > Number(rule)) errors.push(`${at}: too long`);
        break;
      case "pattern":
        if (typeof value === "string" && !new RegExp(String(rule), "u").test(value)) {
          errors.push(`${at}: ${JSON.stringify(value.slice(0, 40))} does not match ${String(rule)}`);
        }
        break;
      case "minimum":
        if (typeof value === "number" && value < Number(rule)) errors.push(`${at}: below ${String(rule)}`);
        break;
      case "maximum":
        if (typeof value === "number" && value > Number(rule)) errors.push(`${at}: above ${String(rule)}`);
        break;
      case "exclusiveMinimum":
        if (typeof value === "number" && value <= Number(rule)) errors.push(`${at}: not above ${String(rule)}`);
        break;
      default:
        errors.push(`${at}: the keyword ${keyword} is not read here`);
    }
  }
}

let cachedDefs: Defs | undefined;

/** `$defs` of packages/protocol/schemas/wonder-http-v1.json (this file is six folders below the repository root). */
function definitions(): Defs {
  if (cachedDefs === undefined) {
    const authority: unknown = JSON.parse(
      NodeFs.readFileSync(
        new URL("../../../../../../packages/protocol/schemas/wonder-http-v1.json", import.meta.url),
        "utf8",
      ),
    );
    cachedDefs = isObject(authority) && isObject(authority["$defs"]) ? authority["$defs"] : {};
  }
  return cachedDefs;
}

/** `validator.iter_errors(value)`: what is wrong with `value` as `definition`; empty when it fits. */
export function contractErrors(definition: string, value: unknown): ReadonlyArray<string> {
  const errors: string[] = [];
  check({ $ref: `#/$defs/${definition}` }, value, definition, definitions(), errors);
  return errors;
}

/** `validator.is_valid(value)` */
export const isValidContract = (definition: string, value: unknown): boolean =>
  contractErrors(definition, value).length === 0;

/** crates/wonderd/src/test_support.rs assert_http_contract; crates/wonderd/src/lib.rs tests::validate_http_contract */
export function assertHttpContract(definition: string, value: unknown): void {
  assert.deepStrictEqual(contractErrors(definition, value), [], `${definition}: ${JSON.stringify(value).slice(0, 400)}`);
}

/** The names the other translated test files use for the same two checks. */
export const validateHttpContract = assertHttpContract;
export const isValidHttpContract = isValidContract;
