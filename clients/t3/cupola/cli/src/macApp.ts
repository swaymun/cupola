// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
// @effect-diagnostics globalTimers:off -- waits for the host that launchd or LaunchServices starts.
// @effect-diagnostics nodeBuiltinImport:off -- writes the LaunchAgent and launch environment, runs open and launchctl.
/**
 * The CLI inside Cupola.app (scripts/package-t3-mac.sh): the windowless app owns the host, so macOS
 * attributes Screen Recording and the other grants to Cupola, as the Rust app did
 * (crates/wonderd/src/headless/macos.rs).
 *
 * - The app is `Contents/MacOS/cupola` (a small launcher that runs the bundled Node on
 *   `Contents/Resources/host/cli.mjs`); this file finds it from the bundle's own path.
 * - The LaunchAgent is the Rust app's, byte for byte in what it runs: `<bundle id>.cli`, running
 *   `/usr/bin/open -g -n -a Cupola.app --args __macos-serve <data>/headless/launch-environment.json`
 *   at sign-in (macos.rs `service_plist`). A Rust Cupola's LaunchAgent therefore starts this app
 *   unchanged after an upgrade.
 * - `__macos-serve`: the launcher has applied the launch environment and pointed output at the host
 *   log; this runs the upgrade step (the previous host's store, once) and then `start --foreground`.
 * - `__macos-open`: the app opened from Finder: set up with defaults if needed, stop a previous Rust
 *   host, install the LaunchAgent (which starts the host) and wait for it.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { CLI_MAIN, PACKAGED, UPGRADE_MAIN } from "./layout.ts";
import { hostLogPath, logsDir, type Env, CliError, type Paths, writePrivate } from "./paths.ts";

/** The app this CLI runs inside. */
export interface MacApp {
  /** `…/Cupola.app` */
  readonly path: string;
  /** `CFBundleIdentifier`: `com.saimun.wonder`, or `com.saimun.wonder.cli-staging` for acceptance builds. */
  readonly bundleId: string;
  /** `Contents/MacOS/cupola`: the launcher. */
  readonly launcher: string;
}

/** The internal commands the launcher and the LaunchAgent use (macos.rs SERVE and the Finder launch). */
export const SERVE = "__macos-serve";
export const OPEN = "__macos-open";

/** The LaunchAgent the CLI installs outside the app (service.ts `LAUNCH_AGENT`), removed when the app's replaces it. */
const SOURCE_LAUNCH_AGENT = "com.saimun.wonder.host";

/** Reads one string from an Info.plist (XML or binary) with the system's plutil. */
function plistString(plist: string, key: string): string | undefined {
  const result = NodeChild.spawnSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

/**
 * The app around `entry` (`<app>/Contents/Resources/host/cli.mjs`), or undefined when the CLI runs
 * from source or outside an app bundle.
 */
export function appAround(entry: string): MacApp | undefined {
  const contents = NodePath.resolve(NodePath.dirname(entry), "../..");
  if (NodePath.basename(contents) !== "Contents") return undefined;
  const plist = NodePath.join(contents, "Info.plist");
  if (!NodeFS.existsSync(plist)) return undefined;
  const bundleId = plistString(plist, "CFBundleIdentifier");
  if (bundleId === undefined || bundleId === "") return undefined;
  return { path: NodePath.dirname(contents), bundleId, launcher: NodePath.join(contents, "MacOS", "cupola") };
}

let found: MacApp | undefined | null = null;

/** The app this CLI runs inside on macOS, or undefined (source tree, Linux, Windows). */
export function macApp(platform: NodeJS.Platform = process.platform): MacApp | undefined {
  if (platform !== "darwin" || !PACKAGED) return undefined;
  if (found === null) found = appAround(CLI_MAIN);
  return found;
}

/** macos.rs: the login service's label, `<bundle id>.cli` (`com.saimun.wonder.cli`). */
export const appLabel = (app: MacApp): string => `${app.bundleId}.cli`;

export const appLaunchAgentPath = (app: MacApp, env: Env): string =>
  NodePath.join(env["HOME"] ?? NodeOS.homedir(), "Library", "LaunchAgents", `${appLabel(app)}.plist`);

export const launchEnvironmentPath = (paths: Paths): string => NodePath.join(paths.state, "launch-environment.json");

const xml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

/** The arguments `open` takes to start the app's host (macos.rs `open_command`); `-n`: never hand the args to a running copy. */
export const openArgs = (app: MacApp, args: ReadonlyArray<string>): Array<string> => ["-g", "-n", "-a", app.path, "--args", ...args];

/** macos.rs service_plist: runs the app through LaunchServices at sign-in, in the person's GUI session. */
export function appLaunchAgentPlist(app: MacApp, environmentFile: string, log: string): string {
  const words = ["/usr/bin/open", ...openArgs(app, [SERVE, environmentFile])].map((word) => `<string>${xml(word)}</string>`).join("");
  return (
    '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' +
    `<plist version="1.0"><dict><key>Label</key><string>${xml(appLabel(app))}</string>` +
    `<key>ProgramArguments</key><array>${words}</array>` +
    "<key>RunAtLoad</key><true/><key>LimitLoadToSessionType</key><string>Aqua</string>" +
    `<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>` +
    "</dict></plist>"
  );
}

interface Ran {
  readonly ok: boolean;
  readonly stderr: string;
}

function run(program: string, args: ReadonlyArray<string>): Ran {
  const result = NodeChild.spawnSync(program, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { ok: result.error === undefined && result.status === 0, stderr: result.error?.message ?? result.stderr ?? "" };
}

const guiTarget = (): string => `gui/${process.getuid?.() ?? 0}`;
const loaded = (label: string): boolean => run("/bin/launchctl", ["print", `${guiTarget()}/${label}`]).ok;

/** Starts the app's host through LaunchServices with the launch environment (macos.rs `start`). */
export function openHost(app: MacApp, paths: Paths, environment: ReadonlyArray<readonly [string, string]>): void {
  writePrivate(launchEnvironmentPath(paths), JSON.stringify(Object.fromEntries(environment)));
  const opened = run("/usr/bin/open", openArgs(app, [SERVE, launchEnvironmentPath(paths)]));
  if (!opened.ok) throw new CliError(`macOS could not open Cupola: ${opened.stderr.trim()}`);
}

/** The app's LaunchAgent: install (and start), uninstall, or restart. */
export function appLaunchAgent(
  command: "install" | "uninstall" | "restart",
  app: MacApp,
  paths: Paths,
  env: Env,
  environment: ReadonlyArray<readonly [string, string]>,
): void {
  const label = appLabel(app);
  const plist = appLaunchAgentPath(app, env);
  if (command === "uninstall") {
    if (loaded(label)) run("/bin/launchctl", ["bootout", `${guiTarget()}/${label}`]);
    NodeFS.rmSync(plist, { force: true });
    return;
  }
  if (command === "restart") {
    if (!NodeFS.existsSync(plist)) throw new CliError("The service is not installed. Run `cupola setup --autostart`.", 1, { code: "service_not_installed", fix: "cupola setup --autostart" });
    const kicked = run("/bin/launchctl", ["kickstart", `${guiTarget()}/${label}`]);
    if (!kicked.ok) throw new CliError(`launchctl could not restart the Cupola service: ${kicked.stderr.trim()}`);
    return;
  }
  writePrivate(launchEnvironmentPath(paths), JSON.stringify(Object.fromEntries(environment)));
  NodeFS.mkdirSync(logsDir(paths), { recursive: true });
  NodeFS.mkdirSync(NodePath.dirname(plist), { recursive: true });
  writePrivate(plist, appLaunchAgentPlist(app, launchEnvironmentPath(paths), hostLogPath(paths)));
  // One login service: the one `cupola setup --autostart` wrote from a source checkout goes.
  const source = NodePath.join(NodePath.dirname(plist), `${SOURCE_LAUNCH_AGENT}.plist`);
  if (NodeFS.existsSync(source)) {
    if (loaded(SOURCE_LAUNCH_AGENT)) run("/bin/launchctl", ["bootout", `${guiTarget()}/${SOURCE_LAUNCH_AGENT}`]);
    NodeFS.rmSync(source, { force: true });
  }
  if (loaded(label)) run("/bin/launchctl", ["bootout", `${guiTarget()}/${label}`]);
  const bootstrapped = run("/bin/launchctl", ["bootstrap", guiTarget(), plist]);
  if (!bootstrapped.ok) throw new CliError(`launchctl could not load the Cupola service: ${bootstrapped.stderr.trim()}`);
}

/** Whether the app's LaunchAgent is installed. */
export const appLaunchAgentInstalled = (app: MacApp, env: Env): boolean => NodeFS.existsSync(appLaunchAgentPath(app, env));

/**
 * The upgrade step before the host starts: moves an installed Rust Cupola's store into this host
 * once (clients/t3/cupola/migrate). Output goes to the host log; a failure stops the start.
 */
export function runUpgradeStep(paths: Paths, env: Env): void {
  if (UPGRADE_MAIN === undefined || !NodeFS.existsSync(NodePath.join(paths.data, "wonder.sqlite3"))) return;
  const result = NodeChild.spawnSync(process.execPath, [UPGRADE_MAIN, paths.data], {
    env: { ...env, T3CODE_TELEMETRY_ENABLED: "false", T3CODE_OTEL_SDK_DISABLED: "true" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.status !== 0) {
    throw new CliError("Cupola could not move the previous version's data; see the lines above in this log. Nothing was changed in the old data.");
  }
}

/** The environment the app's host runs with: the computer helper inside the app unless one was chosen. */
export function appHostEnvironment(app: MacApp, env: Env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  // The helper accepts only the launcher as its parent (HelperCaller), so the host runs it through the
  // launcher's relay link, which starts Helpers/WonderComputerUse as its own child.
  const relay = NodePath.join(app.path, "Contents", "Helpers", "cupola-computer-helper");
  if ((out["WONDER_COMPUTER_USE_BIN"] ?? "") === "" && NodeFS.existsSync(relay)) out["WONDER_COMPUTER_USE_BIN"] = relay;
  // A browser on this Mac connects with the owner's click on the app's "Allow" alert (pairing localApproval.ts).
  const ask = NodePath.join(app.path, "Contents", "Helpers", "cupola-ask-allow");
  if ((out["WONDER_LOCAL_APPROVAL_BIN"] ?? "") === "" && NodeFS.existsSync(ask)) out["WONDER_LOCAL_APPROVAL_BIN"] = ask;
  return out;
}

const psField = (field: string, pid: number): string => {
  const result = NodeChild.spawnSync("/bin/ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : "";
};

const realPath = (path: string): string => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * The pid the host records as its supervisor (`<data>/headless/supervisor.pid`). Inside Cupola.app
 * the supervisor is this Node, but the app's host process is its parent, the launcher
 * (`Contents/MacOS/cupola`): that is the pid recorded, as the Rust app recorded its own. Cupola
 * 1.0.x's `cupola update` accepts the new app only when the recorded pid runs the app's `cupola`
 * (crates/wonderd/src/headless/main.rs `runs`, by the process's program path), so a Node pid there
 * would make that update undo itself. Anywhere else, and when Node was not started by the launcher,
 * it is this process.
 */
export function supervisorPid(app: MacApp | undefined = macApp(), self: number = process.pid, parent: number = process.ppid): number {
  if (app === undefined || parent <= 1) return self;
  const program = psField("comm", parent);
  return program !== "" && realPath(program) === realPath(app.launcher) ? parent : self;
}

/**
 * The previous host still running from a Rust Cupola.app: its supervisor is the app's own Mach-O
 * (`…/Contents/MacOS/cupola __macos-serve …`) with the Rust daemon as its child. This host's
 * recorded supervisor is either Node running `cli.mjs` (from source: `main.ts`) or the app's
 * launcher, which looks the same as the Rust one but has that Node as its child.
 */
export function supervisorIsRust(pid: number): boolean {
  const ours = (command: string): boolean => command.includes("cli.mjs") || command.includes("main.ts");
  const command = psField("command", pid);
  if (command === "" || ours(command)) return false;
  const children = NodeChild.spawnSync("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8" });
  const pids = (children.stdout ?? "").split("\n").map((line) => Number(line.trim())).filter((child) => Number.isInteger(child) && child > 0);
  return !pids.some((child) => ours(psField("command", child)));
}

/** Waits until `check` holds or `ms` passes. */
export async function waitUntil(check: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return check();
}
