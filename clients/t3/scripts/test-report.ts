#!/usr/bin/env node
/**
 * Reads the Vitest JSON reports check.sh collects and decides whether the upstream suites pass.
 *
 *   node scripts/test-report.ts <reports dir> [--write-summary <file>]
 *
 * <reports dir> holds one `<suite>.json` per suite (Vitest's `--reporter=json`) and `<suite>.exit`
 * with the runner's exit code. A suite is `upstream` unless its name starts with `cupola-`.
 *
 * known-failures.json lists upstream tests that cannot pass in our environment, each with the
 * exact error and the reason. Rules, so the list can never hide a regression or go stale:
 *   - a failed test that is not listed fails the check and is named;
 *   - a listed test marked `"expect": "fail"` that now passes fails the check (remove the entry);
 *   - a listed test marked `"expect": "flaky"` may pass or fail;
 *   - a listed test that no longer exists fails the check (remove the entry);
 *   - a suite whose runner failed without a failed test (a crash, a config error) fails the check;
 *   - a suite that ran no tests fails the check;
 *   - our own tests (cupola-*) have no allowance at all.
 */
import * as FS from "node:fs";
import * as Path from "node:path";

interface KnownFailure {
  readonly suite: string;
  readonly file: string;
  readonly test: string;
  readonly expect: "fail" | "flaky";
  readonly error: string;
  readonly reason: string;
}
interface Counts {
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  files: number;
  seconds: number;
}

const root = Path.resolve(import.meta.dirname, "..");
const reportsDir = Path.resolve(process.argv[2] ?? "");
const summaryIndex = process.argv.indexOf("--write-summary");
const summaryFile = summaryIndex === -1 ? undefined : process.argv[summaryIndex + 1];
if (!process.argv[2] || !FS.existsSync(reportsDir)) {
  console.error("usage: test-report.ts <reports dir> [--write-summary <file>]");
  process.exit(2);
}

const known: Array<KnownFailure> = JSON.parse(
  FS.readFileSync(Path.join(root, "known-failures.json"), "utf8"),
).failures;
const key = (suite: string, file: string, test: string) => `${suite}\n${file}\n${test}`;
const knownByKey = new Map(known.map((entry) => [key(entry.suite, entry.file, entry.test), entry]));
const seenKnown = new Set<string>();

const problems: Array<string> = [];
const tolerated: Array<string> = [];
const perSuite = new Map<string, Counts>();
const suites = FS.readdirSync(reportsDir)
  .filter((name) => name.endsWith(".exit"))
  .map((name) => name.slice(0, -".exit".length))
  .sort();

for (const suite of suites) {
  const exit = Number(FS.readFileSync(Path.join(reportsDir, `${suite}.exit`), "utf8").trim());
  const counts: Counts = { passed: 0, failed: 0, skipped: 0, todo: 0, files: 0, seconds: 0 };
  perSuite.set(suite, counts);
  const reportFile = Path.join(reportsDir, `${suite}.json`);
  if (!FS.existsSync(reportFile)) {
    problems.push(`${suite}: the test runner exited ${exit} and wrote no report; see ${suite}.log`);
    continue;
  }
  const report = JSON.parse(FS.readFileSync(reportFile, "utf8"));
  const suiteRoot = FS.readFileSync(Path.join(reportsDir, `${suite}.dir`), "utf8").trim();
  let unexplained = 0;
  for (const file of report.testResults ?? []) {
    counts.files += 1;
    counts.seconds += Math.max(0, (file.endTime ?? 0) - (file.startTime ?? 0)) / 1000;
    const relative = Path.relative(suiteRoot, file.name);
    const tests: Array<{ fullName: string; status: string; failureMessages?: Array<string> }> =
      file.assertionResults ?? [];
    if (file.status === "failed" && !tests.some((test) => test.status === "failed")) {
      // The file failed without a failed test: it did not load, or a beforeAll/afterAll hook threw
      // (Vitest then reports the hook's tests as skipped). Listed as the test "(file)".
      const id = key(suite, relative, "(file)");
      const allowance = suite.startsWith("cupola-") ? undefined : knownByKey.get(id);
      counts.failed += 1;
      if (allowance) {
        seenKnown.add(id);
        tolerated.push(`${suite}: ${relative} (whole file; known: ${allowance.reason})`);
      } else {
        unexplained += 1;
        problems.push(
          `${suite}: ${relative} FAILED outside a test (load error or a beforeAll/afterAll hook): ${String(file.message ?? "").split("\n")[0] || `see ${suite}.log`}`,
        );
      }
    } else if (file.status !== "failed" && knownByKey.get(key(suite, relative, "(file)"))?.expect === "fail") {
      seenKnown.add(key(suite, relative, "(file)"));
      problems.push(`${suite}: ${relative} runs now but is listed in known-failures.json; remove the entry`);
    }
    for (const test of tests) {
      const id = key(suite, relative, test.fullName);
      const allowance = suite.startsWith("cupola-") ? undefined : knownByKey.get(id);
      if (allowance) seenKnown.add(id);
      if (test.status === "passed") {
        counts.passed += 1;
        if (allowance?.expect === "fail") {
          problems.push(
            `${suite}: ${relative} > ${test.fullName} passes now but is listed in known-failures.json; remove the entry`,
          );
        }
      } else if (test.status === "failed") {
        counts.failed += 1;
        if (allowance) {
          tolerated.push(`${suite}: ${relative} > ${test.fullName} (known: ${allowance.reason})`);
        } else {
          unexplained += 1;
          const first = (test.failureMessages?.[0] ?? "").split("\n")[0];
          problems.push(`${suite}: ${relative} > ${test.fullName} FAILED: ${first}`);
        }
      } else if (test.status === "todo") counts.todo += 1;
      else counts.skipped += 1;
    }
  }
  if (counts.passed + counts.failed === 0) problems.push(`${suite}: ran no tests`);
  if (exit !== 0 && counts.failed === 0) {
    problems.push(`${suite}: the test runner exited ${exit} with no failed test; see ${suite}.log`);
  }
}
for (const entry of known) {
  if (!suites.includes(entry.suite)) continue; // that suite was not part of this run
  if (!seenKnown.has(key(entry.suite, entry.file, entry.test))) {
    problems.push(
      `known-failures.json lists ${entry.suite}: ${entry.file} > ${entry.test}, which no longer exists; remove the entry`,
    );
  }
}

const total = (filter: (suite: string) => boolean): Counts => {
  const sum: Counts = { passed: 0, failed: 0, skipped: 0, todo: 0, files: 0, seconds: 0 };
  for (const [suite, counts] of perSuite) {
    if (!filter(suite)) continue;
    for (const name of Object.keys(sum) as Array<keyof Counts>) sum[name] += counts[name];
  }
  return sum;
};
const line = (label: string, counts: Counts) =>
  `${label.padEnd(34)} ${String(counts.files).padStart(4)} files  ${String(counts.passed).padStart(6)} passed  ${String(counts.failed).padStart(3)} failed  ${String(counts.skipped + counts.todo).padStart(4)} skipped`;
const isServer = (suite: string) => suite === "server";
const isPackage = (suite: string) => !isServer(suite) && !suite.startsWith("cupola-");
const isOurs = (suite: string) => suite.startsWith("cupola-");
const out: Array<string> = [];
for (const [suite, counts] of perSuite) out.push(line(`  ${suite}`, counts));
out.push(
  line("T3 server tests", total(isServer)),
  line(`T3 package tests (${suites.filter(isPackage).length} packages)`, total(isPackage)),
  line("Cupola tests", total(isOurs)),
  `known failures tolerated: ${tolerated.length}${tolerated.length > 0 ? `\n${tolerated.map((entry) => `  ${entry}`).join("\n")}` : ""}`,
);
if (problems.length > 0) out.push(`PROBLEMS (${problems.length}):`, ...problems.map((problem) => `  ${problem}`));
console.log(out.join("\n"));
if (summaryFile) FS.writeFileSync(summaryFile, `${out.join("\n")}\n`);
process.exit(problems.length === 0 ? 0 : 1);
