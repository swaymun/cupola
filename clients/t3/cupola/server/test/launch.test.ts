// @effect-diagnostics nodeBuiltinImport:off -- a throwaway data directory.
// @effect-diagnostics globalTimers:off -- the guard around one wait for the real idle check.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { COMPILE_CACHE_FOLDER, compileCacheKey, enableServerCompileCache, prepareCompileCache } from "../src/compileCache.ts";
import {
  afterTrim,
  initialTrimState,
  MIN_GAP_MS,
  MIN_GROWTH_BYTES,
  nextTrim,
  QUIET_CHECKS_FIRST,
  QUIET_CHECKS_LATER,
  startIdleMemoryTrim,
  type TrimState,
} from "../src/idleMemory.ts";
import { dropLaunchOnlyEnvironment, LAUNCH_ONLY, SERVER_NODE_ARGS, serverLaunchEnvironment } from "../src/launch.ts";

describe("the server's launch environment", () => {
  it("adds the allocator settings on Linux and names them as the launcher's", () => {
    const added = serverLaunchEnvironment({ PATH: "/usr/bin" }, "linux");
    expect(added).toEqual({
      MALLOC_ARENA_MAX: "2",
      MALLOC_TRIM_THRESHOLD_: "131072",
      [LAUNCH_ONLY]: "MALLOC_ARENA_MAX,MALLOC_TRIM_THRESHOLD_",
    });
    expect(serverLaunchEnvironment({ PATH: "/usr/bin" }, "darwin")).toEqual({});
    expect(serverLaunchEnvironment({ PATH: "/usr/bin" }, "win32")).toEqual({});
  });

  it("leaves a setting the owner made alone, and for the server's children too", () => {
    const owner = { PATH: "/usr/bin", MALLOC_ARENA_MAX: "8" };
    const added = serverLaunchEnvironment(owner, "linux");
    expect(added).toEqual({ MALLOC_TRIM_THRESHOLD_: "131072", [LAUNCH_ONLY]: "MALLOC_TRIM_THRESHOLD_" });
    // What the server's children inherit: the owner's value, not the launcher's.
    expect(dropLaunchOnlyEnvironment({ ...owner, ...added })).toEqual(owner);
    const both = { MALLOC_ARENA_MAX: "8", MALLOC_TRIM_THRESHOLD_: "1" };
    expect(serverLaunchEnvironment(both, "linux")).toEqual({});
    expect(dropLaunchOnlyEnvironment({ ...both })).toEqual(both);
  });

  it("removes only what a launcher can add, whatever the list names", () => {
    const env = { PATH: "/usr/bin", HOME: "/home/someone", MALLOC_ARENA_MAX: "2", [LAUNCH_ONLY]: "PATH,HOME,MALLOC_ARENA_MAX,," };
    expect(dropLaunchOnlyEnvironment(env)).toEqual({ PATH: "/usr/bin", HOME: "/home/someone" });
  });
});

describe("a release's compiled-code cache folder", () => {
  it("is one folder per release and Node, and the only one kept in its place", () => {
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-compile-cache-"));
    try {
      const root = NodePath.join(base, COMPILE_CACHE_FOLDER);
      const before = compileCacheKey("/opt/cupola/versions/1.0.0/lib", "v26.12.1", "x64");
      const after = compileCacheKey("/opt/cupola/versions/1.0.1/lib", "v26.12.1", "x64");
      expect(before).toMatch(/^[0-9a-f]{16}$/);
      expect(after).not.toBe(before);
      expect(compileCacheKey("/opt/cupola/versions/1.0.0/lib", "v26.13.0", "x64")).not.toBe(before);
      expect(compileCacheKey("/opt/cupola/versions/1.0.0/lib", "v26.12.1", "arm64")).not.toBe(before);

      const first = prepareCompileCache(base, before)!;
      expect(first).toBe(NodePath.join(root, before));
      NodeFS.writeFileSync(NodePath.join(first, "entry.cache"), "compiled");
      // T3's own caches beside it are not ours to remove.
      NodeFS.mkdirSync(NodePath.join(base, "caches", "native-app-icons"), { recursive: true });
      // The same release again keeps what it compiled; the next release removes its predecessor's.
      expect(prepareCompileCache(base, before)).toBe(first);
      expect(NodeFS.readdirSync(first)).toEqual(["entry.cache"]);
      expect(prepareCompileCache(base, after)).toBe(NodePath.join(root, after));
      expect(NodeFS.readdirSync(root)).toEqual([after]);
      expect(NodeFS.readdirSync(NodePath.join(base, "caches")).toSorted()).toEqual(["cupola-compile-cache", "native-app-icons"]);
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });

  it("is off from source and when the folder cannot be made", () => {
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-compile-cache-"));
    try {
      // From source (this test): no cache, and nothing is written.
      expect(enableServerCompileCache(base)).toBeUndefined();
      expect(NodeFS.readdirSync(base)).toEqual([]);
      // A file where the folder should be: the start goes on without a cache.
      NodeFS.writeFileSync(NodePath.join(base, "caches"), "");
      expect(prepareCompileCache(base, "0123456789abcdef")).toBeUndefined();
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("giving memory back while the host idles", () => {
  const MB = 1024 * 1024;
  /** Runs `checks` checks with the same load and heap, a second apart, and says at which one it collected. */
  const run = (state: TrimState, checks: number, utilization: number, heapBytes: number, from: number) => {
    let current = state;
    for (let check = 1; check <= checks; check += 1) {
      const next = nextTrim(current, { utilization, heapBytes, now: from + check * 1000 });
      if (next.trim) return { at: check, state: next.state };
      current = next.state;
    }
    return { at: undefined, state: current };
  };

  it("collects once the main thread has been quiet after a start, and not while it works", () => {
    // Busy (the start's tail, a request): never, however large the heap.
    expect(run(initialTrimState, 30, 0.6, 300 * MB, 0).at).toBeUndefined();
    // Quiet: at the second quiet check.
    expect(run(initialTrimState, 30, 0.01, 180 * MB, 0).at).toBe(QUIET_CHECKS_FIRST);
    // One busy check starts the count again.
    const interrupted = nextTrim(nextTrim(initialTrimState, { utilization: 0.01, heapBytes: 180 * MB, now: 1000 }).state, { utilization: 0.5, heapBytes: 180 * MB, now: 2000 });
    expect(interrupted).toEqual({ trim: false, state: { ...initialTrimState, quietChecks: 0 } });
  });

  it("collects again only after the heap grew, the host rested and a longer quiet", () => {
    const trimmed = afterTrim(run(initialTrimState, 5, 0.01, 180 * MB, 0).state, 110 * MB, 2000);
    expect(trimmed).toEqual({ quietChecks: 0, trims: 1, heapAfterLastTrim: 110 * MB, lastTrimAt: 2000 });
    // An idle host whose heap did not grow is never paused again.
    expect(run(trimmed, 600, 0, 110 * MB + MIN_GROWTH_BYTES - 1, 2000).at).toBeUndefined();
    // Grown, but the last collection was under a minute ago: not at the tenth quiet check, at the minute.
    const soon = run(trimmed, 600, 0, 110 * MB + MIN_GROWTH_BYTES, 2000);
    expect(soon.at).toBe(MIN_GAP_MS / 1000);
    // Grown and rested: at the tenth quiet check, not the second.
    expect(run(trimmed, 600, 0, 200 * MB, 2000 + MIN_GAP_MS).at).toBe(QUIET_CHECKS_LATER);
    // Work in bursts with short gaps (a turn streaming) does not reach ten quiet checks.
    let state = trimmed;
    for (let second = 1; second <= 300; second += 1) {
      const next = nextTrim(state, { utilization: second % 5 === 0 ? 0.4 : 0.02, heapBytes: 200 * MB, now: 2000 + MIN_GAP_MS + second * 1000 });
      expect(next.trim).toBe(false);
      state = next.state;
    }
  });

  it("needs the collector the launcher asks Node for, and does nothing without it", () => {
    expect(SERVER_NODE_ARGS).toContain("--expose-gc");
    // No collector (a server started without the launch settings): no timer, and stopping is harmless.
    const stop = startIdleMemoryTrim(undefined);
    stop();
    // With one: started and stopped without a collection in between (the first check is a second away).
    let collections = 0;
    startIdleMemoryTrim(async () => void (collections += 1))();
    expect(collections).toBe(0);
  });

  it("runs what the entry gave it at the first quiet moment, before that moment's collection", async () => {
    // main.ts starts this before the server is loaded and gives it the save of a release's compiled code.
    // Real checks on this thread, which only waits here: quiet, so the second check is the moment.
    const order: Array<string> = [];
    const warnings: Array<string> = [];
    const onWarning = (warning: Error) => warnings.push(warning.message);
    process.on("warning", onWarning);
    let stop = () => {};
    try {
      await new Promise<void>((resolve, reject) => {
        const guard = setTimeout(() => reject(new Error("the test's thread was not found quiet in 30000 ms")), 30_000);
        stop = startIdleMemoryTrim(
          async () => {
            order.push("collection");
            clearTimeout(guard);
            resolve();
          },
          () => {
            order.push("first quiet");
            // What it runs is housekeeping: a failure there is said and stops neither the collection nor the host.
            throw new Error("could not save");
          },
        );
      });
      // Warnings are delivered on the next tick.
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      stop();
      process.off("warning", onWarning);
    }
    expect(order).toEqual(["first quiet", "collection"]);
    expect(warnings).toEqual(["the step at the host's first quiet moment failed: Error: could not save"]);
  }, 40_000);
});
