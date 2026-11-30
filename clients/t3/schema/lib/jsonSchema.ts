// Builds one JSON Schema document (draft 2020-12) for every root from Effect Schema's own JSON Schema output.
//
// Effect inlines every nested schema. To keep the document readable and to give the Swift port real names,
// each nested schema that is exactly the JSON Schema of an exported contract (same canonical JSON), or of a
// member of an exported tagged union, moves to `$defs` under that name and is replaced by a `$ref`.
// One thing else is changed: an array element that may be skipped is written as nullable (`skippedElements`).
import { Contracts, isSchema, Schema } from "./contracts.ts";
import { ROOTS } from "./roots.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Node = { [key: string]: Json };

/** JSON with sorted keys: equal schemas give equal strings. */
export function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export const isNullSchema = (node: Json) => canonical(node) === '{"type":"null"}';
const nonNull = (members: Json[]) => members.filter((member) => !isNullSchema(member));

/**
 * T3's `ForwardCompatibleArray(X)` (packages/contracts/src/baseSchemas.ts) lets a reader skip an element it cannot
 * read and a writer send `null` for one it cannot encode. Through v0.1.11 its element was `X | undefined`, which
 * Effect writes as `anyOf: [X, {"type":"null"}]`; since v0.1.12 it is `X | Unknown`, written `anyOf: [X, {}]`.
 * What a server sends did not change (an element or `null`), so the "anything" arm of an array's element is
 * written as `null` here: the document, the Swift port (`[T3X?]`) and the wire diff keep describing that wire.
 */
function skippedElements(node: Json): Json {
  if (Array.isArray(node)) return node.map(skippedElements);
  if (node === null || typeof node !== "object") return node;
  const out: Node = {};
  for (const [field, child] of Object.entries(node)) out[field] = skippedElements(child);
  const items = out.items;
  if (out.type === "array" && items !== null && typeof items === "object" && !Array.isArray(items)) {
    const members = items.anyOf;
    if (Array.isArray(members) && members.length >= 2 && members.some((member) => canonical(member) === "{}")) {
      out.items = { ...items, anyOf: members.map((member) => (canonical(member) === "{}" ? { type: "null" } : member)) };
    }
  }
  return out;
}

/** Effect's JSON Schema document for a schema, after `skippedElements`. Throws what Effect throws. */
export function jsonSchemaDocument(schema: unknown): { schema: Json; definitions?: Record<string, Json> } {
  return skippedElements(Schema.toJsonSchemaDocument(schema as never) as unknown as Json) as {
    schema: Json;
    definitions?: Record<string, Json>;
  };
}

export const pascal = (text: string) =>
  text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join("");

/** The string values a union member's `tag` property allows, when it is a literal choice. */
export function tagValues(member: Json, tag: string): string[] | undefined {
  if (member === null || typeof member !== "object" || Array.isArray(member)) return undefined;
  const property = (member.properties as Node | undefined)?.[tag] as Node | undefined;
  if (property === undefined || property.type !== "string" || !Array.isArray(property.enum)) return undefined;
  return property.enum.filter((value): value is string => typeof value === "string");
}

/** The property that tells a union's object members apart: `type`, `kind`, `_tag`, or another shared literal. */
export function discriminator(members: Json[], resolve: (node: Json) => Json = (node) => node): string | undefined {
  const objects = members.map(resolve).filter((member) => !isNullSchema(member));
  if (objects.length < 2) return undefined;
  if (!objects.every((member) => (member as Node)?.type === "object")) return undefined;
  const candidates = new Set<string>(["type", "kind", "_tag"]);
  let overlapping: string | undefined;
  for (const member of objects) for (const key of Object.keys(((member as Node).properties as Node) ?? {})) candidates.add(key);
  for (const tag of candidates) {
    const tagged = objects.filter((member) => tagValues(member, tag) !== undefined);
    // Every member tagged, or all but one catch-all (T3's forward-compatible unions)...
    if (!((tagged.length >= 2 || objects.length === 2) && tagged.length >= objects.length - 1 && tagged.length > 0)) continue;
    // ...preferring a tag where no value names two members. T3 adds a looser second member for a known
    // tag on purpose (the stream's unknown-event item); the first member keeps that value.
    const seen = new Set<string>();
    let disjoint = true;
    for (const member of tagged) {
      for (const value of new Set(tagValues(member, tag))) {
        if (seen.has(value)) disjoint = false;
        seen.add(value);
      }
    }
    if (disjoint) return tag;
    if (overlapping === undefined && seen.size >= 2) overlapping = tag;
  }
  return overlapping;
}

/** Worth a name: an object with fields, a choice of two or more strings, or a real union. */
function isNamedShape(node: Json): boolean {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return false;
  if (node.type === "object" && node.properties && Object.keys(node.properties).length > 0) return true;
  if (node.type === "string" && Array.isArray(node.enum) && node.enum.length >= 2) return true;
  if (Array.isArray(node.anyOf) && nonNull(node.anyOf).length >= 2) return true;
  return false;
}

/** `OrchestrationV2TurnItem` -> `TurnItem`; the Swift port adds the `T3` prefix. */
export function shortName(exportName: string): string {
  return exportName.replace(/^OrchestrationV2/, "").replace(/^Orchestration/, "") || exportName;
}

// The orchestration protocol's own names first, then the plain (not `...Json`) form, then the shortest.
function preferredName(a: string, b: string): string {
  const score = (name: string) =>
    [name.startsWith("OrchestrationV2") ? 0 : 1, name.endsWith("Json") ? 1 : 0, name.length, name] as const;
  const [x, y] = [score(a), score(b)];
  for (let index = 0; index < x.length; index++) {
    if (x[index]! < y[index]!) return a;
    if (x[index]! > y[index]!) return b;
  }
  return a;
}

/** canonical JSON Schema -> export name, for every exported contract schema worth a name. */
function exportNames(): Map<string, string> {
  const byCanonical = new Map<string, string>();
  const unions: Array<[string, Json]> = [];
  for (const name of Object.keys(Contracts).sort()) {
    const value = Contracts[name];
    if (!isSchema(value)) continue;
    let document: { schema: Json };
    try {
      document = jsonSchemaDocument(value);
    } catch {
      continue; // Not representable as JSON Schema (classes, defects): never on the phone's wire.
    }
    if (!isNamedShape(document.schema)) continue;
    const key = canonical(document.schema);
    const existing = byCanonical.get(key);
    byCanonical.set(key, existing === undefined ? name : preferredName(existing, name));
    unions.push([name, document.schema]);
  }
  // Members of exported tagged unions (turn items, events, commands) are not exports themselves, but
  // they repeat across roots: name each `<Union><Tag>` unless an export already names it.
  for (const [name, schema] of unions) {
    const members = (schema as Node).anyOf;
    if (!Array.isArray(members)) continue;
    const tag = discriminator(members);
    if (tag === undefined) continue;
    for (const member of members) {
      const value = tagValues(member, tag)?.[0];
      if (value === undefined) continue;
      const key = canonical(member);
      if (!byCanonical.has(key)) byCanonical.set(key, `${name}${pascal(value)}`);
    }
  }
  return byCanonical;
}

export interface Document {
  readonly $schema: string;
  readonly $comment: string;
  readonly roots: Record<string, { $ref: string; direction: string; via: string }>;
  readonly $defs: Record<string, Json>;
}

export function buildDocument(): Document {
  const names = exportNames();
  const defs = new Map<string, Json>();
  const defCanonical = new Map<string, string>();
  const usedNames = new Map<string, string>(); // short name -> canonical
  const nameOfKey = new Map<string, string>();

  const nameFor = (exportName: string, key: string): string => {
    const byKey = nameOfKey.get(key);
    if (byKey !== undefined) return byKey;
    const base = shortName(exportName);
    let name = base;
    for (let suffix = 2; usedNames.has(name); suffix++) name = `${base}${suffix}`;
    usedNames.set(name, key);
    nameOfKey.set(key, name);
    return name;
  };

  const addDef = (name: string, node: Json, key: string) => {
    const existing = defCanonical.get(name);
    if (existing !== undefined && existing !== key) {
      throw new Error(`two different schemas want the $defs name ${name}`);
    }
    defs.set(name, node);
    defCanonical.set(name, key);
  };

  // Rewrites a subtree bottom-up. `key` is the canonical form of the original subtree (before $refs).
  const rewrite = (node: Json, effectDefs: Map<string, string>): { out: Json; key: string } => {
    if (Array.isArray(node)) {
      const parts = node.map((child) => rewrite(child, effectDefs));
      return { out: parts.map((part) => part.out), key: `[${parts.map((part) => part.key).join(",")}]` };
    }
    if (node === null || typeof node !== "object") return { out: node, key: JSON.stringify(node) };
    const out: Node = {};
    const keyParts: string[] = [];
    for (const field of Object.keys(node).sort()) {
      const child = node[field]!;
      if (field === "$ref" && typeof child === "string") {
        const local = child.replace(/^#\/\$defs\//, "");
        out.$ref = `#/$defs/${effectDefs.get(local) ?? local}`;
        keyParts.push(`${JSON.stringify(field)}:${JSON.stringify(child)}`);
        continue;
      }
      const part = rewrite(child, effectDefs);
      out[field] = part.out;
      keyParts.push(`${JSON.stringify(field)}:${part.key}`);
    }
    const key = `{${keyParts.join(",")}}`;
    const exportName = names.get(key);
    if (exportName !== undefined) {
      const name = nameFor(exportName, key);
      addDef(name, out, key);
      return { out: { $ref: `#/$defs/${name}` }, key };
    }
    // `NullOr(SomeUnion)` flattens to one anyOf with a null member: name the union without it.
    if (Array.isArray(node.anyOf) && Object.keys(node).length === 1 && node.anyOf.some(isNullSchema)) {
      const members = node.anyOf.map((member) => rewrite(member, effectDefs));
      const kept = members.filter((member) => member.key !== '{"type":"null"}');
      const unionKey = `{"anyOf":[${kept.map((member) => member.key).join(",")}]}`;
      const unionName = kept.length >= 2 ? names.get(unionKey) : undefined;
      if (unionName !== undefined) {
        const name = nameFor(unionName, unionKey);
        addDef(name, { anyOf: kept.map((member) => member.out) }, unionKey);
        return { out: { anyOf: [{ $ref: `#/$defs/${name}` }, { type: "null" }] }, key };
      }
    }
    return { out, key };
  };

  const roots: Document["roots"] = {};
  for (const root of ROOTS) {
    const document = jsonSchemaDocument(root.schema);
    // Effect's own $defs (recursive schemas): named after the export they equal, else kept.
    const effectDefs = new Map<string, string>();
    for (const [local, definition] of Object.entries(document.definitions ?? {})) {
      const exportName = names.get(canonical(definition));
      effectDefs.set(local, exportName === undefined ? local.replace(/_+$/, "") : shortName(exportName));
    }
    for (const [local, definition] of Object.entries(document.definitions ?? {})) {
      const name = effectDefs.get(local)!;
      const part = rewrite(definition, effectDefs);
      // A def that is itself an export was replaced by a $ref to itself; keep its body.
      const body = (part.out as Node).$ref === `#/$defs/${name}` ? defs.get(name)! : part.out;
      addDef(name, body, `effect-def:${canonical(definition)}`);
    }
    const part = rewrite(document.schema, effectDefs);
    const ref = (part.out as Node).$ref;
    if (typeof ref === "string" && Object.keys(part.out as Node).length === 1) {
      // The root is itself an export: alias it under the root's name too, unless that is the same name.
      const target = ref.replace("#/$defs/", "");
      if (target !== root.name) addDef(root.name, { $ref: ref }, `alias:${ref}`);
    } else {
      addDef(root.name, part.out, `root:${part.key}`);
    }
    roots[root.name] = { $ref: `#/$defs/${root.name}`, direction: root.direction, via: root.via };
  }

  const sortedDefs: Record<string, Json> = {};
  for (const name of [...defs.keys()].sort()) sortedDefs[name] = defs.get(name)!;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $comment:
      "GENERATED by clients/t3/schema/generate.ts from T3's contracts (clients/t3/upstream/packages/contracts) " +
      "with Effect Schema's toJsonSchemaDocument. Do not edit; rerun the generator.",
    roots,
    $defs: sortedDefs,
  };
}
