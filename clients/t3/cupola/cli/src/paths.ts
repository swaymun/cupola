// @effect-diagnostics extendsNativeError:off -- the CLI's refusals end the process; they never enter an Effect failure channel.
// @effect-diagnostics nodeBuiltinImport:off -- the CLI's own files: config, capability, pid, origin status.
/**
 * Where the host keeps its files, and its settings file (`headless/config.json`).
 *
 * Ported from crates/wonderd/src/headless/main.rs (`Paths`, `load_config`, `validate_config`,
 * `listen_addr`, `home_port`, `extension_ids`) and os_unix.rs (`write_private`, `append_private`,
 * `restrict_dir`). The data folder is the Rust host's, so a computer that ran it keeps its key,
 * phones and settings.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Supervisor } from "@cupola/module-rescue";

/** What `--json` adds to a refusal so an agent can act on it without reading the sentence. */
export interface ErrorDetail {
  /** A stable word for the kind of refusal: `usage`, `not_set_up`, `not_running`, `already_running`, `timeout`, `failed`, … */
  readonly code?: string;
  /** The command that fixes it, when one does. */
  readonly fix?: string;
  /** True when running the same command again can succeed without changing anything. */
  readonly retryable?: boolean;
}

/**
 * A refusal the person can act on; printed as `cupola: <message>` and exit 1, or with `--json` as
 * `{"error":{"code","message","fix"?,"retryable"?}}` (main.ts `errorJson`).
 */
export class CliError extends Error {
  readonly exitCode: number;
  readonly detail: ErrorDetail;
  constructor(message: string, exitCode = 1, detail: ErrorDetail = {}) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.detail = detail;
  }
}

/** What `--json` prints for any thrown value. A usage mistake (exit 2) is `usage`; anything unnamed is `failed`. */
export function errorJson(error: unknown): { readonly error: { readonly code: string; readonly message: string; readonly fix?: string; readonly retryable?: boolean } } {
  const message = error instanceof Error ? error.message : String(error);
  const detail = error instanceof CliError ? error.detail : {};
  const code = detail.code ?? (error instanceof CliError && error.exitCode === 2 ? "usage" : "failed");
  return {
    error: {
      code,
      message,
      ...(detail.fix === undefined ? {} : { fix: detail.fix }),
      ...(detail.retryable === undefined ? {} : { retryable: detail.retryable }),
    },
  };
}

/** crates/wonderd/src/headless/main.rs HOST_RUNNING */
export const HOST_RUNNING = "Cupola host is running. Stop it first with `cupola stop`, then try again.";
export const hostRunning = (): CliError => new CliError(HOST_RUNNING, 1, { code: "already_running", fix: "cupola stop" });
/** crates/wonderd/src/headless/main.rs `load_config`'s refusal. */
export const NOT_INITIALIZED = "This computer is not set up; run `cupola setup` first";
export const notSetUp = (): CliError => new CliError(NOT_INITIALIZED, 1, { code: "not_set_up", fix: "cupola setup" });

export type Env = Readonly<Record<string, string | undefined>>;

/** crates/wonderd/src/headless/main.rs Paths */
export interface Paths {
  /** The data folder (`CUPOLA_DATA_DIR`, else `WONDER_DATA_DIR`, else `~/.cupola`; `%LOCALAPPDATA%\Wonder` on Windows), as its real path (`realDir`). */
  readonly data: string;
  /** `<data>/headless`: config, capability, the control socket and the supervisor's records. */
  readonly state: string;
}

/** crates/wonderd/src/data_home.rs DATA_DIR and LEGACY_DATA_DIR */
const DATA_DIR = ".cupola";
const LEGACY_DATA_DIR = ".wonder";

/** The settings that name the data folder, first match wins; `WONDER_DATA_DIR` is the older name. */
export const DATA_DIR_KEYS = ["CUPOLA_DATA_DIR", "WONDER_DATA_DIR"] as const;

/** The data folder an environment names, or undefined when neither setting is set (empty is unset). */
export function chosenDataDir(env: Env): string | undefined {
  for (const key of DATA_DIR_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

/**
 * Both names set to the resolved folder, for a child process or a service: whichever name a reader
 * (an older host, the Mac app, the TypeScript host) looks at, it finds this folder.
 */
export function dataDirEnv(data: string): Record<(typeof DATA_DIR_KEYS)[number], string> {
  return { CUPOLA_DATA_DIR: data, WONDER_DATA_DIR: data };
}

/**
 * crates/wonderd/src/headless/main.rs Paths::resolve and os::default_data_dir. `CUPOLA_DATA_DIR`,
 * else `WONDER_DATA_DIR`; a relative one becomes absolute, so every command names the same control
 * channel, and it is resolved to the real folder (`realDir`). The default is `~/.cupola`, or
 * `~/.wonder` while that still holds the data (`data_home::default_dir`).
 */
export function resolvePaths(env: Env = process.env, platform: NodeJS.Platform = process.platform): Paths {
  const chosen = chosenDataDir(env);
  let data: string;
  if (chosen !== undefined) data = NodePath.resolve(chosen);
  else if (platform === "win32") {
    const base = env["LOCALAPPDATA"];
    if (base === undefined || base === "") throw new CliError("LOCALAPPDATA is not set");
    data = NodePath.join(base, "Wonder");
  } else {
    const home = env["HOME"] ?? NodeOS.homedir();
    const legacy = NodePath.join(home, LEGACY_DATA_DIR);
    data = legacyHoldsData(legacy) ? legacy : NodePath.join(home, DATA_DIR);
  }
  data = realDir(data);
  return { data, state: NodePath.join(data, "headless") };
}

/**
 * The folder itself, with every symlink on the way resolved (the part that does not exist yet stays
 * as written): a data folder reached through a link is the same host under either name, and every
 * command prints, records and starts it under its real one.
 */
export function realDir(path: string): string {
  const missing: Array<string> = [];
  let current = path;
  for (;;) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(current), ...missing);
    } catch {
      const parent = NodePath.dirname(current);
      if (parent === current) return path;
      missing.unshift(NodePath.basename(current));
      current = parent;
    }
  }
}

/** crates/wonderd/src/data_home.rs legacy_holds_data: a real `~/.wonder` folder, not the link a move leaves. */
function legacyHoldsData(legacy: string): boolean {
  try {
    const stat = NodeFS.lstatSync(legacy);
    return stat.isDirectory() && NodeFS.existsSync(NodePath.join(legacy, "headless", "config.json"));
  } catch {
    return false;
  }
}

export const configPath = (paths: Paths): string => NodePath.join(paths.state, "config.json");
export const capabilityPath = (paths: Paths): string => NodePath.join(paths.state, "loopback-capability");
export const originStatusPath = (paths: Paths): string => NodePath.join(paths.state, "origin-status.jsonl");
export const supervisorPidPath = (paths: Paths): string => NodePath.join(paths.state, "supervisor.pid");
export const logsDir = (paths: Paths): string => NodePath.join(paths.data, "logs");
/** crates/wonderd/src/headless/main.rs log_path: the supervisor's own output when it runs as a service. */
export const hostLogPath = (paths: Paths): string => NodePath.join(logsDir(paths), "wonder.log");
/** The daemon's JSONL log (crates/wonderd/src/logging.rs, `wonderd.jsonl`), which the recovery route reads. */
export const daemonLogPath = (paths: Paths): string => NodePath.join(logsDir(paths), "wonderd.jsonl");

/**
 * The private stop channel (os_unix.rs ControlListener): a Unix socket inside the 0700 state
 * folder, or on Windows a named pipe named after that folder.
 */
export function controlSocketPath(paths: Paths, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return NodePath.join(paths.state, "control.sock");
  const digest = NodeCrypto.createHash("sha256").update(paths.state.toLowerCase()).digest("hex").slice(0, 32);
  return `\\\\.\\pipe\\cupola-control-${digest}`;
}

export type Config = Readonly<Record<string, unknown>>;

/** crates/wonderd/src/headless/main.rs load_config */
export function loadConfig(paths: Paths): Config {
  let text: string;
  try {
    text = NodeFS.readFileSync(configPath(paths), "utf8");
  } catch {
    throw notSetUp();
  }
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch (error) {
    throw new CliError(`${configPath(paths)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new CliError(`${configPath(paths)}: the settings must be a JSON object`);
  }
  validateConfig(config as Config);
  return config as Config;
}

/** crates/wonderd/src/headless/main.rs capability */
export function readCapability(paths: Paths): string {
  try {
    return NodeFS.readFileSync(capabilityPath(paths), "utf8").trim();
  } catch {
    throw notSetUp();
  }
}

export const listenAddr = Supervisor.listenAddr;

/** `std::net::SocketAddr` parsing of a numeric `ip:port` (IPv6 in brackets). */
export function parseSocketAddr(text: string): { readonly host: string; readonly port: number } | undefined {
  const match = /^(?:\[([0-9A-Fa-f:.]+)\]|(\d{1,3}(?:\.\d{1,3}){3})):(\d{1,5})$/.exec(text);
  if (match === null) return undefined;
  const port = Number(match[3]);
  if (port > 0xffff) return undefined;
  const host = match[1] ?? match[2] ?? "";
  if (match[2] !== undefined && host.split(".").some((part) => Number(part) > 255)) return undefined;
  return { host, port };
}

const isLoopback = (host: string): boolean => /^127\./.test(host) || host === "::1";

/** crates/wonderd/src/lib.rs is_extension_id: 32 letters a to p. */
const isExtensionId = (id: unknown): boolean => typeof id === "string" && /^[a-p]{32}$/.test(id);

/** crates/wonderd/src/headless/main.rs validate_config */
export function validateConfig(config: Config): void {
  const listen = parseSocketAddr(listenAddr(config));
  if (listen === undefined) throw new CliError("--listen must be a numeric loopback address and port");
  if (!isLoopback(listen.host) || listen.port === 0) {
    throw new CliError("--listen must use a loopback address and a nonzero port");
  }
  const httpsPort = config["httpsPort"] ?? 443;
  if (typeof httpsPort !== "number" || !Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 0xffff) {
    throw new CliError("--https-port must be between 1 and 65535");
  }
  const tunnel = config["tunnel"];
  if (tunnel === "none") {
    const origin = config["origin"];
    if (typeof origin !== "string") throw new CliError("--tunnel none needs --origin https://host");
    if (!validOrigin(origin)) throw new CliError("--origin must be https://host[:port], with no path or credentials");
  } else if (tunnel !== "tailscale") {
    throw new CliError("--tunnel must be tailscale or none");
  }
  const home = config["homeNetwork"];
  if (home !== undefined && home !== null) {
    const record = typeof home === "object" && !Array.isArray(home) ? (home as Record<string, unknown>) : {};
    const port = record["port"];
    if (
      typeof record["enabled"] !== "boolean" ||
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 0xffff
    ) {
      throw new CliError(
        "homeNetwork needs `enabled` and a port between 1 and 65535; run `cupola setup --lan on` or `cupola setup --lan off`",
      );
    }
  }
  const extensions = config["extensionIds"];
  if (extensions !== undefined && extensions !== null && !(Array.isArray(extensions) && extensions.every(isExtensionId))) {
    throw new CliError("extensionIds must be a list of Chrome extension IDs (32 letters a to p)");
  }
}

/** The checks `validate_config` makes of `--origin` with `reqwest::Url`. */
function validOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname !== "" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    !origin.includes("?") &&
    !origin.includes("#") &&
    url.pathname === "/" &&
    !origin.endsWith("/")
  );
}

/** crates/wonderd/src/headless/main.rs https_port */
export function httpsPort(config: Config): number {
  const port = config["httpsPort"];
  return typeof port === "number" && Number.isInteger(port) && port >= 0 && port <= 0xffff ? port : 443;
}

/** crates/wonderd/src/headless/cli.rs DEFAULT_LAN_PORT: the same Wi-Fi port, by default and when `cupola setup --lan on` names none. */
export const DEFAULT_LAN_PORT = Supervisor.DEFAULT_LAN_PORT;

/** crates/wonderd/src/headless/main.rs home_port */
export const homePort = (config: Config, platform: NodeJS.Platform = process.platform): number | undefined =>
  Supervisor.homePort(config, platform);

/** crates/wonderd/src/headless/main.rs extension_ids: the owner's extra extension IDs, comma separated. */
export function extensionIds(config: Config): string | undefined {
  const ids = config["extensionIds"];
  if (!Array.isArray(ids)) return undefined;
  const strings = ids.filter((id): id is string => typeof id === "string");
  return strings.length === 0 ? undefined : strings.join(",");
}

/** os_unix.rs restrict_dir; a no-op on Windows, where the profile folder is already private. */
export function restrictDir(path: string): void {
  if (process.platform !== "win32") NodeFS.chmodSync(path, 0o700);
}

/** crates/wonderd/src/headless/main.rs secure_dirs: init and every start make the folders private. */
export function secureDirs(paths: Paths): void {
  NodeFS.mkdirSync(paths.state, { recursive: true });
  restrictDir(paths.data);
  restrictDir(paths.state);
}

/** os_unix.rs write_private: written to a private temporary file, synced, then renamed into place. */
export function writePrivate(path: string, contents: string | Uint8Array): void {
  const temporary = `${path.replace(/\.[^./\\]*$/, "")}.tmp`;
  const file = NodeFS.openSync(temporary, "w", 0o600);
  try {
    if (process.platform !== "win32") NodeFS.fchmodSync(file, 0o600);
    NodeFS.writeFileSync(file, contents);
    NodeFS.fsyncSync(file);
  } finally {
    NodeFS.closeSync(file);
  }
  NodeFS.renameSync(temporary, path);
}

/** os_unix.rs append_private: one append, the file made owner-only when it is created. */
export function appendPrivate(path: string, text: string): void {
  NodeFS.appendFileSync(path, text, { mode: 0o600 });
}
