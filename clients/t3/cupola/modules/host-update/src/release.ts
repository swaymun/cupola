// @effect-diagnostics nodeBuiltinImport:off -- reads the release feed, writes the download and runs tar, as the Rust updater did.
// @effect-diagnostics extendsNativeError:off -- `UpdateError` is thrown in plain Node, never put in an Effect failure channel.
// @effect-diagnostics globalFetch:off -- plain Node: the CLI's `cupola update` uses this outside any Effect runtime.
/**
 * Cupola's own releases: where they are published, which one is newer, and a download that is the
 * file the feed names (crates/wonderd/src/headless/main.rs `update_feed`, `trusted_url`,
 * `valid_version`, `newer`, `download_verified`, `unpack_release`). `cupola update` (the CLI) and
 * the host's `GET /api/v1/host/update` (updateRoute.ts) both read the feed through this file.
 *
 * The feed is the Rust host's, unchanged (RELEASING.md, root install.sh):
 *
 *     <feed>/stable.json, <feed>/nightly.json, <feed>/versions/<version>.json
 *     { "version": "0.9.1",
 *       "artifacts": { "linux-x86_64": { "url": "cupola-0.9.1-linux-x64.tar.gz", "sha256": "<64 hex>" },
 *                      "macos-aarch64": { "url": "Cupola-0.9.1-macos-aarch64.zip", "sha256": "…" }, … } }
 *
 * `url` is relative to the manifest. The feed is `CUPOLA_UPDATE_URL` (or `WONDER_UPDATE_URL`), else
 * the install receipt's `feed`, else the public release folder install.sh uses by default.
 * Releases come over HTTPS (plain HTTP only from this computer itself), every redirect included, and
 * a download counts only when its SHA-256 is the manifest's.
 */
import * as NodeChild from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Root install.sh's default: the newest GitHub release holds stable.json and the archives side by side. */
export const DEFAULT_FEED = "https://github.com/swaymun/cupola/releases/latest/download/";

/** Where the public feed's releases are listed with what changed in each (the default feed's GitHub releases). */
export const DEFAULT_NOTES = "https://github.com/swaymun/cupola/releases";

/** The receipt's owner, shared by the Rust and TypeScript installers (cli/src/install.ts RECEIPT_OWNER). */
export const RECEIPT_OWNER = "wonder-cli-v1";

export type Channel = "stable" | "nightly";

export type Env = Readonly<Record<string, string | undefined>>;

/** A refusal or failure with a sentence a person can act on; nothing changed unless it says so. */
export class UpdateError extends Error {
  override readonly name = "UpdateError";
}

const setting = (env: Env, name: string): string | undefined => {
  const value = env[`CUPOLA_${name}`] ?? env[`WONDER_${name}`];
  return value === undefined || value === "" ? undefined : value;
};

/** The install folder that holds `install.json` (cli/src/install.ts `parseInstallArgs`). */
export function installFolder(env: Env): string {
  return NodePath.resolve(setting(env, "INSTALL_DIR") ?? NodePath.join(env["HOME"] ?? NodeOS.homedir(), ".local/share/cupola"));
}

/** `install.json` in `prefix` when it is a Cupola receipt naming that very folder; otherwise undefined. */
export function readInstallReceipt(prefix: string): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = NodeFS.readFileSync(NodePath.join(prefix, "install.json"), "utf8");
  } catch {
    return undefined;
  }
  try {
    const receipt = JSON.parse(text.replace(/^﻿/, "")) as unknown;
    if (typeof receipt !== "object" || receipt === null || Array.isArray(receipt)) return undefined;
    const record = receipt as Record<string, unknown>;
    if (record["owner"] !== RECEIPT_OWNER || typeof record["prefix"] !== "string") return undefined;
    return NodePath.resolve(record["prefix"]) === NodePath.resolve(prefix) ? record : undefined;
  } catch {
    return undefined;
  }
}

/** Releases come over HTTPS; plain HTTP only from this computer itself. No credentials in the address. */
export function trustedUrl(url: URL): void {
  if (url.username !== "" || url.password !== "") throw new UpdateError("Release addresses must not contain credentials.");
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return;
  throw new UpdateError(`Refusing to download Cupola from ${url.href}: releases must use HTTPS.`);
}

/** The feed folder: the setting, then the receipt's, then the public default. Always ends with `/`. */
export function feedOf(env: Env, receipt: Record<string, unknown> | undefined): URL {
  const configured = setting(env, "UPDATE_URL");
  const base = configured ?? (typeof receipt?.["feed"] === "string" && receipt["feed"] !== "" ? receipt["feed"] : DEFAULT_FEED);
  let url: URL;
  try {
    url = new URL(`${base.replace(/\/+$/, "")}/`);
  } catch {
    throw new UpdateError(`${configured === undefined ? "The install receipt's feed" : "CUPOLA_UPDATE_URL"} is not an address: ${base}`);
  }
  trustedUrl(url);
  return url;
}

/** The channel an install follows: its receipt's, else stable. */
export function channelOf(receipt: Record<string, unknown> | undefined): Channel {
  return receipt?.["channel"] === "nightly" ? "nightly" : "stable";
}

/** crates/wonderd/src/headless/main.rs valid_version */
export function validVersion(version: string): boolean {
  return /^[0-9][A-Za-z0-9.+-]{0,63}$/.test(version);
}

/** Orders `1.2.10` after `1.2.9`, and a release after its own pre-releases (`version_key`). */
function versionKey(version: string): { readonly numbers: ReadonlyArray<number>; readonly release: boolean; readonly pre: string } {
  const core = version.split("+")[0] ?? version;
  const dash = core.indexOf("-");
  const numbers = (dash < 0 ? core : core.slice(0, dash)).split(".").map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isFinite(parsed) && /^\d+$/.test(part) ? parsed : 0;
  });
  const pre = dash < 0 ? "" : core.slice(dash + 1);
  return { numbers, release: pre === "", pre };
}

/** True when `candidate` is a later release than `current`. */
export function newer(candidate: string, current: string): boolean {
  const a = versionKey(candidate);
  const b = versionKey(current);
  for (let index = 0; index < Math.max(a.numbers.length, b.numbers.length); index += 1) {
    // Rust compares the Vec<u64>s lexicographically: a shorter prefix is smaller.
    const x = a.numbers[index];
    const y = b.numbers[index];
    if (x === undefined) return false;
    if (y === undefined) return true;
    if (x !== y) return x > y;
  }
  if (a.release !== b.release) return a.release;
  return a.pre > b.pre;
}

/** The feed's artifact key for this computer: Rust's `<OS>-<ARCH>` (`linux-x86_64`, `macos-aarch64`, `windows-x86_64`). */
export function targetOf(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const os = platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform;
  const machine = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch;
  return `${os}-${machine}`;
}

export interface Artifact {
  readonly url: URL;
  readonly sha256: string;
}

export interface ReleaseManifest {
  readonly version: string;
  readonly manifestUrl: URL;
  /** This computer's download; undefined when the release has none for it. */
  readonly artifact: Artifact | undefined;
  /** The release's notes (the manifest's optional `notes`, relative to it), when it names them. */
  readonly notes: URL | undefined;
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** One GET, following at most five redirects, each to a trusted address. */
async function get(fetcher: Fetch, url: URL, timeoutMs: number): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    trustedUrl(current);
    const response = await fetcher(current.href, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null) return response;
    if (hop >= 5) throw new UpdateError(`Too many redirects from ${url.href}.`);
    await response.body?.cancel();
    current = new URL(location, current);
  }
}

/**
 * The release a channel (`stable.json`) or an exact version (`versions/<v>.json`) names, and this
 * computer's artifact in it.
 */
export async function readRelease(
  feed: URL,
  wanted: { readonly channel: Channel } | { readonly version: string },
  target: string = targetOf(),
  fetcher: Fetch = globalThis.fetch,
): Promise<ReleaseManifest> {
  if ("version" in wanted && !validVersion(wanted.version)) throw new UpdateError(`\`${wanted.version}\` is not a Cupola version.`);
  const manifestUrl = new URL("version" in wanted ? `versions/${wanted.version}.json` : `${wanted.channel}.json`, feed);
  let response: Response;
  try {
    response = await get(fetcher, manifestUrl, 30_000);
  } catch (error) {
    if (error instanceof UpdateError) throw error;
    throw new UpdateError(`The release feed could not be reached (${manifestUrl.href}).`);
  }
  if (response.status === 404) throw new UpdateError(`No such Cupola release at ${manifestUrl.href}.`);
  if (!response.ok) throw new UpdateError(`The release feed could not be reached (${manifestUrl.href}: ${response.status}).`);
  let manifest: unknown;
  try {
    manifest = await response.json();
  } catch {
    throw new UpdateError("The release feed answered with something that is not a release.");
  }
  const record = typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>) : {};
  const version = record["version"];
  if (typeof version !== "string" || !validVersion(version)) throw new UpdateError("The release feed has no valid version.");
  if ("version" in wanted && version !== wanted.version) throw new UpdateError("The manifest does not match the requested version.");
  const artifacts = record["artifacts"];
  const entry =
    typeof artifacts === "object" && artifacts !== null ? (artifacts as Record<string, unknown>)[target] : undefined;
  const fields = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : undefined;
  const sha256 = fields?.["sha256"];
  const url = fields?.["url"];
  const artifact =
    typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256) && typeof url === "string" && url !== ""
      ? { url: new URL(url, manifestUrl), sha256 }
      : undefined;
  if (artifact !== undefined) trustedUrl(artifact.url);
  return { version, manifestUrl, artifact, notes: notesOf(record["notes"], manifestUrl) };
}

/** The manifest's `notes`: an address relative to it, HTTPS (or loopback HTTP, as the feed may be); anything else is none. */
function notesOf(value: unknown, manifestUrl: URL): URL | undefined {
  if (typeof value !== "string" || value === "" || value.length > 2048) return undefined;
  try {
    const url = new URL(value, manifestUrl);
    trustedUrl(url);
    return url;
  } catch {
    return undefined;
  }
}

/** Downloads are bounded: a Cupola release is about 100 MiB. */
const MAX_DOWNLOAD = 1024 * 1024 * 1024;

/**
 * Writes `url` to `to` (a new file, owner-only) and keeps it only when its SHA-256 is `sha256`
 * (`download_verified`).
 */
export async function downloadVerified(url: URL, sha256: string, to: string, fetcher: Fetch = globalThis.fetch): Promise<void> {
  const response = await get(fetcher, url, 600_000);
  if (!response.ok || response.body === null) throw new UpdateError(`The download failed (${url.href}: ${response.status}).`);
  const hash = NodeCrypto.createHash("sha256");
  const file = NodeFS.openSync(to, "wx", 0o600);
  let size = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_DOWNLOAD) throw new UpdateError("The download is larger than any Cupola release; nothing changed.");
      hash.update(chunk);
      NodeFS.writeSync(file, chunk);
    }
    NodeFS.fsyncSync(file);
  } catch (error) {
    NodeFS.closeSync(file);
    NodeFS.rmSync(to, { force: true });
    throw error;
  }
  NodeFS.closeSync(file);
  if (hash.digest("hex") !== sha256) {
    NodeFS.rmSync(to, { force: true });
    throw new UpdateError(
      "The download did not match its published SHA-256, so nothing changed. Retry later; if it keeps happening, the release is damaged.",
    );
  }
}

function run(command: string, args: ReadonlyArray<string>): string {
  const result = NodeChild.spawnSync(command, [...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error !== undefined || result.status !== 0) {
    throw new UpdateError(`The release archive could not be read (${command}: ${(result.stderr ?? result.error?.message ?? "").trim()}); nothing changed.`);
  }
  return result.stdout;
}

/** An archive member name that would land outside the folder it is unpacked into. */
const unsafeName = (name: string): boolean =>
  name.startsWith("/") || name.startsWith("\\") || name.includes(":") || name.split(/[/\\]/).includes("..");

/**
 * Unpacks a verified archive into `into` (new, empty) and returns the one folder it holds (the
 * Linux release's `cupola-<v>-linux-<arch>/`, the Mac's `Cupola.app`), or `into` when it holds
 * several. Every member name and link stays inside `into`.
 */
export function unpack(archive: string, into: string, platform: NodeJS.Platform = process.platform): string {
  NodeFS.mkdirSync(into, { recursive: true });
  if (NodeFS.readdirSync(into).length > 0) throw new UpdateError(`${into} is not empty; nothing changed.`);
  for (const name of run("tar", ["-tf", archive]).split("\n").filter(Boolean)) {
    if (unsafeName(name)) throw new UpdateError("Unsafe release archive path; nothing changed.");
  }
  if (platform === "darwin") run("/usr/bin/ditto", ["-x", "-k", archive, into]);
  else run("tar", ["-xf", archive, "-C", into, ...(platform === "win32" ? [] : ["--no-same-owner"])]);
  const root = NodeFS.realpathSync(into);
  for (const entry of walk(root)) {
    if (!entry.link) continue;
    const target = NodePath.resolve(NodePath.dirname(entry.path), NodeFS.readlinkSync(entry.path));
    if (target !== root && !target.startsWith(`${root}${NodePath.sep}`)) {
      throw new UpdateError("The release archive links outside itself; nothing changed.");
    }
  }
  const top = NodeFS.readdirSync(into);
  return top.length === 1 && NodeFS.statSync(NodePath.join(into, top[0]!)).isDirectory() ? NodePath.join(into, top[0]!) : into;
}

function* walk(dir: string): Generator<{ readonly path: string; readonly relative: string; readonly link: boolean }> {
  const stack: Array<string> = [""];
  while (stack.length > 0) {
    const relative = stack.pop()!;
    for (const entry of NodeFS.readdirSync(NodePath.join(dir, relative), { withFileTypes: true })) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) stack.push(child);
      else yield { path: NodePath.join(dir, child), relative: child, link: entry.isSymbolicLink() };
    }
  }
}

const sha256File = (path: string): string => NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

/**
 * The release's own `SHA256SUMS` (cli/pack/build.ts): every file listed matches, and every file in
 * the release is listed. install.sh checks the same before it runs any of it.
 */
export function verifySums(root: string): void {
  let text: string;
  try {
    text = NodeFS.readFileSync(NodePath.join(root, "SHA256SUMS"), "utf8");
  } catch {
    throw new UpdateError("The release has no SHA256SUMS; nothing changed.");
  }
  const listed = new Set<string>();
  for (const line of text.split("\n").filter(Boolean)) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (match === null || unsafeName(match[2]!)) throw new UpdateError("The release's SHA256SUMS cannot be read; nothing changed.");
    const path = NodePath.join(root, match[2]!);
    if (!NodeFS.existsSync(path) || sha256File(path) !== match[1]) {
      throw new UpdateError(`${match[2]} differs from the release's SHA256SUMS; nothing changed.`);
    }
    listed.add(match[2]!);
  }
  for (const entry of walk(root)) {
    if (entry.relative !== "SHA256SUMS" && !entry.link && !listed.has(entry.relative)) {
      throw new UpdateError(`${entry.relative} is not in the release's SHA256SUMS; nothing changed.`);
    }
  }
}

export interface UpdateCheck {
  readonly current: string;
  readonly latest: string;
  readonly available: boolean;
  readonly channel: Channel;
  readonly feed: string;
  /** Where to read what changed: the manifest's `notes`, else the public feed's releases page, else none. */
  readonly notes: string | null;
}

/** What the feed offers this install: the channel's release, and whether it is newer than `current`. */
export async function checkFeed(
  current: string,
  env: Env,
  options: { readonly channel?: Channel; readonly fetcher?: Fetch } = {},
): Promise<UpdateCheck> {
  const receipt = readInstallReceipt(installFolder(env));
  const feed = feedOf(env, receipt);
  const channel = options.channel ?? channelOf(receipt);
  const release = await readRelease(feed, { channel }, targetOf(), options.fetcher);
  const notes = release.notes?.href ?? (feed.href === DEFAULT_FEED ? DEFAULT_NOTES : null);
  return { current, latest: release.version, available: newer(release.version, current), channel, feed: feed.href, notes };
}
