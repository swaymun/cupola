// @effect-diagnostics nodeBuiltinImport:off -- reads ELF headers with readelf.
/**
 * The Linux release's native-code gate (scripts/package-cli-release.py `validate_linux_glibc`, the Rust
 * release's): every ELF file is for this architecture and needs no glibc newer than the baseline.
 * Reading ELF metadata never runs the file. Symbol definitions and stray GLIBC strings are not needs.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Ubuntu 22.04 (2.35) and Debian 12 (2.36): the baseline the Rust host's releases used. */
export const MINIMUM_GLIBC = "2.35";

/**
 * Libraries every glibc Linux has, minimal container images included: glibc's own and the GCC runtime
 * that apt itself needs. Anything else an ELF file needs must ship in the release (by file name) or be
 * listed in OPTIONAL_LIBRARIES.
 */
export const SYSTEM_LIBRARIES: ReadonlySet<string> = new Set([
  "libc.so.6", "libm.so.6", "libdl.so.2", "libpthread.so.0", "librt.so.1", "libutil.so.1", "libresolv.so.2",
  "ld-linux-x86-64.so.2", "ld-linux-aarch64.so.1", "libstdc++.so.6", "libgcc_s.so.1",
]);

/** Needed by a file that is only loaded when the library is there, or never on glibc. */
export const OPTIONAL_LIBRARIES: Readonly<Record<string, string>> = {
  "libvulkan.so.1": "T3's speech engine (transcribe-cpp) loads its Vulkan backend only when the system has Vulkan; otherwise it uses the CPU backends",
  "libc.musl-x86_64.so.1": "koffi's musl build; glibc systems load its glibc build",
  "libc.musl-aarch64.so.1": "koffi's musl build; glibc systems load its glibc build",
};

export interface ElfReport {
  readonly minimumGlibc: string;
  /** The newest glibc any shipped file needs. */
  readonly requiredGlibc: string;
  readonly elfFiles: ReadonlyArray<{
    readonly path: string;
    readonly machine: string;
    readonly requiredVersions: ReadonlyArray<string>;
    readonly needed: ReadonlyArray<string>;
  }>;
  /** Needed libraries neither in SYSTEM_LIBRARIES nor shipped, each with why that is fine. */
  readonly optionalLibraries: Readonly<Record<string, string>>;
}

const parts = (version: string): Array<number> => version.split(".").map(Number);

/** Compares dotted versions numerically. */
export function compareVersions(left: string, right: string): number {
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The `GLIBC_x.y` names in readelf's "Version needs section" (only needs, not definitions). */
export function glibcNeeds(readelfVersionInfo: string): Array<string> {
  const needs = readelfVersionInfo.split("Version needs section")[1] ?? "";
  return [...new Set([...needs.matchAll(/\bName: GLIBC_([0-9]+(?:\.[0-9]+)+)\b/g)].map((match) => match[1]!))].toSorted(compareVersions);
}

function isElf(path: string): boolean {
  const file = NodeFS.openSync(path, "r");
  try {
    const magic = Buffer.alloc(4);
    return NodeFS.readSync(file, magic, 0, 4, 0) === 4 && magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  } finally {
    NodeFS.closeSync(file);
  }
}

function walk(root: string): Array<string> {
  const out: Array<string> = [];
  for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
    const path = NodePath.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.isFile()) out.push(path);
  }
  return out.toSorted();
}

function readelf(args: ReadonlyArray<string>): string {
  const result = NodeChild.spawnSync("readelf", [...args], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 64 * 1024 * 1024 });
  if (result.error !== undefined) throw new Error("The Linux release needs readelf (binutils) to check every shipped ELF file.");
  if (result.status !== 0) throw new Error(`readelf ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout;
}

/**
 * Checks every ELF file under `root`: built for `machine` (readelf's `Machine:` text), needing glibc
 * `MINIMUM_GLIBC` or older, and needing only libraries a minimal system has, the release ships or
 * OPTIONAL_LIBRARIES names. Fails closed: no ELF at all, an unreadable one, or one that fails a check.
 */
export function checkElfFiles(root: string, machine: string): ElfReport {
  const elfFiles: Array<{ path: string; machine: string; requiredVersions: Array<string>; needed: Array<string> }> = [];
  const problems: Array<string> = [];
  const optional: Record<string, string> = {};
  let required = "0";
  const all = walk(root);
  const shipped = new Set(all.map((path) => NodePath.basename(path)));
  for (const path of all) {
    if (!isElf(path)) continue;
    const relative = NodePath.relative(root, path);
    const found = /Machine:\s+(.+)/.exec(readelf(["--file-header", "--wide", path]))?.[1]?.trim() ?? "unknown";
    const needs = glibcNeeds(readelf(["--version-info", "--wide", path]));
    const needed = [...readelf(["--dynamic", "--wide", path]).matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)].map((match) => match[1]!);
    for (const library of needed) {
      if (SYSTEM_LIBRARIES.has(library) || shipped.has(library)) continue;
      const why = OPTIONAL_LIBRARIES[library];
      if (why === undefined) problems.push(`${relative} needs ${library}, which a minimal system lacks and the release does not ship`);
      else optional[library] = why;
    }
    if (found !== machine) problems.push(`${relative} is for ${found}, not ${machine}`);
    for (const need of needs) {
      if (compareVersions(need, MINIMUM_GLIBC) > 0) problems.push(`${relative} needs GLIBC_${need}; the baseline is ${MINIMUM_GLIBC}`);
      if (compareVersions(need, required) > 0) required = need;
    }
    elfFiles.push({ path: relative, machine: found, requiredVersions: needs, needed });
  }
  if (elfFiles.length === 0) problems.push("no ELF files; refusing an unchecked release");
  if (problems.length > 0) throw new Error(`native-code gate failed:\n  ${problems.join("\n  ")}`);
  return { minimumGlibc: MINIMUM_GLIBC, requiredGlibc: required, elfFiles, optionalLibraries: optional };
}
