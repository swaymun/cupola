// Shapes of what a client that runs on its own clock asked and was answered (FORMAT.md, "Browser
// shapes"): from the raw recordings of every host one browser spec started, one line per distinct
// (transport, method or route, outcome) with the merged shape of its params and answer.
//
//   bun tests/oracle/tools/shapes.ts --raw <dir> --name browser-<spec> [--out tests/oracle]
import * as FS from "node:fs";
import * as Path from "node:path";

import { GROUPS, groupOfHttp, groupOfRpc, useRoutes } from "./groups.ts";
import { BARRIER_HEADER, line, type Json, type Rec } from "./normalize.ts";
import { hostRoutes, REPO } from "./routes.ts";

useRoutes(hostRoutes());

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
}
const raw = flag("raw");
const name = flag("name");
if (raw === undefined || name === undefined) {
  console.error("usage: shapes.ts --raw <dir> --name <file-stem> [--out <dir>]");
  process.exit(2);
}
const out = Path.resolve(flag("out") ?? Path.join(REPO, "tests/oracle"));

/** A shape: a type name (or several joined by `|`), `{"[]": shape}` for an array, or an object of shapes. */
type Shape = string | { [key: string]: Shape };

const volatileKey = (key: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(key) || /^[0-9a-f]{16,}$/i.test(key) || /^\d+$/.test(key) ? "<key>" : key;

function shapeOf(value: Json | undefined): Shape {
  if (value === undefined) return "absent";
  if (value === null) return "null";
  if (Array.isArray(value)) return { "[]": value.map(shapeOf).reduce<Shape>(merge, "empty") };
  if (typeof value === "object") {
    const fields: { [key: string]: Shape } = {};
    for (const [key, item] of Object.entries(value)) {
      const named = volatileKey(key);
      fields[named] = named in fields ? merge(fields[named]!, shapeOf(item)) : shapeOf(item);
    }
    return fields;
  }
  return typeof value;
}

const types = (shape: string) => shape.split("|");
function merge(a: Shape, b: Shape): Shape {
  if (typeof a === "string" && typeof b === "string") {
    return [...new Set([...types(a), ...types(b)])].filter((type) => type !== "empty").sort().join("|") || "empty";
  }
  if (typeof a === "string") return a === "empty" ? b : { ...asObject(b), "<also>": merge(a, (asObject(b)["<also>"] as string) ?? "empty") };
  if (typeof b === "string") return merge(b, a);
  if ("[]" in a !== "[]" in b) return { "<either>": "array|object" };
  const merged: { [key: string]: Shape } = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    merged[key] = key in a && key in b ? merge(a[key]!, b[key]!) : merge(a[key] ?? b[key]!, "absent");
  }
  return merged;
}
const asObject = (shape: Shape) => shape as { [key: string]: Shape };

interface Entry {
  group: string;
  key: Rec;
  request: Shape;
  answer: Shape;
}
const entries = new Map<string, Entry>();
const add = (group: string, key: Rec, request: Json | undefined, answer: Json | undefined) => {
  if (!(GROUPS as ReadonlyArray<string>).includes(group)) return;
  const id = line({ group, ...key });
  const entry = entries.get(id);
  if (entry === undefined) entries.set(id, { group, key, request: shapeOf(request), answer: shapeOf(answer) });
  else {
    entry.request = merge(entry.request, shapeOf(request));
    entry.answer = merge(entry.answer, shapeOf(answer));
  }
};

const files = FS.existsSync(raw)
  ? FS.readdirSync(raw)
      .filter((file) => file.startsWith("rec-") && file.endsWith(".jsonl"))
      .sort()
  : [];
for (const file of files) {
  const connections = new Map<number, string>();
  const pending = new Map<string, { method: string; params: Rec | null }>();
  for (const text of FS.readFileSync(Path.join(raw, file), "utf8").split("\n")) {
    if (text.trim() === "") continue;
    const record = JSON.parse(text) as Rec;
    const connection = record.connection as number;
    if (record.kind === "connection.open") connections.set(connection, String(record.transport));
    else if (record.kind === "rpc.call") {
      pending.set(`${connection}\u0000${JSON.stringify(record.id)}`, {
        method: String(record.method),
        params: (record.params as Rec | null) ?? null,
      });
    } else if (record.kind === "rpc.result" || record.kind === "rpc.error") {
      const call = pending.get(`${connection}\u0000${JSON.stringify(record.id)}`);
      if (call === undefined) continue;
      const transport = connections.get(connection) ?? "rpc";
      const http = record.http as Rec | undefined;
      if (call.method === "http.request" && call.params !== null) {
        const inner = groupOfHttp(String(call.params.method), String(call.params.path));
        let body: Json | undefined;
        try {
          body = typeof call.params.body === "string" ? (JSON.parse(call.params.body) as Json) : undefined;
        } catch {
          body = "text";
        }
        add(
          groupOfRpc(call.method, call.params),
          { kind: "shape", transport, method: "http.request", route: inner.route, outcome: http === undefined ? "error" : Number(http.status) },
          body,
          http === undefined ? (record.error as Json) : ((http.body as Rec | null)?.json as Json | undefined),
        );
      } else {
        add(
          groupOfRpc(call.method, call.params),
          { kind: "shape", transport, method: call.method, outcome: record.kind === "rpc.error" ? Number((record.error as Rec).code) : "result" },
          call.params,
          (record.kind === "rpc.error" ? record.error : record.result) as Json,
        );
      }
    } else if (record.kind === "rpc.notify") {
      const params = record.params as Rec | null;
      const method = String(record.method);
      add(method.startsWith("terminal.") ? "terminal" : "events", { kind: "shape", transport: connections.get(connection) ?? "rpc", notify: method }, undefined, method === "terminal.output" ? { ...params, data: "<output>" } : params);
    } else if (record.kind === "http") {
      if (BARRIER_HEADER in ((record.requestHeaders as Rec | undefined) ?? {})) continue;
      const found = groupOfHttp(String(record.method), String(record.path));
      add(
        found.group,
        { kind: "shape", transport: "http", caller: record.caller!, route: found.route, outcome: Number(record.status) },
        ((record.requestBody as Rec | null)?.json as Json | undefined) ?? undefined,
        ((record.responseBody as Rec | null)?.json as Json | undefined) ?? undefined,
      );
    }
  }
}

const byGroup = new Map<string, string[]>();
for (const entry of entries.values()) {
  const lines = byGroup.get(entry.group) ?? [];
  lines.push(line({ ...entry.key, group: entry.group, request: entry.request as Json, answer: entry.answer as Json }));
  byGroup.set(entry.group, lines);
}
let count = 0;
for (const [group, lines] of byGroup) {
  FS.mkdirSync(Path.join(out, group), { recursive: true });
  FS.writeFileSync(Path.join(out, group, `${name}.shapes.jsonl`), lines.sort().join("\n") + "\n");
  count += lines.length;
}
console.log(`${name}: ${count} shapes in ${byGroup.size} groups from ${files.length} host run(s)`);
