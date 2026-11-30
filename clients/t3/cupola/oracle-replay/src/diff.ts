// Compares a scenario's recorded lines with a replay's, record by record, and prints what differs
// field by field. The text is deterministic (it is built from normalized records only), so a known
// difference can be committed as this text and compared exactly (known.ts).

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Rec = { [key: string]: Json };

export interface Comparison {
  readonly expected: number;
  readonly observed: number;
  /** Records present, equal and in the same order on both sides. */
  readonly matched: number;
  /** Matched and expected records per `group` field, for the per-group record rate. */
  readonly byGroup: ReadonlyMap<string, { matched: number; expected: number }>;
  /** Empty when the two sides are the same. */
  readonly text: string;
}

/** A record without its position: an added or missing record must not change every later line. */
function body(line: string): { key: string; record: Rec } {
  const record = JSON.parse(line) as Rec;
  const { n: _position, ...rest } = record;
  return { key: JSON.stringify(rest), record: rest };
}

function label(record: Rec): string {
  const what =
    record.kind === "http"
      ? `${String(record.method)} ${String(record.path)}`
      : record.kind === "helper"
        ? `to ${String(record.to)}`
        : record.method === undefined
          ? String(record.conn ?? "")
          : `${String(record.conn ?? "")} ${String(record.method)}`.trim();
  return `${String(record.kind)} ${what}`.trim() + ` [${String(record.group)}]`;
}

/** Every leaf of a value by path (`result.devices[0].label`); an empty container is its own leaf. */
function leaves(value: Json, path: string, out: Map<string, string>): void {
  if (Array.isArray(value) && value.length > 0) {
    value.forEach((item, index) => leaves(item, `${path}[${index}]`, out));
  } else if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0) {
    for (const key of Object.keys(value).sort()) leaves(value[key]!, path === "" ? key : `${path}.${key}`, out);
  } else {
    out.set(path, JSON.stringify(value));
  }
}

function fieldDiff(expected: Rec, observed: Rec): string[] {
  const left = new Map<string, string>();
  const right = new Map<string, string>();
  leaves(expected, "", left);
  leaves(observed, "", right);
  const lines: string[] = [];
  for (const path of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    if (left.get(path) === right.get(path)) continue;
    if (left.has(path)) lines.push(`-  ${path}: ${left.get(path)}`);
    if (right.has(path)) lines.push(`+  ${path}: ${right.get(path)}`);
  }
  return lines;
}

/** The longest common subsequence of two key lists, as index pairs. */
function align(left: ReadonlyArray<string>, right: ReadonlyArray<string>): Array<[number, number]> {
  const rows = left.length + 1;
  const columns = right.length + 1;
  const table = new Uint32Array(rows * columns);
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i * columns + j] =
        left[i] === right[j]
          ? table[(i + 1) * columns + j + 1]! + 1
          : Math.max(table[(i + 1) * columns + j]!, table[i * columns + j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) pairs.push([i++, j++]);
    else if (table[(i + 1) * columns + j]! >= table[i * columns + j + 1]!) i += 1;
    else j += 1;
  }
  return pairs;
}

export function compare(expectedLines: ReadonlyArray<string>, observedLines: ReadonlyArray<string>): Comparison {
  const expected = expectedLines.filter((line) => line.trim() !== "").map(body);
  const observed = observedLines.filter((line) => line.trim() !== "").map(body);
  const pairs = align(
    expected.map((entry) => entry.key),
    observed.map((entry) => entry.key),
  );
  const byGroup = new Map<string, { matched: number; expected: number }>();
  const count = (record: Rec, matched: boolean) => {
    const group = String(record.group);
    const entry = byGroup.get(group) ?? { matched: 0, expected: 0 };
    entry.expected += 1;
    if (matched) entry.matched += 1;
    byGroup.set(group, entry);
  };
  const matchedExpected = new Set(pairs.map(([left]) => left));
  expected.forEach((entry, index) => count(entry.record, matchedExpected.has(index)));

  const out: string[] = [];
  let i = 0;
  let j = 0;
  for (const [nextI, nextJ] of [...pairs, [expected.length, observed.length] as [number, number]]) {
    // Between two matched records: what the recording has here and what the replay has here.
    const missing = expected.slice(i, nextI);
    const extra = observed.slice(j, nextJ);
    let paired = 0;
    while (
      paired < missing.length &&
      paired < extra.length &&
      missing[paired]!.record.kind === extra[paired]!.record.kind
    ) {
      out.push(`@@ record ${i + paired + 1} differs: ${label(missing[paired]!.record)}`);
      out.push(...fieldDiff(missing[paired]!.record, extra[paired]!.record));
      paired += 1;
    }
    for (let index = paired; index < missing.length; index += 1) {
      out.push(`@@ record ${i + index + 1} is missing from the replay: ${label(missing[index]!.record)}`);
      out.push(`-  ${missing[index]!.key}`);
    }
    for (let index = paired; index < extra.length; index += 1) {
      out.push(`@@ the replay has a record the recording lacks, before record ${nextI + 1}: ${label(extra[index]!.record)}`);
      out.push(`+  ${extra[index]!.key}`);
    }
    i = nextI + 1;
    j = nextJ + 1;
  }
  return {
    expected: expected.length,
    observed: observed.length,
    matched: pairs.length,
    byGroup,
    text: out.join("\n"),
  };
}

/** The share of a scenario that replayed the same, as a whole percent that is 100 only when nothing differs. */
export function percent(matched: number, expected: number, observed: number): number {
  const whole = Math.max(expected, observed);
  if (whole === 0) return 100;
  if (matched === expected && matched === observed) return 100;
  return Math.min(99, Math.floor((matched * 100) / whole));
}
