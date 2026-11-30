// @effect-diagnostics nodeBuiltinImport:off -- a build check: a throwaway folder, a child process, loopback requests.
// @effect-diagnostics globalDate:off globalTimers:off globalFetch:off globalConsole:off -- it waits on a host it started and prints what it saw.
/**
 * The packaged host's start check: the last step of every package build (scripts/package-t3-mac.sh,
 * scripts/release-t3-linux.sh, scripts/release-t3-windows.ps1). A package that passes every static check
 * can still stop on its first line at run time (Cupola.app 2.0.4, 2026-11-20: a bundled file required a
 * file that was not shipped), so the build starts what it built and fails with the host's own error.
 *
 *   node clients/t3/cupola/cli/pack/startCheck.ts --cupola PATH [--data FOLDER] [--timeout-seconds 120] [--keep]
 *
 * `--cupola` is the package's own command (`Cupola.app/Contents/MacOS/cupola`, `bin/cupola`,
 * `bin\cupola.cmd`). The check:
 *
 * 1. makes a throwaway home and data folder under `/tmp` (`%TEMP%` on Windows) and picks a free
 *    loopback port; with `--data`, the data folder is a copy of FOLDER (an older release's data: the
 *    upgrade), which is only read;
 * 2. `cupola setup --tunnel none --listen 127.0.0.1:<port> --lan off`: loopback only, no
 *    Tailscale, no same Wi-Fi port, no login service;
 * 3. `cupola start --foreground`, and waits until T3's server says it is ready (its `CUPOLA_SERVER_READY`
 *    line), its readiness route answers and Cupola's `/healthz` answers on the chosen port. It fails at
 *    once when the host process exits or the supervisor records that the server stopped;
 * 4. `cupola stop`, waits for the host to exit with status 0, and deletes the folder (`--keep` leaves
 *    it and prints where).
 *
 * Exit 0 only when all of that held. On a failure it prints the host's output and exits 1. It never
 * reads or writes the owner's data folder, never uses port 3777 and never touches a login service.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Cupola's server prints this, then one JSON object, once T3's server answers (server/src/server.ts). */
const READY_LINE_PREFIX = "CUPOLA_SERVER_READY ";
/** T3's readiness route (server/src/serving.ts). */
const READINESS_PATH = "/.well-known/t3/environment";
/** The supervisor's record of a server that stopped (cli/src/supervisor.ts), in `<data>/logs/wonderd.jsonl`. */
const HOST_EXITED = '"host_exited"';
const STOP_MS = 60_000;

interface Options {
  readonly cupola: string;
  readonly data: string | undefined;
  readonly timeoutMs: number;
  readonly keep: boolean;
}

const USAGE = "usage: node startCheck.ts --cupola PATH [--data FOLDER] [--timeout-seconds 120] [--keep]";

function parseArgs(argv: ReadonlyArray<string>): Options {
  let cupola: string | undefined;
  let data: string | undefined;
  let timeoutMs = 120_000;
  let keep = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--keep") {
      keep = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value\n${USAGE}`);
    if (flag === "--cupola") cupola = NodePath.resolve(value);
    else if (flag === "--data") data = NodePath.resolve(value);
    else if (flag === "--timeout-seconds" && /^[0-9]+$/.test(value) && Number(value) >= 10) timeoutMs = Number(value) * 1000;
    else throw new Error(`unknown argument ${flag} ${value}\n${USAGE}`);
    index += 1;
  }
  if (cupola === undefined) throw new Error(USAGE);
  if (!NodeFS.existsSync(cupola)) throw new Error(`the package's command is missing: ${cupola}`);
  if (data !== undefined && !NodeFS.existsSync(NodePath.join(data, "headless", "config.json"))) {
    throw new Error(`--data ${data} is not a Cupola data folder (no headless/config.json)`);
  }
  return { cupola, data, timeoutMs, keep };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("no free loopback port"))));
    });
  });
}

/** The host's environment: a throwaway home, nothing of the caller's Cupola or T3 settings. */
function hostEnvironment(work: string, data: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(WONDER_|CUPOLA_|T3CODE_|NODE_OPTIONS$)/i.test(key)) env[key] = value;
  }
  const home = NodePath.join(work, "home");
  NodeFS.mkdirSync(home, { recursive: true });
  env["HOME"] = home;
  env["WONDER_DATA_DIR"] = data;
  env["T3CODE_TELEMETRY_ENABLED"] = "false";
  env["T3CODE_OTEL_SDK_DISABLED"] = "true";
  if (process.platform === "win32") {
    env["USERPROFILE"] = home;
    env["LOCALAPPDATA"] = NodePath.join(home, "AppData", "Local");
    env["APPDATA"] = NodePath.join(home, "AppData", "Roaming");
    NodeFS.mkdirSync(env["LOCALAPPDATA"], { recursive: true });
    NodeFS.mkdirSync(env["APPDATA"], { recursive: true });
  } else {
    // The package brings its own Node and tools; nothing else on the builder's PATH may be what makes it start.
    env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin";
  }
  return env;
}

/** A `.cmd` launcher needs the shell on Windows; everything else runs directly. */
function spawnOptions(env: Record<string, string>): { readonly env: Record<string, string>; readonly shell: boolean; readonly windowsHide: boolean } {
  return { env, shell: process.platform === "win32", windowsHide: true };
}

const quoted = (program: string): string => (process.platform === "win32" ? `"${program}"` : program);

function tail(text: string, lines: number): string {
  const all = text.trimEnd().split("\n");
  return all.slice(-lines).join("\n");
}

/** Copies an older release's data folder, leaving out what belongs to a running host (sockets). */
function copyData(from: string, to: string): void {
  NodeFS.cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => {
      const stat = NodeFS.lstatSync(source);
      return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
    },
  });
}

async function answers(url: string): Promise<number | string> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000), redirect: "manual" });
    await response.arrayBuffer();
    return response.status;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  // Short on purpose: the host's control socket is in the data folder, and macOS caps a socket path at 104 bytes.
  const base = process.platform === "win32" ? NodeOS.tmpdir() : "/tmp";
  const work = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(base, "cupola-start-")));
  const data = NodePath.join(work, "data");
  const env = hostEnvironment(work, data);
  const port = await freePort();
  const say = (line: string): void => console.log(`[start-check] ${line}`);
  let output = "";
  let host: NodeChild.ChildProcess | undefined;
  let exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;

  const cupola = (args: ReadonlyArray<string>): void => {
    const ran = NodeChild.spawnSync(quoted(options.cupola), [...args], { ...spawnOptions(env), encoding: "utf8" });
    if (ran.error !== undefined || ran.status !== 0) {
      throw new Error(`cupola ${args.join(" ")} exited ${ran.status ?? ran.error?.message}\n${ran.stdout ?? ""}${ran.stderr ?? ""}`.trimEnd());
    }
  };
  /**
   * Ends a host the check could not stop with `cupola stop`. The supervisor stops its server (which runs
   * in its own session) when asked, so it is asked first: SIGTERM, or `cupola stop` on Windows. Only a
   * supervisor that ignores that for 30 s is killed.
   */
  const endHost = async (): Promise<void> => {
    if (host?.pid === undefined || exit !== undefined) return;
    if (process.platform === "win32") NodeChild.spawnSync(quoted(options.cupola), ["stop"], { ...spawnOptions(env), stdio: "ignore", timeout: 30_000 });
    else host.kill("SIGTERM");
    const asked = Date.now();
    while (exit === undefined && Date.now() - asked < 30_000) await sleep(100);
    if (exit !== undefined) return;
    if (process.platform === "win32") NodeChild.spawnSync("taskkill", ["/T", "/F", "/PID", String(host.pid)], { stdio: "ignore", windowsHide: true });
    else {
      try {
        process.kill(-host.pid, "SIGKILL");
      } catch (error) {
        // ESRCH: the group ended by itself in the meantime.
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  };

  try {
    if (options.data !== undefined) {
      copyData(options.data, data);
      say(`data: a copy of ${options.data} (the original is only read)`);
    }
    say(`package: ${options.cupola}`);
    say(`throwaway folder ${work}, loopback port ${port}`);
    // `setup` keeps an existing folder's other settings; these four are what keep the check on loopback.
    cupola(["setup", "--tunnel", "none", "--origin", "https://cupola-start-check.invalid", "--listen", `127.0.0.1:${port}`, "--lan", "off"]);

    const started = Date.now();
    const child = NodeChild.spawn(quoted(options.cupola), ["start", "--foreground"], {
      ...spawnOptions(env),
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so a failed check can end the supervisor and the server together.
      detached: process.platform !== "win32",
    });
    host = child;
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.once("error", (error) => {
      output += `\n${error.message}\n`;
      exit = { code: null, signal: null };
    });
    child.once("exit", (code, signal) => (exit = { code, signal }));

    const daemonLog = NodePath.join(data, "logs", "wonderd.jsonl");
    const logged = NodeFS.existsSync(daemonLog) ? NodeFS.statSync(daemonLog).size : 0;
    let ready: { readonly origin: string } | undefined;
    let last = "nothing answered yet";
    for (;;) {
      if (exit !== undefined) throw new Error(`the host exited (${exit.signal ?? `status ${exit.code}`}) before it was ready`);
      if (NodeFS.existsSync(daemonLog)) {
        const added = NodeFS.readFileSync(daemonLog, "utf8").slice(logged);
        const stopped = added.split("\n").find((line) => line.includes(HOST_EXITED));
        if (stopped !== undefined) throw new Error(`the host's server stopped before it was ready: ${stopped}`);
      }
      if (ready === undefined) {
        const at = output.indexOf(READY_LINE_PREFIX);
        const end = at < 0 ? -1 : output.indexOf("\n", at);
        if (end >= 0) ready = JSON.parse(output.slice(at + READY_LINE_PREFIX.length, end)) as { origin: string };
      }
      if (ready !== undefined) {
        const t3 = await answers(new URL(READINESS_PATH, ready.origin).href);
        const healthz = await answers(`http://127.0.0.1:${port}/healthz`);
        if (t3 === 200 && healthz === 200) {
          say(`ready in ${((Date.now() - started) / 1000).toFixed(1)} s: T3's server at ${ready.origin} answers ${READINESS_PATH}, Cupola answers http://127.0.0.1:${port}/healthz`);
          break;
        }
        last = `T3's server ${ready.origin}${READINESS_PATH}: ${t3}; http://127.0.0.1:${port}/healthz: ${healthz}`;
      }
      if (Date.now() - started > options.timeoutMs) {
        throw new Error(`the host was not ready within ${options.timeoutMs / 1000} s (${ready === undefined ? "T3's server never said it was ready" : last})`);
      }
      await sleep(100);
    }

    const stopping = Date.now();
    cupola(["stop"]);
    while (exit === undefined) {
      if (Date.now() - stopping > STOP_MS) throw new Error(`the host was still running ${STOP_MS / 1000} s after \`cupola stop\``);
      await sleep(100);
    }
    const ended: { readonly code: number | null; readonly signal: NodeJS.Signals | null } = exit;
    if (ended.code !== 0) throw new Error(`the host exited ${ended.signal ?? `status ${ended.code}`} after \`cupola stop\`, not 0`);
    say(`stopped cleanly in ${((Date.now() - stopping) / 1000).toFixed(1)} s (exit 0)`);
    say("PASS: the packaged host starts, is ready and stops");
    return 0;
  } catch (error) {
    // Also lets the server's last words arrive: they can follow the record that reported its exit.
    await endHost();
    say(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
    if (output.trim() !== "") console.log(`[start-check] the host's output (last 60 lines):\n${tail(output, 60)}`);
    return 1;
  } finally {
    await endHost();
    if (options.keep) say(`kept ${work}`);
    else {
      NodeFS.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      say(`deleted ${work}`);
    }
  }
}

process.exitCode = await main().catch((error: unknown) => {
  console.error(`[start-check] ${error instanceof Error ? error.message : String(error)}`);
  return 2;
});
