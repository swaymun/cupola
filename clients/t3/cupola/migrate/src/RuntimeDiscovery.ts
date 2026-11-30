// @effect-diagnostics nodeBuiltinImport:off -- an existence check of the old bridge's folder.
/**
 * Which provider runtimes the upgrade reads history from, found as T3's server finds providers for
 * the chats it runs, so a default install needs no settings:
 *
 * - **The environment** is the host's own with T3's PATH repair (`fixPath`, which reads PATH from
 *   the owner's login shell). A launchd or systemd service starts with a bare PATH, where neither a
 *   Homebrew nor an npm Codex is visible; T3 repairs it the same way before it starts a provider.
 * - **Codex** is `codex` on that PATH, resolved by T3's own `resolveCommandPath`, the lookup behind
 *   T3's Codex driver. It runs as `codex app-server --stdio`. The Codex bundled inside the ChatGPT
 *   app is not looked for (the Rust host preferred it; Cupola no longer supports it, 2026-11-17).
 * - **Claude** is read through the Claude agent SDK, as T3 reads Claude history (claudeHistoryRuntime.ts).
 *   It needs no Claude program, only the Rust host's Claude journal (`<old data dir>/claude-runtime`),
 *   which says which Claude session each chat is. Without that folder no chat was a Claude chat.
 *
 * A family that is not found moves from the old database alone, as before.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUrl from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import { fixPath } from "t3/src/os-jank.ts";

import type { RuntimeLaunches } from "./ProviderHistory.ts";

/** Where the Rust host kept its Claude bridge's state (crates/wonderd/src/claude.rs Runtime::bridge). */
export const CLAUDE_STATE_DIR = "claude-runtime";

export interface DiscoveryOptions {
  /** The host's environment: what the service started it with. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly oldDataDir: string;
}

export interface Discovered {
  readonly launches: RuntimeLaunches;
  /** What each family was found as, for the log: a program path, or the Claude journal's folder. */
  readonly found: Readonly<Partial<Record<"codex" | "claude", string>>>;
}

const isDirectory = (path: string): boolean => {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** This package's Claude history runtime, run with the host's own Node. */
export const claudeHistoryRuntime = (): string =>
  NodeUrl.fileURLToPath(new URL("./claudeHistoryRuntime.ts", import.meta.url));

export const discoverLaunches = Effect.fn("cupola.migrate.discoverLaunches")(function* (options: DiscoveryOptions) {
  const env: NodeJS.ProcessEnv = { ...options.env };
  // T3's own repair, on a copy: the host's environment is T3's to change when it starts.
  yield* fixPath().pipe(Effect.provideService(HostProcess.Environment, env));
  const launchEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) launchEnv[key] = value;

  const launches: { -readonly [K in keyof RuntimeLaunches]: RuntimeLaunches[K] } = {};
  const found: Partial<Record<"codex" | "claude", string>> = {};

  const codex = yield* resolveCommandPath("codex", { env }).pipe(Effect.orElseSucceed(() => null));
  if (codex !== null) {
    launches.codex = { command: codex, args: ["app-server", "--stdio"], env: launchEnv };
    found.codex = codex;
  }

  const claudeState = NodePath.join(options.oldDataDir, CLAUDE_STATE_DIR);
  if (isDirectory(NodePath.join(claudeState, "sessions"))) {
    launches.claude = {
      command: process.execPath,
      args: [claudeHistoryRuntime(), "--state-dir", claudeState],
      env: launchEnv,
    };
    found.claude = claudeState;
  }
  return { launches, found } satisfies Discovered;
});
