// The verdict: per scenario, per group, and whether the gate passes. Pure, so it is tested without a host.
import type { Comparison } from "./diff.ts";
import { percent } from "./diff.ts";
import type { ScenarioFile } from "./inventory.ts";
import { judge, type KnownDifference } from "./known.ts";

export interface ScenarioResult {
  readonly scenario: ScenarioFile;
  /** `undefined`: not replayed against this target. */
  readonly comparison: Comparison | undefined;
  /** Why the replay stopped early, or why it was not replayed. */
  readonly note: string | undefined;
  /** Not replayed because only another operating system can drive it (the scenario's `platform`). */
  readonly otherPlatform?: boolean;
}

export type ScenarioStatus = "pass" | "known" | "FAIL" | "not replayed";

export interface ScenarioRow {
  readonly id: string;
  readonly group: string;
  readonly source: string;
  readonly status: ScenarioStatus;
  readonly percent: number | undefined;
  readonly matched: number;
  readonly expected: number;
  readonly why: string | undefined;
  readonly diff: string;
  readonly otherPlatform: boolean;
}

export interface GroupRow {
  readonly group: string;
  readonly ported: boolean;
  readonly replayed: number;
  readonly passed: number;
  readonly known: number;
  readonly notReplayed: number;
  /** Matched and recorded records over this group's replayed scenarios. */
  readonly matched: number;
  readonly expected: number;
  readonly percent: number | undefined;
  readonly result: "pass" | "FAIL" | "unported" | "nothing replayed" | "other platform";
}

export interface Verdict {
  readonly scenarios: ReadonlyArray<ScenarioRow>;
  readonly groups: ReadonlyArray<GroupRow>;
  /** Everything that fails the gate, one line each. Empty: the gate passes. */
  readonly failures: ReadonlyArray<string>;
}

export interface GateInput {
  readonly groups: ReadonlyArray<string>;
  readonly results: ReadonlyArray<ScenarioResult>;
  /** Groups that must be at 100%. */
  readonly ported: ReadonlySet<string>;
  /** Known differences by scenario id. */
  readonly known: ReadonlyMap<string, KnownDifference>;
}

export function decide(input: GateInput): Verdict {
  const failures: string[] = [];
  const ids = new Set(input.results.map((result) => result.scenario.id));
  for (const id of input.known.keys()) {
    if (!ids.has(id)) failures.push(`known difference ${id}.diff names no recorded scenario: delete it`);
  }
  const scenarios: ScenarioRow[] = input.results.map(({ scenario, comparison, note, otherPlatform }) => {
    const base = { id: scenario.id, group: scenario.group, source: scenario.source, otherPlatform: otherPlatform === true };
    if (comparison === undefined) {
      return { ...base, status: "not replayed", percent: undefined, matched: 0, expected: 0, why: note, diff: "" };
    }
    const verdict = judge(comparison.text, input.known.get(scenario.id));
    const rate = percent(comparison.matched, comparison.expected, comparison.observed);
    const counts = { matched: comparison.matched, expected: comparison.expected, diff: comparison.text };
    if (verdict.status === "same") {
      // A replay that stopped early cannot be the same as its recording unless the recording is empty.
      return { ...base, ...counts, status: note === undefined ? "pass" : "FAIL", percent: rate, why: note };
    }
    if (verdict.status === "known") {
      // A known difference is a difference in what the host answered, never a replay that did not run.
      if (note !== undefined) {
        return { ...base, ...counts, status: "FAIL", percent: rate, why: `${note}; a known difference covers only a replay that ran to its end` };
      }
      return { ...base, ...counts, status: "known", percent: rate, why: `known difference: ${verdict.reason}` };
    }
    return { ...base, ...counts, status: "FAIL", percent: rate, why: note === undefined ? verdict.why : `${verdict.why}; ${note}` };
  });

  const groups: GroupRow[] = input.groups.map((group) => {
    const own = scenarios.filter((row) => row.group === group);
    const replayed = own.filter((row) => row.status !== "not replayed");
    const passed = replayed.filter((row) => row.status === "pass" || row.status === "known").length;
    const matched = replayed.reduce((sum, row) => sum + row.matched, 0);
    const expected = replayed.reduce((sum, row) => sum + row.expected, 0);
    const ported = input.ported.has(group);
    const complete = replayed.length > 0 && passed === replayed.length;
    // Every scenario of the group is for another operating system (the macOS-only groups on Linux):
    // that box cannot judge the port, and says so instead of failing or passing it.
    const elsewhere = replayed.length === 0 && own.length > 0 && own.every((row) => row.otherPlatform);
    const result: GroupRow["result"] = !ported
      ? "unported"
      : elsewhere
        ? "other platform"
        : replayed.length === 0
          ? "nothing replayed"
          : complete
            ? "pass"
            : "FAIL";
    if (ported) {
      for (const row of replayed) {
        if (row.status === "FAIL") failures.push(`${row.id}: ${row.why ?? "differs"}`);
      }
      if (replayed.length === 0 && !elsewhere) {
        failures.push(
          own.length === 0
            ? `${group} is declared ported but tests/oracle/${group}/ holds no scenario`
            : `${group} is declared ported but none of its ${own.length} scenario(s) can be replayed against this host: ` +
              `they were recorded from the Rust host's own tests. A lead unit must add a driver scenario (tests/oracle/tools/scenarios)`,
        );
      }
    }
    return {
      group,
      ported,
      replayed: replayed.length,
      passed,
      known: replayed.filter((row) => row.status === "known").length,
      notReplayed: own.length - replayed.length,
      matched,
      expected,
      // The share of recorded records that replayed the same; below 100 with a pass when a known difference covers the rest.
      percent:
        replayed.length === 0
          ? undefined
          : matched === expected && complete
            ? 100
            : Math.min(99, expected === 0 ? 0 : Math.floor((matched * 100) / expected)),
      result,
    };
  });
  // A known difference that no longer occurs is stale wherever it is, ported group or not.
  for (const row of scenarios) {
    if (input.known.has(row.id) && row.status === "FAIL" && row.diff.trim() === "" && !failures.some((line) => line.startsWith(`${row.id}:`))) {
      failures.push(`${row.id}: ${row.why ?? "its known difference no longer occurs"}`);
    }
    if (input.known.has(row.id) && row.status === "not replayed") {
      failures.push(`known difference ${row.id}.diff is for a scenario that is not replayed: delete it`);
    }
  }
  return { scenarios, groups, failures };
}

const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - text.length));

export function scenarioTable(rows: ReadonlyArray<ScenarioRow>): string {
  const width = Math.max(8, ...rows.map((row) => row.id.length));
  const lines = [`${pad("scenario", width)}  source     records    pass  result`];
  for (const row of rows) {
    const replayed = row.status !== "not replayed";
    lines.push(
      `${pad(row.id, width)}  ${pad(row.source, 9)}  ${pad(replayed ? `${row.matched}/${row.expected}` : "-", 9)}  ${pad(replayed ? `${row.percent}%` : "-", 4)}  ${row.status}`,
    );
  }
  return lines.join("\n");
}

export function groupTable(rows: ReadonlyArray<GroupRow>): string {
  const lines = [`${pad("group", 20)}  ${pad("ported", 6)}  scenarios  records    pass  known  not replayed  result`];
  for (const row of rows) {
    lines.push(
      [
        pad(row.group, 20),
        pad(row.ported ? "yes" : "no", 6),
        pad(row.replayed === 0 ? "-" : `${row.passed}/${row.replayed}`, 9),
        pad(row.replayed === 0 ? "-" : `${row.matched}/${row.expected}`, 9),
        pad(row.percent === undefined ? "-" : `${row.percent}%`, 4),
        pad(String(row.known), 5),
        pad(String(row.notReplayed), 12),
        row.result === "unported" ? (row.percent === undefined ? "unported" : `unported (${row.percent}%)`) : row.result,
      ].join("  "),
    );
  }
  return lines.join("\n");
}
