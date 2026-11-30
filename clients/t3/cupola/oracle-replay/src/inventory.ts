// What is in tests/oracle: every scenario file, and how (or whether) it can be replayed.
import * as FS from "node:fs";
import * as Path from "node:path";

export type Source =
  /** Recorded by the scripted driver (tests/oracle/tools/scenarios): replayed by driving it again. */
  | "driver"
  /** Recorded while one of the retired Rust host's own tests or the RPC example client ran: no client can repeat it. */
  | "rust-test";

export interface ScenarioFile {
  /** `<group>/<name>`. */
  readonly id: string;
  readonly group: string;
  readonly name: string;
  readonly file: string;
  readonly source: Source;
}

export interface Inventory {
  readonly scenarios: ReadonlyArray<ScenarioFile>;
  /** Browser shape files: merged shapes, not transcripts (FORMAT.md, "Browser shapes"); never replayed. */
  readonly shapes: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<string>;
}

export function readInventory(
  oracleDir: string,
  groups: ReadonlyArray<string>,
  driverIds: ReadonlySet<string>,
): Inventory {
  const scenarios: ScenarioFile[] = [];
  const shapes: string[] = [];
  const problems: string[] = [];
  for (const group of groups) {
    const folder = Path.join(oracleDir, group);
    if (!FS.existsSync(folder)) continue;
    for (const entry of FS.readdirSync(folder).sort()) {
      if (entry.endsWith(".shapes.jsonl")) shapes.push(`${group}/${entry}`);
      else if (entry.endsWith(".jsonl")) {
        const name = entry.slice(0, -".jsonl".length);
        const id = `${group}/${name}`;
        scenarios.push({ id, group, name, file: Path.join(folder, entry), source: driverIds.has(id) ? "driver" : "rust-test" });
      }
    }
  }
  const recorded = new Set(scenarios.map((scenario) => scenario.id));
  for (const id of driverIds) {
    if (!recorded.has(id)) problems.push(`driver scenario ${id} has no recording (tests/oracle/${id}.jsonl): recordings are fixed and cannot be made again, so remove the scenario`);
  }
  return { scenarios, shapes, problems };
}
