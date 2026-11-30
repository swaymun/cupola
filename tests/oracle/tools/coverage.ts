// Writes tests/oracle/COVERAGE.md: every non-chat RPC method (docs/protocol/RPC.md) and every
// non-chat route of the host's route table, with the number of recorded calls, and each gap with
// its reason (gaps.json). Fails when a route or method has no group, or a gap has no reason.
//
//   bun tests/oracle/tools/coverage.ts [--check] [--scenarios <dir>] [--no-write]
//
// `--check` fails when COVERAGE.md is stale. `--scenarios` counts the scenario files of another
// folder (a second run written elsewhere) and `--no-write` only prints the summary.
import * as FS from "node:fs";
import * as Path from "node:path";

import { GROUPS, httpGroup, rpcGroup, useRoutes, routeOf } from "./groups.ts";
import { hostRoutes, REPO, rpcMethods, servedRpcMethods } from "./routes.ts";

const ORACLE = Path.join(REPO, "tests/oracle");
const scenariosAt = process.argv.indexOf("--scenarios");
/** Where the scenario files are; gaps.json and COVERAGE.md always live in tests/oracle. */
const SCENARIOS = scenariosAt < 0 ? ORACLE : Path.resolve(process.argv[scenariosAt + 1]!);
const routes = hostRoutes();
useRoutes(routes);

/** A replayable scenario file; `*.shapes.jsonl` (FORMAT.md, "Browser shapes") is not counted. */
const isScenario = (name: string) => name.endsWith(".jsonl") && !name.endsWith(".shapes.jsonl");

interface Gaps {
  /** Why a whole group has no scenario. */
  readonly groups: Record<string, string>;
  /** Why a route (`METHOD /template`) or RPC method has no recorded call. */
  readonly items: Record<string, string>;
  /** Reasons by pattern, for families of routes with one cause. */
  readonly patterns: ReadonlyArray<{ readonly match: string; readonly reason: string }>;
  /**
   * Why a scenario file (`<group>/<name>`) that only the Rust sources can repeat (`cargo-*`,
   * `contract-*`) has no driver scenario: a replay against the TypeScript host cannot run it.
   */
  readonly rustOnly?: Record<string, string>;
  /**
   * Rust tests (the name `cargo test` prints) whose recording a driver scenario replaced, and what
   * of the test a client cannot do.
   */
  readonly replaced?: Record<string, { readonly by: ReadonlyArray<string>; readonly leftOut?: string }>;
}
const gaps = JSON.parse(FS.readFileSync(Path.join(ORACLE, "gaps.json"), "utf8")) as Gaps;

interface Count {
  calls: number;
  ok: number;
}
const byRoute = new Map<string, Count>();
const byMethod = new Map<string, Count>();
const byGroup = new Map<string, { records: number; scenarios: Set<string> }>();
const bump = (map: Map<string, Count>, key: string, ok: boolean) => {
  const count = map.get(key) ?? { calls: 0, ok: 0 };
  count.calls += 1;
  if (ok) count.ok += 1;
  map.set(key, count);
};

/** RPC.md writes `{deviceId}` where the route table writes `{device_id}`: compare without names. */
const shape = (route: string) => route.replace(/\{[^}]*\}/g, "{}");
const routeByShape = new Map(routes.map((route) => [shape(`${route.method} ${route.path}`), `${route.method} ${route.path}`]));
const methodRoute = new Map<string, string>();
for (const method of rpcMethods()) {
  if (method.route === null) continue;
  const found = routeByShape.get(shape(method.route));
  if (found === undefined) throw new Error(`RPC.md names a route the host does not serve: ${method.route}`);
  methodRoute.set(method.name, found);
}

let scenarioCount = 0;
let recordCount = 0;
for (const group of FS.readdirSync(SCENARIOS).sort()) {
  const folder = Path.join(SCENARIOS, group);
  if (!FS.statSync(folder).isDirectory() || group === "tools" || group === "crypto") continue;
  for (const file of FS.readdirSync(folder).filter(isScenario).sort()) {
    scenarioCount += 1;
    const pending = new Map<string, { method: string; route: string | null }>();
    for (const text of FS.readFileSync(Path.join(folder, file), "utf8").split("\n")) {
      if (text === "") continue;
      const record = JSON.parse(text) as Record<string, any>;
      recordCount += 1;
      const tally = byGroup.get(record.group) ?? { records: 0, scenarios: new Set<string>() };
      tally.records += 1;
      tally.scenarios.add(`${group}/${file}`);
      byGroup.set(record.group, tally);
      if (record.kind === "http") {
        const route = record.route ?? routeOf(record.method, record.path);
        // 101 is a socket the host accepted.
        if (route !== null) bump(byRoute, route, record.status >= 101 && record.status < 400);
      } else if (record.kind === "call") {
        pending.set(`${record.conn}\u0000${JSON.stringify(record.id)}`, {
          method: record.method,
          route: record.method === "http.request" ? (record.route ?? null) : (methodRoute.get(record.method) ?? null),
        });
      } else if (record.kind === "result" || record.kind === "error") {
        const call = pending.get(`${record.conn}\u0000${JSON.stringify(record.id)}`);
        if (call === undefined) continue;
        const ok =
          record.kind === "result" && (record.http === undefined || (record.http.status >= 200 && record.http.status < 400));
        bump(byMethod, call.method, record.kind === "result");
        if (call.route !== null) bump(byRoute, call.route, ok);
      }
    }
  }
}

const reasonFor = (key: string): string | undefined => {
  if (gaps.items[key] !== undefined) return gaps.items[key];
  return gaps.patterns.find((pattern) => new RegExp(pattern.match).test(key))?.reason;
};

const problems: string[] = [];
interface Row {
  readonly group: string;
  readonly item: string;
  readonly calls: number;
  readonly ok: number;
  readonly gap: string;
}
const rows: Row[] = [];
let chatRoutes = 0;
for (const route of routes) {
  const key = `${route.method} ${route.path}`;
  const group = httpGroup(route.method === "ANY" ? "GET" : route.method, route.path);
  if (group === null) {
    problems.push(`No group for route ${key}: add a rule to tests/oracle/tools/groups.ts`);
    continue;
  }
  if (group === "chat") {
    chatRoutes += 1;
    continue;
  }
  const count = byRoute.get(key) ?? { calls: 0, ok: 0 };
  const reason = count.calls === 0 ? reasonFor(key) : count.ok === 0 ? (reasonFor(key) ?? "") : "";
  if (count.calls === 0 && reason === undefined) problems.push(`No recorded call and no reason for ${key}: add it to tests/oracle/gaps.json`);
  rows.push({ group, item: key, calls: count.calls, ok: count.ok, gap: reason ?? "" });
}
let chatMethods = 0;
const documented = rpcMethods();
for (const name of servedRpcMethods()) {
  if (!documented.some((method) => method.name === name)) problems.push(`The host serves ${name}, which RPC.md's table does not list`);
}
for (const method of documented) {
  const group = rpcGroup(method.name);
  if (group === null) {
    problems.push(`No group for RPC method ${method.name}: add a rule to tests/oracle/tools/groups.ts`);
    continue;
  }
  if (group === "chat") {
    chatMethods += 1;
    continue;
  }
  const count = byMethod.get(method.name) ?? { calls: 0, ok: 0 };
  const reason = count.calls === 0 ? reasonFor(method.name) : count.ok === 0 ? (reasonFor(method.name) ?? "") : "";
  if (count.calls === 0 && reason === undefined) problems.push(`No recorded call and no reason for ${method.name}: add it to tests/oracle/gaps.json`);
  rows.push({ group, item: method.name, calls: count.calls, ok: count.ok, gap: reason ?? "" });
}
for (const group of GROUPS) {
  const has =
    FS.existsSync(Path.join(SCENARIOS, group)) &&
    FS.readdirSync(Path.join(SCENARIOS, group)).some(isScenario);
  if (!has && gaps.groups[group] === undefined) problems.push(`Group ${group} has no scenario and no gap line in tests/oracle/gaps.json`);
}
/** Scenario files a client cannot replay: recorded from a Rust test or the Rust example client. */
const rustOnly: string[] = [];
const scenarioIds = new Set<string>();
for (const group of GROUPS) {
  const folder = Path.join(SCENARIOS, group);
  if (!FS.existsSync(folder)) continue;
  for (const name of FS.readdirSync(folder).filter(isScenario).sort()) {
    const id = `${group}/${name.slice(0, -".jsonl".length)}`;
    scenarioIds.add(id);
    if (!/^(cargo|contract)-/.test(name)) continue;
    rustOnly.push(id);
    if (gaps.rustOnly?.[id] === undefined) {
      problems.push(`${id} was recorded from the Rust host's own tests and has no reason: give the reason under "rustOnly" in tests/oracle/gaps.json`);
    }
  }
}
for (const id of Object.keys(gaps.rustOnly ?? {})) {
  if (!scenarioIds.has(id)) problems.push(`gaps.json gives a reason for ${id}, which is not a scenario file: remove it from "rustOnly"`);
}
for (const [test, entry] of Object.entries(gaps.replaced ?? {})) {
  for (const by of entry.by) {
    if (!scenarioIds.has(by)) problems.push(`gaps.json says ${by} replaced the Rust test ${test}, but there is no such scenario file: correct "replaced" in tests/oracle/gaps.json`);
  }
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}

const covered = rows.filter((row) => row.calls > 0).length;
const answered = rows.filter((row) => row.ok > 0).length;
const percent = (part: number) => `${((100 * part) / rows.length).toFixed(1)}%`;
const lines: string[] = [];
lines.push("# Oracle coverage");
lines.push("");
lines.push("Generated by `bun tests/oracle/tools/coverage.ts` from the scenario files, the frozen route table");
lines.push("(`tests/oracle/tools/host-routes.json`) and the method table of `docs/protocol/RPC.md`. Do not");
lines.push("edit by hand; reasons for gaps live in `gaps.json`.");
lines.push("");
lines.push(`- Non-chat RPC methods and routes: **${rows.length}** (${rows.filter((row) => !row.item.includes(" ")).length} methods, ${rows.filter((row) => row.item.includes(" ")).length} routes).`);
lines.push(`- Recorded at least once: **${covered}** (**${percent(covered)}**). With at least one success answer (2xx/3xx or an RPC result): ${answered} (${percent(answered)}).`);
lines.push(`- Outside this oracle (the conversation product, which the fork's own server provides): ${chatRoutes} routes and ${chatMethods} methods; \`tools/groups.ts\` names them.`);
lines.push(`- Scenario files: ${scenarioCount}; records: ${recordCount}.`);
lines.push(`- Scenario files a client cannot replay (recorded from the Rust host's own tests): **${rustOnly.length}**, each with its reason under "Not replayed by a client".`);
lines.push("");
lines.push("A call counts for the RPC method it used and for the route it reached: directly over HTTP, through");
lines.push("`http.request` in the sealed channel, or as the fixed route of a routed method. `ok` counts calls");
lines.push("the host answered with success; a row with calls but no `ok` records refusals only, and says why.");
lines.push("");
lines.push("## Groups");
lines.push("");
lines.push("| Group | Scenario files | Records | Methods and routes | Recorded | Gap |");
lines.push("| --- | ---: | ---: | ---: | ---: | --- |");
for (const group of GROUPS) {
  const folder = Path.join(SCENARIOS, group);
  const files = FS.existsSync(folder) ? FS.readdirSync(folder).filter(isScenario).length : 0;
  const mine = rows.filter((row) => row.group === group);
  lines.push(
    `| ${group} | ${files} | ${byGroup.get(group)?.records ?? 0} | ${mine.length} | ${mine.filter((row) => row.calls > 0).length} | ${gaps.groups[group] ?? ""} |`,
  );
}
lines.push("");
lines.push("Records are counted by each record's own `group`; a scenario file also holds the pairing and");
lines.push("sign-in records it needed, which count for `pairing`, `sealed` and `rpc-core`.");
lines.push("");
lines.push("## Methods and routes");
lines.push("");
lines.push("| Group | Method or route | Calls | ok | Gap or note |");
lines.push("| --- | --- | ---: | ---: | --- |");
const order = new Map(GROUPS.map((group, index) => [group as string, index]));
for (const row of [...rows].sort((a, b) => (order.get(a.group) ?? 99) - (order.get(b.group) ?? 99))) {
  lines.push(`| ${row.group} | \`${row.item}\` | ${row.calls} | ${row.ok} | ${row.gap} |`);
}
lines.push("");
lines.push("## Not recorded");
lines.push("");
for (const row of rows.filter((entry) => entry.calls === 0)) lines.push(`- \`${row.item}\` (${row.group}): ${row.gap}`);
lines.push("");
lines.push("## Not replayed by a client");
lines.push("");
lines.push("These scenario files were recorded while one of the Rust host's own tests, or the Rust example");
lines.push("client, ran. The test set its host up from inside, so no client can repeat them. They stay as");
lines.push("a record of what that host answered.");
lines.push("");
for (const id of rustOnly) lines.push(`- \`${id}\`: ${gaps.rustOnly?.[id] ?? ""}`);
lines.push("");
lines.push("## Rust tests replaced by driver scenarios");
lines.push("");
lines.push("Each of these tests was once a `cargo-*` recording. A driver scenario now makes the same requests as");
lines.push("a client, so it replays against Cupola's host.");
lines.push("\"Left out\" is what the test did that no client can.");
lines.push("");
lines.push("| Rust test | Driver scenario | Left out |");
lines.push("| --- | --- | --- |");
for (const [test, entry] of Object.entries(gaps.replaced ?? {})) {
  lines.push(`| \`${test}\` | ${entry.by.map((by) => `\`${by}\``).join(", ")} | ${entry.leftOut ?? ""} |`);
}
lines.push("");
const text = lines.join("\n");
const target = Path.join(ORACLE, "COVERAGE.md");
if (process.argv.includes("--check")) {
  if (!FS.existsSync(target) || FS.readFileSync(target, "utf8") !== text) {
    console.error("tests/oracle/COVERAGE.md is stale: run bun tests/oracle/tools/coverage.ts");
    process.exit(1);
  }
} else if (!process.argv.includes("--no-write")) {
  FS.writeFileSync(target, text);
}
console.log(`coverage: ${covered}/${rows.length} (${percent(covered)}) recorded, ${answered} with a success answer`);
