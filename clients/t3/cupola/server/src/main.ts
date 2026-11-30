#!/usr/bin/env node
/**
 * Cupola's entry point for T3 Code's server. See options.ts (USAGE) and server.ts.
 *
 * Order matters: the environment is cleaned first, and only then is any upstream module loaded.
 * A release's compiled-code cache (compileCache.ts) is turned on before them too, so it covers them.
 */
import { enableServerCompileCache, saveCompileCache } from "./compileCache.ts";
import { applyCupolaEnvironment } from "./environment.ts";
import { startIdleMemoryTrim } from "./idleMemory.ts";
import { dropLaunchOnlyEnvironment } from "./launch.ts";
import { parseOptions, USAGE } from "./options.ts";

/**
 * The commands T3's server runs this entry with instead of starting (upstream apps/server/src/binMain.ts
 * `runCliCommand`): an ACP agent's MCP bridge per session and tool call per call, document text,
 * the speech worker, and managed Codex's token. T3 spawns them as `<node> <this entry> <command> …`
 * (`resolveSelfInvocation` takes the entry from `process.argv[1]`), so they go to upstream's own
 * dispatch, after the environment is cleaned.
 */
const UPSTREAM_FAST_PATHS: ReadonlySet<string> = new Set([
  "acp-mcp-bridge",
  "acp-mcp-call",
  "__document-text",
  "__speech-worker",
  "__managed-chatgpt-token",
]);

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] !== undefined && UPSTREAM_FAST_PATHS.has(argv[0])) {
    applyCupolaEnvironment(process.env);
    dropLaunchOnlyEnvironment(process.env);
    const { runCliCommand } = await import("t3/src/binMain.ts");
    await runCliCommand();
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const options = parseOptions(argv, process.env);
  if ("problem" in options) {
    process.stderr.write(`${options.problem}\n\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  applyCupolaEnvironment(process.env);
  dropLaunchOnlyEnvironment(process.env);
  const compileCache = enableServerCompileCache(options.baseDir);
  // A timer beside the server from here on; nothing runs while the main thread is busy, as it is for
  // the whole start. Memory goes back whenever the host has been quiet for a moment (idleMemory.ts),
  // and the first time it is, a release saves what the start compiled (compileCache.ts).
  startIdleMemoryTrim(globalThis.gc, compileCache === undefined ? undefined : saveCompileCache);

  const NodeRuntime = await import("@effect/platform-node/NodeRuntime");
  const Effect = await import("effect/Effect");
  const { layerRuntime, runCupolaServer } = await import("./server.ts");
  // runMain turns SIGINT/SIGTERM into an interrupt, so T3's shutdown path (ownership lock,
  // runtime record, database close) runs; the ready file is removed by its scope.
  NodeRuntime.runMain(runCupolaServer(options, process.env).pipe(Effect.provide(layerRuntime)));
}

await main();
