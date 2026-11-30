// @effect-diagnostics nodeBuiltinImport:off -- the CLI's own files: the browsers' native messaging manifests and this computer's list of hosts.
// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
// @effect-diagnostics globalTimers:off -- one request read with a deadline, in a process Chrome starts and ends.
/**
 * How Cupola for Chrome finds Cupola on this computer when its saved address is quiet
 * (W18-CHROME-FIND-MOVED-HOST): Chrome's native messaging. `cupola setup` and every host start
 * register this CLI with the browsers as the native messaging host `CHROME_NATIVE_HOST`, which only
 * Cupola's extension IDs may call. Chrome starts it on the extension's `sendNativeMessage`; it reads
 * one request, answers where each Cupola set up on this computer listens and whether it runs, and
 * exits. Nothing secret is in the answer: the extension still proves the key it pinned at pairing
 * before it uses an address.
 *
 * Its reply also says that Cupola is installed here at all: Chrome answers "native messaging host
 * not found" when nothing registered, so the extension stops guessing "isn't installed".
 *
 * Files (`nativeHome`): `hosts.json` (the data folders set up here, newest first), the launcher Chrome
 * runs (`cupola-chrome`, or `cupola-chrome.cmd` on Windows, naming this Node, this CLI and that list),
 * and on Windows the manifest the registry names. The manifest itself goes in each browser's
 * `NativeMessagingHosts` folder (macOS, Linux) or registry key (Windows).
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { State } from "@cupola/module-rpc-core";

import { type Env, extensionIds, listenAddr, loadConfig, parseSocketAddr, resolvePaths, dataDirEnv } from "./paths.ts";
import { runningSupervisor } from "./running.ts";

/** The native messaging host's name, as the extension asks for it (worker/host/native.ts). */
export const CHROME_NATIVE_HOST = "com.saimun.cupola";
/** The hidden command Chrome runs (through the launcher): `__chrome-native <hosts.json> [origin]`. */
export const CHROME_NATIVE = "__chrome-native";
/** A request is a few bytes; anything longer is not the extension's. */
const MAX_REQUEST_BYTES = 4096;
const READ_MS = 10_000;

/** What the extension asks. */
export type NativeRequest = { readonly t: "where" };

/** One Cupola set up on this computer: where it listens, and whether its host runs now. */
export interface NativeHost {
  /** `http://127.0.0.1:<port>`, as the extension dials it. */
  readonly address: string;
  readonly running: boolean;
}

export type NativeReply = { readonly t: "where"; readonly hosts: ReadonlyArray<NativeHost> } | { readonly error: string };

type Platform = NodeJS.Platform;

/**
 * The home folder `env` names, never the caller's own: a test (or service) without HOME registers
 * nothing rather than writing into the real browser folders.
 */
function homeOf(env: Env, platform: Platform): string {
  const home = platform === "win32" ? env["USERPROFILE"] || env["HOME"] : env["HOME"];
  if (home === undefined || home === "") throw new Error("HOME is not set");
  return home;
}

/** Cupola's own folder for the browsers' files: the list of hosts, the launcher, and Windows' manifest. */
export function nativeHome(env: Env, platform: Platform = process.platform): string {
  const home = homeOf(env, platform);
  if (platform === "darwin") return NodePath.join(home, "Library", "Application Support", "Cupola", "Chrome");
  if (platform === "win32") {
    const local = env["LOCALAPPDATA"];
    return NodePath.join(local !== undefined && local !== "" ? local : NodePath.join(home, "AppData", "Local"), "Cupola", "Chrome");
  }
  const config = env["XDG_CONFIG_HOME"];
  return NodePath.join(config !== undefined && config !== "" ? config : NodePath.join(home, ".config"), "cupola", "chrome");
}

/**
 * The browsers' per-user `NativeMessagingHosts` folders (macOS, Linux). Google Chrome's always; the
 * others only where that browser has its folder already, so registering creates no browser's
 * folders but Chrome's.
 */
export function manifestFolders(env: Env, platform: Platform = process.platform): ReadonlyArray<string> {
  const home = homeOf(env, platform);
  let root: string;
  let browsers: ReadonlyArray<string>;
  if (platform === "darwin") {
    root = NodePath.join(home, "Library", "Application Support");
    browsers = ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium", "BraveSoftware/Brave-Browser", "Microsoft Edge"];
  } else if (platform === "linux") {
    const config = env["XDG_CONFIG_HOME"];
    root = config !== undefined && config !== "" ? config : NodePath.join(home, ".config");
    browsers = ["google-chrome", "google-chrome-beta", "google-chrome-unstable", "chromium", "BraveSoftware/Brave-Browser", "microsoft-edge"];
  } else return [];
  return browsers
    .map((browser, index) => ({ folder: NodePath.join(root, ...browser.split("/")), always: index === 0 }))
    .filter(({ folder, always }) => always || NodeFS.existsSync(folder))
    .map(({ folder }) => NodePath.join(folder, "NativeMessagingHosts"));
}

/** The browsers' registry keys for native messaging hosts (Windows). */
const WINDOWS_KEYS = ["Google\\Chrome", "Chromium", "Microsoft\\Edge", "BraveSoftware\\Brave-Browser"].map(
  (browser) => `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${CHROME_NATIVE_HOST}`,
);

/** The extensions that may call it: Cupola's own and the ones the owner named in `extensionIds`. */
export function allowedOrigins(extra: ReadonlyArray<string> = []): ReadonlyArray<string> {
  const ids = new Set([...State.builtInExtensionIds(), ...extra.filter((id) => State.isExtensionId(id))]);
  return [...ids].map((id) => `chrome-extension://${id}/`);
}

/** Chrome's manifest for the host. */
export function nativeManifest(launcher: string, origins: ReadonlyArray<string>): Record<string, unknown> {
  return {
    name: CHROME_NATIVE_HOST,
    description: "Tells Cupola for Chrome where Cupola listens on this computer",
    path: launcher,
    type: "stdio",
    allowed_origins: origins,
  };
}

const quoteSh = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** The launcher's text: this Node and this CLI, answering from `hosts`. */
export function launcherText(program: { readonly node: string; readonly cli: string }, hosts: string, platform: Platform = process.platform): string {
  if (platform === "win32") return `@echo off\r\n"${program.node}" "${program.cli}" ${CHROME_NATIVE} "${hosts}" %*\r\n`;
  return `#!/bin/sh\nexec ${quoteSh(program.node)} ${quoteSh(program.cli)} ${CHROME_NATIVE} ${quoteSh(hosts)} "$@"\n`;
}

function readList(path: string): Array<string> {
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(path, "utf8")) as { dataDirs?: unknown };
    return Array.isArray(parsed.dataDirs) ? parsed.dataDirs.filter((dir): dir is string => typeof dir === "string") : [];
  } catch {
    return [];
  }
}

function writeIfChanged(path: string, text: string, mode: number): void {
  try {
    if (NodeFS.readFileSync(path, "utf8") === text) return;
  } catch {
    // Not there yet.
  }
  const temporary = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temporary, text, { mode });
  NodeFS.renameSync(temporary, path);
}

export interface Registered {
  readonly launcher: string;
  readonly manifests: ReadonlyArray<string>;
}

/**
 * Registers this CLI with the browsers for the data folder `dataDir` (setup and every host start).
 * The folder goes first in the list; the launcher and manifests name this Node and CLI, so the
 * newest install answers. `extraIds`: the config's `extensionIds`.
 */
export function registerChromeNative(
  dataDir: string,
  env: Env,
  options: {
    readonly platform?: Platform;
    readonly program?: { readonly node: string; readonly cli: string };
    readonly extraIds?: ReadonlyArray<string>;
  },
): Registered {
  const platform = options.platform ?? process.platform;
  const program = options.program!;
  const home = nativeHome(env, platform);
  NodeFS.mkdirSync(home, { recursive: true });
  const list = NodePath.join(home, "hosts.json");
  const dirs = [dataDir, ...readList(list).filter((dir) => dir !== dataDir)];
  writeIfChanged(list, `${JSON.stringify({ dataDirs: dirs }, null, 2)}\n`, 0o600);
  const launcher = NodePath.join(home, platform === "win32" ? "cupola-chrome.cmd" : "cupola-chrome");
  writeIfChanged(launcher, launcherText(program, list, platform), 0o700);
  if (platform !== "win32") NodeFS.chmodSync(launcher, 0o700);
  // Every folder in the list may name its own extension IDs: all of them may ask.
  const ids = new Set(options.extraIds ?? []);
  for (const dir of dirs) {
    try {
      for (const id of (extensionIds(loadConfig(resolvePaths(dataDirEnv(dir), platform))) ?? "").split(",")) if (id !== "") ids.add(id);
    } catch {
      // A folder no longer set up names none.
    }
  }
  const manifest = `${JSON.stringify(nativeManifest(launcher, allowedOrigins([...ids])), null, 2)}\n`;
  const manifests: Array<string> = [];
  if (platform === "win32") {
    const path = NodePath.join(home, `${CHROME_NATIVE_HOST}.json`);
    writeIfChanged(path, manifest, 0o600);
    for (const key of WINDOWS_KEYS) {
      NodeChild.spawnSync("reg", ["add", key, "/ve", "/t", "REG_SZ", "/d", path, "/f"], { stdio: "ignore", windowsHide: true });
    }
    manifests.push(path);
  } else {
    for (const folder of manifestFolders(env, platform)) {
      NodeFS.mkdirSync(folder, { recursive: true });
      const path = NodePath.join(folder, `${CHROME_NATIVE_HOST}.json`);
      writeIfChanged(path, manifest, 0o644);
      manifests.push(path);
    }
  }
  return { launcher, manifests };
}

/**
 * `registerChromeNative` for a setup or start, which it never fails: Cupola runs without it; only
 * the browser's search for a moved host and its "installed" answer need it.
 */
export function tryRegisterChromeNative(dataDir: string, env: Env, program: { readonly node: string; readonly cli: string }, extraIds?: ReadonlyArray<string>): void {
  try {
    registerChromeNative(dataDir, env, { program, ...(extraIds === undefined ? {} : { extraIds }) });
  } catch (error) {
    process.stderr.write(`cupola: could not register with Chrome (${error instanceof Error ? error.message : String(error)}); Cupola runs without it.\n`);
  }
}

/** Where each folder in `list` listens (`http://127.0.0.1:<port>`) and whether its host runs. */
export async function whereHosts(list: string): Promise<ReadonlyArray<NativeHost>> {
  const hosts: Array<NativeHost> = [];
  for (const dir of readList(list)) {
    try {
      const paths = resolvePaths(dataDirEnv(dir));
      const listen = parseSocketAddr(listenAddr(loadConfig(paths)));
      if (listen === undefined) continue;
      const host = listen.host.includes(":") ? `[${listen.host}]` : listen.host;
      const address = `http://${host}:${listen.port}`;
      if (hosts.some((known) => known.address === address)) continue;
      hosts.push({ address, running: (await runningSupervisor(paths)) !== undefined });
    } catch {
      // A folder no longer set up (moved, removed) answers nothing.
      continue;
    }
  }
  return hosts;
}

/** The answer to one request. */
export async function answer(request: unknown, list: string): Promise<NativeReply> {
  if (request === null || typeof request !== "object" || (request as { t?: unknown }).t !== "where") return { error: "unknown request" };
  return { t: "where", hosts: await whereHosts(list) };
}

/** Chrome's framing: a 32-bit length in this machine's byte order (little-endian on every computer Cupola runs on), then UTF-8 JSON. */
export function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Reads one framed message from `input`; undefined when it ends early, is too long or is not JSON. */
export function readFramed(input: NodeJS.ReadableStream, timeoutMs: number = READ_MS): Promise<unknown> {
  return new Promise((resolve) => {
    let buffered = Buffer.alloc(0);
    const finish = (value: unknown) => {
      clearTimeout(timer);
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buffered = Buffer.concat([buffered, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      if (buffered.length < 4) return;
      const length = buffered.readUInt32LE(0);
      if (length > MAX_REQUEST_BYTES) return finish(undefined);
      if (buffered.length < 4 + length) return;
      try {
        finish(JSON.parse(buffered.subarray(4, 4 + length).toString("utf8")));
      } catch {
        finish(undefined);
      }
    };
    const onEnd = () => finish(undefined);
    input.on("data", onData);
    input.on("end", onEnd);
  });
}

/** `cupola __chrome-native <hosts.json> [origin]`: what Chrome runs. Answers one request on stdout and exits. */
export async function chromeNative(args: ReadonlyArray<string>): Promise<number> {
  const list = args[0];
  if (list === undefined) return 2;
  const request = await readFramed(process.stdin);
  process.stdin.pause();
  const reply = request === undefined ? { error: "no request" } : await answer(request, list);
  await new Promise<void>((resolve) => process.stdout.write(frame(reply), () => resolve()));
  return 0;
}
