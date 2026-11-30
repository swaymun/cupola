// @effect-diagnostics nodeBuiltinImport:off -- runs before any Effect runtime exists (main.ts).
/**
 * V8's code cache for a release's chunks, so a start does not compile 18 MB of JavaScript again.
 *
 * A release's server spends about a quarter of its start compiling its own chunks (PERF-HOST-MEM: a
 * CPU profile of the start). Node can keep the compiled code on disk (`module.enableCompileCache`)
 * and checks each entry against the file's content, so a stale entry is compiled again and never
 * run. The first start of a release in a data directory fills the cache; every later one reads it.
 *
 * Only a release does this (`__CUPOLA_PACKAGED__`): from source the files change under the tests and
 * every test has its own data directory. The cache is `<base-dir>/caches/cupola-compile-cache/<key>`,
 * beside T3's own caches, one folder per release and Node version; the folders of other releases are
 * removed at start, so an update does not leave its predecessor's 11 MB behind. Any failure here
 * (a read-only disk) only means the start compiles as before.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

declare const __CUPOLA_PACKAGED__: boolean | undefined;

export const COMPILE_CACHE_FOLDER = NodePath.join("caches", "cupola-compile-cache");

/** The folder name for the release whose chunks are in `libDir`, run by this Node. */
export function compileCacheKey(libDir: string, nodeVersion: string = process.version, arch: string = process.arch): string {
  return NodeCrypto.createHash("sha256").update(`${libDir}\0${nodeVersion}\0${arch}`).digest("hex").slice(0, 16);
}

/**
 * Makes `<baseDir>/caches/cupola-compile-cache/<key>` the only folder there and returns it, or
 * undefined when it cannot be made.
 */
export function prepareCompileCache(baseDir: string, key: string): string | undefined {
  const root = NodePath.join(baseDir, COMPILE_CACHE_FOLDER);
  const directory = NodePath.join(root, key);
  try {
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const other of NodeFS.readdirSync(root)) {
      if (other !== key) NodeFS.rmSync(NodePath.join(root, other), { recursive: true, force: true });
    }
    return directory;
  } catch {
    return undefined;
  }
}

/** Turns the cache on for a release; from source, and when the folder cannot be made, does nothing. */
export function enableServerCompileCache(baseDir: string, libDir: string = import.meta.dirname): string | undefined {
  if (typeof __CUPOLA_PACKAGED__ === "undefined" || !__CUPOLA_PACKAGED__) return undefined;
  const directory = prepareCompileCache(baseDir, compileCacheKey(libDir));
  if (directory === undefined) return undefined;
  try {
    return NodeModule.enableCompileCache(directory).directory;
  } catch {
    return undefined;
  }
}

/**
 * Writes what this start compiled. main.ts calls it the first time the host is quiet after a start
 * (idleMemory.ts `onFirstQuiet`), so a host that is later killed, not stopped, still starts from the
 * cache next time. Nothing happens when the cache is off. T3's server writes it too, when its own
 * startup ends (upstream apps/server/src/compileCache.ts); this one adds what was compiled after
 * that and does not depend on T3 keeping its own. False when it could not be written: the next
 * start compiles again.
 */
export function saveCompileCache(): boolean {
  try {
    NodeModule.flushCompileCache();
    return true;
  } catch {
    return false;
  }
}
