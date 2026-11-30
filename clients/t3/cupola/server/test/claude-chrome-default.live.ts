// @effect-diagnostics nodeBuiltinImport:off -- a plain Node driver on purpose: it runs T3's command line against a throwaway host.
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalDate:off
// @effect-diagnostics globalConsole:off
/**
 * LIVE, run by hand, never by check.sh (no test glob matches `*.live.ts`): Cupola passes `--chrome`
 * to every Claude session unless the person's launch arguments opt out. Sends one Claude Haiku
 * message per case on a throwaway host (own base dir and port, throwaway HOME). The agent may call
 * only the read-only `list_connected_browsers`; it opens nothing.
 *
 *   CUPOLA_CHROME_LIVE_CASE=default|no-chrome|chrome-foo|chrome-valid node clients/t3/cupola/server/test/claude-chrome-default.live.ts
 *
 * Prints the `claude` argv found by `ps` while the turn runs, and the agent's report of its
 * mcp__claude-in-chrome tools (and its subagent's, for `default`). Needs the pinned Node and `claude`.
 */
import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";

const T3 = Path.resolve(import.meta.dirname, "../../..");
const CUPOLA_MAIN = Path.join(T3, "cupola/server/src/main.ts");
const T3_BIN = Path.join(T3, "upstream/apps/server/src/bin.ts");
const CASES: Record<string, string> = { default: "", "no-chrome": "--no-chrome", "chrome-foo": "--chrome --foo", "chrome-valid": "--chrome --disable-slash-commands" };
const which = process.env.CUPOLA_CHROME_LIVE_CASE ?? "default";
if (!(which in CASES)) throw new Error(`CUPOLA_CHROME_LIVE_CASE is one of ${Object.keys(CASES).join(", ")}`);
const launchArgs = CASES[which]!;
const TIMEOUT_MS = 300_000;

const realHome = OS.userInfo().homedir;
const scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-live-"));
const home = Path.join(scratch, "home");
const bin = Path.join(scratch, "bin");
const base = Path.join(scratch, "base");
const workspace = Path.join(scratch, "workspace");
for (const dir of [home, bin, Path.join(base, "userdata"), workspace]) FS.mkdirSync(dir, { recursive: true });
FS.symlinkSync(FS.realpathSync(ChildProcess.execFileSync("/usr/bin/which", ["claude"], { encoding: "utf8" }).trim()), Path.join(bin, "claude"));
if (process.platform === "darwin") {
  FS.mkdirSync(Path.join(home, "Library"), { recursive: true });
  FS.symlinkSync(Path.join(realHome, "Library", "Keychains"), Path.join(home, "Library", "Keychains"));
}
FS.writeFileSync(
  Path.join(base, "userdata", "settings.json"),
  JSON.stringify({ providerInstances: { claudeAgent: { driver: "claudeAgent", config: { enabled: true, launchArgs } } } }),
);
const env: Record<string, string> = {
  PATH: [bin, Path.dirname(process.execPath), "/usr/bin", "/bin"].join(Path.delimiter),
  HOME: home,
  USER: OS.userInfo().username,
  LOGNAME: OS.userInfo().username,
  SHELL: "/bin/sh",
  TMPDIR: OS.tmpdir(),
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_OTEL_SDK_DISABLED: "true",
  CUPOLA_UPDATE_URL: "http://127.0.0.1:9/",
};
const port = await new Promise<number>((resolve, reject) => {
  const probe = Net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    probe.close(() => (address !== null && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
  });
});
const logPath = Path.join(scratch, "host.log");
const log = FS.openSync(logPath, "w");
const host = ChildProcess.spawn(process.execPath, [CUPOLA_MAIN, "--base-dir", base, "--port", String(port)], { cwd: scratch, env, stdio: ["ignore", log, log] });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let code = 1;
try {
  const deadline = Date.now() + 120_000;
  while (!FS.readFileSync(logPath, "utf8").includes("CUPOLA_SERVER_READY")) {
    if (host.exitCode !== null) throw new Error(`host exited: ${FS.readFileSync(logPath, "utf8").slice(-2000)}`);
    if (Date.now() > deadline) throw new Error("host did not start");
    await sleep(250);
  }
  console.log(`case ${which}: launch arguments ${JSON.stringify(launchArgs)}; host on 127.0.0.1:${port}, base ${base}`);
  const t3 = (...args: ReadonlyArray<string>) =>
    ChildProcess.spawnSync(process.execPath, [T3_BIN, args[0]!, args[1]!, "--base-dir", base, ...args.slice(2)], { cwd: workspace, env, encoding: "utf8", timeout: TIMEOUT_MS });
  const added = t3("project", "add", "--title", "chrome default", workspace);
  if (added.status !== 0) throw new Error(`project add: ${added.stdout}${added.stderr}`);
  const subagent = which === "default"
    ? " Then start one subagent with the Agent tool that does the same (ToolSearch for 'mcp__claude-in-chrome', list the tool names, call only list_connected_browsers) and report its list too. Run the subagent in the foreground (never in the background), wait for it, and put both lists plus the list_connected_browsers result in your final reply."
    : "";
  const prompt =
    "Use ToolSearch with query 'mcp__claude-in-chrome' and list the exact names of the mcp__claude-in-chrome tools it returns (say NONE if none). " +
    "If list_connected_browsers is there, call it once and paste its result; call no other claude-in-chrome tool, open no tab." + subagent;
  const child = ChildProcess.spawn(
    process.execPath,
    [T3_BIN, "thread", "start", "--base-dir", base, "--provider", "claudeAgent", "--model", "claude-haiku-4-5", "--title", `chrome ${which}`, "--wait", "--json", workspace, prompt],
    { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  const seen = new Set<string>();
  while (child.exitCode === null && child.signalCode === null) {
    const ps = ChildProcess.spawnSync("/bin/ps", ["-axww", "-o", "command="], { encoding: "utf8" }).stdout.split("\n");
    for (const line of ps) if (line.includes(scratch) && /claude/.test(line) && /--(no-)?chrome|--input-format/.test(line) && !seen.has(line)) {
      seen.add(line);
      console.log(`ps: ${line.replaceAll(scratch, "<scratch>")}`);
    }
    await sleep(50);
  }
  console.log(`thread start exit ${child.exitCode}\n${out.slice(-6000)}`);
  const argvLines = [...seen];
  const chromeCount = (line: string) => line.split(/\s+/).filter((word) => word === "--chrome").length;
  const ok = which === "no-chrome" ? argvLines.length > 0 && argvLines.every((line) => !/--chrome\b/.test(line)) && argvLines.some((line) => /--no-chrome/.test(line))
    : argvLines.length > 0 && argvLines.every((line) => chromeCount(line) === 1);
  console.log(`${ok ? "PASS" : "FAIL"}  claude argv for case ${which}`);
  code = ok && child.exitCode === 0 ? 0 : 1;
} finally {
  host.kill("SIGTERM");
  await sleep(2000);
  if (host.exitCode === null) host.kill("SIGKILL");
  if (process.env.CUPOLA_CHROME_LIVE_KEEP !== "1") FS.rmSync(scratch, { recursive: true, force: true });
}
process.exit(code);
