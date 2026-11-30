/**
 * The third-party licence list the licenses page shows (Settings > About > View licenses), written at
 * build time as `third-party-licenses.json` beside the app page, in upstream's manifest format
 * (`@t3tools/shared/thirdPartyLicenses`, schema version 1).
 *
 * How the list is built: build.ts imports `build` from here instead of from Vite. This `build` adds
 * `licenseCollector()`'s Vite plugin to each shipped build (app page, worker, Cupola's own pages) and
 * rewrites the manifest after each one, so the last shipped build leaves the complete list. When a build writes its files, the plugin takes every
 * module that put code in a chunk (`renderedLength > 0`) and every emitted asset, finds the package
 * the file belongs to (the nearest `package.json` above it with a name and a version) and records it.
 * Workspace packages (upstream's own `@t3tools/*` and Cupola's `@cupola/*`) are not third-party: T3
 * Code is the first entry, with this directory's LICENSE; Cupola is ours. Each package gives its
 * name, version, the `license` field of its package.json, the text of its LICENSE / LICENCE /
 * COPYING / NOTICE files when it ships any, and its repository address when that is a web address.
 *
 * What it cannot see: code a package copied into itself from another package (a bundled dependency
 * inside a package's own dist) is credited to the package that shipped it; a package that ships no
 * licence file has only its `license` field (its entry says so); fonts, images or wasm that reach the
 * build some other way than an import (none today) would be missed;. Nothing is fetched: everything comes from the installed packages.
 */
import * as FS from "node:fs";
import * as Path from "node:path";
import { build as viteBuild, type InlineConfig, type Plugin } from "vite";

import type { ThirdPartyLicenseEntry, ThirdPartyLicenseManifest } from "@t3tools/shared/thirdPartyLicenses";

import { outDir, t3Dir } from "./paths.ts";

export const LICENSE_MANIFEST = "third-party-licenses.json";

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown|mit|bsd|apache|apache2|apache-2\.0))?$/i;
const WORKSPACE_SCOPES = ["@t3tools/", "@cupola/"];

interface PackageInfo {
  readonly dir: string;
  readonly name: string;
  readonly version: string;
}

/** The package a file belongs to: the nearest package.json above it with a name and a version. */
function packageOf(file: string, cache: Map<string, PackageInfo | null>): PackageInfo | null {
  let dir = Path.dirname(file);
  const visited: Array<string> = [];
  let found: PackageInfo | null = null;
  while (true) {
    const known = cache.get(dir);
    if (known !== undefined) {
      found = known;
      break;
    }
    visited.push(dir);
    const manifest = Path.join(dir, "package.json");
    if (FS.existsSync(manifest)) {
      try {
        const json = JSON.parse(FS.readFileSync(manifest, "utf8")) as { name?: unknown; version?: unknown };
        if (typeof json.name === "string" && typeof json.version === "string") {
          found = { dir, name: json.name, version: json.version };
          break;
        }
      } catch {
        // A package.json that is not JSON: keep walking up.
      }
    }
    const parent = Path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const each of visited) cache.set(each, found);
  return found;
}

/** A module id or asset path as a file on disk, or null for virtual modules. */
function fileOf(id: string): string | null {
  const clean = id.replace(/^\0/, "").replace(/[?#].*$/, "");
  return Path.isAbsolute(clean) && FS.existsSync(clean) ? clean : null;
}

export interface LicenseCollector {
  readonly plugin: () => Plugin;
  /** Every third-party package the builds so far shipped code or assets from, by directory. */
  readonly packages: () => ReadonlyArray<PackageInfo>;
}

export function licenseCollector(): LicenseCollector {
  const cache = new Map<string, PackageInfo | null>();
  const found = new Map<string, PackageInfo>();
  const record = (id: string) => {
    const file = fileOf(id);
    if (file === null) return;
    const info = packageOf(file, cache);
    if (info === null || !file.includes(`${Path.sep}node_modules${Path.sep}`)) return;
    if (WORKSPACE_SCOPES.some((scope) => info.name.startsWith(scope))) return;
    found.set(info.dir, info);
  };
  return {
    plugin: () => ({
      name: "cupola:third-party-licenses",
      apply: "build",
      generateBundle(_options, bundle) {
        for (const output of Object.values(bundle)) {
          if (output.type === "chunk") {
            for (const [id, module] of Object.entries(output.modules)) {
              if (module.renderedLength > 0) record(id);
            }
          } else {
            for (const name of output.originalFileNames ?? []) record(name);
          }
        }
      },
    }),
    packages: () => [...found.values()],
  };
}

function licenseOf(json: Record<string, unknown>): string {
  const field = json.license ?? json.licenses;
  if (typeof field === "string") return field;
  const types = (Array.isArray(field) ? field : [field])
    .map((each) => (typeof each === "object" && each !== null ? (each as { type?: unknown }).type : undefined))
    .filter((type): type is string => typeof type === "string");
  return types.length > 0 ? types.join(" OR ") : "Unknown";
}

/** `git+https://github.com/a/b.git`, `github:a/b` or `a/b` as `https://github.com/a/b`; else null. */
function sourceUrlOf(json: Record<string, unknown>): string | null {
  const repository = json.repository;
  const raw: unknown =
    typeof repository === "string"
      ? repository
      : typeof repository === "object" && repository !== null
        ? (repository as { url?: unknown }).url
        : undefined;
  if (typeof raw !== "string") return null;
  let url = raw.trim();
  if (/^(github:)?[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url.replace(/^github:/, "")}`;
  url = url.replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/\.git$/, "");
  url = url.replace(/^ssh:\/\/git@github\.com\//, "https://github.com/").replace(/^git@github\.com:/, "https://github.com/");
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString().replace(/\/$/, "") : null;
  } catch {
    return null;
  }
}

function noticeOf(dir: string, license: string): string {
  const files = FS.readdirSync(dir)
    .filter((name) => LICENSE_FILE.test(name) && FS.statSync(Path.join(dir, name)).isFile())
    .sort();
  const texts = files.map((name) => FS.readFileSync(Path.join(dir, name), "utf8").trim()).filter((text) => text !== "");
  return texts.length > 0
    ? texts.join("\n\n")
    : `Licensed under ${license}. The installed package ships no licence file.`;
}

/**
 * The manifest: T3 Code first (this extension's pages are its web app), then each package by name
 * and version. `upstream.license` is clients/t3/upstream/LICENSE; its tag and repository are
 * the ones UPSTREAM.md records.
 */
export function licenseManifest(
  packages: ReadonlyArray<PackageInfo>,
  upstream: { readonly license: string; readonly version: string; readonly sourceUrl: string },
): ThirdPartyLicenseManifest {
  const entries = new Map<string, ThirdPartyLicenseEntry>();
  for (const info of packages) {
    const json = JSON.parse(FS.readFileSync(Path.join(info.dir, "package.json"), "utf8")) as Record<string, unknown>;
    const license = licenseOf(json);
    const key = `${info.name}@${info.version}`;
    // The same package version installed twice (another peer set) is one entry.
    if (entries.has(key)) continue;
    entries.set(key, {
      bundles: ["web"],
      kind: "package",
      license,
      name: info.name,
      noticeText: noticeOf(info.dir, license),
      sourceUrl: sourceUrlOf(json),
      version: info.version,
    });
  }
  const sorted = [...entries.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || (a.version ?? "").localeCompare(b.version ?? ""),
  );
  return {
    schemaVersion: 1,
    entries: [
      {
        bundles: ["web"],
        kind: "custom",
        license: "MIT",
        name: "T3 Code",
        noticeText: upstream.license.trim(),
        sourceUrl: upstream.sourceUrl,
        version: upstream.version,
      },
      ...sorted,
    ],
  };
}

const shipped = licenseCollector();

/**
 * Vite's `build`, recording the packages each shipped build used and writing the licenses page's
 * list (OpenSourceLicenses.tsx loads it beside the app page).
 */
export async function build(config: InlineConfig): Promise<void> {
  await viteBuild({ ...config, plugins: [...(config.plugins ?? []), shipped.plugin()] });
  const upstream = JSON.parse(FS.readFileSync(Path.join(t3Dir, "upstream.json"), "utf8")) as {
    readonly tag: string;
    readonly repository: string;
  };
  const manifest = licenseManifest(shipped.packages(), {
    license: FS.readFileSync(Path.join(t3Dir, "upstream/LICENSE"), "utf8"),
    // clients/t3/upstream.json: the tag and repository the import came from (scripts/t3-pull writes it).
    version: upstream.tag.replace(/^v/, ""),
    sourceUrl: upstream.repository,
  });
  FS.writeFileSync(Path.join(outDir, LICENSE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`${LICENSE_MANIFEST}: ${manifest.entries.length} entries (T3 Code and ${manifest.entries.length - 1} packages)`);
}
