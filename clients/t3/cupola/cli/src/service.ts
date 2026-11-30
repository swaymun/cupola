// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
// @effect-diagnostics globalTimers:off -- waits for the service manager to start the host.
// @effect-diagnostics nodeBuiltinImport:off -- writes service definitions and runs systemctl, launchctl and schtasks.
/**
 * The login service (`cupola setup --autostart`, `cupola stop --uninstall`): the host starts by itself.
 *
 * - Linux: a systemd user unit, `wonder.service`, the name the Rust host installed, so an
 *   installed Rust service is replaced rather than joined (crates/wonderd/src/headless/main.rs
 *   `unit_file`, `unit_quote`, `retarget_unit`, `relocate_unit`, `service`).
 * - macOS: a LaunchAgent that runs `start --foreground` at sign-in and keeps it running.
 * - Windows: a logon task in the user's own session (os_windows.rs `service_task_xml`,
 *   `quote_argument`; windows_task.rs `parse_task_action`, `decode_output`).
 *
 * The service runs this Node with the CLI's entry file, both absolute: a service's PATH may have
 * no Node on it.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { serverLaunchEnvironment } from "../../server/src/launch.ts";
import { CLI_MAIN } from "./layout.ts";
import { appLaunchAgent, appLaunchAgentInstalled, macApp, type MacApp } from "./macApp.ts";
import { type Env, CliError, dataDirEnv, hostLogPath, loadConfig, logsDir, type Paths, writePrivate } from "./paths.ts";
import { HOST_STOP_MS, runningSupervisor } from "./supervisor.ts";
import { tailscaleInstalled, tailscaleRunner, tailscaleUnpublish } from "./tailscale.ts";

const NOT_INSTALLED = { code: "service_not_installed", fix: "cupola setup --autostart" } as const;

/** This CLI's entry file (src/layout.ts). */
export { CLI_MAIN };

/** The command a service runs: a program and the words before `start`. */
export interface ServiceProgram {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
}

export const thisProgram = (): ServiceProgram => ({ program: process.execPath, args: [CLI_MAIN] });

/** crates/wonderd/src/headless/cli.rs ServiceOutput */
export interface ServiceOutput {
  readonly manager: "systemd" | "launchd" | "windows";
  readonly installed: boolean;
  readonly running: boolean;
  readonly startsAtBoot: boolean | null;
}

// ---------------------------------------------------------------- systemd

export const UNIT_NAME = "wonder.service";

/** crates/wonderd/src/headless/main.rs unit_path */
export function unitPath(env: Env): string {
  const configured = env["XDG_CONFIG_HOME"];
  const base = configured !== undefined && configured !== "" ? configured : NodePath.join(env["HOME"] ?? NodeOS.homedir(), ".config");
  return NodePath.join(base, "systemd", "user", UNIT_NAME);
}

/** crates/wonderd/src/headless/main.rs unit_quote: one quoted word; `exec` also escapes `$`. */
export function unitQuote(value: string, exec: boolean): string {
  if (/[\n\r]/.test(value)) throw new CliError("A path or setting contains a line break, which systemd cannot use.");
  let quoted = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  if (exec) quoted = quoted.replaceAll("$", "$$$$");
  return `"${quoted}"`;
}

const execLine = (program: ServiceProgram): string =>
  `ExecStart=${[program.program, ...program.args].map((word) => unitQuote(word, true)).join(" ")} start --foreground`;

/** crates/wonderd/src/headless/main.rs unit_file */
export function unitFile(program: ServiceProgram, log: string, env: ReadonlyArray<readonly [string, string]>): string {
  if (/[\n\r]/.test(log)) throw new CliError("The log path contains a line break, which systemd cannot use.");
  const logPath = log.replaceAll("%", "%%");
  let text =
    "# Written by `cupola setup --autostart`; remove with `cupola stop --uninstall`.\n" +
    "[Unit]\n" +
    "Description=Cupola host for your iPhone\n" +
    "Wants=network-online.target\n" +
    "After=network-online.target\n" +
    "\n" +
    "[Service]\n" +
    "Type=simple\n";
  text += `${execLine(program)}\n`;
  for (const [key, value] of env) text += `Environment=${unitQuote(`${key}=${value}`, false)}\n`;
  text += `StandardOutput=append:${logPath}\nStandardError=append:${logPath}\n`;
  // The supervisor stops its own children on SIGTERM; anything left after the timeout is killed.
  text +=
    "Restart=on-failure\n" +
    "RestartSec=5\n" +
    "KillMode=mixed\n" +
    `TimeoutStopSec=${HOST_STOP_MS / 1000}\n` +
    "\n" +
    "[Install]\n" +
    "WantedBy=default.target\n";
  return text;
}

/** crates/wonderd/src/headless/main.rs retarget_unit: `unit` with ExecStart pointed at `program`, or undefined when it already is. */
export function retargetUnit(unit: string, program: ServiceProgram): string | undefined {
  const exec = execLine(program);
  let found = false;
  let changed = false;
  let text = "";
  for (const line of unit.split(/(?<=\n)/)) {
    if (line.startsWith("ExecStart=")) {
      found = true;
      changed ||= line.trimEnd() !== exec;
      text += `${exec}\n`;
    } else text += line;
  }
  if (!found) throw new CliError("The Cupola service file has no ExecStart line. Run `cupola setup --autostart` again.", 1, { code: "service_damaged", fix: "cupola setup --autostart" });
  return changed ? text : undefined;
}

/** crates/wonderd/src/headless/main.rs relocate_unit: the log lines moved from `legacy` to `target`. */
export function relocateUnit(unit: string, legacy: string, target: string): string | undefined {
  const old = `append:${legacy.replaceAll("%", "%%")}/`;
  const fresh = `append:${target.replaceAll("%", "%%")}/`;
  let changed = false;
  let text = "";
  for (const line of unit.split(/(?<=\n)/)) {
    if ((line.startsWith("StandardOutput=") || line.startsWith("StandardError=")) && line.includes(old)) {
      changed = true;
      text += line.replace(old, fresh);
    } else text += line;
  }
  return changed ? text : undefined;
}

/**
 * crates/wonderd/src/headless/service_environment.rs collect: the service carries only the host's
 * launch settings, never the installing shell's whole environment.
 */
const SERVICE_KEYS = [
  "PATH",
  "TAILSCALE_BIN",
  "TAILSCALE_SOCKET",
  "WONDER_CODEX_BIN",
  "WONDER_CLAUDE_BRIDGE",
  "WONDER_OPENCODE_BRIDGE",
  "WONDER_CURSOR_BRIDGE",
  "WONDER_OPENCODE_BIN",
  "WONDER_CURSOR_BIN",
  "WONDER_NODE_BIN",
  "WONDER_DAEMON_BIN",
  "WONDER_COMPUTER_PYTHON",
  "WONDER_COMPUTER_BACKEND",
  "WONDER_COMPUTER_DISPLAY",
  "CUPOLA_T3_HOME",
];

export function serviceEnvironment(env: Env, data: string, platform: NodeJS.Platform = process.platform): Array<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [];
  for (const key of SERVICE_KEYS) {
    const value = env[key];
    if (value !== undefined) out.push([key, value]);
  }
  for (const [key, value] of Object.entries(dataDirEnv(data))) out.push([key, value]);
  // The supervisor idles beside the server for days: it starts with the server's allocator settings
  // (server/src/launch.ts; Linux only) and takes them out of its environment again (main.ts).
  for (const [key, value] of Object.entries(serverLaunchEnvironment(env, platform))) out.push([key, value]);
  return out.toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

interface Ran {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

function run(program: string, args: ReadonlyArray<string>): Ran | undefined {
  const result = NodeChild.spawnSync(program, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  if (result.error !== undefined) return undefined;
  return { ok: result.status === 0, stdout: result.stdout, stderr: result.stderr };
}

/** crates/wonderd/src/headless/main.rs systemctl */
function systemctl(args: ReadonlyArray<string>): Ran {
  const ran = run("systemctl", ["--user", ...args]);
  if (ran === undefined) {
    throw new CliError(
      "systemd was not found. Run `cupola start` instead, or start `cupola start --foreground` from your own service manager.",
    );
  }
  return ran;
}

/** crates/wonderd/src/headless/main.rs systemctl_ok */
function systemctlOk(args: ReadonlyArray<string>): void {
  const output = systemctl(args);
  if (output.ok) return;
  const detail = output.stderr.trim();
  if (detail.includes("Failed to connect to bus") || detail.includes("No medium found")) {
    throw new CliError(
      "Your user's systemd is not reachable from this shell. Sign in to this account directly (not with `su`), then retry.",
    );
  }
  throw new CliError(`systemctl --user ${args.join(" ")} failed: ${detail}`);
}

export const systemdInstalled = (env: Env): boolean => NodeFS.existsSync(unitPath(env));

/** crates/wonderd/src/headless/main.rs service_running */
export function systemdRunning(env: Env): boolean {
  return systemdInstalled(env) && (run("systemctl", ["--user", "is-active", "--quiet", UNIT_NAME])?.ok ?? false);
}

/** crates/wonderd/src/headless/main.rs service_pid */
export function systemdPid(): number | undefined {
  const output = run("systemctl", ["--user", "show", "--property=MainPID", "--value", UNIT_NAME]);
  const pid = Number(output?.stdout.trim());
  return Number.isInteger(pid) && pid !== 0 ? pid : undefined;
}

/** crates/wonderd/src/headless/main.rs lingering: logind keeps one file per lingering user. */
function lingering(): boolean | undefined {
  if (!NodeFS.existsSync("/var/lib/systemd")) return undefined;
  return NodeFS.existsSync(NodePath.join("/var/lib/systemd/linger", NodeOS.userInfo().username));
}

const lingerMarker = (paths: Paths): string => NodePath.join(paths.state, "service-enabled-linger");

function systemdState(env: Env): ServiceOutput {
  const installed = systemdInstalled(env);
  return { manager: "systemd", installed, running: systemdRunning(env), startsAtBoot: installed && lingering() === true };
}

async function waitFor(check: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

/** The result of one service command, for `main` to print. */
export interface ServiceResult {
  readonly state: ServiceOutput;
  readonly note: string | undefined;
}

export type ServiceCommand = "install" | "uninstall" | "status" | "restart";

async function systemdService(command: ServiceCommand, paths: Paths, env: Env, program: ServiceProgram): Promise<ServiceResult> {
  let note: string | undefined;
  if (command === "install") {
    loadConfig(paths);
    if ((await runningSupervisor(paths)) !== undefined && !systemdRunning(env)) {
      throw new CliError("The host is already running in the background. Run `cupola stop` first so the service can start it.", 1, { code: "already_running", fix: "cupola stop" });
    }
    const environment = serviceEnvironment(env, paths.data);
    writePrivate(NodePath.join(paths.state, "launch-environment.json"), JSON.stringify(Object.fromEntries(environment)));
    NodeFS.mkdirSync(logsDir(paths), { recursive: true });
    const text = unitFile(program, hostLogPath(paths), environment);
    const unit = unitPath(env);
    let existing: string | undefined;
    try {
      existing = NodeFS.readFileSync(unit, "utf8");
    } catch {
      existing = undefined;
    }
    const changed = existing !== text;
    const wasRunning = systemdRunning(env);
    if (changed) {
      NodeFS.mkdirSync(NodePath.dirname(unit), { recursive: true });
      writePrivate(unit, text);
    }
    systemctlOk(["daemon-reload"]);
    systemctlOk(["enable", "--now", UNIT_NAME]);
    if (changed && wasRunning) systemctlOk(["restart", UNIT_NAME]);
    if (lingering() === false) {
      if (run("loginctl", ["enable-linger"])?.ok === true) writePrivate(lingerMarker(paths), "1");
      else {
        note =
          "It starts when you sign in. To start it at boot as well, ask an administrator to run " +
          `\`sudo loginctl enable-linger ${env["USER"] ?? "$USER"}\`.`;
      }
    }
    await waitFor(() => systemdRunning(env), 10_000);
  } else if (command === "uninstall") {
    if (systemdInstalled(env)) {
      systemctlOk(["disable", "--now", UNIT_NAME]);
      NodeFS.rmSync(unitPath(env));
      systemctlOk(["daemon-reload"]);
      systemctl(["reset-failed", UNIT_NAME]);
      // The route keeps pointing at whatever listens on the port next.
      if ((await runningSupervisor(paths)) === undefined) {
        try {
          await tailscaleUnpublish(tailscaleRunner(env), loadConfig(paths), tailscaleInstalled(env));
        } catch (error) {
          note = `The Tailscale route was left in place (${error instanceof Error ? error.message : String(error)}). Run \`cupola stop --uninstall\` again once Tailscale is back.`;
        }
      }
    }
    if (NodeFS.existsSync(lingerMarker(paths))) {
      const output = run("loginctl", ["disable-linger"]);
      if (!(output?.ok === true || lingering() === false)) {
        throw new CliError(
          `Removed the Cupola service, but could not turn off starting at boot (${output?.stderr.trim() ?? "loginctl was not found"}). ` +
            "Run `cupola stop --uninstall` again, or ask an administrator to run " +
            `\`sudo loginctl disable-linger ${env["USER"] ?? "$USER"}\`.`,
        );
      }
      NodeFS.rmSync(lingerMarker(paths));
    }
  } else if (command === "restart") {
    if (!systemdInstalled(env)) throw new CliError("The service is not installed. Run `cupola setup --autostart`.", 1, NOT_INSTALLED);
    systemctlOk(["restart", UNIT_NAME]);
    await waitFor(() => systemdRunning(env), 10_000);
  }
  return { state: systemdState(env), note };
}

// ---------------------------------------------------------------- launchd

export const LAUNCH_AGENT = "com.saimun.wonder.host";

/** macos.rs xml */
export const xml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

export const launchAgentPath = (env: Env): string =>
  NodePath.join(env["HOME"] ?? NodeOS.homedir(), "Library", "LaunchAgents", `${LAUNCH_AGENT}.plist`);

/**
 * The LaunchAgent: runs `start --foreground` when the person signs in, in their GUI session
 * (`LimitLoadToSessionType` Aqua, as macos.rs `service_plist`), and again if it ends with a failure.
 */
export function launchAgentPlist(program: ServiceProgram, log: string, env: ReadonlyArray<readonly [string, string]>): string {
  const words = [program.program, ...program.args, "start", "--foreground"].map((word) => `<string>${xml(word)}</string>`).join("");
  const variables = env.map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join("");
  return (
    '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' +
    `<plist version="1.0"><dict><key>Label</key><string>${LAUNCH_AGENT}</string>` +
    `<key>ProgramArguments</key><array>${words}</array>` +
    `<key>EnvironmentVariables</key><dict>${variables}</dict>` +
    "<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>" +
    "<key>LimitLoadToSessionType</key><string>Aqua</string>" +
    `<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>` +
    "</dict></plist>"
  );
}

const launchTarget = (): string => `gui/${process.getuid?.() ?? 0}`;

function launchdLoaded(): boolean {
  return run("launchctl", ["print", `${launchTarget()}/${LAUNCH_AGENT}`])?.ok ?? false;
}

/**
 * Inside Cupola.app: the app's own LaunchAgent (macApp.ts), which runs the app through LaunchServices
 * so macOS attributes the host's grants to Cupola. Loading it starts the host.
 */
async function appLaunchdService(command: ServiceCommand, app: MacApp, paths: Paths, env: Env): Promise<ServiceResult> {
  if (command === "install") {
    loadConfig(paths);
    appLaunchAgent("install", app, paths, env, serviceEnvironment(env, paths.data));
    await waitFor(async () => (await runningSupervisor(paths)) !== undefined, 15_000);
  } else if (command === "uninstall") {
    appLaunchAgent("uninstall", app, paths, env, []);
  } else if (command === "restart") {
    if (!appLaunchAgentInstalled(app, env)) throw new CliError("The service is not installed. Run `cupola setup --autostart`.", 1, NOT_INSTALLED);
    const running = await runningSupervisor(paths);
    if (running !== undefined) {
      // The app's login run exits while a host runs, so the running one stops first.
      const { stop } = await import("./commands.ts");
      await stop(paths, env, false, () => undefined);
    }
    appLaunchAgent("restart", app, paths, env, []);
    await waitFor(async () => (await runningSupervisor(paths)) !== undefined, 15_000);
  }
  return {
    state: {
      manager: "launchd",
      installed: appLaunchAgentInstalled(app, env),
      running: (await runningSupervisor(paths)) !== undefined,
      startsAtBoot: null,
    },
    note: undefined,
  };
}

async function launchdService(command: ServiceCommand, paths: Paths, env: Env, program: ServiceProgram): Promise<ServiceResult> {
  const app = macApp();
  if (app !== undefined) return appLaunchdService(command, app, paths, env);
  const plist = launchAgentPath(env);
  if (command === "install") {
    loadConfig(paths);
    if ((await runningSupervisor(paths)) !== undefined && !launchdLoaded()) {
      throw new CliError("The host is already running in the background. Run `cupola stop` first so the service can start it.", 1, { code: "already_running", fix: "cupola stop" });
    }
    NodeFS.mkdirSync(logsDir(paths), { recursive: true });
    NodeFS.mkdirSync(NodePath.dirname(plist), { recursive: true });
    writePrivate(plist, launchAgentPlist(program, hostLogPath(paths), serviceEnvironment(env, paths.data)));
    if (launchdLoaded()) run("launchctl", ["bootout", `${launchTarget()}/${LAUNCH_AGENT}`]);
    const loaded = run("launchctl", ["bootstrap", launchTarget(), plist]);
    if (loaded?.ok !== true) throw new CliError(`launchctl could not load the Cupola service: ${loaded?.stderr.trim() ?? "launchctl was not found"}`);
    await waitFor(async () => (await runningSupervisor(paths)) !== undefined, 15_000);
  } else if (command === "uninstall") {
    if (launchdLoaded()) run("launchctl", ["bootout", `${launchTarget()}/${LAUNCH_AGENT}`]);
    NodeFS.rmSync(plist, { force: true });
  } else if (command === "restart") {
    if (!NodeFS.existsSync(plist)) throw new CliError("The service is not installed. Run `cupola setup --autostart`.", 1, NOT_INSTALLED);
    const kicked = run("launchctl", ["kickstart", "-k", `${launchTarget()}/${LAUNCH_AGENT}`]);
    if (kicked?.ok !== true) throw new CliError(`launchctl could not restart the Cupola service: ${kicked?.stderr.trim() ?? ""}`);
    await waitFor(async () => (await runningSupervisor(paths)) !== undefined, 15_000);
  }
  return {
    state: {
      manager: "launchd",
      installed: NodeFS.existsSync(plist),
      running: (await runningSupervisor(paths)) !== undefined,
      startsAtBoot: null,
    },
    note: undefined,
  };
}

// ---------------------------------------------------------------- Windows

export const SERVICE_TASK = "Wonder Host";

/** os_windows.rs quote_argument: one argument for `CommandLineToArgvW`; backslashes double only before a quote. */
export function quoteArgument(text: string): string {
  let quoted = '"';
  let backslashes = 0;
  for (const ch of text) {
    if (ch === "\\") backslashes += 1;
    else if (ch === '"') {
      quoted += "\\".repeat(backslashes * 2 + 1);
      backslashes = 0;
    } else {
      quoted += "\\".repeat(backslashes);
      backslashes = 0;
    }
    if (ch !== "\\") quoted += ch;
  }
  quoted += "\\".repeat(backslashes * 2);
  return `${quoted}"`;
}

const escapeXml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * os_windows.rs service_task_xml: a logon task for this user (by SID, so no elevation), which runs
 * `start --data-dir <data>`: a task cannot carry environment.
 */
export function serviceTaskXml(program: ServiceProgram, data: string, userSid: string): string {
  const user = escapeXml(userSid);
  const arguments_ = escapeXml(
    [...program.args.map(quoteArgument), "start", "--data-dir", quoteArgument(data)].join(" "),
  );
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${user}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>
  <Actions Context="Author"><Exec><Command>${escapeXml(program.program)}</Command><Arguments>${arguments_}</Arguments></Exec></Actions>
</Task>
`;
}

/** windows_task.rs TaskAction */
export interface TaskAction {
  readonly command: string;
  readonly arguments: string;
}

export const commandLine = (action: TaskAction): string => (action.arguments === "" ? action.command : `${action.command} ${action.arguments}`);

/** windows_task.rs decode_output: UTF-16 with a byte-order mark, or the console code page read as UTF-8. */
export function decodeOutput(bytes: Uint8Array): string {
  const utf16 = (data: Uint8Array, big: boolean): string => {
    const units: Array<number> = [];
    for (let index = 0; index + 1 < data.length; index += 2) {
      units.push(big ? (data[index]! << 8) | data[index + 1]! : data[index]! | (data[index + 1]! << 8));
    }
    return String.fromCharCode(...units);
  };
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return utf16(bytes.subarray(2), false);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return utf16(bytes.subarray(2), true);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder().decode(bytes.subarray(3));
  if (bytes.length >= 4 && bytes[1] === 0 && bytes[3] === 0) return utf16(bytes, false);
  return new TextDecoder().decode(bytes);
}

/** windows_task.rs element: the text between `<name>` (attributes allowed) and `</name>`. */
function element(source: string, name: string): string | undefined {
  const open = `<${name}`;
  let from = 0;
  for (;;) {
    const found = source.indexOf(open, from);
    if (found < 0) return undefined;
    const start = found + open.length;
    const next = source[start];
    if (next === undefined) return undefined;
    if (next === ">") {
      const end = source.indexOf(`</${name}>`, start + 1);
      return end < 0 ? undefined : source.slice(start + 1, end);
    }
    if (next === " " || next === "\t" || next === "\r" || next === "\n") {
      const tagEnd = source.indexOf(">", start);
      if (tagEnd < 0) return undefined;
      const end = source.indexOf(`</${name}>`, tagEnd + 1);
      return end < 0 ? undefined : source.slice(tagEnd + 1, end);
    }
    // `<ExecutionTimeLimit>` is not `<Exec>`.
    from = start;
  }
}

const unescapeXml = (text: string): string =>
  text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");

/** windows_task.rs parse_task_action: the first `<Exec>` action of a task definition. */
export function parseTaskAction(source: string): TaskAction | undefined {
  const exec = element(source, "Exec");
  if (exec === undefined) return undefined;
  const command = element(exec, "Command");
  if (command === undefined) return undefined;
  const args = element(exec, "Arguments");
  return { command: unescapeXml(command.trim()), arguments: args === undefined ? "" : unescapeXml(args.trim()) };
}

/** The current user's SID (`whoami /user`), which the task's principal and trigger name. */
function userSid(): string {
  const output = run("whoami", ["/user", "/fo", "csv", "/nh"]);
  const sid = output?.stdout.trim().split(",").at(-1)?.replaceAll('"', "");
  if (sid === undefined || !sid.startsWith("S-")) throw new CliError("Could not read this account's security ID with `whoami /user`.");
  return sid;
}

function windowsTaskAction(): TaskAction | undefined {
  const result = NodeChild.spawnSync("schtasks.exe", ["/Query", "/TN", SERVICE_TASK, "/XML"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  if (result.error !== undefined || result.status !== 0) return undefined;
  const action = parseTaskAction(decodeOutput(result.stdout));
  if (action === undefined) throw new CliError("Cannot read the installed login task.");
  return action;
}

async function windowsService(command: ServiceCommand, paths: Paths, program: ServiceProgram): Promise<ServiceResult> {
  if (command === "install") {
    const definition = NodePath.join(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wonder-task-")), "task.xml");
    try {
      const text = serviceTaskXml(program, paths.data, userSid());
      const units = Buffer.from(text, "utf16le");
      NodeFS.writeFileSync(definition, Buffer.concat([Buffer.from([0xff, 0xfe]), units]));
      const output = run("schtasks.exe", ["/Create", "/F", "/TN", SERVICE_TASK, "/XML", definition]);
      if (output?.ok !== true) throw new CliError(`Task Scheduler refused the change: ${output?.stderr.trim() ?? ""}`);
    } finally {
      NodeFS.rmSync(NodePath.dirname(definition), { recursive: true, force: true });
    }
  } else if (command === "uninstall") {
    const output = run("schtasks.exe", ["/Delete", "/F", "/TN", SERVICE_TASK]);
    if (output?.ok !== true && !(output?.stderr.includes("cannot find") ?? false)) {
      throw new CliError(`Task Scheduler refused the change: ${output?.stderr.trim() ?? ""}`);
    }
  } else if (command === "restart") {
    if (windowsTaskAction() === undefined) throw new CliError("the service is not installed; run `cupola setup --autostart`", 1, NOT_INSTALLED);
    const output = run("schtasks.exe", ["/Run", "/TN", SERVICE_TASK]);
    if (output?.ok !== true) throw new CliError(`Task Scheduler could not start the host: ${output?.stderr.trim() ?? ""}`);
    if (!(await waitFor(async () => (await runningSupervisor(paths)) !== undefined, 15_000))) {
      throw new CliError("the service did not start the host within 15 seconds; check `cupola status --logs 50`");
    }
  }
  return {
    state: {
      manager: "windows",
      installed: windowsTaskAction() !== undefined,
      running: (await runningSupervisor(paths)) !== undefined,
      startsAtBoot: null,
    },
    note: undefined,
  };
}

/** One login-service operation on this platform. */
export function service(
  command: ServiceCommand,
  paths: Paths,
  env: Env,
  program: ServiceProgram = thisProgram(),
  platform: NodeJS.Platform = process.platform,
): Promise<ServiceResult> {
  if (platform === "darwin") return launchdService(command, paths, env, program);
  if (platform === "win32") return windowsService(command, paths, program);
  return systemdService(command, paths, env, program);
}

/** What `status` and `setup` read: the platform's service state, without changing anything. */
export async function serviceState(paths: Paths, env: Env, platform: NodeJS.Platform = process.platform): Promise<ServiceOutput> {
  return (await service("status", paths, env, thisProgram(), platform)).state;
}

/** crates/wonderd/src/headless/main.rs service's text output. */
export function serviceText(command: ServiceCommand, result: ServiceResult): Array<string> {
  const { state } = result;
  const lines: Array<string> = [];
  if (state.manager === "windows") {
    if (command === "install") {
      lines.push("The Cupola host now starts when you sign in to Windows.");
      if (!state.running) lines.push("It is not running now; start it with `cupola start`.");
    } else if (command === "uninstall") {
      lines.push("The Cupola host no longer starts when you sign in.");
      if (state.running) lines.push("It is still running; stop it with `cupola stop`.");
    } else if (command === "restart") lines.push("Restarted the Cupola host.");
    else if (state.installed) lines.push(`Installed: starts when you sign in. ${state.running ? "Running now." : "Not running now."}`);
    else lines.push("Not installed. Run `cupola setup --autostart`.");
  } else if (command === "uninstall") {
    lines.push("Removed the Cupola service; the host no longer starts automatically.");
    lines.push("Start it by hand with `cupola start`.");
  } else if (!state.installed) {
    lines.push("The Cupola service is not installed. Run `cupola setup --autostart`.");
  } else {
    lines.push(`The Cupola service is installed and ${state.running ? "running" : "stopped"}.`);
    if (state.startsAtBoot === true) lines.push("It starts when this computer boots, before anyone signs in.");
    if (!state.running) lines.push("See why with `cupola status --check --logs 50`.");
  }
  if (result.note !== undefined) lines.push(result.note);
  return lines;
}
