/**
 * The Chrome Web Store upload: the built extension (dist/extension) zipped with the manifest's
 * `key` removed, because the Store refuses an upload whose manifest has one. Every other file is
 * copied byte for byte, and the manifest keeps every other field and value.
 *
 *   node build/store.ts      (clients/chrome/scripts/store-build.sh builds first, then runs this)
 *
 * The zip is deterministic (sorted names, fixed times, no extra attributes), like build.ts's.
 */
import { execFileSync } from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import { chromeDir } from "./paths.ts";

/** Where store-build.sh writes the upload: the repository's gitignored .local/release/chrome-store. */
export const storeReleaseDir = Path.resolve(chromeDir, "../../.local/release/chrome-store");

/** The one manifest field the Store refuses; everything else is uploaded unchanged. */
export const STORE_REFUSED_MANIFEST_FIELDS: ReadonlyArray<string> = ["key"];

export interface StorePackage {
  readonly zipPath: string;
  readonly version: string;
  readonly sha256: string;
  /** Every file in the zip, sorted. */
  readonly files: ReadonlyArray<string>;
}

/** The manifest as the Store gets it: the same text with only the refused fields' entries removed. */
export function storeManifest(text: string): string {
  const manifest = JSON.parse(text) as Record<string, unknown>;
  for (const field of STORE_REFUSED_MANIFEST_FIELDS) delete manifest[field];
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

const listFiles = (dir: string): Array<string> =>
  (FS.readdirSync(dir, { recursive: true }) as Array<string>)
    .filter((name) => FS.statSync(Path.join(dir, name)).isFile())
    .map((name) => name.split(Path.sep).join("/"))
    .sort();

/** Zips `sourceDir` (an unpacked build) for the Store into `outDir/cupola-<version>.zip`. */
export function packageForStore(sourceDir: string, outDir: string): StorePackage {
  const manifestText = FS.readFileSync(Path.join(sourceDir, "manifest.json"), "utf8");
  const { version } = JSON.parse(manifestText) as { version?: unknown };
  if (typeof version !== "string" || !/^\d+(\.\d+){0,3}$/.test(version)) {
    throw new Error(`manifest.json in ${sourceDir} has no valid version (${String(version)})`);
  }
  const staging = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-store-"));
  try {
    FS.cpSync(sourceDir, staging, { recursive: true });
    FS.writeFileSync(Path.join(staging, "manifest.json"), storeManifest(manifestText));
    const files = listFiles(staging);
    for (const name of files) FS.utimesSync(Path.join(staging, name), 1_700_000_000, 1_700_000_000);
    FS.mkdirSync(outDir, { recursive: true });
    const zipPath = Path.join(outDir, `cupola-${version}.zip`);
    FS.rmSync(zipPath, { force: true });
    execFileSync("zip", ["-X", "-q", zipPath, ...files], { cwd: staging });
    const sha256 = Crypto.createHash("sha256").update(FS.readFileSync(zipPath)).digest("hex");
    return { zipPath, version, sha256, files };
  } finally {
    FS.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * What is wrong with `zipPath` as the Store upload of `sourceDir`: an empty list when the zip holds
 * exactly the built files, every one byte-identical except manifest.json, whose only change is that
 * the refused fields are gone.
 */
export function storeZipProblems(zipPath: string, sourceDir: string): Array<string> {
  const problems: Array<string> = [];
  const unpacked = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-store-check-"));
  try {
    execFileSync("unzip", ["-q", zipPath, "-d", unpacked]);
    const inZip = listFiles(unpacked);
    const built = listFiles(sourceDir);
    for (const name of built.filter((file) => !inZip.includes(file))) problems.push(`missing from the zip: ${name}`);
    for (const name of inZip.filter((file) => !built.includes(file))) problems.push(`not in the build: ${name}`);
    for (const name of inZip.filter((file) => built.includes(file) && file !== "manifest.json")) {
      if (!FS.readFileSync(Path.join(unpacked, name)).equals(FS.readFileSync(Path.join(sourceDir, name)))) {
        problems.push(`differs from the build: ${name}`);
      }
    }
    const zipped = JSON.parse(FS.readFileSync(Path.join(unpacked, "manifest.json"), "utf8")) as Record<string, unknown>;
    const original = JSON.parse(FS.readFileSync(Path.join(sourceDir, "manifest.json"), "utf8")) as Record<string, unknown>;
    for (const field of STORE_REFUSED_MANIFEST_FIELDS) {
      if (field in zipped) problems.push(`manifest.json still has "${field}"`);
    }
    for (const field of STORE_REFUSED_MANIFEST_FIELDS) delete original[field];
    if (JSON.stringify(sortKeys(zipped)) !== JSON.stringify(sortKeys(original))) {
      problems.push("manifest.json differs from the build in more than the removed fields");
    }
    return problems;
  } finally {
    FS.rmSync(unpacked, { recursive: true, force: true });
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, sortKeys(entry)]),
  );
}
