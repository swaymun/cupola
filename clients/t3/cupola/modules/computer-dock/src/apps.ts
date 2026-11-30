// @effect-diagnostics nodeBuiltinImport:off -- the Applications folders, icon files and the OS tools are plain Node.
/**
 * Installed Mac apps for the phone's app launcher (a folder scan of the Applications folders, a
 * small icon per app, a launch by bundle ID) and the host's Dock (macOS reads the Dock's
 * preferences; Linux and Windows ask the computer helper). Ported from
 * crates/wonderd/src/computer_apps.rs; each function names its Rust source.
 *
 * Enumeration informed by Sill (https://github.com/Saffsanity/sill, Apache-2.0,
 * `InstalledApps.swift`), independently implemented in the Rust host: scan breadth-first, never
 * descend into a bundle or follow a symlink, dedupe by bundle ID with the first folder winning,
 * sort by name.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { Protocol, Serde } from "@cupola/module-rpc-core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { decodePng, encodePng, resizeExact } from "./png.ts";

type Value = Serde.Value;

/** crates/wonderd/src/computer_apps.rs InstalledApp */
export interface InstalledApp {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

/** Bounds: suites nest a level or two; nothing reasonable goes deeper. */
export const MAX_DEPTH = 3;
export const MAX_APPS = 2_000;
export const MAX_ENTRIES = 20_000;
export const MAX_PLIST_BYTES = 1024 * 1024;
export const MAX_ICNS_BYTES = 16 * 1024 * 1024;
export const ICON_PIXELS = 64;
/** The catalog is rescanned when it is older than this, so a newly installed app appears. */
export const RESCAN_AFTER_MS = 5 * 60 * 1000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** crates/wonderd/src/computer_apps.rs default_roots: the folders macOS installs apps into, in precedence order. */
export function defaultRoots(env: Readonly<Record<string, string | undefined>>): Array<string> {
  const roots = ["/Applications", "/System/Applications"];
  const home = env["HOME"];
  if (home !== undefined && home !== "") roots.push(NodePath.join(home, "Applications"));
  return roots;
}

/** crates/wonderd/src/computer_apps.rs valid_bundle_id: a reverse-DNS bundle identifier, as window sources' app IDs. */
export function validBundleId(id: string): boolean {
  return /^[A-Za-z0-9._-]{1,150}$/.test(id);
}

/** `Path::extension` of a file name: after the last dot, unless the name only starts with one. */
function extension(name: string): string | undefined {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? undefined : name.slice(dot + 1);
}

const byBytes = (left: string, right: string): number => Buffer.compare(Buffer.from(left), Buffer.from(right));

/** crates/wonderd/src/computer_apps.rs scan */
export function scan(roots: ReadonlyArray<string>): Array<InstalledApp> {
  const seen = new Set<string>();
  const apps: InstalledApp[] = [];
  let entries = 0;
  for (const root of roots) {
    const queue: Array<readonly [string, number]> = [[root, 0]];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const [folder, depth] = next;
      let children: NodeFS.Dirent[];
      try {
        children = NodeFS.readdirSync(folder, { withFileTypes: true });
      } catch {
        continue;
      }
      children.sort((left, right) => byBytes(left.name, right.name));
      for (const entry of children) {
        entries += 1;
        if (entries > MAX_ENTRIES || apps.length >= MAX_APPS) return sorted(apps);
        // Never follow a symlink inside a folder.
        if (!entry.isDirectory()) continue;
        const name = entry.name;
        if (name.startsWith(".")) continue;
        const path = NodePath.join(folder, name);
        const ext = extension(name);
        if (ext !== undefined && /^app$/i.test(ext)) {
          const id = bundleIdentifier(path);
          if (id !== undefined && !seen.has(id)) {
            seen.add(id);
            apps.push({ id, name: name.slice(0, name.length - ext.length - 1), path });
          }
        } else if (ext !== undefined) {
          // Any other package (framework, plugin, bundle) stays closed.
        } else if (depth < MAX_DEPTH) {
          queue.push([path, depth + 1]);
        }
      }
    }
  }
  return sorted(apps);
}

/** crates/wonderd/src/computer_apps.rs sorted: by lowercased name, then ID. */
function sorted(apps: Array<InstalledApp>): Array<InstalledApp> {
  return apps.toSorted(
    (left, right) => byBytes(left.name.toLowerCase(), right.name.toLowerCase()) || byBytes(left.id, right.id),
  );
}

/** A file's metadata, following symlinks (`std::fs::metadata`). */
function fileSize(path: string): number | undefined {
  try {
    const stat = NodeFS.statSync(path);
    return stat.isFile() ? stat.size : undefined;
  } catch {
    return undefined;
  }
}

/** crates/wonderd/src/computer_apps.rs info_plist */
export function infoPlist(app: string, platform: string = process.platform): string | undefined {
  const path = NodePath.join(app, "Contents/Info.plist");
  const size = fileSize(path);
  if (size === undefined || size > MAX_PLIST_BYTES) return undefined;
  let bytes: Buffer;
  try {
    bytes = NodeFS.readFileSync(path);
  } catch {
    return undefined;
  }
  if (bytes.subarray(0, 6).toString("latin1") === "bplist") return binaryPlistAsXml(path, platform);
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** crates/wonderd/src/computer_apps.rs binary_plist_as_xml: a few Apple apps ship a binary Info.plist; macOS's own tool reads it. */
function binaryPlistAsXml(path: string, platform: string): string | undefined {
  if (platform !== "darwin") return undefined;
  const result = NodeChildProcess.spawnSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", path], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0 || result.stdout === null) return undefined;
  try {
    return utf8.decode(result.stdout);
  } catch {
    return undefined;
  }
}

/** crates/wonderd/src/computer_apps.rs bundle_identifier */
function bundleIdentifier(app: string): string | undefined {
  const xml = infoPlist(app);
  const id = xml === undefined ? undefined : plistString(xml, "CFBundleIdentifier");
  return id !== undefined && validBundleId(id) ? id : undefined;
}

/** `char::is_whitespace` (Unicode White_Space), as `str::trim_start` reads it. */
const WHITE_SPACE = "[\\t-\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const LEADING_SPACE = new RegExp(`^${WHITE_SPACE}+`, "u");

/** `str::trim_start` */
const trimStart = (text: string): string => text.replace(LEADING_SPACE, "");

/** crates/wonderd/src/computer_apps.rs plist_string: the string value for a top-level key of an XML property list. */
export function plistString(xml: string, key: string): string | undefined {
  const marker = `<key>${key}</key>`;
  const at = xml.indexOf(marker);
  if (at < 0) return undefined;
  const rest = trimStart(xml.slice(at + marker.length));
  if (!rest.startsWith("<string>")) return undefined;
  const body = rest.slice("<string>".length);
  const end = body.indexOf("</string>");
  if (end < 0) return undefined;
  const value = Protocol.rustTrim(
    body
      .slice(0, end)
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'")
      .replaceAll("&amp;", "&"),
  );
  return value === "" ? undefined : value;
}

/** crates/wonderd/src/computer_apps.rs icon_file */
function iconFile(app: string): string | undefined {
  const resources = NodePath.join(app, "Contents/Resources");
  const xml = infoPlist(app);
  const named = xml === undefined ? undefined : plistString(xml, "CFBundleIconFile");
  const names: string[] = [];
  if (named !== undefined && !named.includes("/") && !named.startsWith(".")) {
    names.push(named.replace(/[A-Z]/g, (letter) => letter.toLowerCase()).endsWith(".icns") ? named : `${named}.icns`);
  }
  names.push("AppIcon.icns");
  return names.map((name) => NodePath.join(resources, name)).find((path) => fileSize(path) !== undefined);
}

/**
 * crates/wonderd/src/computer_apps.rs icon_png: the app's icon as a square PNG of `ICON_PIXELS`,
 * from the PNG artwork inside its .icns (the smallest one at least that size). Undefined when it
 * has no icon or only older artwork formats; the phone then shows a generic symbol.
 */
export function iconPng(app: string): Uint8Array | undefined {
  const path = iconFile(app);
  if (path === undefined) return undefined;
  const size = fileSize(path);
  if (size === undefined || size > MAX_ICNS_BYTES) return undefined;
  let icns: Buffer;
  try {
    icns = NodeFS.readFileSync(path);
  } catch {
    return undefined;
  }
  const png = bestIcnsPng(icns, ICON_PIXELS);
  const image = png === undefined ? undefined : decodePng(png);
  return image === undefined ? undefined : encodePng(resizeExact(image, ICON_PIXELS, ICON_PIXELS));
}

const be32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;

/**
 * crates/wonderd/src/computer_apps.rs best_icns_png: the smallest embedded PNG whose width is at
 * least `pixels`, or the largest one when all are smaller.
 */
export function bestIcnsPng(icns: Uint8Array, pixels: number): Uint8Array | undefined {
  if (icns.length < 8 || Buffer.from(icns.subarray(0, 4)).toString("latin1") !== "icns") return undefined;
  const total = Math.min(be32(icns, 4), icns.length);
  let offset = 8;
  let best: { width: number; data: Uint8Array } | undefined;
  while (offset + 8 <= total) {
    const length = be32(icns, offset + 4);
    if (length < 8 || offset + length > total) break;
    const data = icns.subarray(offset + 8, offset + length);
    if (
      data.length >= 24 &&
      Buffer.from(data.subarray(0, 8)).equals(PNG_SIGNATURE) &&
      Buffer.from(data.subarray(12, 16)).toString("latin1") === "IHDR"
    ) {
      const width = be32(data, 16);
      const better =
        best === undefined ? true : best.width >= pixels ? width >= pixels && width < best.width : width > best.width;
      if (better && width > 0) best = { width, data };
    }
    offset += length;
  }
  return best?.data;
}

// ---------------------------------------------------------------- dock

/** The Mac's Dock pins at most this many apps here. */
export const MAX_PINNED = 24;
export const MAX_RECENT = 8;
/** A helper (Linux, Windows) lists installed apps, not a few pins. */
export const MAX_LISTED = 64;
/** A normalised 64 px icon above this is dropped rather than sent. */
export const MAX_ICON_BYTES = 32 * 1024;
/** The largest icon file taken from a helper before resizing. */
export const MAX_SOURCE_ICON_BYTES = 192 * 1024;
export const MAX_NAME_CHARS = 80;
/** How long a read Dock is reused. */
export const DOCK_CACHE_FOR_MS = 5000;

/** crates/wonderd/src/computer_apps.rs DockApp */
export interface DockApp {
  readonly id: string;
  readonly name: string;
  readonly running: boolean;
  readonly icon: Uint8Array | undefined;
}

/**
 * crates/wonderd/src/computer_apps.rs Dock: what the phone's "Windows & apps" menu shows, the
 * host's pinned apps, then the apps in use. `Dock::default()` is `{ available: false, [], [] }`.
 */
export interface Dock {
  readonly available: boolean;
  readonly pinned: ReadonlyArray<DockApp>;
  readonly recent: ReadonlyArray<DockApp>;
}

export const NO_DOCK: Dock = { available: false, pinned: [], recent: [] };

/** crates/wonderd/src/computer_apps.rs Dock::find */
export function findDockApp(dock: Dock, id: string): DockApp | undefined {
  return [...dock.pinned, ...dock.recent].find((app) => app.id === id);
}

/**
 * crates/wonderd/src/computer_apps.rs Dock::to_json: the `GET /api/v1/computer/dock` answer.
 * `iconURL` is present only when the host has an icon to serve at that route.
 */
export function dockJson(dock: Dock): { readonly [key: string]: Serde.Writable } {
  const app = (entry: DockApp): Serde.Writable => ({
    id: entry.id,
    name: entry.name,
    running: entry.running,
    ...(entry.icon === undefined ? {} : { iconURL: `/api/v1/computer/apps/icon?id=${entry.id}` }),
  });
  return { available: dock.available, pinned: dock.pinned.map(app), recent: dock.recent.map(app) };
}

/** `char::is_control`: the Unicode `Cc` characters. */
const control = /[\u0000-\u001f\u007f-\u009f]/gu;

/** crates/wonderd/src/computer_apps.rs clean_name */
function cleanName(raw: string): string {
  return [...Protocol.rustTrim(raw.replace(control, ""))].slice(0, MAX_NAME_CHARS).join("");
}

/** crates/wonderd/src/computer_apps.rs normalize_icon: any PNG becomes the one icon size the phone expects, or nothing. */
export function normalizeIcon(png: Uint8Array): Uint8Array | undefined {
  if (png.length > MAX_SOURCE_ICON_BYTES || !Buffer.from(png.subarray(0, 8)).equals(PNG_SIGNATURE)) return undefined;
  const image = decodePng(png);
  if (image === undefined || image.width === 0 || image.height === 0 || image.width > 1024 || image.height > 1024) {
    return undefined;
  }
  const out = encodePng(resizeExact(image, ICON_PIXELS, ICON_PIXELS));
  return out.length <= MAX_ICON_BYTES ? out : undefined;
}

/**
 * crates/wonderd/src/computer_apps.rs assemble: the bounded dock from raw entries. IDs must be
 * launchable names, a pinned app is never also recent, duplicates keep their first place.
 */
export function assemble(available: boolean, pinned: ReadonlyArray<DockApp>, recent: ReadonlyArray<DockApp>): Dock {
  return assembleLimited(available, pinned, recent, MAX_PINNED);
}

/** crates/wonderd/src/computer_apps.rs assemble_limited */
function assembleLimited(
  available: boolean,
  pinned: ReadonlyArray<DockApp>,
  recent: ReadonlyArray<DockApp>,
  maxPinned: number,
): Dock {
  const seen = new Set<string>();
  const keep = (apps: ReadonlyArray<DockApp>, limit: number): Array<DockApp> => {
    const kept: DockApp[] = [];
    for (const app of apps) {
      const name = cleanName(app.name);
      if (kept.length >= limit || !validBundleId(app.id) || seen.has(app.id)) continue;
      seen.add(app.id);
      kept.push({
        id: app.id,
        name: name === "" ? app.id : name,
        running: app.running,
        icon: app.icon !== undefined && app.icon.length > MAX_ICON_BYTES ? undefined : app.icon,
      });
    }
    return kept;
  };
  return { available, pinned: keep(pinned, maxPinned), recent: keep(recent, MAX_RECENT) };
}

/** `base64::engine::general_purpose::STANDARD.decode`: padded, canonical, nothing else. */
function decodeBase64(text: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : undefined;
}

const member = (value: Value | undefined, key: string): Value | undefined =>
  value !== null &&
  value !== undefined &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !(value instanceof Serde.Float) &&
  Object.hasOwn(value, key)
    ? (value as { readonly [key: string]: Value })[key]
    : undefined;

/**
 * crates/wonderd/src/computer_apps.rs from_helper: the computer helper's `--dock` answer,
 * `{available, pinned:[…], recent:[…]}` with `{id, name, running, iconPNG?}` apps (base64 PNG).
 * Malformed answers are refused whole.
 */
export function fromHelper(value: Value): Dock | undefined {
  const list = (key: string): Array<DockApp> | undefined => {
    const entries = member(value, key);
    if (!Array.isArray(entries)) return undefined;
    const apps: DockApp[] = [];
    for (const entry of (entries as ReadonlyArray<Value>).slice(0, MAX_LISTED + 16)) {
      const iconText = member(entry, "iconPNG");
      let icon: Uint8Array | undefined;
      if (typeof iconText === "string" && iconText.length <= Math.trunc((MAX_SOURCE_ICON_BYTES * 4) / 3) + 8) {
        const png = decodeBase64(iconText);
        icon = png === undefined ? undefined : normalizeIcon(png);
      }
      const id = member(entry, "id");
      const name = member(entry, "name");
      const running = member(entry, "running");
      if (typeof id !== "string" || typeof name !== "string" || typeof running !== "boolean") return undefined;
      apps.push({ id, name, running, icon });
    }
    return apps;
  };
  const available = member(value, "available");
  if (typeof available !== "boolean") return undefined;
  const pinned = list("pinned");
  if (pinned === undefined) return undefined;
  const recent = list("recent");
  if (recent === undefined) return undefined;
  return assembleLimited(available, pinned, recent, MAX_LISTED);
}

/** crates/wonderd/src/computer_apps.rs DockTile: one Dock tile from `com.apple.dock`. */
export interface DockTile {
  readonly id: string;
  readonly label: string | undefined;
  readonly path: string | undefined;
}

/** crates/wonderd/src/computer_apps.rs plist_array: the content of the array under a top-level key, matching nested arrays. */
function plistArray(xml: string, key: string): string | undefined {
  const marker = `<key>${key}</key>`;
  const found = xml.indexOf(marker);
  if (found < 0) return undefined;
  const rest = trimStart(xml.slice(found + marker.length));
  if (rest.startsWith("<array/>")) return "";
  if (!rest.startsWith("<array>")) return undefined;
  const body = rest.slice("<array>".length);
  let depth = 1;
  let at = 0;
  for (;;) {
    const open = body.indexOf("<array>", at);
    const close = body.indexOf("</array>", at);
    if (close < 0) return undefined;
    if (open >= 0 && open < close) {
      depth += 1;
      at = open + "<array>".length;
    } else {
      depth -= 1;
      if (depth === 0) return body.slice(0, close);
      at = close + "</array>".length;
    }
  }
}

/** crates/wonderd/src/computer_apps.rs file_url_path */
export function fileUrlPath(url: string): string | undefined {
  if (!url.startsWith("file://")) return undefined;
  const raw = Buffer.from(url.slice("file://".length), "utf8");
  const bytes: number[] = [];
  for (let at = 0; at < raw.length; ) {
    if (raw[at] === 0x25 && at + 3 <= raw.length) {
      const hex = raw.subarray(at + 1, at + 3).toString("latin1");
      // `u8::from_str_radix(hex, 16)`: an optional sign, then hex digits.
      if (!/^\+?[0-9a-fA-F]+$/.test(hex)) return undefined;
      bytes.push(Number.parseInt(hex, 16));
      at += 3;
    } else {
      bytes.push(raw[at]!);
      at += 1;
    }
  }
  let decoded: string;
  try {
    decoded = utf8.decode(Uint8Array.from(bytes));
  } catch {
    return undefined;
  }
  decoded = decoded.replace(/\/+$/, "");
  return decoded.startsWith("/") && !decoded.includes("/../") ? decoded : undefined;
}

/**
 * crates/wonderd/src/computer_apps.rs dock_tiles: the apps in one Dock section
 * (`persistent-apps` or `recent-apps`). Spacers and folder or web tiles carry no bundle
 * identifier and are skipped.
 */
export function dockTiles(xml: string, section: string): Array<DockTile> {
  const array = plistArray(xml, section);
  if (array === undefined) return [];
  const key = "<key>bundle-identifier</key>";
  const starts: number[] = [];
  for (let at = array.indexOf(key); at >= 0; at = array.indexOf(key, at + key.length)) starts.push(at);
  const tiles: DockTile[] = [];
  starts.forEach((start, index) => {
    const chunk = array.slice(start, starts[index + 1] ?? array.length);
    const id = plistString(chunk, "bundle-identifier");
    if (id === undefined || !validBundleId(id)) return;
    const url = plistString(chunk, "_CFURLString");
    tiles.push({ id, label: plistString(chunk, "file-label"), path: url === undefined ? undefined : fileUrlPath(url) });
  });
  return tiles;
}

/** crates/wonderd/src/computer_apps.rs dock_shows_recents: `show-recents` defaults to on. */
export function dockShowsRecents(xml: string): boolean {
  const marker = "<key>show-recents</key>";
  const at = xml.indexOf(marker);
  return at < 0 || !trimStart(xml.slice(at + marker.length)).startsWith("<false/>");
}

/** crates/wonderd/src/computer_apps.rs RunningApp: a running foreground app from `lsappinfo list`. */
export interface RunningApp {
  readonly id: string;
  readonly name: string;
  readonly path: string | undefined;
}

/** crates/wonderd/src/computer_apps.rs parse_lsappinfo: foreground apps in `lsappinfo list` order (oldest launch first). */
export function parseLsappinfo(text: string): Array<RunningApp> {
  const quoted = (line: string, prefix: string): string | undefined => {
    if (!line.startsWith(prefix)) return undefined;
    const rest = line.slice(prefix.length);
    if (!rest.startsWith('"')) return undefined;
    const end = rest.indexOf('"', 1);
    return end < 0 ? undefined : rest.slice(1, end);
  };
  const apps: RunningApp[] = [];
  let current: { name: string; id: string | undefined; path: string | undefined; foreground: boolean } | undefined;
  const flush = (): void => {
    if (current !== undefined && current.id !== undefined && current.foreground && validBundleId(current.id)) {
      apps.push({ id: current.id, name: current.name, path: current.path });
    }
    current = undefined;
  };
  // `str::lines`: split on `\n`, a trailing `\r` dropped, no last empty line.
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const trimmed = Protocol.rustTrim(line);
    const indented = new RegExp(`^${WHITE_SPACE}`, "u").test(line);
    if (!indented || trimmed.includes(" ASN:")) {
      const at = trimmed.indexOf('"');
      const name = at >= 0 && trimmed.includes(" ASN:") ? quoted(trimmed.slice(at), "") : undefined;
      if (name !== undefined) {
        flush();
        current = { name, id: undefined, path: undefined, foreground: false };
        continue;
      }
    }
    if (current !== undefined) {
      const id = quoted(trimmed, "bundleID=");
      const path = id === undefined ? quoted(trimmed, "bundle path=") : undefined;
      if (id !== undefined) current.id = id;
      else if (path !== undefined) current.path = path;
      else if (trimmed.includes(' type="Foreground"') || trimmed.startsWith('type="Foreground"')) {
        current.foreground = true;
      }
    }
  }
  flush();
  return apps;
}

/** A program's standard output when it succeeded (`Command::output`, stdin and stderr null). */
function output(program: string, args: ReadonlyArray<string>): Effect.Effect<string | undefined> {
  return Effect.callback<string | undefined>((resume) => {
    NodeChildProcess.execFile(
      program,
      [...args],
      { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error !== null) return resume(Effect.undefined);
        try {
          resume(Effect.succeed(utf8.decode(stdout)));
        } catch {
          resume(Effect.undefined);
        }
      },
    ).stdin?.end();
  });
}

/**
 * crates/wonderd/src/computer_apps.rs read_mac_dock: pinned apps from `com.apple.dock`; the
 * Dock's other running apps, then its recents, as `recent`.
 */
export function readMacDock(env: Readonly<Record<string, string | undefined>>): Effect.Effect<Dock> {
  return Effect.gen(function* () {
    const xml = yield* output("/usr/bin/defaults", ["export", "com.apple.dock", "-"]);
    if (xml === undefined) return NO_DOCK;
    const listed = yield* output("/usr/bin/lsappinfo", ["list"]);
    const running = listed === undefined ? [] : parseLsappinfo(listed);
    let installed: Array<InstalledApp> | undefined;
    const tilesToApps = (tiles: ReadonlyArray<DockTile>): Array<DockApp> =>
      tiles.map((tile) => {
        const live = running.find((app) => app.id === tile.id);
        // Scan the Applications folders once, and only if a tile lacks a path.
        const path =
          tile.path ??
          live?.path ??
          (installed ??= scan(defaultRoots(env))).find((app) => app.id === tile.id)?.path;
        return {
          id: tile.id,
          name: tile.label ?? live?.name ?? tile.id,
          running: live !== undefined,
          icon: path === undefined ? undefined : iconPng(path),
        };
      });
    const pinned = tilesToApps(dockTiles(xml, "persistent-apps"));
    const recent: DockApp[] = running.toReversed().map((app) => ({
      id: app.id,
      name: app.name,
      running: true,
      icon: app.path === undefined ? undefined : iconPng(app.path),
    }));
    if (dockShowsRecents(xml)) recent.push(...tilesToApps(dockTiles(xml, "recent-apps")));
    return assemble(true, pinned, recent);
  });
}

/** How long `helper --dock` may take, and how much of its answer is read. */
const HELPER_DOCK_DEADLINE_MS = 10_000;
const HELPER_DOCK_MAX_BYTES = 4 * 1024 * 1024;

/** crates/wonderd/src/computer_apps.rs helper_dock: runs `helper --dock` (one JSON line) with a deadline and a size cap. */
export function helperDock(helper: string | undefined): Effect.Effect<Dock | undefined> {
  if (helper === undefined) return Effect.undefined;
  return Effect.gen(function* () {
    const started = yield* Effect.sync(() => {
      try {
        return NodeChildProcess.spawn(helper, ["--dock"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      } catch {
        return undefined;
      }
    });
    if (started === undefined) return undefined;
    const child = started;
    const chunks: Buffer[] = [];
    let length = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      const room = HELPER_DOCK_MAX_BYTES - length;
      if (room <= 0) return;
      const taken = chunk.subarray(0, room);
      chunks.push(taken);
      length += taken.length;
    });
    child.stdout?.on("error", () => undefined);
    // Whether it ran (false when it could not be started), once its output is closed.
    const done = new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false));
      child.once("close", () => resolve(true));
    });
    const closed = Effect.promise(() => done);
    const inTime = yield* Effect.timeoutOption(closed, Duration.millis(HELPER_DOCK_DEADLINE_MS)).pipe(
      Effect.onInterrupt(() => Effect.sync(() => child.kill("SIGKILL"))),
    );
    let ran: boolean;
    if (Option.isSome(inTime)) {
      ran = inTime.value;
    } else {
      child.kill("SIGKILL");
      ran = yield* closed;
    }
    if (!ran) return undefined;
    const parsed = Serde.parseSlice(Buffer.concat(chunks, length));
    return parsed._tag === "Success" ? fromHelper(parsed.success) : undefined;
  });
}

/** Runs a launcher and says whether it succeeded (`Command::status`, every stream null). */
function succeeds(program: string, args: ReadonlyArray<string>): Effect.Effect<boolean> {
  return Effect.callback<boolean>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(program, [...args], { stdio: "ignore", windowsHide: true });
    } catch {
      return resume(Effect.succeed(false));
    }
    child.on("error", () => resume(Effect.succeed(false)));
    child.on("exit", (code) => resume(Effect.succeed(code === 0)));
  });
}

/** crates/wonderd/src/computer_apps.rs launch: opens an app on the Mac, in front, like the Dock. Only on a Mac. */
export function launch(platform: string, app: InstalledApp): Effect.Effect<boolean> {
  return platform === "macos" ? succeeds("/usr/bin/open", ["-b", app.id]) : Effect.succeed(false);
}

/** crates/wonderd/src/computer_apps.rs launch_dock_app: opens (or brings forward) a dock app by its dock ID. */
export function launchDockApp(platform: string, helper: string | undefined, id: string): Effect.Effect<boolean> {
  if (platform === "macos") return launch(platform, { id, name: "", path: "" });
  return helper === undefined ? Effect.succeed(false) : succeeds(helper, ["--launch-app", id]);
}
