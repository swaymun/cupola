// @effect-diagnostics nodeBuiltinImport:off -- file sizes and the disk's free space.
/**
 * Whether the disk can take the chats before any of them moves.
 *
 * Measured (the full rehearsal on clones of the owner's data, 2026-11-17): the new store grew to
 * 10.4 GiB from a 625 MB old store, and the run peaked at 11.5 GB of extra disk. Most of that is the
 * provider's own items, which the upgrade keeps whole (README.md, "What it reads"). So the need is
 * estimated from the provider history files the upgrade will read for the chats still to move, plus
 * the old store's share for those chats, with a margin:
 *
 *     need = PROVIDER_FACTOR × provider file bytes + old store bytes × (chats to move / chats) + RESERVE_BYTES
 *
 * The factors are a guess (no per-chat ratio of new-store bytes to provider bytes has been measured
 * yet); they are exported so a rehearsal can check them.
 *
 * Provider files are found by id, without reading them: Codex rollouts
 * (`$CODEX_HOME/{sessions,archived_sessions}/**\/rollout-…-<thread id>.jsonl`) and Claude transcripts
 * (`$CLAUDE_CONFIG_DIR/projects/<folder>/<session id>.jsonl`, the session id from the chat's native
 * session or the bridge's journal). A chat whose file is not found adds nothing; the store's share
 * still counts.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

import type { OldChat } from "./OldStore.ts";
import type { RuntimeLaunches } from "./ProviderHistory.ts";

/** Bytes of new store per byte of provider history read (guessed; see the header). */
export const PROVIDER_FACTOR = 3;
/** Kept free beyond the estimate, for SQLite's journal and the rest of the computer. */
export const RESERVE_BYTES = 1024 * 1024 * 1024;

const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu;
const MAX_DEPTH = 6;

export class NotEnoughSpaceError extends Schema.TaggedError<NotEnoughSpaceError>()("NotEnoughSpaceError", {
  neededBytes: Schema.Number,
  freeBytes: Schema.Number,
  directory: Schema.String,
}) {
  override get message(): string {
    return `Cupola needs about ${gigabytes(this.neededBytes)} of free disk space to move your chats from the previous host, and this disk has ${gigabytes(this.freeBytes)} free. Nothing was moved and your chats stay as they were; free up space and they move the next time Cupola starts.`;
  }
}

/** One decimal, in GB (10^9), as the system's storage settings show it. */
export function gigabytes(bytes: number): string {
  return `${(Math.ceil(bytes / 1e8) / 10).toFixed(1)} GB`;
}

/** Where each provider keeps its history on this computer. */
export interface ProviderHomes {
  /** `CODEX_HOME`, by default `~/.codex`. */
  readonly codex?: string;
  /** `CLAUDE_CONFIG_DIR`, by default `~/.claude`. */
  readonly claude?: string;
  /** The Rust host's Claude journal folder, `<old data dir>/claude-runtime/sessions`. */
  readonly claudeJournal?: string;
}

export interface DiskSpaceOptions {
  /** Free bytes on the disk holding `directory`. Default: `statfs`. */
  readonly freeBytes?: (directory: string) => number;
  readonly homes?: ProviderHomes;
}

/** The homes the runtimes will read, from their launch environments, else this process's. */
export function providerHomes(launches: RuntimeLaunches, oldDataDir: string): ProviderHomes {
  const homeOf = (env: Readonly<Record<string, string | undefined>>) => env["HOME"] ?? NodeOS.homedir();
  const codexEnv = launches.codex?.env ?? process.env;
  const claudeEnv = launches.claude?.env ?? process.env;
  return {
    codex: codexEnv["CODEX_HOME"] ?? NodePath.join(homeOf(codexEnv), ".codex"),
    claude: claudeEnv["CLAUDE_CONFIG_DIR"] ?? NodePath.join(homeOf(claudeEnv), ".claude"),
    claudeJournal: NodePath.join(oldDataDir, "claude-runtime", "sessions"),
  };
}

export function statfsFreeBytes(directory: string): number {
  const stats = NodeFS.statfsSync(directory);
  return Number(stats.bavail) * Number(stats.bsize);
}

/** A file's size, 0 when it is not there. */
const sizeOf = (path: string): number => NodeFS.statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/** `<id>.jsonl` files under `root`, by id: the size of each. */
function historyFiles(root: string | undefined, into: Map<string, number>, depth = 0): void {
  if (root === undefined || depth > MAX_DEPTH) return;
  let entries: Array<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = NodePath.join(root, entry.name);
    if (entry.isDirectory()) {
      historyFiles(path, into, depth + 1);
      continue;
    }
    const id = UUID.exec(entry.name)?.[1]?.toLowerCase();
    if (!entry.isFile() || id === undefined) continue;
    // A file removed while it was listed adds nothing.
    into.set(id, (into.get(id) ?? 0) + sizeOf(path));
  }
}

/** The Claude session a bridge thread names in its journal, when the journal is there. */
function journalSession(journals: string | undefined, threadId: string): string | null {
  if (journals === undefined || !/^[A-Za-z0-9_-]{1,128}$/u.test(threadId)) return null;
  try {
    const journal = JSON.parse(NodeFS.readFileSync(NodePath.join(journals, `${threadId}.json`), "utf8")) as unknown;
    const id = typeof journal === "object" && journal !== null ? (journal as Record<string, unknown>)["sdkSessionId"] : null;
    return typeof id === "string" ? id.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Bytes of provider history the upgrade will read for `chats`. */
export function providerHistoryBytes(chats: ReadonlyArray<OldChat>, homes: ProviderHomes): number {
  const codex = new Map<string, number>();
  const claude = new Map<string, number>();
  if (chats.some((chat) => chat.agentFamily === "codex")) {
    for (const folder of ["sessions", "archived_sessions"]) {
      historyFiles(homes.codex === undefined ? undefined : NodePath.join(homes.codex, folder), codex);
    }
  }
  if (chats.some((chat) => chat.agentFamily === "claude")) {
    historyFiles(homes.claude === undefined ? undefined : NodePath.join(homes.claude, "projects"), claude);
  }
  const counted = new Set<string>();
  let bytes = 0;
  for (const chat of chats) {
    const files = chat.agentFamily === "codex" ? codex : chat.agentFamily === "claude" ? claude : null;
    if (files === null) continue;
    const ids = [chat.runtimeThreadId, chat.nativeSessionId]
      .filter((id): id is string => id !== null)
      .map((id) => id.toLowerCase());
    if (chat.agentFamily === "claude" && chat.runtimeThreadId !== null) {
      const session = journalSession(homes.claudeJournal, chat.runtimeThreadId);
      if (session !== null) ids.push(session);
    }
    for (const id of ids) {
      const size = files.get(id);
      if (size === undefined || counted.has(`${chat.agentFamily}:${id}`)) continue;
      counted.add(`${chat.agentFamily}:${id}`);
      bytes += size;
    }
  }
  return bytes;
}

export interface SpaceEstimate {
  readonly neededBytes: number;
  readonly providerBytes: number;
  readonly oldStoreBytes: number;
}

/** What moving `pending` of `total` chats needs (see the header). */
export function estimateNeed(input: {
  readonly pending: ReadonlyArray<OldChat>;
  readonly total: number;
  readonly oldStorePath: string;
  readonly homes: ProviderHomes;
}): SpaceEstimate {
  const providerBytes = providerHistoryBytes(input.pending, input.homes);
  // The database and its write-ahead log, when it has one.
  const oldStoreBytes = sizeOf(input.oldStorePath) + sizeOf(`${input.oldStorePath}-wal`);
  const share = input.total === 0 ? 0 : input.pending.length / input.total;
  return {
    neededBytes: Math.ceil(PROVIDER_FACTOR * providerBytes + oldStoreBytes * share + RESERVE_BYTES),
    providerBytes,
    oldStoreBytes,
  };
}
