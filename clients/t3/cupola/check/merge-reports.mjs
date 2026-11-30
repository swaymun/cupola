#!/usr/bin/env node
// Merges the Vitest JSON reports of one suite's shards into the single report clients/t3/check.sh's report
// step reads (scripts/test-report.ts keys known failures by suite, so a sharded suite must still be one suite).
//
//   node merge-reports.mjs <out.json> <shard.json>...
//
// Counts add up, test files concatenate, `success` holds only when every shard succeeded, and startTime is
// the earliest. A missing or unreadable shard report is an error: the caller records the suite as failed.
import * as FS from "node:fs";

const [out, ...inputs] = process.argv.slice(2);
if (!out || inputs.length === 0) {
  console.error("usage: merge-reports.mjs <out.json> <shard.json>...");
  process.exit(2);
}

const merge = (a, b, key) => {
  if (a === undefined || a === null) return b;
  if (b === undefined || b === null) return a;
  if (key === "startTime") return Math.min(a, b);
  if (typeof a === "number" && typeof b === "number") return a + b;
  if (typeof a === "boolean" && typeof b === "boolean") return a && b;
  if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  if (typeof a === "object" && typeof b === "object") {
    const merged = { ...a };
    for (const [k, v] of Object.entries(b)) merged[k] = merge(a[k], v, k);
    return merged;
  }
  return a;
};

let report;
for (const input of inputs) {
  let shard;
  try {
    shard = JSON.parse(FS.readFileSync(input, "utf8"));
  } catch (error) {
    console.error(`merge-reports: ${input}: ${error.message}`);
    process.exit(1);
  }
  report = report === undefined ? shard : merge(report, shard, "");
}
FS.writeFileSync(out, JSON.stringify(report));
