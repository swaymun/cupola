// @effect-diagnostics extendsNativeError:off -- a plain error the CLI prints; it never enters an Effect failure channel.
// @effect-diagnostics nodeBuiltinImport:off -- runs the tailscale command line, as the Rust supervisor did.
// @effect-diagnostics globalTimers:off -- the route monitor schedules its own checks.
/**
 * The Tailscale route: the supervisor publishes the daemon's loopback address with Tailscale Serve
 * on this computer's MagicDNS name, and keeps checking it.
 *
 * T3's own package (@t3tools/tailscale, imported unchanged) adds and removes the Serve route, reads
 * the MagicDNS name and HTTPS capability, and builds the origin. What T3's package has no answer for
 * stays here, as a thin layer over it:
 *   - which `tailscale` to run: `TAILSCALE_BIN`, `--socket`, the Mac and Windows apps' own command
 *     and TERM for the Mac app (T3 runs `tailscale` from PATH). `tailscaleSpawner` hands T3 that
 *     command, so both run the same binary the same way;
 *   - the plain-language not-ready reasons, from `BackendState` (T3 reads no backend state);
 *   - the node identity the monitor pins (`Self.ID`);
 *   - the refusal to share or replace a port another route, Funnel or a foreground session owns
 *     (T3 finds routes to its server; it does not judge the rest of the Serve config), which needs
 *     the raw `serve status --json` T3 does not export;
 *   - the operator check (`debug prefs`) in commands.ts.
 *
 * Ported from crates/wonderd/src/headless/main.rs (`tailscale`, `tailscale_identity`,
 * `tailscale_status_identity`, `tailscale_serve`, `serve_already_matches`, `tailscale_unpublish`,
 * `ServeMonitor`). Nothing here signs in or changes anything but Cupola's own Serve mapping.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  buildTailscaleHttpsBaseUrl,
  disableTailscaleServe,
  ensureTailscaleServe,
  parseTailscaleStatus,
  type TailscaleCommandError,
  type TailscaleServeHttpsDisabledError,
} from "@t3tools/tailscale";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { type Config, type Env, httpsPort, listenAddr } from "./paths.ts";

/** Why Tailscale cannot carry the route yet, in the person's words, with the step only they can take. */
export class TailscaleNotReady extends Error {
  readonly fix: string;
  constructor(summary: string, fix: string) {
    super(summary);
    this.name = "TailscaleNotReady";
    this.fix = fix;
  }
}

export interface ServeIdentity {
  readonly name: string;
  readonly node: string;
}

/** What `tailscale status --json` says about this computer. */
export interface TailscaleSelf extends ServeIdentity {
  /** T3's `httpsServeEnabled`: false when the tailnet has not turned on HTTPS certificates; null when the CLI does not say. */
  readonly httpsServe: boolean | null;
}

/** `ServeIdentity::origin`, through T3's `buildTailscaleHttpsBaseUrl` (Cupola's origins carry no trailing slash). */
export function identityOrigin(identity: ServeIdentity, config: Config): string {
  return buildTailscaleHttpsBaseUrl({ magicDnsName: identity.name, servePort: httpsPort(config) }).replace(/\/$/, "");
}

/** Linux runs tailscaled from the command line; the Mac and Windows apps have their own Connect switch. */
const tailscaleApp = (platform: NodeJS.Platform): boolean => platform === "darwin" || platform === "win32";
/** Linux needs root to sign Tailscale in; the Mac and Windows apps do not. */
const tailscaleUp = (platform: NodeJS.Platform): string => (tailscaleApp(platform) ? "tailscale up" : "sudo tailscale up");

function turnedOff(platform: NodeJS.Platform): TailscaleNotReady {
  return tailscaleApp(platform)
    ? new TailscaleNotReady("Tailscale is turned off: open Tailscale and Connect", "open Tailscale and click Connect.")
    : new TailscaleNotReady(
        `Tailscale is turned off: run \`${tailscaleUp(platform)}\``,
        `run \`${tailscaleUp(platform)}\`.`,
      );
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * crates/wonderd/src/headless/main.rs tailscale_status_identity: reads `tailscale status --json`.
 * The Mac app's command answers with no output at all while Tailscale is stopped, and tailscaled
 * reports each backend state separately; each gets its own explanation.
 */
export function statusIdentity(succeeded: boolean, stdout: string, platform: NodeJS.Platform = process.platform): TailscaleSelf {
  const up = tailscaleUp(platform);
  if (stdout.trim() === "") {
    throw tailscaleApp(platform)
      ? turnedOff(platform)
      : new TailscaleNotReady(
          `Tailscale is not running: start tailscaled, then run \`${up}\``,
          `start tailscaled (\`sudo systemctl start tailscaled\`), then run \`${up}\`.`,
        );
  }
  let status: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(stdout);
    status = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch (error) {
    throw new Error(`Tailscale's status could not be read (${error instanceof Error ? error.message : String(error)})`);
  }
  switch (status["BackendState"]) {
    case "Running":
      break;
    case "Stopped":
      throw turnedOff(platform);
    case "NeedsLogin":
      throw tailscaleApp(platform)
        ? new TailscaleNotReady(
            "This computer is not signed in to Tailscale: open Tailscale and sign in",
            "open Tailscale and sign in.",
          )
        : new TailscaleNotReady(
            `This computer is not signed in to Tailscale: run \`${up}\``,
            `run \`${up}\` and sign in.`,
          );
    case "NeedsMachineAuth":
      throw new TailscaleNotReady(
        "Tailscale is waiting for the tailnet admin to approve this computer",
        "approve this computer in the Tailscale admin console (Machines).",
      );
    case "Starting":
      throw new TailscaleNotReady(
        "Tailscale is still connecting; the host keeps retrying",
        "wait a moment; if it stays like this, check the Tailscale app.",
      );
    default:
      if (!succeeded) throw turnedOff(platform);
      throw new TailscaleNotReady(
        "Tailscale is not running on this computer",
        `open Tailscale and Connect, or run \`${up}\`.`,
      );
  }
  // T3 reads the MagicDNS name and the HTTPS capability; Cupola accepts only a tailnet name.
  const parsed = Effect.runSyncExit(parseTailscaleStatus(stdout));
  const t3 = Exit.isSuccess(parsed) ? parsed.value : { magicDnsName: null, httpsServeEnabled: null };
  const dnsName = t3.magicDnsName?.replace(/\.+$/, "");
  const name =
    dnsName !== undefined &&
    dnsName.endsWith(".ts.net") &&
    dnsName.split(".").every((label) => label !== "" && /^[A-Za-z0-9-]+$/.test(label))
      ? dnsName
      : undefined;
  if (name === undefined) throw new Error("MagicDNS name unavailable; enable MagicDNS for the tailnet");
  const self = isObject(status["Self"]) ? status["Self"] : {};
  const node = typeof self["ID"] === "string" && self["ID"] !== "" ? self["ID"] : undefined;
  if (node === undefined) throw new Error("Tailscale node identity unavailable; no changes made");
  return { name, node, httpsServe: t3.httpsServeEnabled };
}

const validPort = (key: string): boolean => /^[1-9]\d{0,4}$/.test(key) && Number(key) <= 0xffff;
const validHostPort = (key: string): boolean => {
  const colon = key.lastIndexOf(":");
  return colon > 0 && validPort(key.slice(colon + 1));
};

/**
 * crates/wonderd/src/headless/main.rs serve_already_matches: whether Serve already maps `port` on
 * `name` to `target` and nothing else. Anything unexpected is a refusal, never a free port.
 */
export function serveAlreadyMatches(status: unknown, name: string, port: number, target: string): boolean {
  if (!isObject(status) || ["TCP", "Web", "AllowFunnel", "Foreground"].some((field) => field in status && !isObject(status[field]))) {
    throw new Error("malformed Tailscale Serve status; no changes made");
  }
  const tcpEntries = isObject(status["TCP"]) ? Object.entries(status["TCP"]) : [];
  const webEntries = isObject(status["Web"]) ? Object.entries(status["Web"]) : [];
  const funnelEntries = isObject(status["AllowFunnel"]) ? Object.entries(status["AllowFunnel"]) : [];
  if (
    tcpEntries.some(([key, value]) => !validPort(key) || !isObject(value)) ||
    webEntries.some(([key, value]) => !validHostPort(key) || !isObject(value) || !isObject(value["Handlers"])) ||
    funnelEntries.some(([key, value]) => !validHostPort(key) || typeof value !== "boolean") ||
    Object.keys(status).some((key) => !["TCP", "Web", "AllowFunnel", "Foreground"].includes(key))
  ) {
    throw new Error("unsupported or malformed Tailscale Serve status; no changes made");
  }
  // Foreground sessions can also own the selected port.
  const foreground = isObject(status["Foreground"]) ? Object.values(status["Foreground"]) : [];
  for (const session of foreground) {
    if (serveAlreadyMatches(session, name, port, target)) {
      throw new Error("Tailscale HTTPS port belongs to a foreground session");
    }
  }
  const key = `${name}:${port}`;
  const suffix = `:${port}`;
  if (funnelEntries.some(([other, value]) => typeof value !== "boolean" || (other.endsWith(suffix) && value === true))) {
    throw new Error("this HTTPS port has Funnel enabled or unknown; no changes made");
  }
  if (webEntries.some(([other]) => other !== key && other.endsWith(suffix))) {
    throw new Error("Tailscale HTTPS port belongs to another name; no changes made");
  }
  const tcp = isObject(status["TCP"]) ? status["TCP"][String(port)] : undefined;
  const web = isObject(status["Web"]) ? status["Web"][key] : undefined;
  if ((tcp === undefined || tcp === null) && (web === undefined || web === null)) return false;
  const handlers = isObject(web) && isObject(web["Handlers"]) ? web["Handlers"] : undefined;
  const root = handlers?.["/"];
  if (
    isObject(tcp) &&
    Object.keys(tcp).length === 1 &&
    tcp["HTTPS"] === true &&
    handlers !== undefined &&
    Object.keys(handlers).length === 1 &&
    isObject(root) &&
    Object.keys(root).length === 1 &&
    root["Proxy"] === target
  ) {
    return true;
  }
  throw new Error("Tailscale HTTPS port is already in use; choose another --https-port");
}

/** crates/wonderd/src/headless/main.rs installed_tailscale: the app's own command, where the app installs it. */
function installedTailscale(env: Env, platform: NodeJS.Platform): string | undefined {
  const path =
    platform === "win32"
      ? env["ProgramFiles"] === undefined
        ? undefined
        : NodePath.join(env["ProgramFiles"], "Tailscale", "tailscale.exe")
      : "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  return path !== undefined && isFile(path) ? path : undefined;
}

function isFile(path: string): boolean {
  try {
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
}

/** crates/wonderd/src/headless/main.rs which */
export function which(name: string, env: Env = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const names = platform === "win32" ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const dir of (env["PATH"] ?? "").split(NodePath.delimiter)) {
    if (dir === "") continue;
    for (const candidate of names) {
      const path = NodePath.join(dir, candidate);
      if (isFile(path)) return path;
    }
  }
  return undefined;
}

/** crates/wonderd/src/headless/main.rs tailscale_installed */
export function tailscaleInstalled(env: Env = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const configured = env["TAILSCALE_BIN"];
  return (configured !== undefined && isFile(configured)) || which("tailscale", env, platform) !== undefined || installedTailscale(env, platform) !== undefined;
}

/** One finished `tailscale` command. */
export interface Output {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `tailscale` with these arguments; rejects with ENOENT when it is not installed. An abort
 * kills the command (T3's own deadlines abort through it).
 */
export type Runner = (args: ReadonlyArray<string>, signal?: AbortSignal) => Promise<Output>;

/** process.rs's 15-second command deadline. */
const COMMAND_TIMEOUT_MS = 15_000;

/** crates/wonderd/src/headless/main.rs tailscale: the command, its `--socket`, and TERM for the Mac app. */
export function tailscaleRunner(env: Env = process.env, platform: NodeJS.Platform = process.platform): Runner {
  const binary = env["TAILSCALE_BIN"] ?? which("tailscale", env, platform) ?? installedTailscale(env, platform) ?? "tailscale";
  const prefix = env["TAILSCALE_SOCKET"] === undefined ? [] : ["--socket", env["TAILSCALE_SOCKET"]];
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) childEnv[key] = value;
  if (platform === "darwin" && childEnv["TERM"] === undefined) childEnv["TERM"] = "dumb";
  return (args, signal) =>
    new Promise((resolve, reject) => {
      NodeChild.execFile(
        binary,
        [...prefix, ...args],
        {
          env: childEnv,
          timeout: COMMAND_TIMEOUT_MS,
          killSignal: "SIGKILL",
          windowsHide: true,
          maxBuffer: 16 << 20,
          ...(signal === undefined ? {} : { signal }),
        },
        (error, stdout, stderr) => {
          if (error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") {
            reject(error);
            return;
          }
          resolve({ ok: error === null, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
}

const encoder = new TextEncoder();

/**
 * T3's Tailscale functions spawn `tailscale` (or `tailscale.exe`) through a ChildProcessSpawner.
 * This one runs Cupola's resolved command instead (`tailscaleRunner`: TAILSCALE_BIN, `--socket`,
 * the apps' own command, TERM), so T3's Serve calls reach the same Tailscale as everything else here.
 */
export function tailscaleSpawner(run: Runner): Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand" || (command.command !== "tailscale" && command.command !== "tailscale.exe")) {
        return Effect.fail(
          PlatformError.badArgument({ module: "Tailscale", method: "spawn", description: "only the tailscale command runs here" }),
        );
      }
      const args = command.args.map((word) => (typeof word === "string" ? word : Redacted.value(word)));
      return Effect.tryPromise({
        try: (signal) => run(args, signal),
        catch: (cause) =>
          PlatformError.systemError({
            _tag: (cause as NodeJS.ErrnoException).code === "ENOENT" ? "NotFound" : "Unknown",
            module: "Tailscale",
            method: "spawn",
            pathOrDescriptor: command.command,
            cause,
          }),
      }).pipe(
        Effect.map((output) =>
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(0),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output.ok ? 0 : 1)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode(output.stdout)),
            stderr: Stream.make(encoder.encode(output.stderr)),
            all: Stream.make(encoder.encode(output.stdout + output.stderr)),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    }),
  );
}

/** What T3's Serve effects fail with; since v0.1.10 `ensureTailscaleServe` reads the status itself and refuses a tailnet without HTTPS. */
type T3ServeError = TailscaleCommandError | TailscaleServeHttpsDisabledError;

const httpsCertificatesOff = (): TailscaleNotReady =>
  new TailscaleNotReady(
    "HTTPS certificates are turned off for this tailnet",
    "turn on HTTPS certificates in the Tailscale admin console (DNS).",
  );

/** Runs one of T3's Tailscale effects through Cupola's command. */
const runT3 = <A, E extends T3ServeError>(run: Runner, effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>): Promise<Exit.Exit<A, E>> =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(tailscaleSpawner(run))));

/**
 * A failed T3 Serve command, in plain words. T3 names the failure without quoting the CLI (its
 * stderr can hold auth keys), so the explanation comes from its label.
 */
export function serveFailure(action: "publish" | "remove", exit: Exit.Exit<unknown, T3ServeError>): Error {
  const what = action === "publish" ? "Tailscale Serve could not publish Cupola" : "Tailscale Serve could not remove Cupola's route";
  const error = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;
  switch (error?._tag) {
    case "TailscaleServeHttpsDisabledError":
      return httpsCertificatesOff();
    case "TailscaleCommandSpawnError":
      return new TailscaleNotReady("Tailscale is not installed", "install it from https://tailscale.com/download and sign in.");
    case "TailscaleCommandTimeoutError":
      return new Error(`${what}: Tailscale did not answer within ${Math.round(error.timeoutMs / 1000)} s`);
    case "TailscaleCommandExitError":
      switch (error.stderrDiagnostic) {
        case "not-logged-in":
          return new TailscaleNotReady(`${what}: this computer is not signed in to Tailscale`, "sign in to Tailscale.");
        case "not-running":
          return new TailscaleNotReady(`${what}: Tailscale is not running`, "open Tailscale and Connect.");
        case "permission-denied":
          return new Error(`${what}: Tailscale does not let this account change Serve`);
        default:
          return new Error(`${what} (tailscale exited with code ${error.exitCode})`);
      }
    default:
      return new Error(`${what}: ${error === undefined ? "interrupted" : error.message}`);
  }
}

/** `listenAddr` as T3's `ensureTailscaleServe` takes it; `[::1]:3777` keeps its brackets, so the target is `http://<listenAddr>`. */
function serveTarget(config: Config): { readonly localHost: string; readonly localPort: number; readonly url: string } {
  const address = listenAddr(config);
  const colon = address.lastIndexOf(":");
  return { localHost: address.slice(0, colon), localPort: Number(address.slice(colon + 1)), url: `http://${address}` };
}

/** crates/wonderd/src/headless/main.rs tailscale_identity */
export async function tailscaleIdentity(run: Runner, platform: NodeJS.Platform = process.platform): Promise<TailscaleSelf> {
  let output: Output;
  try {
    output = await run(["status", "--json"]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new TailscaleNotReady(
        "Tailscale is not installed",
        `install it from https://tailscale.com/download and sign in with \`${tailscaleUp(platform)}\`.`,
      );
    }
    throw error;
  }
  return statusIdentity(output.ok, output.stdout, platform);
}

async function serveStatus(run: Runner): Promise<unknown> {
  const existing = await run(["serve", "status", "--json"]);
  if (!existing.ok) throw new Error("could not inspect Tailscale Serve; no changes made");
  return JSON.parse(existing.stdout === "" ? "null" : existing.stdout);
}

const sameIdentity = (left: ServeIdentity, right: ServeIdentity): boolean => left.name === right.name && left.node === right.node;

/**
 * crates/wonderd/src/headless/main.rs tailscale_serve: reconciles only the original node and
 * name, the configured port and the loopback target. A successful change is not evidence of
 * readiness: it is read back first.
 */
export async function tailscaleServe(
  run: Runner,
  config: Config,
  owner: ServeIdentity | undefined,
  recovering: () => void,
): Promise<ServeIdentity> {
  const self = await tailscaleIdentity(run);
  const identity: ServeIdentity = { name: self.name, node: self.node };
  if (owner !== undefined && !sameIdentity(owner, identity)) throw new Error("Tailscale identity changed; no changes made");
  const port = httpsPort(config);
  const target = serveTarget(config);
  if (!serveAlreadyMatches(await serveStatus(run), identity.name, port, target.url)) {
    // T3's check: without the capability `tailscale serve` waits on an enablement link until it times out.
    if (self.httpsServe === false) {
      throw httpsCertificatesOff();
    }
    recovering();
    const served = await runT3(run, ensureTailscaleServe({ localHost: target.localHost, localPort: target.localPort, servePort: port }));
    if (Exit.isFailure(served)) throw serveFailure("publish", served);
    if (!serveAlreadyMatches(await serveStatus(run), identity.name, port, target.url)) {
      throw new Error("Tailscale Serve recovery could not be verified");
    }
  }
  // Identity may change while Serve status is being read; never republish the earlier one as ready.
  if (!sameIdentity(await tailscaleIdentity(run), identity)) {
    throw new Error("Tailscale identity changed during check; origin unavailable");
  }
  return identity;
}

/**
 * crates/wonderd/src/headless/main.rs tailscale_unpublish: takes down Cupola's own route (same
 * name, port and target) and nothing else, with T3's `disableTailscaleServe` (only the `/`
 * handler on that port). True when it removed it.
 */
export async function tailscaleUnpublish(run: Runner, config: Config, installed: boolean): Promise<boolean> {
  if (config["tunnel"] !== "tailscale" || !installed) return false;
  const identity = await tailscaleIdentity(run);
  const port = httpsPort(config);
  const target = serveTarget(config).url;
  const matches = async (): Promise<boolean> => {
    try {
      return serveAlreadyMatches(await serveStatus(run), identity.name, port, target);
    } catch {
      return false;
    }
  };
  if (!(await matches())) return false;
  const removed = await runT3(run, disableTailscaleServe({ servePort: port, mount: "/" }));
  if (Exit.isFailure(removed)) throw serveFailure("remove", removed);
  if (await matches()) throw new Error("Tailscale Serve still lists the route after removing it");
  return true;
}

/** Healthy checks run 30 s after completion; failures retry after 5, 10, 20, 40, then 60 s. */
export interface ServeTiming {
  readonly pollMs: number;
  readonly retryMs: number;
  readonly retryMaxMs: number;
}

export const SERVE_TIMING: ServeTiming = { pollMs: 30_000, retryMs: 5_000, retryMaxMs: 60_000 };

export type ServeEvent =
  | { readonly kind: "recovering" }
  | { readonly kind: "complete"; readonly result: { readonly identity: ServeIdentity } | { readonly error: string } };

/**
 * crates/wonderd/src/headless/main.rs ServeMonitor: one check at a time, each emitting at most
 * `recovering` then `complete`, in order. `poll` never waits.
 */
export class ServeMonitor {
  readonly #config: Config;
  readonly #run: Runner;
  readonly #timing: ServeTiming;
  #owner: ServeIdentity | undefined;
  #pending: Promise<void> | undefined;
  readonly #events: Array<ServeEvent> = [];
  #nextProbe = 0;
  #retry: number;

  constructor(config: Config, run: Runner, timing: ServeTiming = SERVE_TIMING) {
    this.#config = config;
    this.#run = run;
    this.#timing = timing;
    this.#retry = timing.retryMs;
  }

  /**
   * On a stop: takes down the route this host published or confirmed (Cupola's own name, port and
   * target, through `tailscaleUnpublish`), so a stopped host leaves no Serve entry pointing at a
   * dead port (FIX-HOST-LIVE; the Rust host left it for `cupola unpublish`). A host that never
   * published one changes nothing. Call after `pending` settles and no further `poll`.
   */
  async withdraw(): Promise<boolean> {
    if (this.#owner === undefined) return false;
    return tailscaleUnpublish(this.#run, this.#config, true);
  }

  /** The check in flight, for a stop that waits for it (Rust: `Drop` joins the worker). */
  get pending(): Promise<void> | undefined {
    return this.#pending;
  }

  poll(now: number): ServeEvent | undefined {
    const event = this.#events.shift();
    if (event?.kind === "complete") {
      this.#pending = undefined;
      let delay: number;
      if ("identity" in event.result) {
        this.#owner = event.result.identity;
        this.#retry = this.#timing.retryMs;
        delay = this.#timing.pollMs;
      } else {
        delay = this.#retry;
        this.#retry = Math.min(this.#retry * 2, this.#timing.retryMaxMs);
      }
      this.#nextProbe = now + delay;
      return event;
    }
    if (event !== undefined) return event;
    if (this.#pending === undefined && now >= this.#nextProbe) {
      this.#pending = tailscaleServe(this.#run, this.#config, this.#owner, () => this.#events.push({ kind: "recovering" })).then(
        (identity) => {
          this.#events.push({ kind: "complete", result: { identity } });
        },
        (error: unknown) => {
          this.#events.push({ kind: "complete", result: { error: error instanceof Error ? error.message : String(error) } });
        },
      );
    }
    return undefined;
  }
}
