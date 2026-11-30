// @effect-diagnostics nodeBuiltinImport:off -- the supervisor owns sockets, files and child processes.
// @effect-diagnostics globalTimers:off -- the supervisor's loop turns every 100 ms, as the Rust loop did.
/**
 * `cupola start --foreground`: the supervisor. It starts the daemon (Cupola's server), publishes
 * its main route, serves the recovery endpoint a paired phone uses while the daemon is down,
 * watches for a daemon that stopped answering, and replaces one that crashed where nothing else
 * restarts it.
 *
 * Ported from crates/wonderd/src/headless/main.rs (`supervise_with_rescue`, `supervise_children`,
 * `daemon_command`, `CrashRestarts`, `CrashHistory`, `origin_line`) and os_unix.rs
 * (`ControlListener`, `supervisor_lock`). The recovery endpoint and watchdog are the rescue
 * module's (`Supervisor.Shared`, `Watchdog`, `Rescue`); its home network listener is the lan
 * module's.
 */
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { Lan } from "@cupola/module-lan";
import { Rescue, Supervisor } from "@cupola/module-rescue";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import { SERVER_NODE_ARGS, serverLaunchEnvironment } from "../../server/src/launch.ts";
import { windowsComputerEnv } from "./computerWindows.ts";
import { type DaemonLog, type HostLog, HOST_LOG_MAX_BYTES, rotateHostLog } from "./hostLog.ts";
import { CLI_MAIN, RELEASE_VERSION, SERVER_MAIN } from "./layout.ts";
import { supervisorPid } from "./macApp.ts";
import {
  appendPrivate,
  capabilityPath,
  CliError,
  type Config,
  configPath,
  controlSocketPath,
  dataDirEnv,
  type Env,
  extensionIds,
  homePort,
  hostLogPath,
  hostRunning,
  httpsPort,
  listenAddr,
  logsDir,
  notSetUp,
  originStatusPath,
  type Paths,
  readCapability,
  supervisorPidPath,
  writePrivate,
} from "./paths.ts";
import { type CommandLine, crashed, describeExit, OwnedChild, sleep } from "./process.ts";
import { acquireHostLock, CHANNEL_REPAIR_MS, controlAnswers, type Identity, identity, runningSupervisor, sameIdentity, sendStop } from "./running.ts";
import { identityOrigin, type ServeMonitor } from "./tailscale.ts";

/**
 * crates/wonderd/src/headless/main.rs CrashRestarts: how the supervisor answers a daemon that
 * crashed. On macOS nothing else restarts it; systemd and the Windows logon task restart the
 * whole host themselves.
 */
export interface CrashRestarts {
  /** Crashes replaced within `windowMs`; the next one stops the host. */
  readonly limit: number;
  readonly windowMs: number;
  /** The wait before the first replacement, doubled for each later one. */
  readonly firstDelayMs: number;
  readonly maxDelayMs: number;
}

export const RESTARTS_NEVER: CrashRestarts = { limit: 0, windowMs: 0, firstDelayMs: 0, maxDelayMs: 0 };
/** Five replacements in ten minutes, waiting 1, 2, 4, 8 and 16 seconds. */
export const RESTARTS_MAC: CrashRestarts = { limit: 5, windowMs: 600_000, firstDelayMs: 1_000, maxDelayMs: 30_000 };

export const restartsForHost = (platform: NodeJS.Platform = process.platform): CrashRestarts =>
  platform === "darwin" ? RESTARTS_MAC : RESTARTS_NEVER;

/** crates/wonderd/src/headless/main.rs CrashHistory: the recent crashes one supervisor replaced. */
export class CrashHistory {
  readonly #policy: CrashRestarts;
  #crashes: Array<number> = [];

  constructor(policy: CrashRestarts) {
    this.#policy = policy;
  }

  /** Forgets every crash: a restart someone asked for starts afresh. */
  clear(): void {
    this.#crashes = [];
  }

  /** Crashes still counted against the limit. */
  recent(): number {
    return this.#crashes.length;
  }

  /** The wait before replacing a daemon that crashed at `now`, or undefined once it crashed too often. */
  restartAfter(now: number): number | undefined {
    this.#crashes = this.#crashes.filter((crash) => Math.max(0, now - crash) < this.#policy.windowMs);
    if (this.#crashes.length >= this.#policy.limit) return undefined;
    const delay = Math.min(this.#policy.firstDelayMs * 2 ** Math.min(this.#crashes.length, 16), this.#policy.maxDelayMs);
    this.#crashes.push(now);
    return delay;
  }
}

/**
 * crates/wonderd/src/headless/main.rs origin_line: one line of the origin status file, which the
 * daemon reads for its public origin (`WONDER_PUBLIC_ORIGIN_FILE`). serde_json writes the keys in
 * order, as this does.
 */
export function originLine(state: string, origin: string | undefined, home: number | undefined, tunnel: string | undefined): string {
  return `${JSON.stringify({ homePort: home ?? null, origin: origin ?? null, state, tunnel: tunnel ?? null })}\n`;
}

/** crates/wonderd/src/headless/main.rs append_origin_status: a lost line is not worth stopping the host. */
function appendOriginStatus(paths: Paths, line: string): void {
  try {
    appendPrivate(originStatusPath(paths), line);
  } catch {
    return;
  }
}

/** How long a stopping daemon has to finish before what is left is killed (DAEMON_STOP_GRACE). */
export const DAEMON_STOP_GRACE_MS = 30_000;
/** How long `cupola stop` and systemd (`TimeoutStopSec`) wait for the whole host (HOST_STOP). */
export const HOST_STOP_MS = DAEMON_STOP_GRACE_MS + 15_000;

/** The supervisor's stop flag: a signal, `cupola stop`, or a test. */
export class Stopper {
  #stopping = false;
  readonly #waiters = new Set<() => void>();

  get stopping(): boolean {
    return this.#stopping;
  }

  stop(): void {
    this.#stopping = true;
    for (const wake of this.#waiters) wake();
    this.#waiters.clear();
  }

  /** Sleeps `ms`, or less when a stop arrives first. */
  sleep(ms: number): Promise<void> {
    if (this.#stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#waiters.add(done);
    });
  }
}

/**
 * os_unix.rs ControlListener: the private stop channel. `stop\n` from `cupola stop` stops the host.
 * Whether a host runs is the host's lock (running.ts); this is how it is asked to stop.
 *
 * The channel is a path, and a path can come to name something else: a host whose data folder was
 * moved aside and replaced must not remove, or answer on, the channel of the host that runs in the
 * replacement. So the listener knows its socket and its folder by what they are (device and inode):
 * it removes the socket only while the path is still its own, and puts it back (every
 * `CHANNEL_REPAIR_MS`) when something else removed it, unless the folder itself was replaced.
 */
/** The longest path a Unix socket can be bound at here (`sun_path`, less its terminator): 103 bytes on macOS, 107 on Linux. */
const SOCKET_PATH_MAX = process.platform === "darwin" ? 103 : 107;

export class ControlListener {
  #server: NodeNet.Server | undefined;
  #socket: Identity | undefined;
  readonly #path: string;
  readonly #folder: Identity | undefined;
  readonly #stopper: Stopper;
  readonly #repair: NodeJS.Timeout;
  #repairing = false;
  #closed = false;

  private constructor(paths: Paths, stopper: Stopper) {
    this.#path = controlSocketPath(paths);
    this.#folder = identity(paths.state);
    this.#stopper = stopper;
    this.#repair = setInterval(() => void this.repair(), CHANNEL_REPAIR_MS);
    this.#repair.unref();
  }

  static async bind(paths: Paths, stopper: Stopper): Promise<ControlListener> {
    const listener = new ControlListener(paths, stopper);
    try {
      // A host from 2.0.8 or earlier holds no lock; its channel answering is all that says it runs.
      if (await controlAnswers(listener.#path)) throw hostRunning();
      await listener.#listen();
    } catch (error) {
      clearInterval(listener.#repair);
      throw error;
    }
    return listener;
  }

  async #listen(): Promise<void> {
    // Closing a listening socket unlinks the path it was bound at, whatever is there by then (libuv,
    // also when the process ends). So it is bound under a name of this process's own and renamed into
    // place: the close then unlinks a name that no longer exists, and `close` removes the channel
    // only while it is still this one.
    // A name no longer than the channel's own: a socket path holds about 100 bytes.
    const bound = process.platform === "win32" ? this.#path : NodePath.join(NodePath.dirname(this.#path), `c${process.pid}`);
    if (process.platform !== "win32") NodeFS.rmSync(bound, { force: true });
    const server = NodeNet.createServer((socket) => {
      let input = "";
      const timer = setTimeout(() => socket.destroy(), 2_000);
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        input += chunk;
        if (input.length >= 5) {
          clearTimeout(timer);
          if (input.startsWith("stop\n")) this.#stopper.stop();
          socket.end();
        }
      });
      socket.on("error", () => socket.destroy());
      socket.on("close", () => clearTimeout(timer));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) =>
        reject(
          error.code === "EADDRINUSE"
            ? hostRunning()
            : error.code === "EINVAL" && Buffer.byteLength(this.#path) > SOCKET_PATH_MAX
              ? new CliError(
                  `The data folder's real path is too long for the host's stop channel (${this.#path}: ${Buffer.byteLength(this.#path)} bytes, at most ${SOCKET_PATH_MAX}). ` +
                    "Use a data folder with a shorter path (CUPOLA_DATA_DIR).",
                  1,
                  { code: "data_dir_too_long" },
                )
              : error,
        ),
      );
      server.listen(bound, () => resolve());
    });
    if (process.platform !== "win32") {
      NodeFS.chmodSync(bound, 0o600);
      this.#socket = identity(bound);
      NodeFS.renameSync(bound, this.#path);
    }
    this.#server = server;
  }

  /** Whether the path still names this listener's own socket, in this host's own folder. */
  #mine(): boolean {
    return sameIdentity(identity(this.#path), this.#socket);
  }

  /** Whether the state folder's path still names the folder this host started in. */
  ownsFolder(): boolean {
    return process.platform === "win32" || sameIdentity(identity(NodePath.dirname(this.#path)), this.#folder);
  }

  /** Puts the channel back when something removed or replaced it. Resolves true when it did. */
  async repair(): Promise<boolean> {
    if (process.platform === "win32" || this.#repairing || this.#server === undefined) return false;
    if (this.#mine() || !this.ownsFolder()) return false;
    this.#repairing = true;
    try {
      // Something else answers there (a host from 2.0.8 or earlier started over this one): leave it.
      if ((await controlAnswers(this.#path)) || this.#closed) return false;
      const lost = this.#server;
      this.#server = undefined;
      lost.close();
      await this.#listen();
      return true;
    } catch {
      return false;
    } finally {
      this.#repairing = false;
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#repair);
    const server = this.#server;
    if (server === undefined) return;
    this.#server = undefined;
    const mine = this.#mine();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== "win32" && mine) NodeFS.rmSync(this.#path, { force: true });
  }
}

export { runningSupervisor, sendStop };

/** Cupola's server entry (src/layout.ts): clients/t3/cupola/server from source, `server.mjs` in a release. */
export { SERVER_MAIN };

/** T3's data folder for this host: `CUPOLA_T3_HOME`, else `<data>/t3`. The device store is in it. */
export function t3BaseDir(paths: Paths, env: Env): string {
  const chosen = env["CUPOLA_T3_HOME"]?.trim();
  return chosen !== undefined && chosen !== "" ? NodePath.resolve(chosen) : NodePath.join(paths.data, "t3");
}

/** The database file with `cupola_devices` (rescue README, "Where it reads"). */
export const deviceStorePath = (paths: Paths, env: Env): string => NodePath.join(t3BaseDir(paths, env), "userdata", "statev2.sqlite");

/**
 * crates/wonderd/src/headless/main.rs daemon_command: `WONDER_DAEMON_BIN` as given, or Cupola's
 * server run by this Node; the environment is this process's with the host's settings over it.
 * A value exported in the starting shell never turns on the home network or adds extensions
 * behind the owner's settings.
 */
export function daemonCommand(paths: Paths, config: Config, env: Env, platform: NodeJS.Platform = process.platform): CommandLine {
  const child: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) child[key] = value;
  Object.assign(child, dataDirEnv(paths.data));
  child["WONDER_LOG_DIR"] = logsDir(paths);
  child["WONDER_LOOPBACK_CAPABILITY"] = readCapability(paths);
  child["WONDER_LISTEN_ADDR"] = listenAddr(config);
  child["WONDER_PUBLIC_ORIGIN_FILE"] = originStatusPath(paths);
  // The command Settings runs through the host (`cupola __host-settings`, `status --check`): this Node and this CLI.
  child["CUPOLA_CLI"] = JSON.stringify([process.execPath, CLI_MAIN]);
  const home = homePort(config, platform);
  if (home === undefined) delete child["WONDER_LAN_PORT"];
  else child["WONDER_LAN_PORT"] = String(home);
  const name = config["hostName"];
  if (typeof name === "string") {
    child["WONDER_HOST_NAME"] = name;
    // The configured name, which the host uses on macOS too (rpc-core `systemHostName`).
    child["CUPOLA_HOST_NAME"] = name;
  }
  const extensions = extensionIds(config);
  if (extensions === undefined) delete child["WONDER_EXTENSION_IDS"];
  else child["WONDER_EXTENSION_IDS"] = extensions;
  if (platform === "win32" && child["HOME"] === undefined && child["USERPROFILE"] !== undefined) {
    child["HOME"] = child["USERPROFILE"];
  }
  Object.assign(child, windowsComputerEnv(paths, config, env, platform));
  // headless/main.rs daemon_command (macOS): `cupola setup --computer` turns computer viewing on, with
  // the helper inside the app (macApp.ts `appHostEnvironment` names it). Without this the Mac host
  // answered every view "Computer viewing is off" (FIX-HOST-LIVE). Linux has no helper packaged yet.
  if (platform === "darwin" && config["computer"] === true && (child["WONDER_COMPUTER_USE_BIN"] ?? "") !== "") {
    child["WONDER_COMPUTER_USE_ENABLED"] = "1";
  }
  // The Mac helper reads the Take control preference from <data>/Service and trusts no symlink on the
  // way (headless/main.rs daemon_command, `service_dir`): name the real path of the data folder.
  if (platform === "darwin") {
    const data = NodeFS.existsSync(paths.data) ? NodeFS.realpathSync(paths.data) : paths.data;
    child["WONDER_SERVICE_DIR"] = NodePath.join(data, "Service");
  }
  // T3's server: telemetry off whatever the shell says (standing orders).
  child["T3CODE_TELEMETRY_ENABLED"] = "false";
  child["T3CODE_OTEL_SDK_DISABLED"] = "true";
  const daemon = env["WONDER_DAEMON_BIN"];
  if (daemon !== undefined && daemon !== "") return { program: daemon, args: [], env: child };
  // Cupola's server with its own launch settings (server/src/launch.ts): what only counts at process start.
  Object.assign(child, serverLaunchEnvironment(child, platform));
  return { program: process.execPath, args: [...SERVER_NODE_ARGS, SERVER_MAIN, "--base-dir", t3BaseDir(paths, env)], env: child };
}

/** How the recovery endpoint is reached (headless/rescue.rs `Bind`). */
export type RescueBind =
  /** On this computer's home network addresses, TLS pinned to the host key. */
  | { readonly kind: "home"; readonly port: number }
  /** Plain HTTP on loopback (tests); `port` 0 takes any free one. */
  | { readonly kind: "plain"; readonly port: number; readonly listening?: (port: number) => void };

/** headless/rescue.rs Options */
export interface RescueOptions {
  readonly bind: RescueBind | undefined;
  readonly watchdog: Supervisor.WatchdogPolicy;
}

/** headless/rescue.rs Options::host: serve on the home network when it is on; Windows has neither. */
export function rescueOptionsForHost(config: Config, platform: NodeJS.Platform = process.platform): RescueOptions {
  if (platform === "win32") return { bind: undefined, watchdog: Supervisor.WATCHDOG_OFF };
  const port = Supervisor.port(config, platform);
  return { bind: port === undefined ? undefined : { kind: "home", port }, watchdog: Supervisor.WATCHDOG_HOST };
}

/** headless/rescue.rs Endpoint::start: resolves once it listens, or rejects with why it could not. */
async function startRescueEndpoint(paths: Paths, env: Env, bind: RescueBind, shared: Supervisor.Shared): Promise<() => Promise<void>> {
  const rescue = new Rescue.Rescue({
    dataDir: paths.data,
    logDir: logsDir(paths),
    storePath: deviceStorePath(paths, env),
    host: shared,
    env,
  });
  if (bind.kind === "plain") {
    const endpoint = await Supervisor.startEndpoint(rescue, "127.0.0.1", bind.port);
    bind.listening?.(endpoint.port);
    return endpoint.close;
  }
  const scope = Scope.makeUnsafe();
  const started = await Effect.runPromiseExit(
    Lan.spawn((request) => rescue.handle(request), paths.data, bind.port, new Lan.HomeRoutes()).pipe(Scope.provide(scope)),
  );
  if (Exit.isFailure(started)) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    const failure = started.cause.toString();
    throw new Error(failure);
  }
  return () => Effect.runPromise(Scope.close(scope, Exit.void));
}

export interface SuperviseOptions {
  readonly paths: Paths;
  readonly config: Config;
  readonly env: Env;
  readonly restarts: CrashRestarts;
  readonly stopGraceMs: number;
  readonly rescue: RescueOptions;
  readonly stopper: Stopper;
  readonly log: HostLog;
  readonly daemonLog: DaemonLog | undefined;
  /** The Tailscale route's monitor, when the config's tunnel is Tailscale. */
  readonly serve: ServeMonitor | undefined;
  readonly platform?: NodeJS.Platform;
}

/** Monotonic milliseconds, as `Instant::now()`. */
const now = (): number => performance.now();

/**
 * crates/wonderd/src/headless/main.rs supervise_with_rescue. Holds the control channel, writes the
 * pid and origin status, serves the recovery endpoint if it can, and runs the children until a
 * stop. Resolves on a stop; rejects with the reason the host ended otherwise.
 */
export async function supervise(options: SuperviseOptions): Promise<void> {
  const { paths, log } = options;
  NodeFS.mkdirSync(logsDir(paths), { recursive: true });
  // The lock first: of two hosts started at once for one folder, exactly one goes on (running.ts).
  const lock = acquireHostLock(paths);
  if (lock === undefined) throw hostRunning();
  try {
    await superviseLocked(options);
  } finally {
    lock.release();
  }
  log("Cupola host stopped");
}

async function superviseLocked(options: SuperviseOptions): Promise<void> {
  const { paths, config, log } = options;
  const rotated = rotateHostLog(hostLogPath(paths));
  log(`Cupola host ${RELEASE_VERSION} starting (pid ${process.pid}, data ${paths.data})`);
  if (rotated) log(`The host log passed ${HOST_LOG_MAX_BYTES / (1024 * 1024)} MB; the older lines are in ${hostLogPath(paths)}.1`);
  const listener = await ControlListener.bind(paths, options.stopper);
  // Inside Cupola.app the recorded pid is the app's launcher, this Node's parent (macApp.ts `supervisorPid`).
  const pid = String(supervisorPid());
  const recorded = (): boolean => {
    try {
      return NodeFS.readFileSync(supervisorPidPath(paths), "utf8").trim() === pid;
    } catch {
      return false;
    }
  };
  writePrivate(supervisorPidPath(paths), pid);
  // A stale origin from a previous run must not be offered to a phone.
  writePrivate(originStatusPath(paths), originLine("starting", undefined, undefined, tunnelOf(config)));
  // The pid record is a path too: put back beside the channel when something else removed it.
  let moved = false;
  const keep = setInterval(() => {
    if (!listener.ownsFolder()) {
      if (!moved) log(`The data folder ${paths.data} was moved or replaced while this host runs; restart the host to use the folder there now.`);
      moved = true;
      return;
    }
    if (recorded()) return;
    try {
      writePrivate(supervisorPidPath(paths), pid);
    } catch {
      return;
    }
  }, CHANNEL_REPAIR_MS);
  keep.unref();
  const shared = new Supervisor.Shared();
  let closeEndpoint: (() => Promise<void>) | undefined;
  // The recovery endpoint is a convenience: a host that cannot open it still runs.
  if (options.rescue.bind !== undefined) {
    try {
      closeEndpoint = await startRescueEndpoint(paths, options.env, options.rescue.bind, shared);
    } catch (error) {
      log(`Recovery endpoint unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let outcome: unknown;
  try {
    await superviseChildren(options, shared, closeEndpoint !== undefined, () => listener.ownsFolder());
  } catch (error) {
    outcome = error;
  }
  clearInterval(keep);
  await closeEndpoint?.();
  // Only in the folder this host started in: these paths may name another host's files by now.
  if (listener.ownsFolder()) {
    appendOriginStatus(paths, originLine("stopped", undefined, undefined, undefined));
    if (recorded()) NodeFS.rmSync(supervisorPidPath(paths), { force: true });
  }
  await listener.close();
  // A failure is logged by whoever prints it (`main`), stamped as well.
  if (outcome !== undefined) throw outcome;
}

const tunnelOf = (config: Config): string | undefined => (typeof config["tunnel"] === "string" ? config["tunnel"] : undefined);

/** crates/wonderd/src/headless/main.rs supervise_children */
async function superviseChildren(options: SuperviseOptions, shared: Supervisor.Shared, rescueServed: boolean, ownsFolder: () => boolean): Promise<void> {
  const { paths, config, restarts, stopper, log } = options;
  // Only in the folder this host started in: once it was replaced, the path names another host's file.
  const publish = (line: string): void => {
    if (ownsFolder()) appendOriginStatus(paths, line);
  };
  const platform = options.platform ?? process.platform;
  const serve = options.serve;
  // Tailscale may be off or signed out when the host starts. The host starts anyway, serves the
  // home network, and publishes the Tailscale route once a check passes.
  let origin: string | undefined;
  if (serve === undefined) {
    const configured = config["origin"];
    if (typeof configured !== "string") throw new CliError("origin missing");
    origin = configured;
  }
  if (stopper.stopping) return;
  const spawnDaemon = (): OwnedChild => {
    const daemon = OwnedChild.spawnDaemon(daemonCommand(paths, config, options.env, platform), log, options.daemonLog);
    options.daemonLog?.record("info", "host_started", { pid: daemon.pid });
    return daemon;
  };
  let daemon: OwnedChild | undefined = spawnDaemon();
  const watchdog = new Supervisor.Watchdog(options.rescue.watchdog, config, now());
  watchdog.restarted(now());
  const home = homePort(config, platform);
  const tunnel = tunnelOf(config);
  // The main route's own state; what is published also says "starting" while a crashed daemon
  // waits to be replaced.
  let routeState = origin !== undefined ? "ready" : "starting";
  let publishedState = routeState;
  publish(originLine(publishedState, origin, home, tunnel));
  if (origin !== undefined) log(`Serving at ${origin}`);
  let loggedError: string | undefined;
  const crashes = new CrashHistory(restarts);
  // Set while a crashed daemon waits to be replaced; a stop cancels the replacement.
  let restartAt: number | undefined;
  // Set once the daemon crashed too often, until someone restarts it; the supervisor stays up
  // for the recovery endpoint meanwhile.
  let gaveUp = false;
  try {
    while (!stopper.stopping) {
      const daemonRunning = restartAt === undefined && !gaveUp;
      let exited = daemon !== undefined && daemon.exited();
      // A daemon that is alive but no longer answering is a crash: stopped the hard way below,
      // then replaced under the same limits.
      let wedged = false;
      const event = watchdog.poll(now());
      if (event === "answering" && daemonRunning) shared.setState("running");
      else if (event === "wedged" && daemonRunning && !exited && daemon !== undefined) {
        wedged = true;
        exited = true;
      }
      if (exited && daemon !== undefined) {
        // `finish` stops whatever the daemon left in its session before any replacement starts.
        const status = await daemon.finish();
        daemon = undefined;
        options.daemonLog?.record("warn", "host_exited", { status: describeExit(status), wedged });
        if (!(wedged || crashed(status))) throw new CliError("a host process exited; inspect the host logs");
        const reason = wedged ? "it stopped answering" : describeExit(status);
        const delay = crashes.restartAfter(now());
        if (delay === undefined) {
          const message =
            `the host stopped unexpectedly ${restarts.limit + 1} times within ${Math.floor(restarts.windowMs / 60_000)} ` +
            "minutes, so it was not restarted again; inspect the host logs";
          if (restarts.limit === 0 || !rescueServed) {
            throw new CliError(restarts.limit === 0 ? "a host process exited; inspect the host logs" : message);
          }
          // Stay up: a paired phone can still ask for a restart.
          log(
            `${message}. The host stays stopped until it is restarted from a paired phone or with \`cupola stop\` and \`cupola start\`.`,
          );
          shared.recordExit(reason, restarts.limit + 1);
          shared.setState("gaveUp");
          gaveUp = true;
        } else {
          log(
            `The host ${wedged ? "was not answering" : "stopped unexpectedly"} (${reason}); restarting it in ${(delay / 1000).toFixed(1)} s`,
          );
          shared.recordExit(reason, crashes.recent());
          shared.setState("starting");
          restartAt = now() + delay;
        }
      }
      // A phone asked for a restart: now, whatever the daemon is doing. Not a crash, so it counts
      // nothing against the limit, and a host that gave up gets its crash count back.
      if (shared.takeRestartRequest() && !stopper.stopping) {
        log("Restarting the host at a paired phone's request");
        if (gaveUp) {
          crashes.clear();
          shared.recordExit("restarted from a phone", 0);
        } else if (restartAt === undefined && daemon !== undefined) {
          // Ask the daemon to stop, with the grace its stop gets, unless it stopped answering.
          const stopping = daemon;
          daemon = undefined;
          stopping.terminateLeader();
          const deadline = now() + (watchdog.failing() ? 2_000 : options.stopGraceMs);
          while (now() < deadline && !stopping.exited() && !stopper.stopping) await sleep(50);
          await stopping.finish();
          options.daemonLog?.record("info", "host_exited", { status: describeExit(stopping.status ?? { code: null, signal: null }), requested: true });
        }
        gaveUp = false;
        restartAt = now();
        shared.setState("starting");
      }
      if (restartAt !== undefined && now() >= restartAt) {
        restartAt = undefined;
        daemon = spawnDaemon();
        watchdog.restarted(now());
        log(`Restarted the host (pid ${daemon.pid})`);
      }
      const serveEvent = serve?.poll(now());
      if (serveEvent !== undefined) {
        if (serveEvent.kind === "recovering") routeState = "starting";
        else if ("identity" in serveEvent.result) {
          origin = identityOrigin(serveEvent.result.identity, config);
          loggedError = undefined;
          routeState = "ready";
        } else {
          const error = serveEvent.result.error;
          if (loggedError !== error) {
            log(`Tailscale route unavailable: ${error}. The host keeps running and retries.`);
            loggedError = error;
          }
          routeState = "unavailable";
        }
      }
      const state = gaveUp ? "gave-up" : restartAt !== undefined && routeState === "ready" ? "starting" : routeState;
      if (state !== publishedState) {
        const published = state === "ready" ? origin : undefined;
        if (published !== undefined && serve !== undefined) log(`Tailscale route ready at ${published}`);
        publish(originLine(state, published, home, tunnel));
        publishedState = state;
      }
      await stopper.sleep(100);
    }
    // A deliberate stop, never a crash. Only the daemon's own pid is signalled: it drains its
    // connections and stops what it started, so they can save first; what is left after the
    // grace is killed.
    shared.setState("stopped");
    if (daemon !== undefined) {
      daemon.terminateLeader();
      const deadline = now() + options.stopGraceMs;
      while (now() < deadline && !daemon.exited()) await sleep(100);
    }
  } finally {
    await daemon?.drop();
    await serve?.pending;
    // The route points at the daemon this host ran; a stopped host takes it down (FIX-HOST-LIVE).
    if (serve !== undefined) {
      try {
        if (await serve.withdraw()) log(`Removed Cupola's Tailscale route (https ${httpsPort(config)})`);
      } catch (error) {
        log(`Cupola's Tailscale route could not be removed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

/** Installs SIGTERM and SIGINT (and SIGHUP for `pair`) as a stop (os_unix.rs install_stop_handlers). */
export function stopOnSignals(stopper: Stopper, signals: ReadonlyArray<NodeJS.Signals> = ["SIGTERM", "SIGINT"]): () => void {
  const handler = (): void => stopper.stop();
  for (const name of signals) process.on(name, handler);
  return () => {
    for (const name of signals) process.off(name, handler);
  };
}

/** The capability file exists and the config is readable: what `start` checks first (prepare_start). */
export function prepared(paths: Paths): void {
  if (!NodeFS.existsSync(configPath(paths)) || !NodeFS.existsSync(capabilityPath(paths))) {
    throw notSetUp();
  }
}
