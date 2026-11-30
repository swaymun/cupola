/**
 * How a launcher starts Cupola's server process: the Node options and the environment that only
 * count at process start, so the entry (main.ts) cannot set them for itself. The supervisor
 * (cupola/cli/src/supervisor.ts `daemonCommand`) and the measuring tools (server/test/launched.ts) both
 * start the server with these, so what is measured is what runs. Nothing heavy is imported here: the CLI loads this file.
 *
 * Measured on the packaged host (PERF-HOST-MEM, Linux x64, 8 cores), idle a minute after a restart:
 * 338 MB started bare, 239 MB started with these, the same start time and request latency.
 */

/**
 * `--expose-gc` lets the server ask V8 for a collection, which it does only when it has been idle
 * (idleMemory.ts says why, and why not a smaller young generation). No code in a release calls
 * `gc` otherwise.
 */
export const SERVER_NODE_ARGS: ReadonlyArray<string> = ["--expose-gc"];

/**
 * glibc's allocator (Linux; anything else ignores these). By default it keeps one arena per thread
 * that ever allocated and raises its own threshold for returning freed memory to the system, so
 * what loading the server freed stays resident. Two arenas and the documented fixed threshold
 * (128 kB) return it.
 */
const GLIBC_MALLOC: Readonly<Record<string, string>> = {
  MALLOC_ARENA_MAX: "2",
  MALLOC_TRIM_THRESHOLD_: "131072",
};

/** Names the variables a launcher added for the server process alone, comma-separated. */
export const LAUNCH_ONLY = "CUPOLA_SERVER_LAUNCH_ONLY";

/**
 * What a launcher adds to the server's environment. A variable the owner already set is left alone
 * and stays in the environment of the server's children; one added here is named in `LAUNCH_ONLY`,
 * and main.ts removes it again (`dropLaunchOnlyEnvironment`).
 */
export function serverLaunchEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (platform !== "linux") return {};
  const added = Object.entries(GLIBC_MALLOC).filter(([name]) => env[name] === undefined);
  if (added.length === 0) return {};
  return { ...Object.fromEntries(added), [LAUNCH_ONLY]: added.map(([name]) => name).join(",") };
}

/**
 * Removes what `serverLaunchEnvironment` added, once this process has started: the allocator read
 * its settings already, and the agents, terminals and tools the server starts must run with the
 * owner's environment, not the server's. Mutates and returns `env`.
 */
export function dropLaunchOnlyEnvironment(env: Record<string, string | undefined>): Record<string, string | undefined> {
  for (const name of (env[LAUNCH_ONLY] ?? "").split(",")) {
    if (Object.hasOwn(GLIBC_MALLOC, name)) delete env[name];
  }
  delete env[LAUNCH_ONLY];
  return env;
}
