// @effect-diagnostics nodeBuiltinImport:off -- the supervisor owns real child processes and their sessions.
// @effect-diagnostics globalTimers:off -- the supervisor's loop and waits are plain timers.
/**
 * A child the supervisor owns, with everything it starts (crates/wonderd/src/headless/process.rs
 * `OwnedChild`). On Unix the daemon leads a session of its own (`setsid`), so its provider
 * bridges and their children can be stopped together; on Windows the whole tree is ended with
 * `taskkill /T`.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { type DaemonLog, type HostLog, LineRelay } from "./hostLog.ts";

/** How a child ended: Node's `exit` event. */
export interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** Rust's `ExitStatus` Display: `exit status: 1`, or `signal: 9 (SIGKILL)`. */
export function describeExit(status: ExitStatus): string {
  if (status.signal !== null) {
    const number = NodeOS.constants.signals[status.signal];
    return `signal: ${number} (${status.signal})`;
  }
  return `exit status: ${status.code ?? -1}`;
}

/**
 * crates/wonderd/src/headless/main.rs crashed: a failure exit, as systemd's `Restart=on-failure`
 * counts one. A clean exit, or a stop signal someone sent on purpose, is not a crash.
 */
export function crashed(status: ExitStatus): boolean {
  if (status.signal === "SIGTERM" || status.signal === "SIGINT") return false;
  return status.signal !== null || status.code !== 0;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What to run: a program and its arguments, with the environment it gets whole. */
export interface CommandLine {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

export class OwnedChild {
  readonly #child: NodeChild.ChildProcess;
  #status: ExitStatus | undefined;
  readonly #exited: Promise<ExitStatus>;
  #reaped = false;

  private constructor(child: NodeChild.ChildProcess) {
    this.#child = child;
    this.#exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.#status = { code, signal };
        resolve(this.#status);
      });
      child.once("error", () => {
        this.#status ??= { code: 127, signal: null };
        resolve(this.#status);
      });
    });
  }

  /**
   * process.rs `spawn_daemon`: its own session on Unix, stdin closed, and both output pipes
   * relayed line by line to the host log and the daemon's JSONL log.
   */
  static spawnDaemon(command: CommandLine, log: HostLog | undefined, daemon: DaemonLog | undefined): OwnedChild {
    const child = NodeChild.spawn(command.program, [...command.args], {
      env: command.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    for (const stream of ["stdout", "stderr"] as const) {
      const relay = new LineRelay(stream, log, daemon);
      const pipe = child[stream];
      pipe?.setEncoding("utf8");
      pipe?.on("data", (chunk: string) => relay.push(chunk));
      pipe?.on("end", () => relay.end());
      pipe?.on("error", () => relay.end());
    }
    return new OwnedChild(child);
  }

  get pid(): number {
    return this.#child.pid ?? 0;
  }

  /** process.rs `exited`: whether the child itself has exited (not yet reaped counts). */
  exited(): boolean {
    return this.#status !== undefined;
  }

  get status(): ExitStatus | undefined {
    return this.#status;
  }

  /** Resolves once the child has exited. */
  get done(): Promise<ExitStatus> {
    return this.#exited;
  }

  /** process.rs `terminate_leader`: SIGTERM to the daemon alone; it stops what it started itself. */
  terminateLeader(): void {
    if (process.platform === "win32") {
      this.terminate();
      return;
    }
    signal(this.pid, "SIGTERM");
  }

  /** process.rs `terminate`: SIGTERM to the whole group. */
  terminate(): void {
    if (process.platform === "win32") {
      treeKill(this.pid);
      return;
    }
    signal(-this.pid, "SIGTERM");
  }

  /** process.rs `kill_descendants`: SIGKILL to the group, then whatever is left of the session. */
  killDescendants(): void {
    if (this.pid === 0) return;
    if (process.platform === "win32") {
      treeKill(this.pid);
      return;
    }
    signal(-this.pid, "SIGKILL");
    killSession(this.pid);
  }

  /** process.rs `finish`: stops everything the child left, then waits for the child. */
  async finish(): Promise<ExitStatus> {
    this.killDescendants();
    const status = await this.#exited;
    this.#reaped = true;
    return status;
  }

  /** process.rs `impl Drop for OwnedChild`. */
  async drop(): Promise<void> {
    if (!this.#reaped) await this.finish();
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // ESRCH: already gone, which is what the signal was for.
    return;
  }
}

function treeKill(pid: number): void {
  if (pid === 0) return;
  NodeChild.spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
}

/** The session a process belongs to, from `/proc/<pid>/stat` (field 6); undefined off Linux. */
function sessionOf(pid: number): number | undefined {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const session = Number(fields[3]);
    return Number.isInteger(session) ? session : undefined;
  } catch {
    return undefined;
  }
}

/**
 * process.rs kill_session: a process that left the daemon's group but stayed in its session
 * (a provider bridge's own group) is killed too. Linux reads `/proc`; elsewhere the group kill
 * is all there is.
 */
function killSession(leader: number): void {
  if (process.platform !== "linux") return;
  for (let round = 0; round < 10; round += 1) {
    let pids: Array<number>;
    try {
      pids = NodeFS.readdirSync("/proc")
        .filter((name) => /^\d+$/.test(name))
        .map(Number);
    } catch {
      return;
    }
    const members = pids.filter((pid) => pid !== leader && sessionOf(pid) === leader);
    if (members.length === 0) return;
    for (const pid of members) signal(pid, "SIGKILL");
  }
}
