// @effect-diagnostics nodeBuiltinImport:off -- the updater moves release folders, links the command and runs the new release.
// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
// @effect-diagnostics globalTimers:off -- waits for the restarted host to answer.
// @effect-diagnostics cryptoRandomUUID:off -- the update request id is a plain UUID, as `cupola update` sends outside Effect.
/**
 * `cupola update`: installs Cupola's newest release from its feed, restarts the host on it, and goes
 * back to the release that ran before when the new one does not come up
 * (crates/wonderd/src/headless/main.rs `update`; the feed, the check and the verified download are
 * `@cupola/module-host-update/release`).
 *
 * Two layouts, as the installers leave them:
 *
 * - **Releases side by side** (Linux's install.sh, cli/src/install.ts; Windows the same way): every
 *   release in `<prefix>/versions/<v>`, `<bin>/cupola` a link to the one in use (a `cupola.cmd`
 *   on Windows), and `install.json` naming it (`targets.cupola`) and the one before (`previous`).
 *   An update unpacks and checks the new release, moves the link, retargets the service with the
 *   new release's own `cupola setup --autostart` (or starts it the way it ran), and keeps the
 *   previous folder. Older ones are removed.
 * - **The Mac app** (scripts/package-t3-mac.sh): `Cupola.app` itself is replaced. The app the
 *   update replaces is kept in `<data>/headless/previous/Cupola.app`; the new one must carry the
 *   same bundle identifier and team signature and say it is the feed's version.
 *
 * In both, a running host is asked first (`update.work`, `update.prepare`: computer sharing or
 * agents at work defer it unless `--yes`), stopped, and restarted on the new release, which must
 * be the program the host's supervisor runs and must answer `host.status` within a minute. If it
 * does not, the previous release is put back and started, and the update says so.
 * `cupola update --rollback` goes back to the kept release on purpose.
 *
 * A paired device's Install update (Cupola for Chrome's Settings) runs this same command: the host
 * starts it outside itself with `CUPOLA_UPDATE_PROGRESS` naming a file, where every step is written
 * (`@cupola/module-host-update/install`), so the host before the restart and the one after can tell
 * the device how it went.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  type Channel,
  downloadVerified,
  type Env,
  feedOf,
  type Fetch,
  installFolder,
  newer,
  readInstallReceipt,
  readRelease,
  RECEIPT_OWNER,
  targetOf,
  unpack,
  UpdateError,
  validVersion,
  verifySums,
  channelOf,
} from "@cupola/module-host-update/release";
import { PROGRESS_ENV, type UpdateProgress, type UpdateStep, writeProgress } from "@cupola/module-host-update/install";

import { stop } from "./commands.ts";
import { Local } from "./local.ts";
import { CliError, loadConfig, type Paths } from "./paths.ts";
import { serviceState } from "./service.ts";
import { runningSupervisor } from "./supervisor.ts";

export type Print = (line: string) => void;

export interface UpdateArgs {
  readonly check: boolean;
  /** Follow this channel (and remember it); undefined: the receipt's. */
  readonly channel?: Channel;
  /** Exactly this version (`versions/<v>.json`), older ones included. */
  readonly version?: string;
  /** Pause running agents without asking. */
  readonly yes: boolean;
  /** Go back to the kept previous release. */
  readonly rollback: boolean;
}

/** What `cupola update --json` prints (the Rust host's `UpdateOutput`, plus `rolledBack`). */
export interface UpdateOutput {
  channel: Channel;
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  installed: boolean;
  restarted: boolean;
  /** The new release did not come up, so the previous one runs again. */
  rolledBack: boolean;
  previous: string | null;
}

/** The running host, as the updater needs it. `realHost` in production; tests pass their own. */
export interface HostControl {
  /** Whether a host runs now. */
  readonly running: () => Promise<boolean>;
  /** Whether a service (systemd unit, LaunchAgent, logon task) starts the host. */
  readonly serviceInstalled: () => Promise<boolean>;
  /**
   * `update.work`, then `update.prepare`: undefined when the host agreed to restart (its work
   * paused), else why not, in a sentence. `cancel` releases the pause when the update stops early.
   */
  readonly prepare: (yes: boolean) => Promise<{ readonly cancel: () => Promise<void> } | string>;
  /** Stops the host (through the service when it runs it). */
  readonly stop: () => Promise<void>;
  /** The command line of the host's supervisor, when one runs. */
  readonly supervisorProgram: () => Promise<string | undefined>;
}

/** One installed layout (see the file comment). */
export type Installation =
  | {
      readonly kind: "versions";
      readonly prefix: string;
      readonly binDir: string;
      readonly receipt: Record<string, unknown>;
      readonly platform: NodeJS.Platform;
    }
  | { readonly kind: "app"; readonly app: string; readonly bundleId: string; readonly keep: string };

export interface UpdateContext {
  readonly installation: Installation;
  readonly current: string;
  readonly env: Env;
  readonly host: HostControl;
  readonly print: Print;
  readonly json: boolean;
  readonly fetcher?: Fetch;
  /** How long the restarted host has to come up (60 s, as the Rust updater). */
  readonly startMs?: number;
  /** The Mac app's signature and version check (`verifyMacApp`); tests of the swap pass their own. */
  readonly verifyApp?: (app: string, version: string, bundleId: string) => void;
  /** Where each step goes for a device that asked; default: the file `CUPOLA_UPDATE_PROGRESS` names, else nowhere. */
  readonly progress?: (step: UpdateStep, detail?: { readonly to?: string | null; readonly reason?: string; readonly rolledBack?: boolean }) => void;
}

/** Writes each step to `file` (install.ts `UpdateProgress`); a step that cannot be written does not stop the update. */
export function progressFile(file: string, from: string): NonNullable<UpdateContext["progress"]> {
  let to: string | undefined;
  return (step, detail = {}) => {
    if (typeof detail.to === "string") to = detail.to;
    const progress: UpdateProgress = {
      step,
      from,
      ...(to === undefined ? {} : { to }),
      ...(detail.reason === undefined ? {} : { reason: detail.reason }),
      ...(detail.rolledBack === true ? { rolledBack: true } : {}),
      pid: process.pid,
      at: Date.now(),
    };
    try {
      writeProgress(file, progress);
    } catch (error) {
      // The update goes on (a terminal-only reader); the device hears that it stopped (install.ts `currentProgress`).
      process.stderr.write(`Cupola could not write the update's progress to ${file}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  };
}

const writers = new WeakMap<UpdateContext, NonNullable<UpdateContext["progress"]>>();

/** The context's progress, or the file the host named, or nothing: one writer per update, which remembers its `to`. */
const progressOf = (ctx: UpdateContext): NonNullable<UpdateContext["progress"]> => {
  if (ctx.progress !== undefined) return ctx.progress;
  let writer = writers.get(ctx);
  if (writer === undefined) {
    const file = ctx.env[PROGRESS_ENV];
    writer = file === undefined || file === "" ? () => {} : progressFile(file, ctx.current);
    writers.set(ctx, writer);
  }
  return writer;
};

const UPDATED_HOST_START_MS = 60_000;

// ---------------------------------------------------------------- releases side by side

/** The command inside a release folder. */
export const releaseCommand = (release: string, platform: NodeJS.Platform): string =>
  NodePath.join(release, "bin", platform === "win32" ? "cupola.cmd" : "cupola");

/** The release folder of a command (`<prefix>/versions/<v>/bin/cupola` → `<prefix>/versions/<v>`). */
const releaseOf = (command: string): string => NodePath.dirname(NodePath.dirname(command));

/** Runs a release's own `cupola` (output captured); its exit status and output. */
function runCommand(command: string, args: ReadonlyArray<string>, env: Env, timeoutMs = 120_000): { ok: boolean; stdout: string; stderr: string } {
  const result = NodeChild.spawnSync(command, [...args], {
    encoding: "utf8",
    env: env as NodeJS.ProcessEnv,
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
    shell: command.endsWith(".cmd"),
    windowsHide: true,
  });
  return { ok: result.error === undefined && result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** The release says it is `version` when run here (`cupola --version --json`). */
function checkRuns(command: string, version: string, env: Env): void {
  // `--version` first; a release from before it (and the Rust host, whose `--version` prints text) answers `version`.
  const reads = (args: ReadonlyArray<string>): boolean => {
    const ran = runCommand(command, args, env, 60_000);
    try {
      return ran.ok && (JSON.parse(ran.stdout) as { version?: unknown } | null)?.version === version;
    } catch {
      return false;
    }
  };
  if (!reads(["--version", "--json"]) && !reads(["version", "--json"])) {
    throw new UpdateError(`The downloaded release does not run as Cupola ${version} on this computer; nothing changed.`);
  }
}

/** The release folder's own description (cli/pack/build.ts `release.json`) matches this computer and version. */
function checkReleaseJson(root: string, version: string, platform: NodeJS.Platform): void {
  let release: Record<string, unknown>;
  try {
    release = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "release.json"), "utf8")) as Record<string, unknown>;
  } catch {
    throw new UpdateError("The download is not a Cupola release (no release.json); nothing changed.");
  }
  const os = platform === "win32" ? "windows" : platform;
  if (release["name"] !== "cupola" || release["platform"] !== os || release["arch"] !== process.arch || release["version"] !== version) {
    throw new UpdateError(`The download is not Cupola ${version} for ${os} ${process.arch}; nothing changed.`);
  }
}

/** Points `<bin>/cupola` at `command`: one rename of a new link, or a `cupola.cmd` that calls it on Windows. */
function pointCommand(binDir: string, command: string, platform: NodeJS.Platform): void {
  NodeFS.mkdirSync(binDir, { recursive: true });
  if (platform === "win32") {
    const shim = NodePath.join(binDir, "cupola.cmd");
    NodeFS.writeFileSync(`${shim}.new`, `@echo off\r\n"${command}" %*\r\n`);
    NodeFS.renameSync(`${shim}.new`, shim);
    return;
  }
  const link = NodePath.join(binDir, "cupola");
  const temporary = `${link}.cupola-new`;
  NodeFS.rmSync(temporary, { force: true });
  NodeFS.symlinkSync(command, temporary);
  NodeFS.renameSync(temporary, link);
}

function writeReceipt(prefix: string, receipt: Record<string, unknown>): void {
  const path = NodePath.join(prefix, "install.json");
  NodeFS.writeFileSync(`${path}.tmp`, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(`${path}.tmp`, path);
}

/** One update at a time per install: a lock file holding the updater's pid; a dead updater's is taken over. */
function lock(dir: string): () => void {
  NodeFS.mkdirSync(dir, { recursive: true });
  const path = NodePath.join(dir, ".update.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      NodeFS.writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
      return () => NodeFS.rmSync(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number(NodeFS.readFileSync(path, "utf8").trim());
      if (Number.isSafeInteger(holder) && holder > 0 && alive(holder)) {
        throw new CliError(`Another Cupola update is running (pid ${holder}).`);
      }
      NodeFS.rmSync(path, { force: true });
    }
  }
  throw new CliError("Could not take the update lock.");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs a step whose failure must not hide the error being reported: why it failed, or undefined. */
async function attempt(step: () => Promise<void>): Promise<string | undefined> {
  try {
    await step();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The error an update stopped with, after the host's pause was lifted (or why it could not be). */
async function releasePause(error: unknown, lease: { readonly cancel: () => Promise<void> } | undefined): Promise<never> {
  const why = lease === undefined ? undefined : await attempt(lease.cancel);
  if (why === undefined || !(error instanceof Error)) throw error;
  throw new CliError(`${error.message} The host's pause could not be lifted (${why}); it lifts by itself within a minute.`);
}

/**
 * Waits until the host's supervisor runs `program` (a path its command line contains) and the
 * host answers `host.status` (`<command> status --json`), at most `ms`. Undefined when it did;
 * else why not.
 */
async function waitUp(command: string, program: string, ctx: UpdateContext, ms: number): Promise<string | undefined> {
  const deadline = Date.now() + ms;
  let why = "it did not start";
  for (;;) {
    const supervisor = await ctx.host.supervisorProgram();
    if (supervisor === undefined) why = "it did not start";
    else if (!supervisor.includes(program)) why = "the host still runs another release";
    else {
      const status = runCommand(command, ["status", "--json"], ctx.env, 30_000);
      let answer: { supervisorPid?: unknown; host?: unknown } | undefined;
      try {
        answer = JSON.parse(status.stdout) as typeof answer;
      } catch {
        answer = undefined;
      }
      if (status.ok && typeof answer?.supervisorPid === "number" && answer.host !== null && answer.host !== undefined) return undefined;
      why = "it did not answer";
    }
    if (Date.now() >= deadline) return `${why} within ${Math.round(ms / 1000)} seconds`;
    await sleep(250);
  }
}

/** Starts the host on `command` the way it ran before: its service, or `cupola start`. */
function startWith(command: string, service: boolean, env: Env): void {
  // `setup --autostart` first; a release from before it (a rollback's, or `--version` of an older one) has `service install`.
  if (service && runCommand(command, ["setup", "--autostart"], env).ok) return;
  const started = runCommand(command, service ? ["service", "install"] : ["start"], env);
  if (!started.ok) throw new UpdateError(`\`cupola ${service ? "service install" : "start"}\` failed: ${(started.stderr || started.stdout).trim()}`);
}

interface Switch {
  readonly from: string;
  readonly to: string;
  readonly version: string;
  readonly previousVersion: string;
}

/**
 * The switch for releases side by side: the command link, the receipt, the restart, the check,
 * and the way back. `fresh` is a folder this update placed (removed again when it fails).
 */
async function switchVersions(
  ctx: UpdateContext,
  installation: Extract<Installation, { kind: "versions" }>,
  change: Switch,
  output: UpdateOutput,
  fresh: boolean,
  yes: boolean,
  channel: Channel | undefined,
): Promise<void> {
  const { prefix, binDir, platform } = installation;
  const before = installation.receipt;
  const wasRunning = await ctx.host.running();
  const service = await ctx.host.serviceInstalled();
  progressOf(ctx)("restarting", { to: change.version });
  let lease: { readonly cancel: () => Promise<void> } | undefined;
  if (wasRunning) {
    const prepared = await ctx.host.prepare(yes);
    if (typeof prepared === "string") throw new CliError(prepared);
    lease = prepared;
  }
  try {
    if (wasRunning) await ctx.host.stop();
  } catch (error) {
    return releasePause(error, lease);
  }
  const next: Record<string, unknown> = {
    ...before,
    owner: RECEIPT_OWNER,
    version: change.version,
    targets: { ...(before["targets"] as Record<string, unknown> | undefined), cupola: change.to },
    previous: change.from,
    // A plain `cupola update` keeps following the channel an update followed (`remember_channel`).
    ...(channel === undefined ? {} : { channel }),
  };
  pointCommand(binDir, change.to, platform);
  writeReceipt(prefix, next);
  output.installed = true;
  if (!wasRunning && !service) return;
  const back = async (why: string): Promise<never> => {
    const unstopped = await attempt(ctx.host.stop);
    pointCommand(binDir, change.from, platform);
    writeReceipt(prefix, before);
    output.installed = false;
    output.rolledBack = true;
    let restored = "";
    try {
      startWith(change.from, service, ctx.env);
      const up = await waitUp(change.from, releaseOf(change.from), ctx, ctx.startMs ?? UPDATED_HOST_START_MS);
      restored = up === undefined ? ` Cupola ${change.previousVersion} runs again.` : ` Cupola ${change.previousVersion} is back in place, but ${up}; see \`cupola status --logs 50\`.`;
    } catch (error) {
      restored = ` Cupola ${change.previousVersion} is back in place but did not start: ${(error as Error).message}`;
    }
    if (fresh) NodeFS.rmSync(releaseOf(change.to), { recursive: true, force: true });
    const stopNote = unstopped === undefined ? "" : ` Stopping it failed: ${unstopped}.`;
    throw new CliError(`Cupola ${change.version} did not come up (${why}), so this computer went back to the release before.${stopNote}${restored}`);
  };
  try {
    startWith(change.to, service, ctx.env);
  } catch (error) {
    return back((error as Error).message);
  }
  const up = await waitUp(change.to, releaseOf(change.to), ctx, ctx.startMs ?? UPDATED_HOST_START_MS);
  if (up !== undefined) return back(up);
  output.restarted = true;
}

/** Removes release folders other than the one in use and the one kept for going back. */
function prune(prefix: string, keep: ReadonlyArray<string>): void {
  const versions = NodePath.join(prefix, "versions");
  for (const name of NodeFS.readdirSync(versions)) {
    const folder = NodePath.join(versions, name);
    if (name.startsWith(".") || keep.some((path) => path === folder || path.startsWith(`${folder}${NodePath.sep}`))) continue;
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
}

async function updateVersions(
  ctx: UpdateContext,
  installation: Extract<Installation, { kind: "versions" }>,
  args: UpdateArgs,
  output: UpdateOutput,
): Promise<void> {
  const { prefix, receipt, platform } = installation;
  const versions = NodePath.join(prefix, "versions");
  const current = receipt["targets"] !== null && typeof receipt["targets"] === "object" ? (receipt["targets"] as Record<string, unknown>)["cupola"] : undefined;
  if (typeof current !== "string") throw new CliError(`${NodePath.join(prefix, "install.json")} names no cupola command; reinstall Cupola.`);
  const release = await readRelease(feedOf(ctx.env, receipt), args.version === undefined ? { channel: output.channel } : { version: args.version }, targetOf(platform), ctx.fetcher);
  output.latest = release.version;
  output.updateAvailable = args.version !== undefined ? release.version !== ctx.current : newer(release.version, ctx.current);
  if (!output.updateAvailable || args.check) return;
  if (release.artifact === undefined) throw new CliError(`Cupola ${release.version} has no verified download for ${targetOf(platform)}.`);
  const unlock = lock(versions);
  const scratch = NodePath.join(versions, `.update-${process.pid}`);
  try {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
    NodeFS.mkdirSync(scratch, { recursive: true });
    if (!ctx.json) ctx.print(`Downloading Cupola ${release.version}...`);
    progressOf(ctx)("downloading", { to: release.version });
    const archive = NodePath.join(scratch, "download");
    await downloadVerified(release.artifact.url, release.artifact.sha256, archive, ctx.fetcher);
    progressOf(ctx)("verifying");
    const root = unpack(archive, NodePath.join(scratch, "unpacked"), platform);
    verifySums(root);
    checkReleaseJson(root, release.version, platform);
    checkRuns(releaseCommand(root, platform), release.version, ctx.env);
    const destination = NodePath.join(versions, release.version);
    if (NodePath.resolve(destination) === NodePath.resolve(releaseOf(current))) {
      throw new CliError(`Cupola ${release.version} is the release in use already.`);
    }
    NodeFS.rmSync(destination, { recursive: true, force: true });
    NodeFS.renameSync(root, destination);
    await switchVersions(
      ctx,
      installation,
      { from: current, to: releaseCommand(destination, platform), version: release.version, previousVersion: ctx.current },
      output,
      true,
      args.yes,
      args.version === undefined ? args.channel : undefined,
    );
    output.previous = ctx.current;
    prune(prefix, [destination, releaseOf(current)]);
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
    unlock();
  }
}

async function rollbackVersions(ctx: UpdateContext, installation: Extract<Installation, { kind: "versions" }>, output: UpdateOutput, yes: boolean): Promise<void> {
  const { receipt, prefix } = installation;
  const current = (receipt["targets"] as Record<string, unknown> | undefined)?.["cupola"];
  const previous = receipt["previous"];
  if (typeof current !== "string" || typeof previous !== "string" || !NodeFS.existsSync(previous)) {
    throw new CliError("No earlier Cupola release is kept on this computer, so there is nothing to go back to.");
  }
  const previousVersion = versionOf(previous, ctx.env);
  const unlock = lock(NodePath.join(prefix, "versions"));
  try {
    output.latest = previousVersion;
    await switchVersions(ctx, installation, { from: current, to: previous, version: previousVersion, previousVersion: ctx.current }, output, false, yes, undefined);
    output.previous = ctx.current;
  } finally {
    unlock();
  }
}

/** The version a release folder's `cupola --version --json` reports. */
function versionOf(command: string, env: Env): string {
  // A kept release from before `--version` answers `version`.
  let ran = runCommand(command, ["--version", "--json"], env, 60_000);
  if (!ran.ok || !ran.stdout.trimStart().startsWith("{")) ran = runCommand(command, ["version", "--json"], env, 60_000);
  let version: unknown;
  try {
    version = (JSON.parse(ran.stdout) as { version?: unknown }).version;
  } catch (error) {
    throw new CliError(`The kept release at ${command} does not run (${(error as Error).message}); nothing changed.`);
  }
  if (typeof version === "string" && validVersion(version)) return version;
  throw new CliError(`The kept release at ${command} does not say its version; nothing changed.`);
}

// ---------------------------------------------------------------- the Mac app

/** The app's launcher, which runs the bundled Node on the CLI (macApp.ts). */
const appCommand = (app: string): string => NodePath.join(app, "Contents", "MacOS", "cupola");

/** Developer ID team of Cupola's signature (root install.sh). */
const TEAM_ID = "8KKNVD7758";

/**
 * The new app is Cupola, signed by Cupola's team, and the feed's version. Gatekeeper's assessment is
 * `verifyMacApp`'s; this part alone is what the update acceptance uses for a build that is signed but
 * not notarized (pack/acceptance/macUpdate.ts), never the installed `cupola update`.
 */
export function verifyMacAppSignature(app: string, version: string, bundleId: string): void {
  const requirement = `anchor apple generic and identifier "${bundleId}" and certificate leaf[subject.OU] = "${TEAM_ID}"`;
  check("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R=${requirement}`, app]);
  const plist = NodePath.join(app, "Contents", "Info.plist");
  const read = (key: string) => NodeChild.spawnSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" }).stdout.trim();
  if (read("CFBundleIdentifier") !== bundleId || read("CFBundleVersion") !== version) {
    throw new UpdateError(`The downloaded Cupola.app is not Cupola ${version}; nothing changed.`);
  }
}

function check(command: string, args: ReadonlyArray<string>): void {
  const result = NodeChild.spawnSync(command, [...args], { encoding: "utf8" });
  if (result.status !== 0) throw new UpdateError(`The downloaded Cupola.app is not signed as Cupola (${NodePath.basename(command)}: ${(result.stderr ?? "").trim()}); nothing changed.`);
}

/** The new app is Cupola, signed by Cupola's team, notarized, and the feed's version (root install.sh). */
export function verifyMacApp(app: string, version: string, bundleId: string): void {
  verifyMacAppSignature(app, version, bundleId);
  check("/usr/sbin/spctl", ["--assess", "--type", "execute", app]);
}

/** Moves a folder, copying when the two places are on different volumes. */
function move(from: string, to: string): void {
  try {
    NodeFS.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    NodeFS.cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    NodeFS.rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Replaces the app: the running host stops, the app moves to `keep`, the new one takes its place
 * and starts (`cupola start` from the new app, which opens it through LaunchServices). When it does
 * not come up the kept app moves back and starts.
 */
async function swapApp(
  ctx: UpdateContext,
  installation: Extract<Installation, { kind: "app" }>,
  incoming: string,
  version: string,
  previousVersion: string,
  output: UpdateOutput,
  keepFailed: boolean,
  yes: boolean,
): Promise<void> {
  const { app, keep } = installation;
  const wasRunning = await ctx.host.running();
  const service = await ctx.host.serviceInstalled();
  progressOf(ctx)("restarting", { to: version });
  if (wasRunning) {
    const prepared = await ctx.host.prepare(yes);
    if (typeof prepared === "string") throw new CliError(prepared);
    try {
      await ctx.host.stop();
    } catch (error) {
      return releasePause(error, prepared);
    }
  }
  const aside = `${keep}.swap-${process.pid}`;
  NodeFS.mkdirSync(NodePath.dirname(keep), { recursive: true });
  NodeFS.rmSync(aside, { recursive: true, force: true });
  move(app, aside);
  try {
    move(incoming, app);
  } catch (error) {
    move(aside, app);
    throw error;
  }
  NodeFS.rmSync(keep, { recursive: true, force: true });
  NodeFS.renameSync(aside, keep);
  output.installed = true;
  if (!wasRunning && !service) return;
  const start = (): string | undefined => {
    const started = runCommand(appCommand(app), ["start", "--json"], ctx.env);
    return started.ok ? undefined : (started.stderr || started.stdout).trim();
  };
  const failed = start();
  const up = failed === undefined ? await waitUp(appCommand(app), app, ctx, ctx.startMs ?? UPDATED_HOST_START_MS) : failed;
  if (up === undefined) {
    output.restarted = true;
    return;
  }
  const unstopped = await attempt(ctx.host.stop);
  const failedApp = `${keep}.failed-${process.pid}`;
  move(app, failedApp);
  move(keep, app);
  output.installed = false;
  output.rolledBack = true;
  if (!keepFailed) NodeFS.rmSync(failedApp, { recursive: true, force: true });
  else move(failedApp, keep);
  const again = start();
  const restored = again === undefined ? await waitUp(appCommand(app), app, ctx, ctx.startMs ?? UPDATED_HOST_START_MS) : again;
  throw new CliError(
    `Cupola ${version} did not come up (${up}), so this Mac went back to the app before.${unstopped === undefined ? "" : ` Stopping it failed: ${unstopped}.`}${restored === undefined ? ` Cupola ${previousVersion} runs again.` : ` It is back in place, but ${restored}; see \`cupola status --logs 50\`.`}`,
  );
}

async function updateApp(ctx: UpdateContext, installation: Extract<Installation, { kind: "app" }>, args: UpdateArgs, output: UpdateOutput): Promise<void> {
  const receipt = readInstallReceipt(installFolder(ctx.env));
  const release = await readRelease(feedOf(ctx.env, receipt), args.version === undefined ? { channel: output.channel } : { version: args.version }, targetOf("darwin"), ctx.fetcher);
  output.latest = release.version;
  output.updateAvailable = args.version !== undefined ? release.version !== ctx.current : newer(release.version, ctx.current);
  if (!output.updateAvailable || args.check) return;
  if (release.artifact === undefined) throw new CliError(`Cupola ${release.version} has no verified download for ${targetOf("darwin")}.`);
  const parent = NodePath.dirname(installation.app);
  const unlock = lock(NodePath.dirname(installation.keep));
  // Unpacked beside the app, so the swap is a rename on the same volume.
  const scratch = NodePath.join(parent, `.cupola-update-${process.pid}`);
  try {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
    NodeFS.mkdirSync(scratch, { recursive: true });
    if (!ctx.json) ctx.print(`Downloading Cupola ${release.version}...`);
    progressOf(ctx)("downloading", { to: release.version });
    const archive = NodePath.join(scratch, "download.zip");
    await downloadVerified(release.artifact.url, release.artifact.sha256, archive, ctx.fetcher);
    progressOf(ctx)("verifying");
    const root = unpack(archive, NodePath.join(scratch, "unpacked"), "darwin");
    const incoming = NodePath.basename(root) === "Cupola.app" ? root : NodePath.join(root, "Cupola.app");
    if (!NodeFS.existsSync(incoming)) throw new UpdateError("The download has no Cupola.app; nothing changed.");
    (ctx.verifyApp ?? verifyMacApp)(incoming, release.version, installation.bundleId);
    checkRuns(appCommand(incoming), release.version, ctx.env);
    await swapApp(ctx, installation, incoming, release.version, ctx.current, output, false, args.yes);
    output.previous = ctx.current;
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
    unlock();
  }
}

async function rollbackApp(ctx: UpdateContext, installation: Extract<Installation, { kind: "app" }>, output: UpdateOutput, yes: boolean): Promise<void> {
  if (!NodeFS.existsSync(appCommand(installation.keep))) {
    throw new CliError("No earlier Cupola.app is kept on this Mac, so there is nothing to go back to.");
  }
  const previousVersion = versionOf(appCommand(installation.keep), ctx.env);
  const unlock = lock(NodePath.dirname(installation.keep));
  const incoming = `${installation.keep}.incoming-${process.pid}`;
  try {
    output.latest = previousVersion;
    NodeFS.renameSync(installation.keep, incoming);
    await swapApp(ctx, installation, incoming, previousVersion, ctx.current, output, true, yes);
    output.previous = ctx.current;
  } finally {
    if (NodeFS.existsSync(incoming)) NodeFS.renameSync(incoming, installation.keep);
    unlock();
  }
}

// ---------------------------------------------------------------- the command

/** The command line a process runs with (`ps`; PowerShell on Windows), or undefined. */
function commandLine(pid: number): string | undefined {
  const result =
    process.platform === "win32"
      ? NodeChild.spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", windowsHide: true })
      : NodeChild.spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  const line = result.status === 0 ? (result.stdout ?? "").trim() : "";
  return line === "" ? undefined : line;
}

/** The host on this computer, through its own files, local API and service. */
export function realHost(paths: Paths, env: Env): HostControl {
  return {
    running: async () => (await runningSupervisor(paths)) !== undefined,
    serviceInstalled: async () => (await serviceState(paths, env)).installed,
    supervisorProgram: async () => {
      const pid = await runningSupervisor(paths);
      return pid === undefined ? undefined : commandLine(pid);
    },
    stop: () => stop(paths, env, false, () => {}),
    // crates/wonderd/src/headless/main.rs update_running_plan, without the terminal question: an
    // update that would interrupt agents needs --yes.
    prepare: async (yes) => {
      const local = Local.connect(paths, loadConfig(paths));
      try {
        const work = (await local.call("update.work").catch(() => undefined)) as { running?: unknown; blocksUpdate?: unknown } | undefined;
        if (work?.blocksUpdate === true) return "Update deferred until computer sharing and message sending finish.";
        const running = typeof work?.running === "number" ? work.running : 1;
        if (running > 0 && !yes) {
          return `Agents are working in ${running} conversation(s). Retry when they finish, or use --yes to pause them and restart.`;
        }
        const requestId = crypto.randomUUID();
        try {
          await local.call("update.prepare", { requestId, ...(yes ? {} : { consentedRunning: 0 }) });
        } catch (error) {
          return `The host did not agree to restart: ${(error as Error).message}`;
        }
        return {
          cancel: async () => {
            const again = Local.connect(paths, loadConfig(paths));
            try {
              await again.call("update.cancel", { requestId });
            } finally {
              again.close();
            }
          },
        };
      } finally {
        local.close();
      }
    },
  };
}

/** Where the previous Mac app is kept. */
export const keptAppPath = (paths: Paths): string => NodePath.join(paths.state, "previous", "Cupola.app");

/**
 * The install `cliMain` (this CLI's entry file) belongs to: the Mac app around it, or the receipt
 * whose `versions/` folder holds it. A source checkout belongs to neither and is not updated here.
 */
export function findInstallation(
  cliMain: string,
  env: Env,
  paths: Paths,
  app: { readonly path: string; readonly bundleId: string } | undefined,
  platform: NodeJS.Platform = process.platform,
): Installation {
  if (app !== undefined) return { kind: "app", app: app.path, bundleId: app.bundleId, keep: keptAppPath(paths) };
  const prefix = installFolder(env);
  const receipt = readInstallReceipt(prefix);
  const versions = NodePath.join(prefix, "versions");
  if (receipt !== undefined && NodePath.resolve(cliMain).startsWith(`${NodePath.resolve(versions)}${NodePath.sep}`)) {
    return { kind: "versions", prefix, binDir: String(receipt["binDir"] ?? NodePath.join(env["HOME"] ?? "", ".local/bin")), receipt, platform };
  }
  throw new CliError(
    receipt === undefined
      ? "This Cupola was not installed from a release (no install.json), so `cupola update` cannot replace it. Install a release with install.sh, or update the source checkout with git."
      : `This cupola (${cliMain}) is not the release ${NodePath.join(prefix, "install.json")} installed; run the installed \`cupola\` instead.`,
  );
}

export async function update(args: UpdateArgs, ctx: UpdateContext): Promise<UpdateOutput> {
  const receipt = ctx.installation.kind === "versions" ? ctx.installation.receipt : readInstallReceipt(installFolder(ctx.env));
  const output: UpdateOutput = {
    channel: args.channel ?? channelOf(receipt),
    current: ctx.current,
    latest: null,
    updateAvailable: false,
    installed: false,
    restarted: false,
    rolledBack: false,
    previous: null,
  };
  const progress = progressOf(ctx);
  progress("checking");
  try {
    if (args.rollback) {
      if (ctx.installation.kind === "versions") await rollbackVersions(ctx, ctx.installation, output, args.yes);
      else await rollbackApp(ctx, ctx.installation, output, args.yes);
    } else if (ctx.installation.kind === "versions") await updateVersions(ctx, ctx.installation, args, output);
    else await updateApp(ctx, ctx.installation, args, output);
  } catch (error) {
    progress("failed", { reason: error instanceof Error ? error.message : String(error), rolledBack: output.rolledBack });
    if (error instanceof UpdateError) throw new CliError(error.message);
    throw error;
  }
  if (!args.check) progress(output.installed ? "done" : "upToDate", { to: output.latest });
  return output;
}

/** The sentences `cupola update` prints (`report_platform_update`). */
export function updateText(args: UpdateArgs, output: UpdateOutput): Array<string> {
  if (args.rollback) {
    return [`Went back to Cupola ${output.latest ?? "?"} (was ${output.current}).${output.restarted ? " The host is running again." : ""}`];
  }
  if (!output.updateAvailable) return [`Cupola ${output.current} is up to date.`];
  if (args.check || !output.installed) {
    const command = args.channel === undefined ? "cupola update" : `cupola update --channel ${args.channel}`;
    return [`Cupola ${output.latest ?? "?"} is available (this is ${output.current}). Install it with \`${command}\`.`];
  }
  return [
    `Installed Cupola ${output.latest ?? "?"} (was ${output.current}).${output.restarted ? " The host is running again." : " Start it with `cupola start`."}`,
    "The previous release is kept; `cupola update --rollback` goes back to it.",
  ];
}
