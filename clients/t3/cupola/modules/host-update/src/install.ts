// @effect-diagnostics nodeBuiltinImport:off -- starts the release's own `cupola update` and reads the file it writes.
// @effect-diagnostics globalDate:off -- progress carries a wall-clock time, read by plain Node on both sides.
/**
 * Installing an update from a paired device (Settings → About → Updates in Cupola for Chrome). An
 * update stops and restarts the host, so it cannot run inside the host: the host starts this
 * release's own `cupola update --json` (cli/src/update.ts, the same code a terminal runs) as a
 * process of its own, which outlives the host it restarts. The updater writes where it is to one
 * file (`UpdateProgress`, `CUPOLA_UPDATE_PROGRESS` names it); the host serves that file on
 * `GET /api/v1/host/update` (updateRoute.ts), before the restart and, after it, from the new release,
 * so a device that reconnects reads how the update ended.
 *
 * The updater must outlive the host's own stop:
 *
 * - Under a systemd service (`INVOCATION_ID` is set), `systemctl --user stop` ends every process in
 *   the service's cgroup, so it runs in a scope of its own (`systemd-run --user --scope`).
 * - Elsewhere it is a new session (`detached`), outside the host's process group, which the
 *   supervisor and launchd stop.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Names the progress file for `cupola update`; set only by the host when a device asked. */
export const PROGRESS_ENV = "CUPOLA_UPDATE_PROGRESS";

/**
 * Where an update from a device is. `checking`, `downloading`, `verifying` and `restarting` are on
 * the way; `done` (restarted on `to`, or installed when nothing ran), `upToDate` and `failed` are
 * ends. `failed` says why in `reason`, and `rolledBack` when the release before runs again.
 */
export type UpdateStep = "starting" | "checking" | "downloading" | "verifying" | "restarting" | "done" | "upToDate" | "failed";

export type UpdateProgress = {
  readonly step: UpdateStep;
  /** The release the update started from. */
  readonly from: string;
  /** The release it installs, once the feed named it. */
  readonly to?: string;
  readonly reason?: string;
  readonly rolledBack?: boolean;
  /** The updater's process, while it runs. */
  readonly pid?: number;
  /** Wall-clock milliseconds of this step. */
  readonly at: number;
};

const ENDS: ReadonlySet<UpdateStep> = new Set(["done", "upToDate", "failed"]);
export const isEnd = (step: UpdateStep): boolean => ENDS.has(step);

/** The host's progress file in its data folder (beside the CLI's `headless` state). */
export const progressPath = (dataDir: string): string => NodePath.join(dataDir, "headless", "update-progress.json");
/** Everything the updater prints, for whoever needs more than the reason. */
export const updateLogPath = (dataDir: string): string => NodePath.join(dataDir, "headless", "update.log");

/** Writes `progress` whole (a rename), so a reader never sees half of it. */
export function writeProgress(file: string, progress: UpdateProgress): void {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temporary, `${JSON.stringify(progress)}\n`, { mode: 0o600 });
  NodeFS.renameSync(temporary, file);
}

const STEPS: ReadonlySet<string> = new Set(["starting", "checking", "downloading", "verifying", "restarting", "done", "upToDate", "failed"]);

export function readProgress(file: string): UpdateProgress | undefined {
  try {
    const value = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof value["step"] !== "string" || !STEPS.has(value["step"]) || typeof value["from"] !== "string" || typeof value["at"] !== "number") {
      return undefined;
    }
    return value as unknown as UpdateProgress;
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** How long a finished update is still told to a device that reconnects. */
const TOLD_MS = 30 * 60 * 1000;
/** An updater that has not started in this long (or whose process is gone) did not run. */
const START_MS = 30 * 1000;

export const STOPPED_REASON = "The update stopped before it finished. Nothing was changed unless Cupola says a new version runs; try again.";

/**
 * The update a device should hear about, or undefined: an end within the last half hour, or one on
 * its way. An updater whose process is gone before it reached an end stopped (a crash, a reboot):
 * that is a failure, and the file is rewritten to say so.
 */
export function currentProgress(file: string, now: number = Date.now()): UpdateProgress | undefined {
  const progress = readProgress(file);
  if (progress === undefined) return undefined;
  if (isEnd(progress.step)) return now - progress.at <= TOLD_MS ? progress : undefined;
  const gone = progress.pid === undefined ? now - progress.at > START_MS : !alive(progress.pid);
  if (!gone) return progress;
  const stopped: UpdateProgress = { step: "failed", from: progress.from, ...(progress.to === undefined ? {} : { to: progress.to }), reason: STOPPED_REASON, at: now };
  try {
    writeProgress(file, stopped);
    return stopped;
  } catch (error) {
    // A data folder that takes no write: the device is told all the same, and why it is told again.
    return { ...stopped, reason: `${STOPPED_REASON} (Cupola could not record this: ${error instanceof Error ? error.message : String(error)})` };
  }
}

/** True when an update is on its way now (a device must not start a second one). */
export const updating = (file: string): boolean => {
  const progress = currentProgress(file);
  return progress !== undefined && !isEnd(progress.step);
};

/**
 * This release's `cupola` entry beside its server: a release's `lib/cli.mjs` (every chunk is in one
 * folder, cli/src/layout.ts), else the CLI's source when the host runs from a checkout.
 */
export function cliEntry(here: string = import.meta.dirname): string {
  const packaged = NodePath.join(here, "cli.mjs");
  return NodeFS.existsSync(packaged) ? packaged : NodePath.resolve(here, "../../../cli/src/main.ts");
}

/** The message of a `--json` error line (`{"error":{"message":…}}`), or undefined for any other line. */
function errorMessage(line: string): string | undefined {
  if (!line.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const message = (parsed as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof message === "string" && message !== "" ? message : undefined;
}

/** The updater's error: the `--json` error line's message (cli/src/paths.ts `errorJson`), else its last line. */
export function lastError(log: string): string | undefined {
  let text: string;
  try {
    text = NodeFS.readFileSync(log, "utf8");
  } catch {
    return undefined;
  }
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  for (const line of [...lines].reverse()) {
    const message = errorMessage(line);
    if (message !== undefined) return message;
  }
  const last = lines.at(-1);
  return last === undefined ? undefined : last.slice(0, 500);
}

export interface StartUpdate {
  readonly dataDir: string;
  readonly from: string;
  readonly cli: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly node?: string;
  readonly platform?: NodeJS.Platform;
  readonly spawn?: typeof NodeChild.spawn;
}

/** The program and words that run `cupola update --json` outside the host's own stop (file comment). */
export function updaterCommand(start: StartUpdate): { readonly program: string; readonly args: ReadonlyArray<string> } {
  const node = start.node ?? process.execPath;
  const words = [start.cli, "update", "--json"];
  const underSystemd = (start.platform ?? process.platform) === "linux" && (start.env["INVOCATION_ID"] ?? "") !== "";
  if (!underSystemd) return { program: node, args: words };
  return { program: "systemd-run", args: ["--user", "--scope", "--quiet", "--collect", `--unit=cupola-update-${Date.now()}`, node, ...words] };
}

/**
 * Starts the updater and says so in the progress file; its output goes to `update.log`. Throws
 * with a sentence when it could not start.
 */
export function startUpdate(start: StartUpdate): UpdateProgress {
  if (!NodeFS.existsSync(start.cli)) throw new Error(`This Cupola has no updater beside it (${start.cli}). Run \`cupola update\` on the computer.`);
  const file = progressPath(start.dataDir);
  const log = updateLogPath(start.dataDir);
  NodeFS.mkdirSync(NodePath.dirname(log), { recursive: true });
  const out = NodeFS.openSync(log, "w", 0o600);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(start.env)) if (value !== undefined) env[key] = value;
  // The updater reads the loopback capability from its file, as a terminal's `cupola` does.
  delete env["WONDER_LOOPBACK_CAPABILITY"];
  env[PROGRESS_ENV] = file;
  const command = updaterCommand(start);
  const progress: UpdateProgress = { step: "starting", from: start.from, at: Date.now() };
  writeProgress(file, progress);
  try {
    const child = (start.spawn ?? NodeChild.spawn)(command.program, [...command.args], {
      detached: true,
      stdio: ["ignore", out, out],
      env,
      windowsHide: true,
    });
    child.once("error", (error) => {
      writeProgress(file, { step: "failed", from: start.from, reason: `The updater could not start (${error.message}).`, at: Date.now() });
    });
    // The updater refused before it wrote a step of its own (an install it cannot replace, a bad
    // option): its own error, from its output. A host it restarted is gone before this runs.
    child.once("exit", () => {
      const now = readProgress(file);
      if (now !== undefined && !isEnd(now.step)) {
        writeProgress(file, { step: "failed", from: start.from, ...(now.to === undefined ? {} : { to: now.to }), reason: lastError(log) ?? STOPPED_REASON, at: Date.now() });
      }
    });
    child.unref();
  } finally {
    NodeFS.closeSync(out);
  }
  return progress;
}
