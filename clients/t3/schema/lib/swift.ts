// Ports the JSON Schema document to Swift Codable types for the phone (apps/native/Sources/WonderPairing/T3Contracts/).
//
// Mapping:
//   object with properties      -> struct; required fields are non-optional, optional or nullable ones are `T?`.
//                                  Extra keys are ignored, so a newer server's added fields still decode.
//   choice of strings           -> enum with one case per value plus `unknown(String)`.
//   union tagged by a literal   -> indirect enum with one case per member plus `unknown(<tag>:json:)`; a known tag
//                                  with the wrong shape is a decode error, an unknown tag is `unknown`. A member
//                                  T3 itself declares for any other tag, with fields of its own, is `other`.
//   other union                 -> indirect enum tried in order, plus `unknown(T3JSON)`.
//   map, unknown, tuple         -> [String: T], T3JSON, [T3JSON]. An object that also allows other keys keeps
//                                  them in `additionalProperties: [String: T3JSON]`.
//   literals beside an open string -> String.
// Strings that carry dates stay strings: the projection layer owns parsing.
import {
  canonical,
  discriminator,
  isNullSchema as isNull,
  pascal,
  tagValues,
  type Document,
  type Json,
  type Node,
} from "./jsonSchema.ts";

interface TypeRef {
  readonly swift: string;
  readonly nullable: boolean;
}

const KEYWORDS = new Set(
  (
    "associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private " +
    "precedencegroup protocol public rethrows static struct subscript typealias var break case catch continue default " +
    "defer do else fallthrough for guard if in repeat return throw switch where while Any as await false is nil self " +
    "Self super throws true try Type Protocol"
  ).split(" "),
);

function identifier(raw: string, lowerFirst = true): string {
  const words = raw.split(/[^A-Za-z0-9]+/).filter(Boolean);
  let name = words.map((word, index) => (index === 0 ? word : word[0]!.toUpperCase() + word.slice(1))).join("");
  if (name === "") name = "value";
  if (lowerFirst && /^[A-Z][a-z]/.test(name)) name = name[0]!.toLowerCase() + name.slice(1);
  if (/^[0-9]/.test(name)) name = `_${name}`;
  return name;
}

const escape = (name: string) => (KEYWORDS.has(name) ? `\`${name}\`` : name);
const swiftString = (text: string) => JSON.stringify(text);
/** A choice of strings, with or without `"type": "string"` beside it. */
const isStringEnum = (shape: Node) =>
  (shape.type === "string" || shape.type === undefined) &&
  Array.isArray(shape.enum) &&
  shape.enum.every((value) => typeof value === "string");
const asNode = (node: Json): Node => (node !== null && typeof node === "object" && !Array.isArray(node) ? node : {});

export function emitSwift(document: Document, preamble: string): string {
  const defs = document.$defs;
  const declarations = new Map<string, string>(); // Swift name -> source
  const byKey = new Map<string, string>(); // shape key -> Swift name
  const usedNames = new Set<string>(["T3JSON", "T3AnyKey", "T3ContractRoots", "T3ContractsInfo"]);
  const defRefs = new Map<string, TypeRef>();
  // A shape declared once is used wherever it recurs. The name each other place would have given it is kept as
  // a typealias (added last, so it never takes a name a declaration wants): when a pull adds an earlier place
  // with the same shape, the type moves to that place's name and the name the phone's code uses stays valid
  // (v0.1.12: `T3ServerProviderUsageWindowKind` became `T3HttpQuotaAccountWindowsItemKind`).
  const otherNames: Array<readonly [wanted: string, declared: string]> = [];

  const resolve = (node: Json): Json => {
    let current = node;
    for (let hops = 0; hops < 16; hops++) {
      const ref = asNode(current).$ref;
      if (typeof ref !== "string") return current;
      current = defs[ref.replace("#/$defs/", "")]!;
    }
    throw new Error("a $ref chain does not end");
  };

  const reserve = (wanted: string): string => {
    let name = wanted;
    for (let suffix = 2; usedNames.has(name); suffix++) name = `${wanted}${suffix}`;
    usedNames.add(name);
    return name;
  };

  // A union's identity is its tag and known members; the forward-compatible copies of a union
  // (same members plus a catch-all) are the same Swift type, since every Swift union has `unknown`.
  const unionKey = (members: Json[]): string => {
    const tag = discriminator(members, resolve);
    const known = members.filter((member) => !isNull(member) && (tag === undefined || tagValues(resolve(member), tag)));
    return `union:${tag ?? ""}:${known.map((member) => canonical(member)).sort().join("|")}`;
  };

  /** Literals next to an open string (`"script.${string}.run"`, any string): just a string. */
  const isOpenString = (members: Json[]) =>
    members.every((member) => asNode(resolve(member)).type === "string" || isStringEnum(asNode(resolve(member)))) &&
    members.some((member) => !Array.isArray(asNode(resolve(member)).enum));

  const stringValues = (node: Json): string[] | undefined => {
    const shape = asNode(resolve(node));
    if (isStringEnum(shape)) return shape.enum as string[];
    if (Array.isArray(shape.anyOf)) {
      const parts = shape.anyOf.filter((member) => !isNull(member)).map(stringValues);
      if (parts.every((part) => part !== undefined)) return parts.flat() as string[];
    }
    return undefined;
  };

  const shapeKey = (node: Json): string | undefined => {
    const shape = asNode(node);
    if (Array.isArray(shape.anyOf)) {
      const members = shape.anyOf.filter((member) => !isNull(member));
      if (members.length < 2 || isOpenString(members)) return undefined;
      const values = stringValues(node);
      if (values !== undefined) return `enum:${[...new Set(values)].sort().join("|")}`;
      return unionKey(members);
    }
    if (isStringEnum(shape) && (shape.enum as string[]).length >= 2) {
      return `enum:${[...(shape.enum as string[])].sort().join("|")}`;
    }
    if (shape.type === "object" && shape.properties !== undefined) return `struct:${canonical(node)}`;
    return undefined;
  };

  // Defs claim their names first, so an equal anonymous shape reuses the def's name.
  for (const name of Object.keys(defs)) {
    const body = defs[name]!;
    if (typeof asNode(body).$ref === "string") continue;
    const key = shapeKey(body);
    const swift = reserve(`T3${name}`);
    if (key !== undefined && !byKey.has(key)) byKey.set(key, swift);
  }

  const defRef = (name: string): TypeRef => {
    const known = defRefs.get(name);
    if (known !== undefined) return known;
    const body = defs[name]!;
    const swift = `T3${name}`;
    const nullable = Array.isArray(asNode(body).anyOf) && (asNode(body).anyOf as Json[]).some(isNull);
    const key = shapeKey(body);
    if (key !== undefined && byKey.get(key) !== swift) {
      // Same shape as an earlier def: alias it.
      const target = byKey.get(key)!;
      defRefs.set(name, { swift, nullable });
      declarations.set(swift, `public typealias ${swift} = ${target}\n`);
      return { swift, nullable };
    }
    if (key !== undefined) {
      defRefs.set(name, { swift, nullable });
      declare(body, swift);
      return { swift, nullable };
    }
    // An alias or a plain shape: a typealias to what it is.
    defRefs.set(name, { swift, nullable: false });
    const target = typeOf(body, `${swift}Value`);
    const ref = { swift, nullable: target.nullable };
    defRefs.set(name, ref);
    declarations.set(swift, `public typealias ${swift} = ${target.swift}\n`);
    return ref;
  };

  const typeOf = (node: Json, context: string): TypeRef => {
    const shape = asNode(node);
    if (typeof shape.$ref === "string") return defRef(shape.$ref.replace("#/$defs/", ""));
    if (Array.isArray(shape.anyOf)) {
      const members = shape.anyOf.filter((member) => !isNull(member));
      const nullable = members.length < shape.anyOf.length;
      if (members.length === 0) return { swift: "T3JSON", nullable: true };
      if (members.length === 1) {
        const inner = typeOf(members[0]!, context);
        return { swift: inner.swift, nullable: true };
      }
      if (isOpenString(members)) {
        return { swift: "String", nullable };
      }
      return { swift: declare(node, context), nullable };
    }
    if (Array.isArray(shape.enum)) {
      const values = shape.enum;
      if (values.every((value) => typeof value === "string")) {
        return values.length === 1 ? { swift: "String", nullable: false } : { swift: declare(node, context), nullable: false };
      }
      if (values.every((value) => typeof value === "boolean")) return { swift: "Bool", nullable: false };
      if (values.every((value) => typeof value === "number")) {
        return { swift: values.every(Number.isInteger) ? "Int" : "Double", nullable: false };
      }
      return { swift: "T3JSON", nullable: false };
    }
    switch (shape.type) {
      case "string":
        return { swift: "String", nullable: false };
      case "integer":
        return { swift: "Int", nullable: false };
      case "number":
        return { swift: "Double", nullable: false };
      case "boolean":
        return { swift: "Bool", nullable: false };
      case "null":
        return { swift: "T3JSON", nullable: true };
      case "array": {
        if (shape.items === undefined || Array.isArray(shape.prefixItems)) return { swift: "[T3JSON]", nullable: false };
        const element = typeOf(shape.items, `${context}Item`);
        return { swift: `[${element.swift}${element.nullable ? "?" : ""}]`, nullable: false };
      }
      case "object": {
        if (shape.properties !== undefined) return { swift: declare(node, context), nullable: false };
        const extra = shape.additionalProperties;
        if (extra !== undefined && extra !== true && extra !== false) {
          const value = typeOf(extra, `${context}Value`);
          return { swift: `[String: ${value.swift}${value.nullable ? "?" : ""}]`, nullable: false };
        }
        return { swift: "[String: T3JSON]", nullable: false };
      }
      default:
        return { swift: "T3JSON", nullable: false };
    }
  };

  /** Declares a named type for an object, string choice or union; returns its Swift name. */
  const declare = (node: Json, wanted: string): string => {
    const key = shapeKey(node)!;
    const existing = byKey.get(key);
    if (existing !== undefined && declarations.has(existing)) {
      if (existing !== wanted) otherNames.push([wanted, existing]);
      return existing;
    }
    const name = existing ?? reserve(wanted);
    byKey.set(key, name);
    declarations.set(name, ""); // placeholder: recursion sees it as declared
    const shape = asNode(node);
    const values = stringValues(node);
    if (values !== undefined && (Array.isArray(shape.anyOf) || isStringEnum(shape))) {
      declarations.set(name, stringEnum(name, [...new Set(values)]));
    } else if (Array.isArray(shape.anyOf)) {
      declarations.set(name, union(name, shape.anyOf.filter((member) => !isNull(member))));
    } else {
      declarations.set(name, struct(name, shape));
    }
    return name;
  };

  /** T3's struct-with-rest (`allOf` of an open record): keys beyond the fields are data, kept as JSON. */
  const hasRest = (shape: Node) =>
    Array.isArray(shape.allOf) &&
    shape.allOf.some((part) => {
      const extra = asNode(part).additionalProperties;
      return extra !== undefined && extra !== false;
    });

  const struct = (name: string, shape: Node): string => {
    const properties = asNode(shape.properties as Json);
    const required = new Set((shape.required as string[] | undefined) ?? []);
    const rest = hasRest(shape);
    const fields = Object.keys(properties).map((key) => {
      const type = typeOf(properties[key]!, `${name}${pascal(key) || "Value"}`);
      const isRequired = required.has(key);
      return {
        key,
        name: identifier(key),
        base: type.swift,
        optional: !isRequired || type.nullable,
        explicitNull: isRequired && type.nullable,
      };
    });
    const seen = new Set<string>();
    for (const field of fields) {
      let candidate = field.name;
      for (let suffix = 2; seen.has(candidate); suffix++) candidate = `${field.name}${suffix}`;
      field.name = candidate;
      seen.add(candidate);
    }
    const restName = (() => {
      let candidate = "additionalProperties";
      for (let suffix = 2; seen.has(candidate); suffix++) candidate = `additionalProperties${suffix}`;
      return candidate;
    })();
    const lines: string[] = [];
    lines.push(`public struct ${name}: Codable, Sendable, Equatable {`);
    for (const field of fields) {
      lines.push(`    public var ${escape(field.name)}: ${field.base}${field.optional ? "?" : ""}`);
    }
    if (rest) {
      lines.push("    /// Keys beyond the fields above, which this shape allows.");
      lines.push(`    public var ${restName}: [String: T3JSON]`);
    }
    if (fields.length > 0) lines.push("");
    const parameters = fields.map((field) => `${escape(field.name)}: ${field.base}${field.optional ? "? = nil" : ""}`);
    if (rest) parameters.push(`${restName}: [String: T3JSON] = [:]`);
    lines.push(`    public init(${parameters.join(", ")}) {`);
    for (const field of fields) lines.push(`        self.${escape(field.name)} = ${escape(field.name)}`);
    if (rest) lines.push(`        self.${restName} = ${restName}`);
    lines.push("    }");
    if (fields.length > 0) {
      lines.push("");
      lines.push("    private enum CodingKeys: String, CodingKey {");
      for (const field of fields) {
        lines.push(
          field.name === field.key
            ? `        case ${escape(field.name)}`
            : `        case ${escape(field.name)} = ${swiftString(field.key)}`,
        );
      }
      lines.push("    }");
    }
    lines.push("");
    lines.push("    public init(from decoder: any Decoder) throws {");
    if (fields.length > 0) {
      lines.push("        let container = try decoder.container(keyedBy: CodingKeys.self)");
      for (const field of fields) {
        const key = `.${escape(field.name)}`;
        const call = !field.optional
          ? `try container.decode(${field.base}.self, forKey: ${key})`
          : field.explicitNull
            ? `try container.decode(${field.base}?.self, forKey: ${key})`
            : `try container.decodeIfPresent(${field.base}.self, forKey: ${key})`;
        lines.push(`        self.${escape(field.name)} = ${call}`);
      }
    } else {
      lines.push("        _ = try decoder.container(keyedBy: T3AnyKey.self)");
    }
    if (rest) {
      lines.push("        let all = try decoder.container(keyedBy: T3AnyKey.self)");
      lines.push(`        let known: Set<String> = [${fields.map((field) => swiftString(field.key)).join(", ")}]`);
      lines.push(`        var extra: [String: T3JSON] = [:]`);
      lines.push("        for key in all.allKeys where !known.contains(key.stringValue) {");
      lines.push("            extra[key.stringValue] = try all.decode(T3JSON.self, forKey: key)");
      lines.push("        }");
      lines.push(`        self.${restName} = extra`);
    }
    lines.push("    }");
    lines.push("");
    lines.push("    public func encode(to encoder: any Encoder) throws {");
    if (fields.length > 0) {
      lines.push("        var container = encoder.container(keyedBy: CodingKeys.self)");
      for (const field of fields) {
        // Required-but-nullable fields send an explicit null; optional ones are left out when nil.
        const method = field.optional && !field.explicitNull ? "encodeIfPresent" : "encode";
        lines.push(`        try container.${method}(self.${escape(field.name)}, forKey: .${escape(field.name)})`);
      }
    } else {
      lines.push("        _ = encoder.container(keyedBy: T3AnyKey.self)");
    }
    if (rest) {
      lines.push("        var all = encoder.container(keyedBy: T3AnyKey.self)");
      lines.push(`        for (key, value) in ${restName} { try all.encode(value, forKey: T3AnyKey(key)) }`);
    }
    lines.push("    }");
    lines.push("}");
    return `${lines.join("\n")}\n`;
  };

  const caseNames = (raw: string[]): string[] => {
    const seen = new Set<string>(["unknown"]);
    return raw.map((value) => {
      const base = identifier(value);
      let candidate = base === "unknown" ? "unknownValue" : base;
      for (let suffix = 2; seen.has(candidate); suffix++) candidate = `${base}${suffix}`;
      seen.add(candidate);
      return candidate;
    });
  };

  const stringEnum = (name: string, values: string[]): string => {
    const cases = caseNames(values);
    const lines: string[] = [];
    lines.push(`public enum ${name}: Codable, Sendable, Hashable {`);
    for (const label of cases) lines.push(`    case ${escape(label)}`);
    lines.push("    /// A value this build does not know (a newer server).");
    lines.push("    case unknown(String)");
    lines.push("");
    lines.push("    public init(rawValue: String) {");
    lines.push("        switch rawValue {");
    values.forEach((value, index) => lines.push(`        case ${swiftString(value)}: self = .${escape(cases[index]!)}`));
    lines.push("        default: self = .unknown(rawValue)");
    lines.push("        }");
    lines.push("    }");
    lines.push("");
    lines.push("    public var rawValue: String {");
    lines.push("        switch self {");
    values.forEach((value, index) => lines.push(`        case .${escape(cases[index]!)}: ${swiftString(value)}`));
    lines.push("        case .unknown(let value): value");
    lines.push("        }");
    lines.push("    }");
    lines.push("");
    lines.push("    public init(from decoder: any Decoder) throws {");
    lines.push("        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))");
    lines.push("    }");
    lines.push("");
    lines.push("    public func encode(to encoder: any Encoder) throws {");
    lines.push("        var container = encoder.singleValueContainer()");
    lines.push("        try container.encode(rawValue)");
    lines.push("    }");
    lines.push("}");
    return `${lines.join("\n")}\n`;
  };

  /** An object whose fields are all plain (no $ref, choice or union): T3's envelope for an unknown member. */
  const isEnvelope = (node: Json): boolean => {
    const shape = asNode(resolve(node));
    if (shape.type !== "object" || shape.properties === undefined) return false;
    return Object.values(asNode(shape.properties as Json)).every((property) => {
      const field = asNode(property);
      if (field.$ref !== undefined || field.enum !== undefined) return false;
      const members = Array.isArray(field.anyOf) ? field.anyOf.filter((member) => !isNull(member)) : [];
      return members.every((member) => asNode(member).$ref === undefined && asNode(member).enum === undefined);
    });
  };

  /**
   * A later member with an earlier member's tag that only wraps an envelope where the earlier one has a typed
   * union (the stream's unknown-event item): the Swift union already has `unknown` for that, so it is dropped.
   */
  const isCatchAll = (later: Json, earlier: Json): boolean => {
    const laterFields = asNode(asNode(resolve(later)).properties as Json);
    const earlierFields = asNode(asNode(resolve(earlier)).properties as Json);
    return Object.keys(laterFields).some((key) => {
      const typed = asNode(earlierFields[key] ?? null);
      return (typed.$ref !== undefined || typed.anyOf !== undefined) && isEnvelope(laterFields[key]!);
    });
  };

  const requiredCount = (member: Json) => ((asNode(resolve(member)).required as Json[] | undefined) ?? []).length;

  /**
   * A catch-all member that says more than its tag: the tag is a required open string and other fields are
   * required beside it (`ChatUnknownAttachment`: any other `type`, with id, name, mimeType and sizeBytes).
   * A server may send it and T3's own encoder writes it, so the seeded samples can hold one (the first is in
   * v0.1.12's Command samples) and it is a case of its own (`other`), not `unknown`. A catch-all with only
   * the tag (`{ kind: string }`) stays `unknown`.
   */
  const carriesFields = (member: Json, tag: string): boolean => {
    const shape = asNode(resolve(member));
    const required = (shape.required as Json[] | undefined) ?? [];
    const tagField = asNode((asNode(shape.properties as Json)[tag] ?? null) as Json);
    return shape.type === "object" && tagField.type === "string" && required.includes(tag) && required.length > 1;
  };

  const union = (name: string, members: Json[]): string => {
    const tag = discriminator(members, resolve);
    const lines: string[] = [];
    if (tag !== undefined) {
      // One case per member; members sharing a tag value are alternatives tried in order (most required
      // fields first), as T3 sends both shapes (a notification source `background_task` with or without `work`).
      const cases: Array<{ values: string[]; type: string; member: Json }> = [];
      let other: string | undefined;
      for (const member of members) {
        const values = tagValues(resolve(member), tag) ?? [];
        if (values.length === 0) {
          // The catch-all member: `unknown`, or `other` when it has fields of its own.
          if (other === undefined && carriesFields(member, tag)) other = typeOf(member, `${name}Other`).swift;
          continue;
        }
        const earlier = cases.find((entry) => entry.values.some((value) => values.includes(value)));
        if (earlier !== undefined && isCatchAll(member, earlier.member)) continue;
        cases.push({ values, type: typeOf(member, `${name}${pascal(values[0]!)}`).swift, member });
      }
      const allLabels = caseNames([...cases.map((entry) => entry.values[0]!), "other"]);
      const labels = allLabels.slice(0, cases.length);
      const otherLabel = escape(allLabels.at(-1)!);
      const tagLabel = escape(identifier(tag));
      lines.push(`public indirect enum ${name}: Codable, Sendable, Equatable {`);
      cases.forEach((entry, index) => lines.push(`    case ${escape(labels[index]!)}(${entry.type})`));
      if (other !== undefined) {
        lines.push(`    /// Any other \`${tag}\`, in the shape T3 declares for one.`);
        lines.push(`    case ${otherLabel}(${other})`);
      }
      lines.push(`    /// A \`${tag}\` this build does not know (a newer server), kept as JSON.`);
      lines.push(`    case unknown(${tagLabel}: String?, json: T3JSON)`);
      lines.push("");
      lines.push(`    public static let tagKey = ${swiftString(tag)}`);
      lines.push("");
      lines.push("    public init(from decoder: any Decoder) throws {");
      lines.push(`        let tag = try T3AnyKey.tag(${swiftString(tag)}, in: decoder)`);
      lines.push("        switch tag {");
      const allValues = [...new Set(cases.flatMap((entry) => entry.values))];
      for (const value of allValues) {
        const alternatives = cases
          .map((entry, index) => ({ entry, label: labels[index]!, index }))
          .filter(({ entry }) => entry.values.includes(value))
          .sort((a, b) => requiredCount(b.entry.member) - requiredCount(a.entry.member) || a.index - b.index);
        if (alternatives.length === 1) {
          const only = alternatives[0]!;
          lines.push(`        case ${swiftString(value)}: self = .${escape(only.label)}(try ${only.entry.type}(from: decoder))`);
          continue;
        }
        lines.push(`        case ${swiftString(value)}:`);
        alternatives.slice(0, -1).forEach(({ entry, label }) => {
          lines.push(`            if let value = try? ${entry.type}(from: decoder) { self = .${escape(label)}(value); return }`);
        });
        const last = alternatives.at(-1)!;
        lines.push(`            self = .${escape(last.label)}(try ${last.entry.type}(from: decoder))`);
      }
      if (other !== undefined) {
        lines.push("        default:");
        lines.push(`            if let value = try? ${other}(from: decoder) { self = .${otherLabel}(value); return }`);
        lines.push(`            self = .unknown(${tagLabel}: tag, json: try T3JSON(from: decoder))`);
      } else {
        lines.push(`        default: self = .unknown(${tagLabel}: tag, json: try T3JSON(from: decoder))`);
      }
      lines.push("        }");
      lines.push("    }");
      lines.push("");
      lines.push("    public func encode(to encoder: any Encoder) throws {");
      lines.push("        switch self {");
      labels.forEach((label) => lines.push(`        case .${escape(label)}(let value): try value.encode(to: encoder)`));
      if (other !== undefined) lines.push(`        case .${otherLabel}(let value): try value.encode(to: encoder)`);
      lines.push("        case .unknown(_, let json): try json.encode(to: encoder)");
      lines.push("        }");
      lines.push("    }");
      lines.push("}");
      return `${lines.join("\n")}\n`;
    }
    const options = members.map((member, index) => typeOf(member, `${name}Option${index + 1}`));
    const labels = caseNames(
      options.map((option) =>
        option.swift.startsWith("[String:") ? "map" : option.swift.startsWith("[") ? "list" : option.swift.replace(/^T3/, ""),
      ),
    );
    lines.push(`public indirect enum ${name}: Codable, Sendable, Equatable {`);
    options.forEach((option, index) => lines.push(`    case ${escape(labels[index]!)}(${option.swift})`));
    lines.push("    /// A shape this build does not know (a newer server), kept as JSON.");
    lines.push("    case unknown(T3JSON)");
    lines.push("");
    lines.push("    public init(from decoder: any Decoder) throws {");
    options.forEach((option, index) => {
      lines.push(`        if let value = try? ${option.swift}(from: decoder) { self = .${escape(labels[index]!)}(value); return }`);
    });
    lines.push("        self = .unknown(try T3JSON(from: decoder))");
    lines.push("    }");
    lines.push("");
    lines.push("    public func encode(to encoder: any Encoder) throws {");
    lines.push("        switch self {");
    labels.forEach((label) => lines.push(`        case .${escape(label)}(let value): try value.encode(to: encoder)`));
    lines.push("        case .unknown(let json): try json.encode(to: encoder)");
    lines.push("        }");
    lines.push("    }");
    lines.push("}");
    return `${lines.join("\n")}\n`;
  };

  for (const name of Object.keys(defs)) defRef(name);

  const rootLines = Object.entries(document.roots).map(
    ([name, root]) => `        ${swiftString(name)}: (${swiftString(root.direction)}, ${swiftString(root.via)}),`,
  );
  for (const [wanted, declared] of otherNames) {
    if (usedNames.has(wanted)) continue;
    usedNames.add(wanted);
    declarations.set(wanted, `public typealias ${wanted} = ${declared}\n`);
  }
  const body = [...declarations.keys()].sort().map((name) => declarations.get(name)!);
  return [
    preamble,
    "/// What the generator documented: root name -> (read or send, where it crosses the wire).",
    "public enum T3ContractRoots {",
    "    public static let all: [String: (direction: String, via: String)] = [",
    ...rootLines,
    "    ]",
    "",
    "    /// The Swift type of each root, for decoding a value by root name (fixtures, the RPC client).",
    "    public static var types: [String: any Codable.Type] {",
    "        [",
    ...Object.keys(document.roots).map((name) => `            ${swiftString(name)}: T3${name}.self,`),
    "        ]",
    "    }",
    "}",
    "",
    ...body,
  ].join("\n");
}
