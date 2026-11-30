// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
// @effect-diagnostics globalTimers:off -- waits for a host that is opening or repairing its stop channel.
// @effect-diagnostics nodeBuiltinImport:off -- the host's lock, pid record and stop channel are files and sockets.
/**
 * The one way every command finds the host that runs for a data folder, however it was started
 * (`cupola start`, launchd, systemd, the Windows task): `setup`, `start`, `stop`, `status` and the
 * supervisor itself all ask `runningHost`.
 *
 * A host is running while any of these holds:
 *
 * 1. Its lock: an exclusive transaction on `<data>/headless/supervisor-owner.sqlite`, held by the
 *    supervisor for as long as it runs. The operating system releases it when the process ends,
 *    however it ends, and it belongs to the file itself: a folder reached through a symlink, or
 *    renamed under a running host, is still that host's.
 * 2. Its stop channel answers (`control.sock`): all that a host from Cupola 2.0.8 or earlier has.
 * 3. On macOS, Cupola.app's launcher holds `supervisor.lock` (Launcher.swift `holdHostLock`): a
 *    host from 2.0.8 or earlier whose stop channel was lost.
 *
 * Before this, the stop channel's path was the only sign, and anything that unlinked the path hid a
 * serving host from every command: another supervisor ending after the folder was swapped under it
 * removed the new host's socket and pid record (measured 2026-11-23), `cupola start` then started a
 * second host on the same folder, and `cupola stop` stopped only that one.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import { CliError, controlSocketPath, type Paths, supervisorPidPath } from "./paths.ts";

/** The host's lock file. It never holds data and is never removed. */
export const hostLockPath = (paths: Paths): string => NodePath.join(paths.state, "supervisor-owner.sqlite");
/** The lock Cupola.app's launcher holds while it runs a host (Launcher.swift `holdHostLock`; the Rust host's own lock). */
const launcherLockPath = (paths: Paths): string => NodePath.join(paths.state, "supervisor.lock");

const sqliteBusy = (cause: unknown): boolean =>
  cause instanceof Error && (("errcode" in cause && ((cause.errcode as number) & 0xff) === 5) || ("code" in cause && cause.code === "SQLITE_BUSY"));

/** The supervisor's hold on its data folder, until `release` or the end of the process. */
export interface HostLock {
  release(): void;
}

/**
 * Takes the host's lock, or returns undefined while another supervisor holds it. Two supervisors
 * starting at once cannot both get it, which checking the stop channel and then binding it allowed.
 */
export function acquireHostLock(paths: Paths): HostLock | undefined {
  const path = hostLockPath(paths);
  NodeFS.mkdirSync(paths.state, { recursive: true });
  if (!NodeFS.existsSync(path)) NodeFS.closeSync(NodeFS.openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    // A command asking whether a host runs reads this file for a moment: wait that out.
    db.exec("PRAGMA busy_timeout = 1000; BEGIN EXCLUSIVE;");
  } catch (cause) {
    db.close();
    if (sqliteBusy(cause)) return undefined;
    throw cause;
  }
  let held = true;
  return {
    release: () => {
      if (!held) return;
      held = false;
      db.close();
    },
  };
}

/** Whether a supervisor holds the host's lock. Only reads: two commands asking at once never see each other. */
export function hostLockHeld(paths: Paths): boolean {
  const path = hostLockPath(paths);
  if (!NodeFS.existsSync(path)) return false;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch {
    return false;
  }
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN; SELECT count(*) FROM sqlite_master; ROLLBACK;");
    return false;
  } catch (cause) {
    return sqliteBusy(cause);
  } finally {
    db.close();
  }
}

const LOCKF = "/usr/bin/lockf";

/** Whether some process holds the launcher's lock now: `lockf` cannot take it (exit 75, EX_TEMPFAIL). */
function launcherLockTaken(path: string): boolean {
  // -k: never remove the file; -n: never create it; -t 0: do not wait.
  return NodeChild.spawnSync(LOCKF, ["-k", "-n", "-s", "-t", "0", path, "/usr/bin/true"], { stdio: "ignore" }).status === 75;
}

/**
 * Whether Cupola.app's launcher runs a host for this folder (macOS). Another command's own probe
 * holds the lock for a few milliseconds, so it counts only when taken twice in a row. `self` is
 * for a host that is starting: its own launcher holds the lock, so only another holder counts.
 */
function launcherLockHeld(paths: Paths, self: boolean): boolean {
  if (process.platform !== "darwin" || !NodeFS.existsSync(LOCKF)) return false;
  const path = launcherLockPath(paths);
  if (!NodeFS.existsSync(path) || !launcherLockTaken(path)) return false;
  if (self) return holders([path]).some((pid) => pid !== process.pid && pid !== process.ppid);
  NodeChild.spawnSync("/bin/sleep", ["0.03"], { stdio: "ignore" });
  return launcherLockTaken(path);
}

/** Whether something answers on the stop channel. */
export function controlAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = NodeNet.connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** os_unix.rs send_stop: `cupola stop`'s message to the running supervisor. */
export function sendStop(paths: Paths): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.connect(controlSocketPath(paths));
    socket.setTimeout(2_000, () => socket.destroy(new Error("the host did not take the stop request")));
    socket.once("connect", () => socket.end("stop\n"));
    socket.once("error", () => reject(new CliError("host is starting; retry stop in a moment", 1, { code: "host_starting", retryable: true })));
    socket.once("close", (failed) => (failed ? undefined : resolve()));
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid the host recorded (`supervisor.pid`), or 0 when there is none or that process is gone. */
function recordedPid(paths: Paths): number {
  try {
    const pid = Number(NodeFS.readFileSync(supervisorPidPath(paths), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : 0;
  } catch {
    return 0;
  }
}

/** The processes that have any of `files` open, by the files themselves (not their paths); none where `lsof` is missing. */
function holders(files: ReadonlyArray<string>): Array<number> {
  const present = files.filter((file) => NodeFS.existsSync(file));
  if (present.length === 0 || process.platform === "win32") return [];
  const lsof = NodeFS.existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
  const result = NodeChild.spawnSync(lsof, ["-t", "--", ...present], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (result.error !== undefined) return [];
  return [...new Set((result.stdout ?? "").split("\n").map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0))];
}

/** Whether `pid` runs a supervisor: `cupola start --foreground`, or Cupola.app's `__macos-serve`. */
function runsSupervisor(pid: number): boolean {
  const result = NodeChild.spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  const command = result.status === 0 ? (result.stdout ?? "") : "";
  return command.includes("--foreground") || command.includes("__macos-serve");
}

/** A host found running for a data folder. */
export interface RunningHost {
  /** The pid it recorded (inside Cupola.app, the launcher's); 0 while it has recorded none. */
  readonly pid: number;
  /** Whether its stop channel answers. */
  readonly channel: boolean;
}

/**
 * The host running for this data folder, or undefined (crates/wonderd/src/headless/main.rs
 * running_supervisor). `self`: asked by a host about to start, whose own launcher may hold the
 * launcher's lock.
 */
export async function runningHost(paths: Paths, options: { readonly self?: boolean } = {}): Promise<RunningHost | undefined> {
  const channel = await controlAnswers(controlSocketPath(paths));
  if (!channel && !hostLockHeld(paths) && !launcherLockHeld(paths, options.self === true)) return undefined;
  return { pid: recordedPid(paths), channel };
}

/** The running host's recorded pid (0 when it recorded none), or undefined when no host runs for this folder. */
export async function runningSupervisor(paths: Paths, options: { readonly self?: boolean } = {}): Promise<number | undefined> {
  return (await runningHost(paths, options))?.pid;
}

/** How long `cupola stop` waits for a running host's stop channel (a starting host opens it; a running one repairs it within `CHANNEL_REPAIR_MS`). */
const CHANNEL_WAIT_MS = 6_000;
/** How often a running host checks that its stop channel and pid record are still its own (supervisor.ts `ControlListener`). */
export const CHANNEL_REPAIR_MS = 2_000;

/**
 * Asks the running host to stop: `stop\n` on its channel. A host whose channel never answers (one
 * from 2.0.8 or earlier that lost it) gets SIGTERM instead, which the supervisor treats as the same
 * request; it goes to the processes holding the host's lock files, else to the recorded pid.
 * Resolves once asked (or when no host runs); the caller waits for the host to be gone.
 */
export async function requestStop(paths: Paths): Promise<void> {
  const deadline = Date.now() + CHANNEL_WAIT_MS;
  for (;;) {
    const host = await runningHost(paths);
    if (host === undefined) return;
    // A channel lost between the two looks is asked again.
    if (host.channel && (await sendStop(paths).then(() => true, () => false))) return;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const starting = new CliError("host is starting; retry stop in a moment", 1, { code: "host_starting", retryable: true });
  if (process.platform === "win32") throw starting;
  const recorded = recordedPid(paths);
  const pids = [...new Set([...holders([hostLockPath(paths), launcherLockPath(paths)]), ...(recorded > 0 ? [recorded] : [])])].filter(
    (pid) => pid !== process.pid && runsSupervisor(pid),
  );
  if (pids.length === 0) throw starting;
  for (const pid of pids) terminate(pid);
}

/** SIGTERM to `pid`; false when it is gone already. */
function terminate(pid: number): boolean {
  try {
    process.kill(pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

/** A file or folder itself, whatever path reaches it. */
export interface Identity {
  readonly dev: number;
  readonly ino: number;
}

export function identity(path: string): Identity | undefined {
  try {
    const stat = NodeFS.lstatSync(path);
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return undefined;
  }
}

export const sameIdentity = (left: Identity | undefined, right: Identity | undefined): boolean =>
  left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino;
