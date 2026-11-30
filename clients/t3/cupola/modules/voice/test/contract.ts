// @effect-diagnostics nodeBuiltinImport:off -- reads the HTTP contract and its fixtures from the repository.
/**
 * The Rust tests' `validate_http_contract`: a value against one definition of
 * `packages/protocol/schemas/wonder-http-v1.json`. The Rust host uses the `jsonschema` crate; this
 * reads the keywords the definitions checked here use and fails on any other, so a definition
 * that grows a keyword cannot pass unchecked.
 */
import * as NodeFs from "node:fs";

import { assert } from "@effect/vitest";

/** A file of the repository, by its path from the root (this file is six folders below it). A copy of
 * host-status's checker that also reads `maximum` and `maxItems`, which the voice definitions use. */
export const repositoryFile = (path: string): string =>
  NodeFs.readFileSync(new URL(`../../../../../../${path}`, import.meta.url), "utf8");

type Schema = { readonly [keyword: string]: unknown };

const isObject = (value: unknown): value is { readonly [key: string]: unknown } =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const typeOf = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
};

const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

function check(
  schema: Schema,
  value: unknown,
  at: string,
  defs: { readonly [name: string]: unknown },
  errors: string[],
): void {
  for (const [keyword, rule] of Object.entries(schema)) {
    switch (keyword) {
      case "description":
        break;
      case "$ref": {
        const name = String(rule).replace("#/$defs/", "");
        const target = defs[name];
        if (isObject(target)) check(target, value, at, defs, errors);
        else errors.push(`${at}: no definition ${name}`);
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
          if (!isObject(value) || !Object.hasOwn(value, name)) errors.push(`${at}: ${name} is required`);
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
      case "items":
        if (Array.isArray(value) && isObject(rule)) {
          for (const [index, item] of value.entries()) check(rule, item, `${at}[${index}]`, defs, errors);
        }
        break;
      case "uniqueItems":
        if (rule === true && Array.isArray(value)) {
          const seen = new Set(value.map((item) => JSON.stringify(item)));
          if (seen.size !== value.length) errors.push(`${at}: items repeat`);
        }
        break;
      case "minLength":
        if (typeof value === "string" && [...value].length < Number(rule)) errors.push(`${at}: too short`);
        break;
      case "maxLength":
        if (typeof value === "string" && [...value].length > Number(rule)) errors.push(`${at}: too long`);
        break;
      case "pattern":
        if (typeof value === "string" && !new RegExp(String(rule), "u").test(value)) {
          errors.push(`${at}: ${JSON.stringify(value)} does not match ${String(rule)}`);
        }
        break;
      case "minimum":
        if (typeof value === "number" && value < Number(rule)) errors.push(`${at}: below ${String(rule)}`);
        break;
      case "maximum":
        if (typeof value === "number" && value > Number(rule)) errors.push(`${at}: above ${String(rule)}`);
        break;
      case "maxItems":
        if (Array.isArray(value) && value.length > Number(rule)) errors.push(`${at}: too many items`);
        break;
      default:
        errors.push(`${at}: the keyword ${keyword} is not read here`);
    }
  }
}

/** crates/wonderd/src/lib.rs tests::validate_http_contract */
export function validateHttpContract(definition: string, value: unknown): void {
  const authority: unknown = JSON.parse(repositoryFile("packages/protocol/schemas/wonder-http-v1.json"));
  const defs = isObject(authority) && isObject(authority["$defs"]) ? authority["$defs"] : {};
  const errors: string[] = [];
  check({ $ref: `#/$defs/${definition}` }, value, definition, defs, errors);
  assert.deepStrictEqual(errors, [], `${definition}: ${JSON.stringify(value)}`);
}
