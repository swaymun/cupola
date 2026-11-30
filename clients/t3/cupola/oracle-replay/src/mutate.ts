// A planted bug, to prove the replay catches one: ORACLE_REPLAY_MUTATE=<group> changes one field
// of the first answer of that group in each replayed scenario, before normalization, as if the
// host had answered differently.
import { groupOfHttp, groupOfRpc } from "../../../../../tests/oracle/tools/groups.ts";
import { BARRIER_HEADER, BARRIER_ID } from "../../../../../tests/oracle/tools/normalize.ts";
import type { Json, RawRecord } from "./observations.ts";

type Fields = { [key: string]: Json };
const fields = (value: Json | undefined): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;

type Leaf = "boolean" | "string" | "number";

/** Changes the first leaf of type `kind` in place (keys in sorted order) and returns its path. */
function flipLeaf(value: Json, path: string, kind: Leaf): string | undefined {
  const entries: Array<[number | string, Json]> = Array.isArray(value)
    ? value.map((item, index) => [index, item])
    : Object.keys(fields(value) ?? {})
        .sort()
        .map((key) => [key, fields(value)![key]!]);
  for (const [key, item] of entries) {
    const at = typeof key === "number" ? `${path}[${key}]` : path === "" ? key : `${path}.${key}`;
    if (typeof item === kind) {
      const next: Json = typeof item === "boolean" ? !item : typeof item === "number" ? item + 1 : `${String(item)}-mutated`;
      (value as { [key: string | number]: Json })[key] = next;
      return at;
    }
    const deeper = flipLeaf(item, at, kind);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

/**
 * Changes one leaf in place and returns its path. A boolean first, then a string, then a number:
 * a number may be a clock reading, which the normalizer would hide again.
 */
export function flipFirstLeaf(value: Json, path: string): string | undefined {
  for (const kind of ["boolean", "string", "number"] as const) {
    const changed = flipLeaf(value, path, kind);
    if (changed !== undefined) return changed;
  }
  return undefined;
}

/** The group a raw answer belongs to, as the normalizer will file it; `undefined` for anything else. */
function answerGroup(record: RawRecord): string | undefined {
  if (record.kind === "http") {
    if (BARRIER_HEADER in (fields(record.requestHeaders) ?? {})) return undefined;
    return groupOfHttp(String(record.method), String(record.path)).group;
  }
  if (record.kind !== "rpc.result" || typeof record.method !== "string") return undefined;
  if (typeof record.id === "string" && record.id.startsWith(BARRIER_ID)) return undefined;
  const http = fields(record.http);
  return groupOfRpc(record.method, http === undefined ? null : { method: http.method!, path: http.path! });
}

/** Mutates the first answer of `group` among `records`; returns what it changed, or nothing if no answer is of that group. */
export function mutate(records: RawRecord[], group: string): string | undefined {
  for (const record of records) {
    if (answerGroup(record) !== group) continue;
    const where =
      record.kind === "http"
        ? ([["responseBody", record.responseBody]] as const)
        : ([
            ["result", record.result],
            ["http.body", fields(record.http)?.body],
          ] as const);
    for (const [name, value] of where) {
      if (value === undefined) continue;
      const path = flipFirstLeaf(value, name);
      if (path !== undefined) return `${record.kind} seq ${record.seq} (${String(record.method)}${record.kind === "http" ? ` ${String(record.path)}` : ""}): ${path}`;
    }
    if (typeof record.status === "number") {
      record.status += 1;
      return `${record.kind} seq ${record.seq} (${String(record.method)} ${String(record.path)}): status`;
    }
  }
  return undefined;
}
