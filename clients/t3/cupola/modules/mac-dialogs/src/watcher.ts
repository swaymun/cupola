// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalTimersInEffect:off globalDate:off -- the watcher is a child process on the host's own clock, as the Rust task is.
/**
 * crates/wonderd/src/mac_dialogs.rs spawn_with_timing: the loop that runs the computer helper's
 * `--watch-dialogs` while a turn runs or a dialog it saw still waits, and once at start until it
 * knows the count (the Rust loop waited for a turn, so a host with none answered "Checking the
 * computer's dialogs." for as long as it ran). Cupola no longer raises a
 * dialog's window (`raise_dialog_source`): the phone's alert opens the computer's main screen.
 *
 * The Rust loop is a `tokio::select!` over the poll interval, the helper's next snapshot and the
 * retry timer; here each turn of the loop races the same three, keeping a snapshot that arrived
 * while another branch won for the next turn (the Rust channel holds it the same way).
 */
import type * as NodeChildProcess from "node:child_process";

import { Helper } from "@cupola/module-computer-sessions";
import type { Serde } from "@cupola/module-rpc-core";

import { type DialogSnapshot, dialogSnapshot, type DialogWindow, type MacDialogs } from "./dialogs.ts";

export interface Timing {
  readonly poll: number;
  readonly retryInitial: number;
  readonly retryMax: number;
  readonly healthyAfter: number;
  readonly firstSnapshot: number;
  readonly unverifiedAfter: number;
}

const POLL = 2_000;

/** crates/wonderd/src/mac_dialogs.rs TIMING, in milliseconds. */
export const TIMING: Timing = {
  poll: POLL,
  retryInitial: POLL,
  retryMax: 60_000,
  healthyAfter: 30_000,
  firstSnapshot: 10_000,
  unverifiedAfter: 30_000,
};

/** How long a watcher gets to exit after its standard input closes. */
export const STOP_GRACE = 1_000;

export type FailureReason = "launch" | "read" | "eof" | "invalid_output" | "first_snapshot_timeout";

export interface Failure {
  readonly reason: FailureReason;
  /** Rust `std::io::ErrorKind` as `{:?}` prints it, for launch and read failures. */
  readonly errorKind: string | undefined;
}

const failure = (reason: FailureReason, errorKind?: string): Failure => ({ reason, errorKind });

const RESTART = "On the computer, run cupola stop, then cupola start.";

/**
 * Why the dialogs cannot be checked, for the person, when a helper fails before it gave any snapshot.
 * One sentence of cause and one of action; no paths, output or error codes.
 */
export function unavailableReason(cause: Failure, timing: Timing): string {
  switch (cause.reason) {
    case "launch":
      return "Cupola’s computer helper could not start. Reinstall Cupola on the computer.";
    case "first_snapshot_timeout": {
      const seconds = Math.max(1, Math.round(timing.firstSnapshot / 1000));
      return `Cupola’s computer helper did not answer within ${seconds} second${seconds === 1 ? "" : "s"}. ${RESTART}`;
    }
    case "eof":
    case "read":
    case "invalid_output":
      return `Cupola’s computer helper stopped before it could check the computer’s dialogs. ${RESTART}`;
  }
}

/** Node's error codes as the Rust `io::ErrorKind` names them. */
export function errorKind(error: unknown): string {
  switch ((error as NodeJS.ErrnoException | undefined)?.code) {
    case "ENOENT":
      return "NotFound";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    case "EPIPE":
      return "BrokenPipe";
    default:
      return "Other";
  }
}

type Next = { readonly ok: true; readonly snapshot: DialogSnapshot } | { readonly ok: false; readonly failure: Failure };

/** One running `--watch-dialogs` helper: its snapshots in order, then at most one failure. */
export class Watch {
  readonly child: NodeChildProcess.ChildProcess;
  readonly started = Date.now();
  validSince: number | undefined;
  readonly #queue: Next[] = [];
  #waiting: ((next: Next) => void) | undefined;
  #pending: Promise<Next> | undefined;
  #done = false;

  constructor(child: NodeChildProcess.ChildProcess) {
    this.child = child;
    const lines = new Helper.LineBuffer(Helper.MAX_HELPER_LINE_BYTES);
    const stdout = child.stdout!;
    stdout.on("data", (chunk: Buffer) => {
      if (this.#done) return;
      let complete: Uint8Array[];
      try {
        complete = lines.push(chunk);
      } catch (error) {
        return this.#send({ ok: false, failure: failure("read", (error as { kind?: string }).kind ?? "Other") });
      }
      for (const line of complete) {
        const snapshot = dialogSnapshot(line);
        this.#send(snapshot === undefined ? { ok: false, failure: failure("invalid_output") } : { ok: true, snapshot });
        if (this.#done) return;
      }
    });
    stdout.on("error", (error) => this.#send({ ok: false, failure: failure("read", errorKind(error)) }));
    stdout.on("end", () => {
      try {
        lines.end();
        this.#send({ ok: false, failure: failure("eof") });
      } catch (error) {
        this.#send({ ok: false, failure: failure("read", (error as { kind?: string }).kind ?? "Other") });
      }
    });
  }

  #send(next: Next): void {
    if (this.#done) return;
    if (!next.ok) {
      this.#done = true;
      // Never retain arbitrary helper output past its first failure.
      this.child.stdout?.removeAllListeners("data");
    }
    if (this.#waiting !== undefined) {
      const waiting = this.#waiting;
      this.#waiting = undefined;
      waiting(next);
    } else {
      this.#queue.push(next);
    }
  }

  /** The next snapshot or failure; the same promise until it settles, so a lost race loses nothing. */
  next(): Promise<Next> {
    if (this.#pending !== undefined) return this.#pending;
    const queued = this.#queue.shift();
    const pending =
      queued !== undefined ? Promise.resolve(queued) : new Promise<Next>((resolve) => (this.#waiting = resolve));
    this.#pending = pending;
    void pending.then(() => {
      if (this.#pending === pending) this.#pending = undefined;
    });
    return pending;
  }

  exitCode(): number | null {
    return this.child.exitCode;
  }

  /**
   * Closing standard input is the watcher's stop signal; the macOS launcher then exits and cleans
   * up after itself. A watcher that ignores it is killed after the grace.
   */
  stop(): void {
    this.#done = true;
    this.child.stdout?.removeAllListeners("data");
    this.child.stdout?.destroy();
    const child = this.child;
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin?.end();
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, STOP_GRACE);
    child.once("exit", () => clearTimeout(timer));
  }
}

/** Starts `--watch-dialogs`; the spawn's own failure is a launch failure. */
export function launch(spawn: (args: ReadonlyArray<string>) => NodeChildProcess.ChildProcess): Promise<Watch | Failure> {
  return new Promise((resolve) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = spawn(["--watch-dialogs"]);
    } catch (error) {
      return resolve(failure("launch", errorKind(error)));
    }
    child.stdin?.on("error", () => undefined);
    child.once("error", (error) => resolve(failure("launch", errorKind(error))));
    child.once("spawn", () => resolve(new Watch(child)));
  });
}

export interface WatcherDeps {
  readonly dialogs: MacDialogs;
  readonly spawn: (args: ReadonlyArray<string>) => NodeChildProcess.ChildProcess;
  /** Conversations that read as working (T3's running threads and followed external ones). */
  readonly running: () => Promise<ReadonlySet<string>>;
  readonly sync: (running: ReadonlySet<string>) => Promise<void>;
  /** One fixed-size operational record per delayed retry, without paths, window metadata or output. */
  readonly log: (fields: Serde.Writable) => void;
  readonly timing: Timing;
}

const sleep = (milliseconds: number, signal: AbortSignal): Promise<"slept"> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve("slept"), Math.max(0, milliseconds));
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });

/** The running watcher loop; `stop` ends it and its helper. */
export interface Watcher {
  readonly stop: () => Promise<void>;
  /** The helper running now, if any (tests). */
  readonly current: () => Watch | undefined;
}

export function startWatcher(deps: WatcherDeps): Watcher {
  const { dialogs, timing } = deps;
  const abort = new AbortController();
  let watch: Watch | undefined;
  let dialogOpen = false;
  let active = false;
  let unverifiedSince: number | undefined;
  const retry = { delay: 0, at: Date.now() };
  let nextTick = Date.now();

  const failed = (cause: Failure) => {
    // A helper that never gave a snapshot cannot check anything: the person is told why. A failure
    // after valid service is a blip the retry covers, so the last snapshot stands.
    if (watch?.validSince === undefined) dialogs.unavailable = unavailableReason(cause, timing);
    retry.delay = retry.delay === 0 ? timing.retryInitial : Math.min(retry.delay * 2, timing.retryMax);
    retry.at = Date.now() + retry.delay;
    const exit = watch?.exitCode() ?? null;
    deps.log({ reason: cause.reason, errorKind: cause.errorKind ?? null, exitCode: exit, retryMs: retry.delay });
    watch?.stop();
    watch = undefined;
  };

  const loop = async () => {
    while (!abort.signal.aborted) {
      const branches: Array<Promise<{ kind: "tick" } | { kind: "next"; next: Next } | { kind: "retry" }>> = [
        sleep(nextTick - Date.now(), abort.signal).then(() => ({ kind: "tick" as const })),
      ];
      const current = watch;
      if (current !== undefined) branches.push(current.next().then((next) => ({ kind: "next" as const, next })));
      if (active && watch === undefined) branches.push(sleep(retry.at - Date.now(), abort.signal).then(() => ({ kind: "retry" as const })));
      const aborted = new Promise<undefined>((resolve) => abort.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      const won = await Promise.race([...branches, aborted]);
      if (won === undefined || abort.signal.aborted) break;
      let cause: Failure | undefined;
      if (won.kind === "tick") {
        // tokio's interval with `MissedTickBehavior::Delay`: the next tick is a period after this one.
        nextTick = Date.now() + timing.poll;
        if (watch !== undefined && watch.validSince === undefined && Date.now() - watch.started >= timing.firstSnapshot) {
          cause = failure("first_snapshot_timeout");
        }
      } else if (won.kind === "next" && current === watch) {
        if (won.next.ok) {
          unverifiedSince = undefined;
          dialogOpen = won.next.snapshot.open;
          dialogs.windows = [...won.next.snapshot.windows];
          dialogs.snapshotKnown = true;
          dialogs.unavailable = undefined;
          if (watch !== undefined) watch.validSince ??= Date.now();
        } else {
          cause = won.next.failure;
        }
      }
      // A spawn or a single valid line followed by an immediate exit is not recovery. Quiet after
      // a valid snapshot is normal: the helper only emits changes, so require sustained service.
      if (watch?.validSince !== undefined && Date.now() - watch.validSince >= timing.healthyAfter) retry.delay = 0;
      if (cause !== undefined) {
        failed(cause);
        // Brief failures retain attention, but an unverifiable snapshot must not leave a permanent
        // count or a dead window target.
        unverifiedSince ??= Date.now();
      }
      if (unverifiedSince !== undefined && Date.now() - unverifiedSince >= timing.unverifiedAfter) {
        dialogOpen = false;
        dialogs.snapshotKnown = true;
      }
      const running = await deps.running();
      if (abort.signal.aborted) break;
      // Until one check has succeeded the count is unknown, so the watcher checks once at start
      // (the first snapshot comes within `firstSnapshot` or fails) and retries with the doubling delay
      // while its helper cannot answer, turn or not; after that it watches only while a turn runs or
      // a dialog it saw still waits.
      const checking = !dialogs.snapshotKnown || dialogs.unavailable !== undefined;
      active = running.size > 0 || dialogOpen || checking;
      if (!active) {
        watch?.stop();
        watch = undefined;
        dialogOpen = false;
      } else if (watch === undefined && Date.now() >= retry.at) {
        const started = await launch(deps.spawn);
        if (started instanceof Watch) {
          if (abort.signal.aborted) {
            started.stop();
            break;
          }
          watch = started;
        } else {
          failed(started);
        }
      }
      if (!dialogOpen) dialogs.windows = [];
      await deps.sync(running);
    }
    watch?.stop();
    watch = undefined;
  };
  const done = loop();
  return {
    stop: async () => {
      abort.abort();
      await done;
    },
    current: () => watch,
  };
}
