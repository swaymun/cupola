// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
// @effect-diagnostics nodeBuiltinImport:off -- the CLI's commands read and write the host's own files.
// @effect-diagnostics globalTimers:off -- `stop`, `setup` and the log follower poll.
/**
 * The host commands other than `pair`, `allow` and `update`: `setup`, `start`, `stop` and `status`
 * (main.ts USAGE). They grew out of the Rust host's `init`, `lan`, `service`, `doctor` and `logs`
 * (crates/wonderd/src/headless/main.rs); those names still run for one release (main.ts ALIASES).
 */
import * as NodeChild from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import { HostKeyFile, Lan } from "@cupola/module-lan";
import * as Effect from "effect/Effect";

import { startIdleMemoryTrim } from "../../server/src/idleMemory.ts";
import { serverLaunchEnvironment } from "../../server/src/launch.ts";
import { tryRegisterChromeNative } from "./chromeNative.ts";
import { daemonLog, exposedGc, type HostLog } from "./hostLog.ts";
import { RELEASE_VERSION } from "./layout.ts";
import { Local, methodMissing } from "./local.ts";
import { followLog, logTail, Utf8Carry } from "./logs.ts";
import {
  capabilityPath,
  CliError,
  type Config,
  configPath,
  daemonLogPath,
  dataDirEnv,
  DEFAULT_LAN_PORT,
  type Env,
  extensionIds,
  homePort,
  hostLogPath,
  hostRunning,
  httpsPort,
  listenAddr,
  loadConfig,
  logsDir,
  originStatusPath,
  type Paths,
  readCapability,
  secureDirs,
  validateConfig,
  writePrivate,
} from "./paths.ts";
import { type MacApp, macApp, openHost, waitUntil } from "./macApp.ts";
import { computerChecks } from "./permissions.ts";
import { requestStop } from "./running.ts";
import { type CloudflaredStatus, relayCloudflared, relayCloudflaredText } from "./relayCloudflared.ts";
import { relayLine, type RelayStatus, relayStatusOf } from "./relay.ts";
import {
  service,
  serviceEnvironment,
  type ServiceOutput,
  type ServiceResult,
  serviceState,
  serviceText,
  systemdInstalled,
  systemdPid,
  thisProgram,
  UNIT_NAME,
} from "./service.ts";
import {
  DAEMON_STOP_GRACE_MS,
  HOST_STOP_MS,
  rescueOptionsForHost,
  restartsForHost,
  runningSupervisor,
  SERVER_MAIN,
  Stopper,
  stopOnSignals,
  supervise,
} from "./supervisor.ts";
import { ServeMonitor, tailscaleIdentity, tailscaleInstalled, TailscaleNotReady, tailscaleRunner, tailscaleUnpublish, which } from "./tailscale.ts";

/** One line of what a command prints. */
export type Print = (line: string) => void;

// ---------------------------------------------------------------- setup

/** crates/wonderd/src/headless/cli.rs InitArgs */
export interface InitArgs {
  readonly name?: string;
  readonly tunnel?: "tailscale" | "none";
  readonly origin?: string;
  readonly httpsPort?: number;
  readonly listen?: string;
  readonly computer?: boolean;
}

/** crates/wonderd/src/headless/main.rs init_config: each flag given replaces its setting; the rest stay. */
export function initConfig(previous: Config | undefined, args: InitArgs): Record<string, unknown> {
  const config: Record<string, unknown> = { ...previous };
  config["version"] = 1;
  if (args.tunnel !== undefined) {
    config["tunnel"] = args.tunnel;
    // A new tunnel drops the address routed for the old one.
    config["origin"] = args.origin ?? null;
  } else if (config["tunnel"] === undefined || config["tunnel"] === null) config["tunnel"] = "tailscale";
  if (args.origin !== undefined) config["origin"] = args.origin;
  if (args.listen !== undefined) config["listenAddr"] = args.listen;
  else if (config["listenAddr"] === undefined || config["listenAddr"] === null) config["listenAddr"] = "127.0.0.1:3777";
  if (args.httpsPort !== undefined) config["httpsPort"] = args.httpsPort;
  else if (config["httpsPort"] === undefined || config["httpsPort"] === null) config["httpsPort"] = 443;
  if (args.computer !== undefined) config["computer"] = args.computer;
  else if (config["computer"] === undefined || config["computer"] === null) config["computer"] = false;
  // The name a phone shows: the Rust host kept it in its own store; here the daemon reads it
  // from the settings as `WONDER_HOST_NAME`.
  if (args.name !== undefined) config["hostName"] = args.name;
  return config;
}

/** crates/wonderd/src/headless/main.rs init_name: held to the host's rename rules (64 characters). */
function initName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "" || [...trimmed].length > 64 || /\p{Cc}/u.test(trimmed)) {
    throw new CliError("--name must be 1 to 64 characters on one line.");
  }
  return trimmed;
}

const withoutNull = (config: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(config).filter(([, value]) => value !== null));

/** What `cupola setup` takes: the settings (`InitArgs`) and the three things it can also turn on. */
export interface SetupArgs extends InitArgs {
  /** `--lan on|off`: same Wi-Fi connections. */
  readonly lan?: "on" | "off";
  /** `--lan-port PORT` with `--lan on`; the saved port, else the default, when left out. */
  readonly lanPort?: number;
  /**
   * `--autostart`: install the login service, which starts the host now and at every sign-in. False
   * (Settings' "Start Cupola when you sign in" turned off; no `setup` flag) removes the service and
   * keeps a host that was running running, started by hand.
   */
  readonly autostart?: boolean;
  /** `--cloudflared yes|no`: whether Cupola may download cloudflared for the relay. */
  readonly cloudflared?: boolean;
}

/** What `cupola setup --json` prints: the settings as saved, and what this run did. */
export interface SetupOutput {
  readonly dataDir: string;
  readonly hostName: string | null;
  readonly tunnel: unknown;
  readonly origin: string | null;
  readonly listenAddr: string;
  readonly httpsPort: number;
  readonly computer: boolean;
  /** True when this computer had no settings before. */
  readonly created: boolean;
  /** True when the saved settings differ from what was there. */
  readonly changed: boolean;
  readonly running: boolean;
  /** True when a running host was restarted so it reads the settings. */
  readonly restarted: boolean;
  readonly lan: LanOutput;
  /** The login service, when `--autostart` was given (or `autostart: false` removed it). */
  readonly service: ServiceOutput | null;
  readonly serviceNote: string | null;
  /** The relay's cloudflared, when `--cloudflared` was given. */
  readonly cloudflared: CloudflaredStatus | null;
}

/** A damaged key file is a refusal, never a silent new key: paired phones pinned the old one. */
async function hostKeyPin(paths: Paths): Promise<string> {
  try {
    return (await Effect.runPromise(HostKeyFile.loadOrCreateHostKey(paths.data))).pin();
  } catch (error) {
    throw new CliError(`This computer's key could not be read: ${error instanceof Error ? error.message : String(error)}`, 1, { code: "host_key_unreadable" });
  }
}

/** Answers the relay's cloudflared question on the running host, waiting for one that was just started. */
async function chooseCloudflared(paths: Paths, config: Config, choice: boolean, justStarted: boolean): Promise<CloudflaredStatus> {
  const local = Local.connect(paths, config);
  try {
    if (justStarted) await waitUntil(() => local.healthy(), LAN_READY_MS);
    return await relayCloudflared((method, path, body) => local.request(method, path, body), { choice });
  } finally {
    local.close();
  }
}

/**
 * `cupola setup`: saves this computer's settings and applies them, whatever state the host is in.
 * Each flag given replaces its setting and the rest stay (`initConfig`); a first run makes the
 * loopback capability. A running host whose settings changed is restarted so it reads them; with
 * `--autostart` the login service is installed and owns the host from then on. Running it again
 * with the same flags changes nothing.
 */
export async function setup(
  paths: Paths,
  env: Env,
  args: SetupArgs,
  addresses: ReadonlyArray<Lan.IpAddr> = Lan.homeAddresses(Lan.interfaceAddresses()),
): Promise<SetupOutput> {
  if (args.lan === "on" && process.platform === "win32") {
    throw new CliError("Same Wi-Fi connections are not available on Windows yet. Connect your iPhone through Tailscale.", 1, { code: "unsupported" });
  }
  secureDirs(paths);
  const named = args.name === undefined ? args : { ...args, name: initName(args.name) };
  const created = !NodeFS.existsSync(configPath(paths));
  let previous: Config | undefined;
  try {
    previous = loadConfig(paths);
  } catch {
    previous = undefined;
  }
  // Settings flags go through the Rust host's `init_config` (which also fills in the defaults); a run that
  // only turns something on leaves every other saved setting exactly as it is.
  const settings = ["name", "tunnel", "origin", "httpsPort", "listen", "computer"].some((key) => (named as Record<string, unknown>)[key] !== undefined);
  let config: Config = previous !== undefined && !settings ? previous : withoutNull(initConfig(previous, named));
  if (args.lan === "on") config = lanConfig(config, { kind: "on", port: args.lanPort ?? savedHomePort(config) });
  else if (args.lan === "off") config = lanConfig(config, { kind: "off" });
  validateConfig(config);
  // Made now, so the key a phone pins exists before the host starts.
  if (args.lan === "on") await hostKeyPin(paths);
  const text = JSON.stringify(config, null, 2);
  const changed = previous === undefined || JSON.stringify(previous, null, 2) !== text;
  if (changed) writePrivate(configPath(paths), text);
  if (!NodeFS.existsSync(capabilityPath(paths))) {
    // The loopback capability authorizes this machine's owner; it never leaves the host.
    writePrivate(capabilityPath(paths), NodeCrypto.randomBytes(32).toString("hex"));
  }

  const wasRunning = (await runningSupervisor(paths)) !== undefined;
  const served = wasRunning ? servedHomePort(paths) : "unknown";
  // A running host read the settings as they were: any change, or a same Wi-Fi port it does not serve.
  const stale = wasRunning && (changed || (served !== "unknown" && served !== homePort(config)));
  let restarted = false;
  let installed: ServiceResult | undefined;
  if (args.autostart === true) {
    const before = await serviceState(paths, env);
    // A host started by hand makes way: installing the service starts it again, as the service's own.
    if (wasRunning && !(before.installed && before.running) && before.manager !== "windows") {
      await stop(paths, env, false, () => undefined);
      restarted = true;
    }
    installed = await service("install", paths, env);
  } else if (args.autostart === false && (await serviceState(paths, env)).installed) {
    // On Linux removing the service stops the host it ran: started again by hand, it keeps running.
    installed = await service("uninstall", paths, env);
    if (wasRunning && (await runningSupervisor(paths)) === undefined) {
      await start(paths, env, false, () => undefined);
      restarted = true;
    }
  }
  if (stale && !restarted) {
    try {
      await restartHost(paths, env);
    } catch (error) {
      throw new CliError(
        `The settings are saved, but the host could not be restarted: ${error instanceof Error ? error.message : String(error)}. ` +
          "Run `cupola stop`, then `cupola start`.",
        1,
        { code: "restart_failed", fix: "cupola stop && cupola start" },
      );
    }
    restarted = true;
  }

  // A service manager says "running" before the supervisor holds its channel; `running` below means it does.
  if (restarted || installed?.state.running === true) await waitUntil(async () => (await runningSupervisor(paths)) !== undefined, 15_000);
  const cloudflared =
    args.cloudflared === undefined ? null : await chooseCloudflared(paths, config, args.cloudflared, restarted || installed !== undefined);
  let route = await lanRoute(paths, config, addresses);
  if (restarted && args.lan !== undefined) {
    const deadline = Date.now() + LAN_READY_MS;
    // The restarted daemon takes a few seconds to answer; it opens the port before it does.
    while (route.state === "starting" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      route = await lanRoute(paths, config, addresses);
    }
  }
  registerWithChrome(paths, config, env);
  return {
    dataDir: paths.data,
    hostName: typeof config["hostName"] === "string" ? config["hostName"] : null,
    tunnel: config["tunnel"],
    origin: typeof config["origin"] === "string" ? config["origin"] : null,
    listenAddr: listenAddr(config),
    httpsPort: httpsPort(config),
    computer: config["computer"] === true,
    created,
    changed,
    running: (await runningSupervisor(paths)) !== undefined,
    restarted,
    lan: await lanOutput(paths, config, route, restarted),
    service: installed?.state ?? null,
    serviceNote: installed?.note ?? null,
    cloudflared,
  };
}

const PAIR_NEXT = "`cupola pair` and enter the link in Cupola on your iPhone, on the same Wi-Fi as this computer.";

/** What `cupola setup` says in a terminal. */
export function setupText(output: SetupOutput, args: SetupArgs): Array<string> {
  const lines: Array<string> = [];
  if (output.created) lines.push(`Set up Cupola in ${output.dataDir}`);
  else if (output.changed) lines.push(`Saved Cupola's settings in ${output.dataDir}`);
  else lines.push(`Cupola is already set up in ${output.dataDir}; no setting changed.`);
  if (output.restarted) lines.push("Restarted the Cupola host so it reads them.");
  if (args.lan !== undefined) lines.push(...lanText({ ...output.lan, restarted: false }));
  if (output.service !== null) lines.push(...serviceText("install", { state: output.service, note: output.serviceNote ?? undefined }));
  if (output.cloudflared !== null) lines.push(relayCloudflaredText(output.cloudflared));
  if (!output.running) lines.push(`Next: \`cupola start\` (or \`cupola setup --autostart\` to also start it at every sign-in), then ${PAIR_NEXT}`);
  else if (output.created) lines.push(`Next: ${PAIR_NEXT}`);
  return lines;
}

// ---------------------------------------------------------------- start / stop

/** `cupola start`'s refusal while a host runs for this data folder: a second one would fight it for the folder and its ports. */
const alreadyRunning = (paths: Paths, pid: number): CliError =>
  new CliError(
    `A Cupola host is already running for ${paths.data}${pid > 0 ? ` (pid ${pid})` : ""}. Stop it with \`cupola stop\` before starting it again; \`cupola setup\` changes its settings without that.`,
    1,
    { code: "already_running", fix: "cupola stop" },
  );

/** crates/wonderd/src/headless/main.rs prepare_start */
/**
 * Tells Cupola for Chrome where this host listens and that Cupola is installed here (chromeNative.ts):
 * at setup and at every host start, so a moved `--listen` and a newer install are what it reads.
 */
function registerWithChrome(paths: Paths, config: Config, env: Env): void {
  const program = thisProgram();
  const ids = extensionIds(config);
  tryRegisterChromeNative(paths.data, env, { node: program.program, cli: program.args[0]! }, ids === undefined ? undefined : ids.split(","));
}

async function prepareStart(paths: Paths): Promise<Config> {
  const config = loadConfig(paths);
  // `self`: inside Cupola.app this host's own launcher already holds the launcher's lock (running.ts).
  const pid = await runningSupervisor(paths, { self: true });
  if (pid !== undefined) throw alreadyRunning(paths, pid);
  secureDirs(paths);
  return config;
}

/** Linux tailscaled lets only root or its operator change Serve (tailscale_serve_permission). */
export async function tailscaleServePermission(env: Env): Promise<void> {
  if (process.getuid?.() === 0) return;
  let prefs: Record<string, unknown>;
  try {
    const output = await tailscaleRunner(env)(["debug", "prefs"]);
    if (!output.ok) return;
    prefs = JSON.parse(output.stdout) as Record<string, unknown>;
  } catch {
    return;
  }
  servePermission(prefs, NodeOS.userInfo().username);
}

/** crates/wonderd/src/headless/main.rs serve_permission */
export function servePermission(prefs: Readonly<Record<string, unknown>>, user: string): void {
  if (prefs["OperatorUser"] === user) return;
  throw new CliError(
    `Tailscale lets only root or its operator publish Cupola, and ${user} is not its operator. ` +
      `Run \`sudo tailscale set --operator=${user}\` once, then retry.`,
  );
}

/** `start --foreground`: the supervisor, until a stop. */
export async function startForeground(paths: Paths, env: Env, log: HostLog): Promise<void> {
  const config = await prepareStart(paths);
  registerWithChrome(paths, config, env);
  const stopper = new Stopper();
  const release = stopOnSignals(stopper);
  // The supervisor idles for as long as the host runs: once this command has loaded and the server is
  // started, give back what that took, as the server does for itself (server/src/idleMemory.ts).
  const stopTrim = startIdleMemoryTrim(exposedGc());
  try {
    await supervise({
      paths,
      config,
      env,
      restarts: restartsForHost(),
      stopGraceMs: DAEMON_STOP_GRACE_MS,
      rescue: rescueOptionsForHost(config),
      stopper,
      log,
      daemonLog: daemonLog(daemonLogPath(paths)),
      serve: config["tunnel"] === "tailscale" ? new ServeMonitor(config, tailscaleRunner(env)) : undefined,
    });
  } finally {
    stopTrim();
    release();
  }
}

/** What `cupola start --json` prints. `running`: the login service `--autostart` installed runs it. */
export interface StartOutput {
  readonly state: "starting" | "running";
  readonly supervisorPid: number;
  readonly logPath: string;
}

const START_FAILED = { code: "start_failed", fix: "cupola status --check --logs 50" } as const;

/**
 * `cupola start`: in the background, through the login service when one is installed
 * (crates/wonderd/src/headless/main.rs start). A computer never set up is set up with the defaults
 * first. A host already running for this folder is a refusal (`already_running`): a second one would
 * only fail on the folder and ports the first holds. `autostart` installs the login service, which starts it.
 */
export async function start(paths: Paths, env: Env, json: boolean, print: Print, options: { readonly autostart?: boolean } = {}): Promise<void> {
  const logPath = hostLogPath(paths);
  const say = (output: StartOutput, text: string): void => print(json ? JSON.stringify(output) : `${text}\nLogs: ${logPath}`);
  if (!NodeFS.existsSync(configPath(paths))) {
    await setup(paths, env, {});
    if (!json) print(`Set up Cupola in ${paths.data} with the default settings.`);
  }
  if (options.autostart === true) {
    const done = await setup(paths, env, { autostart: true });
    if (!json && done.service !== null) for (const line of serviceText("install", { state: done.service, note: done.serviceNote ?? undefined })) print(line);
    // The Windows logon task starts nothing until the next sign-in: the host is started below.
    if (done.service?.manager !== "windows" && !done.running) {
      throw new CliError("The login service is installed, but the host did not start.", 1, START_FAILED);
    }
  }
  const running = await runningSupervisor(paths);
  if (running !== undefined) {
    // With `--autostart` the login service just installed runs it. Otherwise a host owns this folder already.
    if (options.autostart !== true) throw alreadyRunning(paths, running);
    say({ state: "running", supervisorPid: running, logPath }, `Cupola host is running (pid ${running}).`);
    return;
  }
  const config = await prepareStart(paths);
  if (process.platform === "linux" && config["tunnel"] === "tailscale") await tailscaleServePermission(env);
  const app = macApp();
  if (app !== undefined) {
    // Through LaunchServices, so the host is Cupola's to macOS (macApp.ts; macos.rs `start`).
    openHost(app, paths, serviceEnvironment({ ...env, ...dataDirEnv(paths.data) }, paths.data));
    let pid: number | undefined;
    // Found as soon as the app's launcher holds the folder; its pid is recorded a moment later.
    await waitUntil(async () => ((pid = await runningSupervisor(paths)) ?? 0) > 0, 15_000);
    if (pid === undefined) throw new CliError("Cupola did not start; inspect `cupola status --logs 50`.", 1, START_FAILED);
    say({ state: "starting", supervisorPid: pid, logPath }, `Starting Cupola host (pid ${pid}).`);
    return;
  }
  if (process.platform === "linux" && systemdInstalled(env)) {
    // One owner: with the service installed, systemd runs the host.
    const started = NodeChild.spawnSync("systemctl", ["--user", "start", UNIT_NAME], { encoding: "utf8" });
    if (started.status !== 0) throw new CliError(`systemctl --user start ${UNIT_NAME} failed: ${(started.stderr ?? "").trim()}`, 1, START_FAILED);
    say({ state: "starting", supervisorPid: systemdPid() ?? 0, logPath }, "Starting Cupola host through its service.");
    return;
  }
  NodeFS.mkdirSync(logsDir(paths), { recursive: true });
  const log = NodeFS.openSync(logPath, "a", 0o600);
  const program = thisProgram();
  const child = NodeChild.spawn(program.program, [...program.args, "start", "--foreground"], {
    // The allocator settings the server starts with serve the supervisor too (main.ts takes them out again).
    env: { ...env, ...dataDirEnv(paths.data), ...serverLaunchEnvironment(env) },
    stdio: ["ignore", log, log],
    detached: true,
    windowsHide: true,
  });
  child.unref();
  NodeFS.closeSync(log);
  const pid = child.pid ?? 0;
  say({ state: "starting", supervisorPid: pid, logPath }, `Starting Cupola host (pid ${pid}).`);
}

/** What `cupola stop --json` prints; the last three only with `--uninstall`. */
export interface StopOutput {
  readonly state: "stopped" | "notRunning";
  /** The login service after `--uninstall`. */
  readonly service?: ServiceOutput;
  /** Whether this command took down Cupola's Tailscale route (a stopping host takes its own down). */
  readonly routeRemoved?: boolean;
  readonly note?: string | null;
}

/**
 * Stops the running host: through systemd when it runs it, else by the supervisor's stop channel
 * (stop_host), and waits until no host holds the folder (running.ts), so its ports are free again.
 */
async function stopHost(paths: Paths, env: Env): Promise<"stopped" | "notRunning"> {
  if (process.platform === "linux" && systemdInstalled(env) && NodeChild.spawnSync("systemctl", ["--user", "is-active", "--quiet", UNIT_NAME]).status === 0) {
    const stopped = NodeChild.spawnSync("systemctl", ["--user", "stop", UNIT_NAME], { encoding: "utf8" });
    if (stopped.status !== 0) throw new CliError(`systemctl --user stop ${UNIT_NAME} failed: ${(stopped.stderr ?? "").trim()}`, 1, { code: "stop_failed" });
    return "stopped";
  }
  if ((await runningSupervisor(paths)) === undefined) return "notRunning";
  await requestStop(paths);
  const deadline = Date.now() + HOST_STOP_MS;
  for (;;) {
    if ((await runningSupervisor(paths)) === undefined) return "stopped";
    if (Date.now() >= deadline) throw new CliError(`host did not stop within ${HOST_STOP_MS / 1000} seconds`, 1, { code: "stop_timeout", retryable: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * `cupola stop [--uninstall]`. `--uninstall` also removes the login service, so nothing starts the
 * host again, and takes down Cupola's Tailscale route (the Rust host's `service uninstall` and
 * `unpublish`). The data folder, settings and paired devices stay.
 */
export async function stop(paths: Paths, env: Env, json: boolean, print: Print, options: { readonly uninstall?: boolean } = {}): Promise<void> {
  let output: StopOutput;
  if (options.uninstall === true) {
    // The service first: on Linux that stops the host, and elsewhere nothing may start it again.
    const wasRunning = (await runningSupervisor(paths)) !== undefined;
    const removed = await service("uninstall", paths, env);
    const state = (await stopHost(paths, env)) === "stopped" || wasRunning ? "stopped" : "notRunning";
    let routeRemoved = false;
    let note = removed.note ?? null;
    if (NodeFS.existsSync(configPath(paths))) {
      try {
        routeRemoved = await tailscaleUnpublish(tailscaleRunner(env), loadConfig(paths), tailscaleInstalled(env));
      } catch (error) {
        note ??= `The Tailscale route was left in place (${error instanceof Error ? error.message : String(error)}). Run \`cupola stop --uninstall\` again once Tailscale is back.`;
      }
    }
    output = { state, service: removed.state, routeRemoved, note };
  } else output = { state: await stopHost(paths, env) };
  if (json) {
    print(JSON.stringify(output));
    return;
  }
  print(output.state === "stopped" ? "Stopped Cupola host." : "Cupola host is not running.");
  if (options.uninstall === true) {
    print("Removed the login service; the host no longer starts automatically. Your chats, settings and paired devices stay.");
    if (output.routeRemoved === true) print("Removed Cupola's Tailscale route.");
    if (output.note !== undefined && output.note !== null) print(output.note);
  }
}

// ---------------------------------------------------------------- status

/** The newest line of the origin status file while a supervisor runs (published_status). */
function publishedStatus(paths: Paths): Record<string, unknown> | undefined {
  try {
    const lines = NodeFS.readFileSync(originStatusPath(paths), "utf8").trim().split("\n");
    const parsed: unknown = JSON.parse(lines.at(-1) ?? "");
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function optional(local: Local, method: string): Promise<unknown> {
  try {
    return await local.call(method);
  } catch {
    return undefined;
  }
}

/**
 * crates/wonderd/src/headless/main.rs unpublish: the old `cupola unpublish` (`cupola stop --uninstall` now)
 * takes down Cupola's own Tailscale route. The host must be stopped, or its route monitor would
 * publish the route again.
 */
export async function unpublish(paths: Paths, env: Env, json: boolean, print: Print): Promise<void> {
  if ((await runningSupervisor(paths)) !== undefined) throw hostRunning();
  const removed = await tailscaleUnpublish(tailscaleRunner(env), loadConfig(paths), tailscaleInstalled(env));
  if (json) print(JSON.stringify({ removed }));
  else print(removed ? "Removed Cupola's Tailscale route." : "Cupola has no Tailscale route to remove.");
}

/** What `cupola status` says of the same Wi-Fi route: where it serves, or why it does not. */
export interface HomeNetworkStatus {
  readonly port: number;
  /** The home network origins the host serves now (`host.status` `routes`). */
  readonly serving: ReadonlyArray<string>;
  /** Why nothing is served, in words; null while it serves. */
  readonly problem: string | null;
}

/** Why a computer on no Wi-Fi or Ethernet serves no same Wi-Fi route. */
const NO_HOME_ADDRESS = "this computer has no private network address. Connect it to your Wi-Fi or Ethernet.";

/** Whether `port` can be bound on `ip` now: `true`, or the bind error's code. */
function bindable(ip: string, port: number): Promise<true | string> {
  return new Promise((resolve) => {
    const probe = NodeNet.createServer();
    probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
    probe.listen({ host: ip, port, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

/**
 * The same Wi-Fi route as the host reports it. When the host serves no home address, finds out why
 * by binding the port where the host would: most often another program holds it, such as an older
 * Cupola host still running. The host retries every scan (`Lan.RESCAN_INTERVAL_MS`).
 */
export async function homeNetworkStatus(
  port: number,
  host: Record<string, unknown> | undefined,
  addresses: ReadonlyArray<Lan.IpAddr> = Lan.homeAddresses(Lan.interfaceAddresses()),
): Promise<HomeNetworkStatus> {
  const routes = Array.isArray(host?.["routes"]) ? (host["routes"] as ReadonlyArray<unknown>) : [];
  const serving = routes.flatMap((route) => {
    const entry = route !== null && typeof route === "object" ? (route as Record<string, unknown>) : {};
    return entry["kind"] === "home" && typeof entry["origin"] === "string" ? [entry["origin"]] : [];
  });
  if (serving.length > 0 || host === undefined) return { port, serving, problem: null };
  if (addresses.length === 0) return { port, serving, problem: NO_HOME_ADDRESS };
  const seconds = Lan.RESCAN_INTERVAL_MS / 1000;
  const retry = `The host tries again every ${seconds} seconds.`;
  for (const ip of addresses) {
    const bound = await bindable(Lan.formatIp(ip), port);
    if (bound === "EADDRINUSE") {
      return {
        port,
        serving,
        problem: `port ${port} is in use by another program, such as an older Cupola host still running. Quit it; the host tries again every ${seconds} seconds.`,
      };
    }
    if (bound !== true) return { port, serving, problem: `port ${port} could not be opened (${bound}). ${retry} See \`cupola status --logs 50\`.` };
  }
  return { port, serving, problem: `not listening yet. ${retry}` };
}

/** The relay as the host reports it, or null when it does not answer about it. */
async function relayOf(local: Local): Promise<RelayStatus | null> {
  try {
    const answer = await local.request("GET", "/api/v1/relay");
    return answer.status === 200 ? (relayStatusOf(answer.json) ?? null) : null;
  } catch {
    return null;
  }
}

/** Why `host.status` says `degraded`: no main route address yet, or an agent not ready. */
function degradedReasons(host: Record<string, unknown>): string {
  const reasons: Array<string> = [];
  if (typeof host["publicOrigin"] !== "string") reasons.push("no connection address yet");
  const execution = host["execution"] !== null && typeof host["execution"] === "object" ? (host["execution"] as Record<string, unknown>) : {};
  if (execution["ready"] === false) reasons.push("no agent is ready");
  return reasons.length === 0 ? "" : ` (${reasons.join("; ")})`;
}

/** One provider of `host.providers`: T3's provider as the host reports it (host-status `providerRow`). */
interface AgentRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly ready: boolean;
  readonly version: string | null;
  readonly detail: string | null;
}

/** `host.providers` as the host answers it: whether T3 has checked its providers, and each one. */
export function agentRows(providers: unknown): { readonly checked: boolean; readonly rows: ReadonlyArray<AgentRow> } | undefined {
  if (providers === null || typeof providers !== "object") return undefined;
  const answer = providers as Record<string, unknown>;
  if (!Array.isArray(answer["providers"])) return undefined;
  const rows = (answer["providers"] as ReadonlyArray<unknown>).flatMap((entry): Array<AgentRow> => {
    if (entry === null || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const name = typeof row["name"] === "string" ? row["name"] : typeof row["id"] === "string" ? row["id"] : undefined;
    if (name === undefined) return [];
    return [
      {
        name,
        enabled: row["enabled"] !== false,
        ready: row["ready"] === true,
        version: typeof row["version"] === "string" ? row["version"] : null,
        detail: typeof row["detail"] === "string" ? row["detail"] : null,
      },
    ];
  });
  return { checked: answer["checked"] !== false, rows };
}

/** What `cupola status` says of the agents: each one turned on, as the host last checked it. */
export function agentLines(providers: unknown): ReadonlyArray<string> {
  const agents = agentRows(providers);
  if (agents === undefined) return [];
  if (!agents.checked) return ["Agents:   still being checked"];
  const on = agents.rows.filter((row) => row.enabled);
  const off = agents.rows.length - on.length;
  const lines = on.map((row) => {
    const named = row.version === null ? row.name : `${row.name} ${row.version}`;
    if (row.ready) return `${named}: ready${row.detail === null ? "" : ` (${row.detail})`}`;
    return `${named}: not ready${row.detail === null ? "" : `. ${row.detail}`}`;
  });
  if (off > 0) lines.push(`${off} more turned off`);
  if (lines.length === 0) return ["Agents:   none"];
  return lines.map((line, index) => `${index === 0 ? "Agents:   " : "          "}${line}`);
}

/** `cupola status --check` on the agents, from the running host's own answer. */
export function agentChecks(providers: unknown): Array<Check> | undefined {
  const agents = agentRows(providers);
  if (agents === undefined || !agents.checked) return undefined;
  const on = agents.rows.filter((row) => row.enabled);
  const ready = on.filter((row) => row.ready);
  const waiting = on.filter((row) => !row.ready);
  const checks: Array<Check> = [
    ready.length > 0
      ? check("providers", "ok", `Agents ready: ${ready.map((row) => row.name).join(", ")}`)
      : check("providers", "warning", "No agent is ready", "Install or sign in to Codex, Claude Code, OpenCode or Cursor, then run `cupola status --check` again."),
  ];
  for (const row of waiting) checks.push(check("providers", "warning", `${row.name} is not ready`, row.detail));
  return checks;
}

/** What `cupola status --json` prints: one probe of everything an agent asks about the host. */
export interface StatusOutput {
  /** False until `cupola setup` (or a first `cupola start`) ran here. */
  readonly initialized: boolean;
  /** `unsupervised`: something answers on the host's address that `cupola start` did not start. */
  readonly state: "running" | "starting" | "unsupervised" | "stopped";
  readonly running: boolean;
  readonly supervisorPid: number | null;
  /** The running host's Cupola version (it can differ from this command's while an update restarts it). */
  readonly version: string | null;
  readonly cliVersion: string;
  readonly dataDir: string;
  readonly logPath: string;
  readonly daemonLogPath: string;
  /** The login service; null when its manager could not be asked. */
  readonly service: ServiceOutput | null;
  /** `host.status` as the host answers it; `routes` is its `routes`. */
  readonly host: unknown;
  readonly routes: ReadonlyArray<unknown>;
  readonly providers: unknown;
  readonly devices: unknown;
  /** Paired devices not revoked. */
  readonly deviceCount: number | null;
  readonly homeNetwork: HomeNetworkStatus | null;
  readonly lan: LanOutput | null;
  /** The relay as the host reports it (`GET /api/v1/relay`); null when the host does not answer. */
  readonly relay: RelayStatus | null;
  /** With `--check`: false when a check failed, and every check with the command that fixes it. */
  readonly ok?: boolean;
  readonly checks?: ReadonlyArray<Check>;
  /** With `--logs N`: the host log's last N lines, oldest first. */
  readonly logs?: ReadonlyArray<string>;
}

/**
 * `cupola status [--check] [--logs N]` (crates/wonderd/src/headless/main.rs status, doctor, logs).
 * The host's own answers (`host.status`, providers, devices) where it serves them; a daemon without
 * `host.status` yet is reported by its liveness route. Never fails for a host that is stopped or not
 * set up: that is an answer. Resolves false only with `check`, when a check failed.
 */
export async function status(
  paths: Paths,
  env: Env,
  json: boolean,
  print: Print,
  options: { readonly check?: boolean; readonly logs?: number } = {},
): Promise<boolean> {
  let config: Config | undefined;
  try {
    config = loadConfig(paths);
    readCapability(paths);
  } catch {
    config = undefined;
  }
  const supervisor = await runningSupervisor(paths);
  let host: unknown;
  let providers: unknown;
  let devices: unknown;
  let version: string | undefined;
  let answering = false;
  let homeNetwork: HomeNetworkStatus | null = null;
  let lan: LanOutput | null = null;
  let relay: RelayStatus | null = null;
  if (config !== undefined) {
    const local = Local.connect(paths, config);
    try {
      let hostError: unknown;
      try {
        host = await local.call("host.status");
      } catch (error) {
        hostError = error;
      }
      answering = host !== undefined || (methodMissing(hostError) && (await local.healthy()));
      providers = answering ? await optional(local, "host.providers") : undefined;
      devices = answering ? await optional(local, "devices.list") : undefined;
      relay = answering ? await relayOf(local) : null;
      version = local.hostVersion;
    } finally {
      local.close();
    }
    const home = homePort(config);
    homeNetwork = home === undefined ? null : await homeNetworkStatus(home, host !== null && typeof host === "object" ? (host as Record<string, unknown>) : undefined);
    try {
      lan = await lanStatus(paths);
    } catch {
      // This computer's key file cannot be read: `setup --lan on` refuses with why; status still answers the rest.
      lan = null;
    }
  }
  const record = host !== null && typeof host === "object" ? (host as Record<string, unknown>) : undefined;
  const state = supervisor !== undefined && answering ? "running" : supervisor !== undefined ? "starting" : answering ? "unsupervised" : "stopped";
  let installed: ServiceOutput | null;
  try {
    installed = await serviceState(paths, env);
  } catch {
    installed = null;
  }
  const active = Array.isArray(devices) ? devices.filter((device) => (device as Record<string, unknown> | null)?.["revokedAt"] == null).length : null;
  const checks = options.check === true ? await hostChecks(paths, env) : undefined;
  const ok = checks === undefined || checks.every((entry) => entry.status !== "failed");
  let lines: Array<string> | undefined;
  if (options.logs !== undefined) {
    try {
      lines = logTail(hostLogPath(paths), options.logs).lines;
    } catch {
      // No log yet: the host never started here.
      lines = [];
    }
  }
  const output: StatusOutput = {
    initialized: config !== undefined,
    state,
    running: state === "running",
    supervisorPid: supervisor ?? null,
    version: version ?? null,
    cliVersion: RELEASE_VERSION,
    dataDir: paths.data,
    logPath: hostLogPath(paths),
    daemonLogPath: daemonLogPath(paths),
    service: installed,
    host: host ?? null,
    routes: Array.isArray(record?.["routes"]) ? (record["routes"] as ReadonlyArray<unknown>) : [],
    providers: providers ?? null,
    devices: devices ?? null,
    deviceCount: active,
    homeNetwork,
    lan,
    relay,
    ...(checks === undefined ? {} : { ok, checks }),
    ...(lines === undefined ? {} : { logs: lines }),
  };
  if (json) {
    print(JSON.stringify(output));
    return ok;
  }
  if (config === undefined) print("Not set up. Run `cupola setup`.");
  // Pid 0: a host found by its lock that has recorded no pid (yet).
  else if (state === "running") print(supervisor === 0 ? "Running" : `Running (supervisor pid ${supervisor})`);
  else if (state === "starting") print(supervisor === 0 ? "Starting; daemon not answering yet" : `Starting (supervisor pid ${supervisor}); daemon not answering yet`);
  else if (state === "unsupervised") print("Daemon answering, but not supervised by cupola");
  else print("Not running. Start with `cupola start`.");
  if (state !== "stopped") {
    const published = supervisor !== undefined ? publishedStatus(paths) : undefined;
    if (version !== undefined) print(`Version:  Cupola ${version}`);
    if (record !== undefined) {
      print(`Name:     ${typeof record["hostName"] === "string" ? record["hostName"] : "?"}`);
      const hostState = typeof record["state"] === "string" ? record["state"] : "?";
      print(`State:    ${hostState}${hostState === "degraded" ? degradedReasons(record) : ""}`);
      print(`Origin:   ${typeof record["publicOrigin"] === "string" ? record["publicOrigin"] : "(tunnel not ready)"}`);
    } else {
      print(`Origin:   ${typeof published?.["origin"] === "string" ? published["origin"] : "(tunnel not ready)"}`);
    }
    for (const line of agentLines(providers)) print(line);
    if (homeNetwork !== null) {
      if (homeNetwork.problem !== null) print(`Same Wi-Fi: not available: ${homeNetwork.problem}`);
      else if (homeNetwork.serving.length > 0) print(`Same Wi-Fi: ${homeNetwork.serving.join(", ")}`);
      else print(`Same Wi-Fi: port ${homeNetwork.port}`);
    }
    if (relay !== null) print(`Relay:    ${relayLine(relay)}`);
    if (active !== null) print(`Phones:   ${active} paired`);
  }
  if (config !== undefined) {
    if (installed !== null) {
      print(
        installed.installed
          ? `Service:  installed, starts ${installed.startsAtBoot === true ? "when this computer boots" : "when you sign in"}`
          : "Service:  not installed (`cupola setup --autostart` starts the host at every sign-in)",
      );
    }
    print(`Logs:     ${hostLogPath(paths)}`);
  }
  if (checks !== undefined) {
    print("");
    writeChecks(checks, print);
  }
  if (lines !== undefined) {
    print("");
    for (const line of lines) print(line);
  }
  return ok;
}

// ---------------------------------------------------------------- lan

/** crates/wonderd/src/headless/cli.rs LanCommand */
export type LanCommand = { readonly kind: "on"; readonly port: number } | { readonly kind: "off" } | { readonly kind: "status" };

/** crates/wonderd/src/headless/cli.rs LanOutput (RouteState's names), and whether this command restarted the host. */
export interface LanOutput {
  readonly enabled: boolean;
  readonly port: number;
  readonly state: "ready" | "starting" | "unavailable" | "stopped" | "restartNeeded" | "off";
  /** Where iPhones on this network connect: the addresses served, or the ones a starting or stopped host will serve. */
  readonly origins: ReadonlyArray<string>;
  /** The computer key a phone pins, once same Wi-Fi connections were on or chosen. */
  readonly hostKeyPin: string | null;
  readonly detail: string | null;
  readonly restarted: boolean;
}

type LanRoute = Omit<LanOutput, "hostKeyPin" | "restarted">;

/** The port saved with the choice, on or off; the default when nothing was chosen. */
function savedHomePort(config: Config): number {
  const home = config["homeNetwork"];
  const port = home !== null && typeof home === "object" ? (home as Record<string, unknown>)["port"] : undefined;
  return typeof port === "number" ? port : DEFAULT_LAN_PORT;
}

/** crates/wonderd/src/headless/main.rs lan_at: the settings after `lan on` or `lan off`; every other setting stays. */
export function lanConfig(config: Config, command: LanCommand): Config {
  if (command.kind === "on") return { ...config, homeNetwork: { enabled: true, port: command.port } };
  // Saved even when nothing was chosen yet: no choice means on.
  if (command.kind === "off") return { ...config, homeNetwork: { enabled: false, port: savedHomePort(config) } };
  return config;
}

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** The home port the running host was started with, or "unknown" before it says. */
function servedHomePort(paths: Paths): number | undefined | "unknown" {
  const published = publishedStatus(paths);
  if (published === undefined) return "unknown";
  // A supervisor that just started has not written yet: the file still ends with the last run's "stopped".
  if (published["state"] === "stopped") return "unknown";
  if (typeof published["homePort"] === "number") return published["homePort"];
  // The supervisor's first line, before it starts the daemon, carries no port yet.
  return published["state"] === "starting" ? "unknown" : undefined;
}

/**
 * crates/wonderd/src/headless/main.rs home_route: the same Wi-Fi route, from the saved choice, what
 * the running host was started with, and the addresses it says it serves (`homeNetworkStatus`).
 */
async function lanRoute(paths: Paths, config: Config, addresses: ReadonlyArray<Lan.IpAddr>): Promise<LanRoute> {
  const wanted = homePort(config);
  const port = wanted ?? savedHomePort(config);
  const running = (await runningSupervisor(paths)) !== undefined;
  const served = running ? servedHomePort(paths) : "unknown";
  const restart = "Restart the host to apply it: `cupola stop`, then `cupola start`.";
  if (wanted === undefined) {
    return typeof served === "number"
      ? { enabled: false, port, state: "restartNeeded", origins: [], detail: `Turned off; the running host still accepts same Wi-Fi connections. ${restart}` }
      : { enabled: false, port, state: "off", origins: [], detail: null };
  }
  if (addresses.length === 0) return { enabled: true, port, state: "unavailable", origins: [], detail: sentence(NO_HOME_ADDRESS) };
  const origins = addresses.map((ip) => Lan.origin(ip, port));
  if (!running) return { enabled: true, port, state: "stopped", origins, detail: null };
  if (served !== "unknown" && served !== wanted) return { enabled: true, port, state: "restartNeeded", origins, detail: restart };
  let host: Record<string, unknown> | undefined;
  const local = Local.connect(paths, config);
  try {
    const answer = await optional(local, "host.status");
    host = answer !== null && typeof answer === "object" ? (answer as Record<string, unknown>) : undefined;
  } finally {
    local.close();
  }
  if (host === undefined) return { enabled: true, port, state: "starting", origins, detail: null };
  const found = await homeNetworkStatus(port, host, addresses);
  if (found.serving.length > 0) return { enabled: true, port, state: "ready", origins: found.serving, detail: null };
  return { enabled: true, port, state: "unavailable", origins: [], detail: found.problem === null ? null : sentence(found.problem) };
}

/**
 * Stops the running host and starts it again the way it runs here, so it reads its settings again:
 * `cupola stop`, then its service where launchd or the Windows task has one, else `cupola start`
 * (which itself goes through systemd or Cupola.app). As `cupola update` restarts it.
 */
async function restartHost(paths: Paths, env: Env): Promise<void> {
  const quiet: Print = () => undefined;
  await stop(paths, env, false, quiet);
  if (process.platform !== "linux" && (await serviceState(paths, env)).installed) await service("restart", paths, env);
  else await start(paths, env, false, quiet);
  if (!(await waitUntil(async () => (await runningSupervisor(paths)) !== undefined, 15_000))) {
    throw new CliError("it did not start again; inspect `cupola status --logs 50`");
  }
}

/** How long `setup --lan on` waits for the host it restarted to answer before saying it is still starting (as `cupola update` waits). */
const LAN_READY_MS = 60_000;

/** crates/wonderd/src/headless/main.rs lan_at's text, under the feature's name on the phone. */
export function lanText(output: LanOutput): Array<string> {
  const lines: Array<string> = [];
  if (output.restarted) lines.push("Restarted the Cupola host.");
  const addresses = output.origins.map((origin) => origin.replace(/^https:\/\//, "")).join(", ");
  if (output.state === "ready") lines.push(`Same Wi-Fi connections are on. iPhones on this network can connect at ${addresses}.`);
  else if (output.state === "starting") lines.push(`Same Wi-Fi connections are starting at ${addresses}.`);
  else if (output.state === "stopped") lines.push(`Same Wi-Fi connections are on, at ${addresses} once the host runs (\`cupola start\`).`);
  else lines.push(output.enabled ? "Same Wi-Fi connections are on." : "Same Wi-Fi connections are off.");
  if (output.detail !== null) lines.push(output.detail);
  if (output.hostKeyPin !== null && output.enabled) lines.push(`Computer key: ${output.hostKeyPin}`);
  return lines;
}

/** crates/wonderd/src/headless/main.rs host_key_pin: only once same Wi-Fi was on or chosen, so a Windows host makes no key. */
async function lanOutput(paths: Paths, config: Config, route: LanRoute, restarted: boolean): Promise<LanOutput> {
  const chosen = config["homeNetwork"] !== undefined && config["homeNetwork"] !== null;
  return {
    enabled: route.enabled,
    port: route.port,
    state: route.state,
    origins: route.origins,
    hostKeyPin: chosen || route.enabled ? await hostKeyPin(paths) : null,
    detail: route.detail,
    restarted,
  };
}

/** The same Wi-Fi route as it is now (`cupola status`'s `lan`; the Rust host's `lan status`). `cupola setup --lan on|off` changes it. */
export async function lanStatus(paths: Paths, addresses: ReadonlyArray<Lan.IpAddr> = Lan.homeAddresses(Lan.interfaceAddresses())): Promise<LanOutput> {
  const config = loadConfig(paths);
  return lanOutput(paths, config, await lanRoute(paths, config, addresses), false);
}

// ---------------------------------------------------------------- logs

/** crates/wonderd/src/headless/main.rs logs: the old `cupola logs` (`cupola status --logs N` now), and its `--follow`. */
export async function logs(paths: Paths, count: number, follow: boolean, json: boolean, print: Print, stopper: Stopper): Promise<void> {
  const path = hostLogPath(paths);
  if (follow && json) throw new CliError("`cupola logs --follow` prints text only; drop --json or --follow.");
  let tail: { lines: Array<string>; offset: number };
  try {
    tail = logTail(path, count);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CliError(
        `No host log yet at ${path}. Start the host with \`cupola start\`; \`cupola start --foreground\` prints its log in the terminal instead.`,
        1,
        { code: "no_log", fix: "cupola start" },
      );
    }
    throw new CliError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (json) {
    print(JSON.stringify({ path, lines: tail.lines }));
    return;
  }
  for (const line of tail.lines) print(line);
  if (!follow) return;
  // Poll rather than watch: one small file, and it survives truncation.
  const state = { offset: tail.offset, carry: new Utf8Carry() };
  const release = stopOnSignals(stopper);
  try {
    while (!stopper.stopping) {
      await stopper.sleep(500);
      followLog(path, state, (text) => process.stdout.write(text));
    }
  } finally {
    release();
  }
}

// ---------------------------------------------------------------- status --check

/** crates/wonderd/src/headless/cli.rs Check, with the command that fixes it when one does. */
export interface Check {
  readonly id: string;
  readonly status: "ok" | "warning" | "failed" | "unavailable";
  readonly summary: string;
  /** What to do, in words; null when nothing is wrong. */
  readonly fix: string | null;
  /** The command an agent can run to fix it; null when only the person can (a sign-in, an install). */
  readonly fixCommand: string | null;
}

const check = (id: string, status: Check["status"], summary: string, fix: string | null = null, fixCommand: string | null = null): Check => ({
  id,
  status,
  summary,
  fix: status === "ok" ? null : fix,
  fixCommand: status === "ok" ? null : fixCommand,
});

/** crates/wonderd/src/headless/main.rs write_checks */
export function writeChecks(checks: ReadonlyArray<Check>, print: Print): void {
  const marks = { ok: "ok  ", warning: "warn", failed: "FAIL", unavailable: "n/a " } as const;
  for (const check of checks) {
    print(`${marks[check.status]}  ${check.summary}`);
    if (check.fix !== null) print(`      ${check.fix}`);
  }
}

/** crates/wonderd/src/headless/main.rs tailscale_doctor_check */
export function tailscaleDoctorCheck(identity: { readonly error?: unknown }, permission: () => void): Check {
  let summary: string;
  let fix: string | null = null;
  if (identity.error === undefined) {
    try {
      permission();
      summary = "Tailscale is signed in";
    } catch (error) {
      summary = "Tailscale does not let this account publish Cupola";
      fix = `Needs the person: ${error instanceof Error ? error.message : String(error)}`;
    }
  } else if (identity.error instanceof TailscaleNotReady) {
    summary = identity.error.message;
    fix = `Needs the person: ${identity.error.fix}`;
  } else {
    summary = `Tailscale is not ready: ${identity.error instanceof Error ? identity.error.message : String(identity.error)}`;
    fix =
      "Needs the person: sign in with `tailscale up` if asked, and turn on MagicDNS and HTTPS certificates for the tailnet in the Tailscale admin console (DNS).";
  }
  return { id: "tailscale", status: fix === null ? "ok" : "failed", summary, fix, fixCommand: null };
}

/**
 * crates/wonderd/src/headless/main.rs optional_tailscale: while a phone on the same Wi-Fi can reach
 * this computer, a missing Tailscale is a warning, not a failed setup.
 */
export function optionalTailscale(check: Check, sameWifiReachable: boolean): Check {
  if (!sameWifiReachable || check.status !== "failed") return check;
  return {
    ...check,
    status: "warning",
    summary: `${check.summary}. iPhones on the same Wi-Fi still connect; Tailscale is only needed away from home`,
  };
}

/** Whether something accepts a TCP connection at `host:port` within `ms`. */
function connects(host: string, port: number, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = NodeNet.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, ms);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** crates/wonderd/src/headless/main.rs doctor: the checks this host can make (`cupola status --check`). */
export async function hostChecks(paths: Paths, env: Env, platform: NodeJS.Platform = process.platform, app: MacApp | undefined = macApp(platform)): Promise<Array<Check>> {
  const checks: Array<Check> = [];
  let config: Config | undefined;
  try {
    config = loadConfig(paths);
    readCapability(paths);
    checks.push(check("initialized", "ok", `Set up in ${paths.data}`));
  } catch (error) {
    config = undefined;
    checks.push(check("initialized", "failed", error instanceof Error ? error.message : String(error), "Run `cupola setup`.", "cupola setup"));
  }
  const daemon = env["WONDER_DAEMON_BIN"];
  const daemonPath = daemon !== undefined && daemon !== "" ? daemon : SERVER_MAIN;
  checks.push(
    NodeFS.existsSync(daemonPath)
      ? check("daemon", "ok", `Cupola's server at ${daemonPath}`)
      : check("daemon", "failed", `Cupola's server was not found at ${daemonPath}`, "Install the complete Cupola folder, with its server beside this command."),
  );
  const notRunning = check("running", "warning", "The host is not running", "Run `cupola start`.", "cupola start");
  const steps: Array<Promise<Array<Check>>> = [];
  steps.push(
    (async () => {
      if (config === undefined) return [notRunning];
      const local = Local.connect(paths, config);
      try {
        return [(await local.healthy(5_000)) ? check("running", "ok", "The host is running") : notRunning];
      } finally {
        local.close();
      }
    })(),
  );
  if (config !== undefined) {
    const chosen = config;
    const homeAddresses = Lan.homeAddresses(Lan.interfaceAddresses());
    const home = homePort(chosen);
    if (chosen["tunnel"] === "tailscale") {
      steps.push(
        (async () => {
          let identity: { error?: unknown } = {};
          try {
            await tailscaleIdentity(tailscaleRunner(env));
          } catch (error) {
            identity = { error };
          }
          let permissionError: unknown;
          if (identity.error === undefined && process.platform === "linux") {
            try {
              await tailscaleServePermission(env);
            } catch (error) {
              permissionError = error;
            }
          }
          const result = tailscaleDoctorCheck(identity, () => {
            if (permissionError !== undefined) throw permissionError;
          });
          return [optionalTailscale(result, home !== undefined && homeAddresses.length > 0)];
        })(),
      );
    }
    steps.push(
      (async (): Promise<Array<Check>> => {
        if (home === undefined) return [check("home-network", "ok", "Same Wi-Fi connections are off (`cupola setup --lan on` turns them on)")];
        if (homeAddresses.length === 0) {
          return [
            check("home-network", "warning", "This computer has no private network address for same Wi-Fi connections", "Connect it to your home Wi-Fi or Ethernet."),
          ];
        }
        const answered = await Promise.all(homeAddresses.map((ip) => connects(Lan.formatIp(ip), home, 3_000)));
        const listening = homeAddresses.filter((_, index) => answered[index] === true).map((ip) => Lan.origin(ip, home));
        if (listening.length > 0) return [check("home-network", "ok", `Same Wi-Fi connections at ${listening.join(", ")}`)];
        const summary = `Nothing answers on port ${home} of this computer's home network addresses`;
        return [
          (await runningSupervisor(paths)) !== undefined
            ? check("home-network", "failed", summary, "Restart the host with `cupola stop` and `cupola start`; check `cupola status --logs 50`.", "cupola stop && cupola start")
            : check("home-network", "warning", summary, "Run `cupola start`.", "cupola start"),
        ];
      })(),
    );
  }
  steps.push(
    (async (): Promise<Array<Check>> => {
      const state = await serviceState(paths, env);
      return [
        state.installed
          ? check("service", "ok", state.startsAtBoot === true ? "The host starts when this computer boots" : "The host starts when you sign in")
          : check("service", "warning", "The host does not start automatically", "Run `cupola setup --autostart`.", "cupola setup --autostart"),
      ];
    })(),
  );
  steps.push(
    (async (): Promise<Array<Check>> => {
      // A running host answers for itself: what its agents are, as it last checked them.
      if (config !== undefined) {
        const local = Local.connect(paths, config);
        try {
          const answered = agentChecks(await optional(local, "host.providers"));
          if (answered !== undefined) return answered;
        } finally {
          local.close();
        }
      }
      // Not running (or still checking): the programs on this command's PATH.
      const found = ["codex", "claude", "opencode", "cursor-agent"].filter((name) => which(name, env) !== undefined);
      return [
        found.length > 0
          ? check("providers", "ok", `Agent providers installed: ${found.join(", ")}`)
          : check("providers", "warning", "No agent provider is installed", "Install Codex, Claude Code, OpenCode or Cursor, then run `cupola status --check` again."),
      ];
    })(),
  );
  for (const step of await Promise.all(steps)) checks.push(...step);
  // Computer sharing on a Mac: whether macOS lets Cupola see the screen and take control.
  checks.push(...computerChecks(config?.["computer"] === true, env, app, platform));
  return checks;
}

/** `cupola --version` (crates/wonderd/src/headless/main.rs version). */
export function version(json: boolean, print: Print): void {
  const platform = { darwin: "macos", win32: "windows" }[process.platform as string] ?? process.platform;
  const arch = { x64: "x86_64", arm64: "aarch64" }[process.arch as string] ?? process.arch;
  if (json) print(JSON.stringify({ version: RELEASE_VERSION, platform, arch }));
  else print(`cupola ${RELEASE_VERSION} (${platform} ${arch})`);
}
