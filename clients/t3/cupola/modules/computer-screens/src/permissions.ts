// @effect-diagnostics nodeBuiltinImport:off -- runs the computer helper, `open`, `plutil` and `ps`, and reads their answers.
// @effect-diagnostics extendsNativeError:off -- thrown by plain steps the CLI runs outside any Effect, and caught at both callers.
/**
 * Screen Recording and Accessibility on a Mac, for `cupola permissions status|grant` (cli/src/permissions.ts)
 * and Settings → Connections → Screen sharing in Cupola for Chrome (`GET /api/v1/computer/permissions`,
 * `POST /api/v1/computer/permissions/open`, screens.ts). Both call the functions here; the CLI runs them
 * with `runSync`, the host with `runAsync`, so a slow helper never stops the host answering anyone else.
 *
 * The computer helper answers `--permissions [--request-screen] [--request-input]` with
 * `{"screenRecording":bool,"accessibility":bool}` (native/computer-use WonderComputerUse.swift).
 * macOS answers for the app responsible for the helper, not for the helper: the host's helper runs
 * under Cupola.app, which LaunchServices started. A helper run from a terminal answers for the
 * terminal instead, so a CLI inside Cupola.app asks through LaunchServices too
 * (`open -n -a Cupola.app --args __computer-permissions`), and every answer names the app it is for.
 *
 * Each step that runs a program is `yield`ed as a `Run`; `runSync` and `runAsync` carry it out.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** The internal command `open` runs inside Cupola.app: asks the helper and prints its answer. */
export const PERMISSIONS = "__computer-permissions";

/** The two grants, as the helper reports them. */
export interface Grants {
  readonly screenRecording: boolean;
  readonly accessibility: boolean;
}

export type Permission = keyof Grants;

/** `cupola permissions status --json`, and the route's answer when the helper answered. */
export interface PermissionsReport extends Grants {
  /** The app macOS answered for: the entry to look for in System Settings. */
  readonly checkedFor: string;
}

/** The System Settings pane of each grant. */
export const PANES: Readonly<Record<Permission, string>> = {
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
};

export const isPermission = (value: unknown): value is Permission => value === "screenRecording" || value === "accessibility";

/** What a computer that is not a Mac says (the CLI's `not_macos`). */
export const NOT_A_MAC = "Screen Recording and Accessibility are Mac permissions; this computer needs neither.";

/** The app around a program, as the CLI's macApp.ts names it; only its path and bundle id matter here. */
export interface App {
  /** `…/Cupola.app` */
  readonly path: string;
  /** `CFBundleIdentifier`; empty when its Info.plist cannot be read. */
  readonly bundleId: string;
}

export type Env = Readonly<Record<string, string | undefined>>;

/** A failure in plain words, with the CLI's `--json` error code when it has one. */
export class PermissionsError extends Error {
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "PermissionsError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------
// Running programs

/** A program to run, and what came of it. */
export interface Run {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Env;
  readonly timeoutMs: number;
}

export interface Ran {
  /** Exit code; null when it was killed or never started. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Why it never started or did not finish in time. */
  readonly error?: string;
}

/** Steps that run programs and end with a `T`. */
export type Steps<T> = Generator<Run, T, Ran>;

/** Runs every step here and now (the CLI). */
export function runSync<T>(steps: Steps<T>, run: (step: Run) => Ran = spawnSync): T {
  let next = steps.next();
  while (next.done !== true) next = steps.next(run(next.value));
  return next.value;
}

/** Runs every step without blocking (the host). */
export async function runAsync<T>(steps: Steps<T>, run: (step: Run) => Promise<Ran> = spawnAsync): Promise<T> {
  let next = steps.next();
  while (next.done !== true) next = steps.next(await run(next.value));
  return next.value;
}

function spawnSync(step: Run): Ran {
  const ran = NodeChild.spawnSync(step.program, [...step.args], {
    ...(step.env === undefined ? {} : { env: step.env }),
    encoding: "utf8",
    timeout: step.timeoutMs,
  });
  return {
    status: ran.status,
    stdout: ran.stdout ?? "",
    stderr: ran.stderr ?? "",
    ...(ran.error === undefined ? {} : { error: ran.error.message }),
  };
}

function spawnAsync(step: Run): Promise<Ran> {
  return new Promise((resolve) => {
    NodeChild.execFile(
      step.program,
      [...step.args],
      { ...(step.env === undefined ? {} : { env: step.env }), encoding: "utf8", timeout: step.timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ status: 0, stdout, stderr });
        const code = (error as { code?: unknown }).code;
        const status = typeof code === "number" ? code : null;
        resolve({ status, stdout: stdout ?? "", stderr: stderr ?? "", ...(status === null ? { error: error.message } : {}) });
      },
    );
  });
}

// ---------------------------------------------------------------------------------------------
// Asking the helper

/** The helper program: `WONDER_COMPUTER_USE_BIN`, else the relay inside the app (macApp.ts `appHostEnvironment`). */
export function helperProgram(env: Env, app: App | undefined): string | undefined {
  const given = env["WONDER_COMPUTER_USE_BIN"];
  if (given !== undefined && given !== "") return given;
  if (app === undefined) return undefined;
  const relay = NodePath.join(app.path, "Contents", "Helpers", "cupola-computer-helper");
  return NodeFS.existsSync(relay) ? relay : undefined;
}

/** Reads the helper's one JSON line. */
export function parseGrants(output: string): Grants {
  const line = output.trim().split("\n").pop() ?? "";
  let answer: unknown;
  try {
    answer = JSON.parse(line);
  } catch {
    throw new PermissionsError(`Cupola's computer helper gave no answer${line === "" ? "" : `: ${line}`}`);
  }
  const object = answer as Record<string, unknown> | null;
  const screenRecording = object?.["screenRecording"];
  const accessibility = object?.["accessibility"];
  if (typeof screenRecording !== "boolean" || typeof accessibility !== "boolean") {
    throw new PermissionsError(`Cupola's computer helper did not report both permissions: ${line}`);
  }
  return { screenRecording, accessibility };
}

/** Runs the helper here; `request` shows macOS's own prompts (and adds Cupola to both lists). */
export function* askHelper(program: string, request: boolean, env: Env): Steps<Grants> {
  const args = ["--permissions", ...(request ? ["--request-screen", "--request-input"] : [])];
  const ran = yield { program, args, env, timeoutMs: 30_000 };
  if (ran.status === null) throw new PermissionsError(`Cupola's computer helper could not run: ${ran.error ?? "it was stopped"}`);
  if (ran.status !== 0) {
    const said = ran.stderr.trim();
    throw new PermissionsError(`Cupola's computer helper refused (exit ${ran.status})${said === "" ? "" : `: ${said}`}`);
  }
  return parseGrants(ran.stdout);
}

/** Asks through LaunchServices, so macOS answers for Cupola.app, whatever started this command. */
function* askThroughApp(app: App, request: boolean): Steps<Grants> {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-permissions-"));
  try {
    const out = NodePath.join(dir, "out");
    const err = NodePath.join(dir, "err");
    const args = ["-W", "-g", "-n", "-a", app.path, "--stdout", out, "--stderr", err, "--args", PERMISSIONS, ...(request ? ["--request"] : [])];
    const ran = yield { program: "/usr/bin/open", args, timeoutMs: request ? 300_000 : 60_000 };
    const read = (path: string): string => (NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : "");
    if (ran.status !== 0) {
      const said = `${read(err)}${ran.stderr}`.trim();
      throw new PermissionsError(`Cupola could not ask macOS for its permissions${said === "" ? "" : `: ${said}`}`);
    }
    const output = read(out);
    if (output.trim() === "") throw new PermissionsError(`Cupola could not ask macOS for its permissions: ${read(err).trim() || "no answer"}`);
    return parseGrants(output);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Whom macOS answered for

function* plistString(plist: string, key: string): Steps<string | undefined> {
  const ran = yield { program: "/usr/bin/plutil", args: ["-extract", key, "raw", "-o", "-", plist], timeoutMs: 10_000 };
  return ran.status === 0 ? ran.stdout.trim() : undefined;
}

/** "Cupola 2.0.12 at /Applications/Cupola.app (com.saimun.wonder)": which System Settings entry it is. */
export function* appIdentity(app: App): Steps<string> {
  const version = yield* plistString(NodePath.join(app.path, "Contents", "Info.plist"), "CFBundleShortVersionString");
  return `Cupola${version === undefined || version === "" ? "" : ` ${version}`} at ${app.path}${app.bundleId === "" ? "" : ` (${app.bundleId})`}`;
}

const realPath = (path: string): string => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return path;
  }
};

/** The Cupola.app around a program at `<app>/Contents/MacOS/cupola` (its launcher), or undefined. */
export function* cupolaAppOf(program: string): Steps<App | undefined> {
  const at = program.indexOf(".app/Contents/MacOS/");
  if (at < 0) return undefined;
  const path = program.slice(0, at + 4);
  if (NodePath.basename(program) !== "cupola") return undefined;
  if (!NodeFS.existsSync(NodePath.join(path, "Contents", "Resources", "host", "cli.mjs"))) return undefined;
  // A Cupola.app whose Info.plist cannot be read is still Cupola.app; only its bundle id goes unnamed.
  const plist = NodePath.join(path, "Contents", "Info.plist");
  const bundleId = NodeFS.existsSync(plist) ? ((yield* plistString(plist, "CFBundleIdentifier")) ?? "") : "";
  return { path, bundleId };
}

/**
 * The outermost of this process's parents below launchd (a terminal, an editor, or Cupola.app when
 * this runs in Cupola's host or in a terminal or agent of it): the process macOS holds responsible.
 * Inferred from `ps`; macOS does not say.
 */
export function* outermostProgram(platform: NodeJS.Platform = process.platform, pid: number = process.pid): Steps<string | undefined> {
  if (platform !== "darwin") return undefined;
  const ps = yield { program: "/bin/ps", args: ["-axo", "pid=,ppid=,comm="], timeoutMs: 10_000 };
  if (ps.status !== 0) return undefined;
  const parents = new Map<number, { ppid: number; command: string }>();
  for (const line of ps.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match !== null) parents.set(Number(match[1]), { ppid: Number(match[2]), command: match[3]! });
  }
  let outermost: string | undefined;
  for (let at = pid, steps = 0; at > 1 && steps < 64; steps++) {
    const entry = parents.get(at);
    if (entry === undefined) break;
    outermost = entry.command;
    at = entry.ppid;
  }
  return outermost;
}

/**
 * Whom macOS answered for when the helper ran here: Cupola.app itself when this process descends
 * from it, named as `appIdentity` names it; else the program it was started from, which is not
 * Cupola.app. Never both. `subject` is what was started: "this command" for the CLI, "Cupola" for
 * the host.
 */
export function* startedFrom(outermost: string | undefined, subject = "this command"): Steps<string> {
  if (outermost === undefined) return `the program ${subject} was started from (not Cupola.app)`;
  const cupola = yield* cupolaAppOf(outermost);
  if (cupola !== undefined) return yield* appIdentity(cupola);
  const at = outermost.indexOf(".app/Contents/MacOS/");
  if (at >= 0) {
    const app = outermost.slice(0, at + 4);
    return `${NodePath.basename(app, ".app")} at ${app}, the app ${subject} was started from (not Cupola.app)`;
  }
  return `${outermost}, the program ${subject} was started from (not Cupola.app)`;
}

/**
 * `WONDER_COMPUTER_USE_BIN` as a chosen helper: not this app's own. The app's host sets it to its own
 * relay (macApp.ts `appHostEnvironment`), and every terminal and agent of that host inherits it, so a
 * `cupola` run there must still ask through Cupola.app.
 */
export function chosenHelper(env: Env, app: App | undefined): string | undefined {
  const given = env["WONDER_COMPUTER_USE_BIN"];
  if (given === undefined || given === "") return undefined;
  if (app === undefined) return given;
  return realPath(given).startsWith(`${realPath(app.path)}${NodePath.sep}`) ? undefined : given;
}

// ---------------------------------------------------------------------------------------------
// The two things the CLI and the host do

export interface ReadOptions {
  /** Show macOS's own prompts, which also add Cupola to both lists (`cupola permissions grant`). */
  readonly request?: boolean;
  /** What was started, for `startedFrom`: "this command" (the CLI) or "Cupola" (the host). */
  readonly subject?: string;
  /** The outermost program, when the caller knows it; else `ps` is asked. */
  readonly outermost?: string;
}

/**
 * Screen Recording and Accessibility, and whom they are for. A CLI inside Cupola.app (`app`) asks
 * through it; the host and any other caller ask its helper here, and macOS answers for the program
 * responsible for this process (Cupola.app for the app's own host).
 */
export function* readPermissions(env: Env, app: App | undefined, options: ReadOptions = {}): Steps<PermissionsReport> {
  const request = options.request === true;
  if (app !== undefined && chosenHelper(env, app) === undefined) {
    const grants = yield* askThroughApp(app, request);
    return { ...grants, checkedFor: yield* appIdentity(app) };
  }
  const program = helperProgram(env, app);
  if (program === undefined) {
    throw new PermissionsError("This Cupola has no computer helper: computer sharing on a Mac needs Cupola.app.", "no_computer_helper");
  }
  const grants = yield* askHelper(program, request, env);
  const outermost = "outermost" in options ? options.outermost : yield* outermostProgram();
  return { ...grants, checkedFor: yield* startedFrom(outermost, options.subject) };
}

/** Opens a System Settings pane on this Mac; the default `open` of `openPane`. */
export function* openUrl(url: string): Steps<void> {
  const ran = yield { program: "/usr/bin/open", args: [url], timeoutMs: 30_000 };
  if (ran.status !== 0) {
    const said = (ran.stderr.trim() || ran.error) ?? "";
    throw new PermissionsError(`System Settings could not be opened${said === "" ? "" : `: ${said}`}`);
  }
}

/** `cupola permissions grant --json`, and the route's answer to opening a pane. */
export interface GrantReport extends PermissionsReport {
  /** The System Settings panes opened. */
  readonly opened: ReadonlyArray<string>;
}

/**
 * Shows macOS's prompts for Cupola (which add it to both lists), then opens System Settings at the
 * pane of each grant in `which`: the ones still missing (`cupola permissions grant`), or the one the
 * person chose in Settings. `open` is injected by tests, which must never open System Settings.
 */
export function* grantPermissions(
  env: Env,
  app: App | undefined,
  which: "missing" | ReadonlyArray<Permission>,
  options: Omit<ReadOptions, "request"> = {},
  open: (url: string) => Steps<void> = openUrl,
): Steps<GrantReport> {
  const report = yield* readPermissions(env, app, { ...options, request: true });
  const chosen: ReadonlyArray<Permission> = which === "missing" ? (["screenRecording", "accessibility"] as const).filter((name) => !report[name]) : which;
  const opened: Array<string> = [];
  for (const permission of chosen) {
    yield* open(PANES[permission]);
    opened.push(PANES[permission]);
  }
  return { ...report, opened };
}
