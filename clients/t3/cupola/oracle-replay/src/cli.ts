// The differential harness every port unit lands through. Usage: ../oracle-replay --help.
import { spawn, spawnSync } from "node:child_process";
import * as FS from "node:fs";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";

import { GROUPS } from "../../../../../tests/oracle/tools/groups.ts";
import { REPO } from "../../../../../tests/oracle/tools/routes.ts";
import { allScenarios, platformSkip, type Scenario } from "../../../../../tests/oracle/tools/scenario.ts";
import "../../../../../tests/oracle/tools/scenarios/index.ts";
import { compare } from "./diff.ts";
import { decide, groupTable, scenarioTable, type ScenarioResult } from "./gate.ts";
import { readInventory } from "./inventory.ts";
import { formatKnown, loadKnown, type KnownDifference } from "./known.ts";
import { readRegistry, writeRegistry } from "./registry.ts";
import { replayScenario, type Target } from "./run.ts";

const USAGE = `usage: clients/t3/cupola/oracle-replay/oracle-replay --target ts [options]

Replays the recorded scenarios in tests/oracle against Cupola's host and compares what a client
sees, normalized with tests/oracle/tools, with what was recorded. Prints the pass rate per scenario
and per group, and a field-by-field diff of every scenario that differs.

  --target ts          Cupola's TypeScript host (clients/t3/cupola/server, started by bin/ts-host);
                       the only target
  --ts-host FILE       start this launcher instead of bin/ts-host, with the same environment (a
                       packaged host: scripts/windows/package-check); a \`cupola\` beside it is the supervisor
  --gate               fail if a ported group is below 100%, a known difference is stale, or a
                       module.json is wrong. Unported groups are reported and do not fail.
  --only GROUP[/NAME]  replay only that group's scenarios, or that one scenario
  --diff-lines N       lines of diff printed per differing scenario (default 80; 0 for all)
  --all-diffs          also print diffs of scenarios in unported groups
  --work DIR           scratch folder (default clients/t3/.check/oracle-replay/ts)
  --write-known-difference GROUP/NAME --reason TEXT
                       replay that scenario and write its diff to
                       tests/oracle/known-differences/GROUP/NAME.diff (lead units only: check-port-hygiene)

A group is ported when clients/t3/cupola/modules/<group>/module.json says {"group": "<group>", "ported": true}.
ORACLE_REPLAY_MUTATE=<group> plants a bug: one field of that group's first answer in each scenario is
changed before comparison, and the run must then fail.
Exit: 0 pass, 1 the gate failed, 2 usage or setup.`;

function fail(message: string): never {
  console.error(`oracle-replay: ${message}`);
  process.exit(2);
}

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(`--${name}`);
const option = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) fail(`--${name} needs a value`);
  return value;
};
if (flag("help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
const KNOWN_FLAGS = ["target", "gate", "only", "diff-lines", "all-diffs", "work", "ts-host", "write-known-difference", "reason"];
for (const arg of args) {
  if (arg.startsWith("--") && !KNOWN_FLAGS.includes(arg.slice(2))) fail(`unknown option ${arg} (see --help)`);
}
const targetName = option("target");
if (targetName === "rust") {
  fail("--target rust: the Rust host was retired, so nothing can be replayed against it. Cupola's TypeScript host is the only target: --target ts");
}
if (targetName !== "ts") fail("--target ts is required (see --help)");
const only = option("only");
const diffLines = Number(option("diff-lines") ?? "80");
if (!Number.isInteger(diffLines) || diffLines < 0) fail("--diff-lines needs a whole number");
const writeKnown = option("write-known-difference");
const reason = option("reason");
if (writeKnown !== undefined && (reason === undefined || reason.trim() === "")) {
  fail("--write-known-difference needs --reason TEXT");
}
const mutateGroup = process.env.ORACLE_REPLAY_MUTATE?.trim() || undefined;
if (mutateGroup !== undefined && !(GROUPS as ReadonlyArray<string>).includes(mutateGroup)) {
  fail(`ORACLE_REPLAY_MUTATE=${mutateGroup} is not a group id (${GROUPS.join(" ")})`);
}

const oracleDir = Path.join(REPO, "tests/oracle");
const knownDir = Path.join(oracleDir, "known-differences");
const t3Dir = Path.join(REPO, "clients/t3");
const work = Path.resolve(option("work") ?? Path.join(t3Dir, ".check/oracle-replay", targetName));
FS.mkdirSync(work, { recursive: true });

const drivers = new Map<string, Scenario>(allScenarios().map((entry) => [`${entry.group}/${entry.name}`, entry]));
const inventory = readInventory(oracleDir, GROUPS, new Set(drivers.keys()));
const selected = inventory.scenarios.filter(
  (scenario) => only === undefined || only === scenario.id || only === scenario.group,
);
if (selected.length === 0) fail(`--only ${only} matches no scenario in tests/oracle`);
if (writeKnown !== undefined && drivers.get(writeKnown) === undefined) {
  fail(`--write-known-difference ${writeKnown}: no such driver scenario`);
}

/** The pinned Node a TypeScript host runs with; the launcher's PATH holds system tools only. */
function nodeBinary(): string {
  const given = process.env.CUPOLA_ORACLE_NODE;
  if (given !== undefined && given !== "") return given;
  const found = spawnSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();
  if (found === "") fail("node is not on PATH: source clients/t3/scripts/toolchain.sh and run t3_use_toolchain first");
  return found;
}

function makeTarget(): Target {
  const tsHost = option("ts-host");
  if (tsHost !== undefined && !FS.existsSync(tsHost)) fail(`--ts-host ${tsHost} does not exist`);
  return {
    name: "ts",
    binary: Path.resolve(tsHost ?? Path.join(import.meta.dirname, "../bin/ts-host")),
    env: { CUPOLA_ORACLE_NODE: nodeBinary() },
  };
}
const target = makeTarget();

/**
 * Whether the TypeScript host serves the Rust host's contract at all, asked once: a host that is
 * up but does not answer `GET /healthz` can start no scenario, and waiting for it once per
 * scenario would only take longer to say so. Returns why not, or nothing when it does.
 */
async function hostContractMissing(): Promise<string | undefined> {
  const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-oracle-probe-"));
  const port = await new Promise<number>((resolve, reject) => {
    const server = Net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port: free } = server.address() as Net.AddressInfo;
      server.close(() => resolve(free));
    });
  });
  FS.mkdirSync(Path.join(root, "home"), { recursive: true });
  const log = FS.openSync(Path.join(root, "host.log"), "a");
  const child = spawn(target.binary, [], {
    env: {
      PATH: "/usr/bin:/bin",
      HOME: Path.join(root, "home"),
      LANG: "C.UTF-8",
      WONDER_DATA_DIR: Path.join(root, "daemon"),
      WONDER_LISTEN_ADDR: `127.0.0.1:${port}`,
      WONDER_LOOPBACK_CAPABILITY: "probe",
      ...target.env,
    },
    stdio: ["ignore", log, log],
  });
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const status = (path: string) =>
    fetch(`http://127.0.0.1:${port}${path}`).then(
      (response) => response.status,
      () => undefined,
    );
  try {
    const deadline = Date.now() + 120_000;
    for (;;) {
      if (child.exitCode !== null) {
        return `the TypeScript host exited at start: ${FS.readFileSync(Path.join(root, "host.log"), "utf8").trim().split("\n").slice(-5).join(" | ")}`;
      }
      const health = await status("/healthz");
      if (health === 200) return undefined;
      // T3's own readiness descriptor (cupola/server/src/server.ts): the server is up.
      if (health !== undefined && (await status("/.well-known/t3/environment")) === 200) {
        return `the TypeScript host is up but answers GET /healthz with ${health}: it does not serve the Rust host's routes yet`;
      }
      if (Date.now() > deadline) return "the TypeScript host did not answer within 120 s";
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    child.kill();
    await exited;
    FS.closeSync(log);
    FS.rmSync(root, { recursive: true, force: true });
  }
}

const readLines = (file: string): string[] => FS.readFileSync(file, "utf8").split("\n");
const startedAt = Date.now();
console.log(`== oracle replay: target ${target.name} (${Path.relative(REPO, target.binary)})`);
if (mutateGroup !== undefined) console.log(`ORACLE_REPLAY_MUTATE=${mutateGroup}: one answer of ${mutateGroup} is changed in each scenario that has one`);

const missingContract = await hostContractMissing();
if (missingContract !== undefined) console.log(`no scenario was started: ${missingContract}`);

const results: ScenarioResult[] = [];
const mutations: string[] = [];
for (const scenario of selected) {
  const scenarioWork = Path.join(work, "scenarios", scenario.group, scenario.name);
  if (scenario.source === "rust-test") {
    results.push({
      scenario,
      comparison: undefined,
      note: "recorded from the Rust host's own tests: no client can repeat it against another host",
    });
    continue;
  }
  const elsewhere = platformSkip(drivers.get(scenario.id)!);
  if (elsewhere !== undefined) {
    results.push({ scenario, comparison: undefined, note: elsewhere, otherPlatform: true });
    console.log(`skipped ${scenario.id}: ${elsewhere}`);
    continue;
  }
  if (missingContract !== undefined) {
    results.push({ scenario, comparison: compare(readLines(scenario.file), []), note: missingContract });
    continue;
  }
  const replay = await replayScenario(drivers.get(scenario.id)!, target, scenarioWork, mutateGroup);
  if (replay.mutated !== undefined) mutations.push(`${scenario.id}: ${replay.mutated}`);
  const comparison = compare(readLines(scenario.file), replay.lines);
  FS.writeFileSync(Path.join(scenarioWork, "diff.txt"), comparison.text === "" ? "" : `${comparison.text}\n`);
  results.push({ scenario, comparison, note: replay.error });
  console.log(
    `replayed ${scenario.id}: ${comparison.matched}/${comparison.expected} records in ${replay.milliseconds} ms` +
      (replay.error === undefined ? "" : ` (stopped: ${replay.error})`),
  );
}

const registry = readRegistry(Path.join(t3Dir, "cupola", "modules"), GROUPS);
writeRegistry(Path.join(work, "ported-groups.json"), registry, GROUPS);
let known = new Map<string, KnownDifference>();
const setupFailures: string[] = [...inventory.problems, ...registry.problems];
try {
  known = loadKnown(knownDir);
} catch (error) {
  setupFailures.push(error instanceof Error ? error.message : String(error));
}
// With --only, a known difference of a scenario outside the selection is not judged.
const judged = new Map([...known].filter(([id]) => only === undefined || selected.some((scenario) => scenario.id === id) || !inventory.scenarios.some((scenario) => scenario.id === id)));
const verdict = decide({
  groups: GROUPS.filter((group) => only === undefined || selected.some((scenario) => scenario.group === group)),
  results,
  ported: new Set(registry.ported.keys()),
  known: judged,
});
const failures = [...setupFailures, ...verdict.failures];

if (writeKnown !== undefined) {
  const row = verdict.scenarios.find((entry) => entry.id === writeKnown);
  if (row === undefined) fail(`--write-known-difference ${writeKnown} is outside --only ${only}`);
  if (row.diff.trim() === "") fail(`${writeKnown} replays the same as its recording: there is no difference to write`);
  const file = Path.join(knownDir, `${writeKnown}.diff`);
  FS.mkdirSync(Path.dirname(file), { recursive: true });
  FS.writeFileSync(file, formatKnown(reason!, row.diff));
  console.log(`wrote ${Path.relative(REPO, file)}`);
  process.exit(0);
}

const gating = flag("gate");
const portedGroups = new Set(verdict.groups.filter((row) => row.ported).map((row) => row.group));
console.log("");
console.log(scenarioTable(verdict.scenarios));
console.log("");
console.log(groupTable(verdict.groups));
console.log("");
for (const row of verdict.scenarios) {
  if (row.status !== "FAIL") continue;
  if (!portedGroups.has(row.group) && !flag("all-diffs")) continue;
  const lines = row.diff.split("\n").filter((line) => line !== "");
  const shown = diffLines === 0 ? lines : lines.slice(0, diffLines);
  console.log(`--- ${row.id}: recorded (tests/oracle/${row.id}.jsonl)`);
  console.log(`+++ ${row.id}: replayed against ${target.name}${row.why === undefined ? "" : ` (${row.why})`}`);
  for (const line of shown) console.log(line.length > 2000 ? `${line.slice(0, 2000)} …` : line);
  if (shown.length < lines.length) {
    console.log(`… ${lines.length - shown.length} more lines: ${Path.relative(REPO, Path.join(work, "scenarios", row.id, "diff.txt"))}`);
  }
  console.log("");
}
for (const row of verdict.scenarios) {
  if (row.status === "known") console.log(`${row.id}: ${row.why}`);
}
const notReplayed = verdict.scenarios.filter((row) => row.status === "not replayed");
// One line per reason: the Rust host's own tests, and each operating system's own scenarios.
const reasons = new Map<string, number>();
for (const row of notReplayed) reasons.set(row.why ?? "", (reasons.get(row.why ?? "") ?? 0) + 1);
for (const [why, count] of reasons) console.log(`not replayed: ${count} scenario(s) ${why}`);
if (inventory.shapes.length > 0 && only === undefined) {
  console.log(`not replayed: ${inventory.shapes.length} browser shape files (*.shapes.jsonl are merged shapes, not transcripts: tests/oracle/FORMAT.md)`);
}
// The whole registry, whatever --only selected.
const portedNames = GROUPS.filter((group) => registry.ported.has(group));
const unportedNames = GROUPS.filter((group) => !registry.ported.has(group));
console.log(`ported groups (${portedNames.length}): ${portedNames.join(" ") || "none"}`);
console.log(`unported groups (${unportedNames.length}): ${unportedNames.join(" ") || "none"}`);
for (const line of mutations) console.log(`MUTATED ${line}`);

const replayedRows = verdict.scenarios.filter((row) => row.status !== "not replayed");
const passedRows = replayedRows.filter((row) => row.status === "pass" || row.status === "known");
console.log(
  `oracle replay (${target.name}): ${passedRows.length}/${replayedRows.length} replayed scenarios pass, ` +
    `${notReplayed.length} not replayed, in ${Math.round((Date.now() - startedAt) / 1000)} s`,
);
FS.writeFileSync(
  Path.join(work, "report.json"),
  JSON.stringify({ target: target.name, gate: gating, failures, mutations, scenarios: verdict.scenarios.map(({ diff: _diff, ...row }) => row), groups: verdict.groups }, null, 2) + "\n",
);

if (mutateGroup !== undefined && mutations.length === 0) {
  fail(`ORACLE_REPLAY_MUTATE=${mutateGroup} changed nothing: no replayed scenario has an answer of that group`);
}
if (failures.length > 0) {
  const stream = gating ? console.error : console.log;
  stream(`${gating ? "oracle replay FAILED" : "would fail --gate"} (${failures.length}):`);
  for (const line of failures) stream(`  ${line}`);
  if (gating) process.exit(1);
} else if (gating) {
  console.log("oracle replay: gate passed");
}
process.exit(0);
