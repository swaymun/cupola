// @effect-diagnostics nodeBuiltinImport:off -- a child process on the runtime wire, as the Rust host's bridges are.
/**
 * Claude's history for the upgrade, on the wire `ProviderHistory` speaks (one JSON object per line:
 * `initialize`, `initialized`, `thread/turns/list`, `thread/items/list`), answering as the Rust
 * host's Claude bridge (services/claude-runtime) did, without that bridge: the new host does not
 * ship it.
 *
 *   node claudeHistoryRuntime.ts --state-dir <old data dir>/claude-runtime
 *
 * - The thread is the bridge's own journal, `<state dir>/sessions/<thread id>.json`: the Claude
 *   session id, its folder, and the turns Cupola sent (services/claude-runtime/sessions.mjs).
 * - The transcript is read the way T3's server reads Claude history: its history worker
 *   (`t3/src/claude-history-worker.ts`, the Claude agent SDK's `getSessionMessages`) in a process
 *   of its own, which finds Claude's files under `CLAUDE_CONFIG_DIR` or `~/.claude`.
 * - The items are the bridge's own projection (services/claude-runtime/project-history.mjs
 *   `nativeTurnsAsync`, and session-file.mjs for the turns before the latest compaction), so a
 *   chat arrives with exactly the items the Rust host showed.
 *
 * Nothing runs during an upgrade, so every chat is read as idle: a turn still open in the journal
 * is interrupted, as the bridge does when it starts.
 *
 * A chat whose Claude session file is gone or unreadable (Claude Code deletes old transcripts)
 * falls back to the journal's own turns, the bridge's projection before a session starts. A journal
 * with no items either is refused, so the upgrade moves that chat from the old store's
 * `history_entries`, which is what the Rust host showed. `thread/turns/list` says which source
 * answered (`historySource`: `session` or `journal`), and the upgrade logs it per chat.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeUrl from "node:url";

type Json = Record<string, unknown>;

interface ClaudeProjection {
  readonly nativeTurnsAsync: (
    messages: ReadonlyArray<Json>,
    journal: ReadonlyArray<Json>,
    active: boolean,
    liveTasks: null,
  ) => Promise<Array<Json & { readonly id: string; readonly items: ReadonlyArray<Json> }>>;
}

interface ClaudeSessionFiles {
  /** The session's transcript under Claude's projects folder, or null when there is none. */
  readonly locate: (sessionId: string, cwd: string | undefined) => Promise<string | null>;
  readonly messageContext: (
    sessionId: string,
    cwd: string,
    firstUuid: string,
  ) => Promise<{ readonly earlier: ReadonlyArray<Json>; readonly edits: Map<string, unknown> }>;
  readonly close: () => Promise<void>;
}

interface SessionFilesModule {
  readonly ClaudeSessionFiles: new () => ClaudeSessionFiles;
}

/** The Rust host's Claude bridge sources, beside this repository's fork of T3. */
export const CLAUDE_BRIDGE_DIR = new URL("../../../../../services/claude-runtime/", import.meta.url);
/** T3's own Claude history worker (apps/server/src/claude-history-worker.ts). */
export const claudeHistoryWorker = (): string =>
  NodeUrl.fileURLToPath(import.meta.resolve("t3/src/claude-history-worker.ts"));

/** services/claude-runtime/sessions.mjs STALE_TURN (that module also loads the bridge's SDK copy). */
const STALE_TURN = "Claude stopped before this response completed. Continue in the conversation.";
const THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const WORKER_TIMEOUT_MS = 120_000;
const WORKER_OUTPUT_BYTES = 512 * 1024 * 1024;
const PAGE_MAX = 200;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface Journal {
  readonly sdkSessionId: string;
  readonly sdkStarted: boolean;
  readonly cwd: string | undefined;
  readonly turns: ReadonlyArray<Json>;
}

/** services/claude-runtime/sessions.mjs readSession, read only. */
function readJournal(stateDir: string, threadId: string): Journal {
  if (!THREAD_ID.test(threadId)) throw new Error("This is not a Claude conversation id");
  const path = NodePath.join(stateDir, "sessions", `${threadId}.json`);
  let session: unknown;
  try {
    session = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Claude has no record of this conversation", { cause });
    throw new Error("Claude's record of this conversation could not be read", { cause });
  }
  if (!isObject(session) || session["schemaVersion"] !== 1 || session["id"] !== threadId || !Array.isArray(session["turns"])) {
    throw new Error("Claude session storage is incompatible");
  }
  const sdkSessionId = session["sdkSessionId"];
  if (typeof sdkSessionId !== "string" || !SESSION_ID.test(sdkSessionId)) throw new Error("Claude session storage is incompatible");
  const options = isObject(session["options"]) ? session["options"] : {};
  const project = isObject(options["wonderProject"]) ? options["wonderProject"] : {};
  const cwd = typeof project["cwd"] === "string" ? project["cwd"] : typeof options["cwd"] === "string" ? options["cwd"] : undefined;
  const turns = session["turns"].filter(isObject).map((turn) =>
    turn["status"] === "inProgress" ? { ...turn, status: "interrupted", error: { message: STALE_TURN } } : turn,
  );
  return { sdkSessionId, sdkStarted: session["sdkStarted"] === true, cwd, turns };
}

/** T3's history worker: `getSessionMessages(sessionId, { dir })` as JSON on its stdout. */
function sessionMessages(worker: string, sessionId: string, cwd: string | undefined): Promise<Array<Json>> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      process.execPath,
      [worker, "getSessionMessages", sessionId, JSON.stringify(cwd === undefined ? {} : { dir: cwd })],
      { encoding: "utf8", timeout: WORKER_TIMEOUT_MS, maxBuffer: WORKER_OUTPUT_BYTES, env: process.env },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(stderr.trim() || `Claude's history could not be read (${error.message})`));
          return;
        }
        try {
          const messages = JSON.parse(stdout) as unknown;
          if (!Array.isArray(messages)) throw new Error("not a list");
          resolve(messages.filter(isObject));
        } catch (cause) {
          reject(new Error("Claude's history reader answered with something other than messages", { cause }));
        }
      },
    );
  });
}

/**
 * The session's messages, found by its folder first and then by its id alone.
 *
 * Claude Code files a session under the realpath of its working directory, and the SDK looks only
 * in the folder named after `realpath(dir)`, or after `dir` itself when that path no longer
 * resolves. A journal folder reached through a symlink (`/tmp` and `/var` on a Mac, a linked
 * projects folder or drive) that was since deleted, moved or relinked names a different folder
 * than the one Claude wrote, and the SDK answers with no messages rather than an error. Without a
 * folder the SDK searches every project folder for the session id, so that read finds it.
 */
async function sessionTranscript(worker: string, sessionId: string, cwd: string | undefined): Promise<Array<Json>> {
  const inFolder = await sessionMessages(worker, sessionId, cwd);
  return inFolder.length > 0 || cwd === undefined ? inFolder : sessionMessages(worker, sessionId, undefined);
}

/** Where a chat's items came from: Claude's session file, or the bridge's journal without it. */
export type ClaudeHistorySource = "session" | "journal";

interface ThreadHistory {
  readonly source: ClaudeHistorySource;
  readonly turns: ReadonlyArray<Json>;
  readonly items: ReadonlyArray<{ readonly turnId: string; readonly item: Json }>;
}

/** Said when neither Claude's session file nor the journal has the chat's items. */
export const NO_CLAUDE_HISTORY =
  "Claude's session file for this conversation is gone and the bridge's journal has none of its items";

const readable = (path: string | null): boolean => {
  if (path === null) return false;
  try {
    NodeFS.accessSync(path, NodeFS.constants.R_OK);
    return true;
  } catch {
    return false;
  }
};

export interface ClaudeHistoryReader {
  readonly read: (threadId: string) => Promise<ThreadHistory>;
  readonly close: () => Promise<void>;
}

/** The bridge's `projectHistory` for an idle chat (services/claude-runtime/bridge.mjs readProjectMessages). */
export async function makeClaudeHistoryReader(stateDir: string, worker = claudeHistoryWorker()): Promise<ClaudeHistoryReader> {
  const projection = (await import(new URL("project-history.mjs", CLAUDE_BRIDGE_DIR).href)) as ClaudeProjection;
  const files = (await import(new URL("session-file.mjs", CLAUDE_BRIDGE_DIR).href)) as SessionFilesModule;
  const sessionFiles = new files.ClaudeSessionFiles();
  const read = async (threadId: string): Promise<ThreadHistory> => {
    const journal = readJournal(stateDir, threadId);
    let turns: ReadonlyArray<Json & { readonly id?: unknown; readonly items?: unknown }> = journal.turns;
    let source: ClaudeHistorySource = "journal";
    // A transcript that is gone, unreadable, or holds no messages leaves the journal's turns.
    const recent =
      journal.sdkStarted && readable(await sessionFiles.locate(journal.sdkSessionId, journal.cwd))
        ? await sessionTranscript(worker, journal.sdkSessionId, journal.cwd)
        : [];
    if (recent.length > 0) {
      source = "session";
      // The SDK's reader begins at the latest compaction; the bridge keeps the turns before it.
      const first = recent[0]?.["uuid"];
      const context =
        typeof first === "string" && journal.cwd !== undefined
          ? await sessionFiles.messageContext(journal.sdkSessionId, journal.cwd, first)
          : { earlier: [], edits: new Map<string, unknown>() };
      const withEdits = recent.map((message) =>
        message["type"] === "user" && typeof message["uuid"] === "string" && context.edits.has(message["uuid"])
          ? { ...message, tool_use_result: context.edits.get(message["uuid"]) }
          : message,
      );
      turns = await projection.nativeTurnsAsync([...context.earlier, ...withEdits], journal.turns, false, null);
    }
    const items: Array<{ turnId: string; item: Json }> = [];
    for (const turn of turns) {
      if (typeof turn.id !== "string" || !Array.isArray(turn.items)) continue;
      for (const item of turn.items) if (isObject(item)) items.push({ turnId: turn.id, item });
    }
    if (journal.sdkStarted && source === "journal" && items.length === 0) throw new Error(NO_CLAUDE_HISTORY);
    return { source, turns, items };
  };
  return { read, close: () => sessionFiles.close() };
}

/** Offset cursors scoped to one list, as the bridge's own pages refuse another list's cursor. */
function page<T>(rows: ReadonlyArray<T>, params: Json, owner: string): Json {
  const limit = Math.max(1, Math.min(PAGE_MAX, typeof params["limit"] === "number" ? params["limit"] : 50));
  let offset = 0;
  const cursor = params["cursor"];
  if (typeof cursor === "string") {
    const [name, value] = cursor.split(":");
    if (name !== owner || value === undefined || !/^\d+$/u.test(value)) throw new Error("History changed");
    offset = Number(value);
  }
  const data = rows.slice(offset, offset + limit);
  return { data, nextCursor: offset + limit < rows.length ? `${owner}:${offset + limit}` : null };
}

async function serve(stateDir: string): Promise<void> {
  const reader = await makeClaudeHistoryReader(stateDir);
  // One chat at a time: the upgrade reads its turns, then its items, then the next chat.
  let cached: { readonly threadId: string; readonly history: Promise<ThreadHistory> } | undefined;
  const historyOf = (threadId: string) => {
    if (cached?.threadId !== threadId) cached = { threadId, history: reader.read(threadId) };
    const entry = cached;
    entry.history.catch(() => {
      if (cached === entry) cached = undefined;
    });
    return entry.history;
  };
  let ready = false;
  const send = (frame: Json) => process.stdout.write(`${JSON.stringify(frame)}\n`);
  const answer = async (method: string, params: Json): Promise<Json> => {
    if (method === "initialize") {
      ready = true;
      return { userAgent: "Cupola upgrade", capabilities: { experimentalApi: true }, wonderBridge: { protocolVersion: 1, family: "claude" } };
    }
    if (!ready) throw new Error("Not initialized");
    const threadId = params["threadId"];
    if (typeof threadId !== "string") throw new Error("A thread is required");
    if (method === "thread/turns/list") {
      const { turns } = await historyOf(threadId);
      // Newest first, without their items, as the bridge lists them.
      const listed = turns.toReversed().map(({ items, ...turn }) => ({
        ...turn,
        items: [],
        itemCount: Array.isArray(items) ? items.length : 0,
      }));
      const { source } = await historyOf(threadId);
      return { ...page(listed, params, "turns"), historySource: source };
    }
    if (method === "thread/items/list") {
      if (params["sortDirection"] !== "asc") throw new Error("Only ascending pages");
      return page((await historyOf(threadId)).items, params, "items");
    }
    throw new Error(`${method} is not part of the upgrade's history reads`);
  };
  const lines = NodeReadline.createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(frame) || typeof frame["method"] !== "string" || frame["id"] === undefined) return;
    const id = frame["id"];
    answer(frame["method"], isObject(frame["params"]) ? frame["params"] : {}).then(
      (result) => send({ id, result }),
      (error: unknown) => send({ id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }),
    );
  });
  lines.on("close", () => {
    void reader.close().finally(() => process.exit(0));
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--state-dir");
  const stateDir = at === -1 ? undefined : args[at + 1];
  if (stateDir === undefined || stateDir === "") {
    process.stderr.write("usage: claudeHistoryRuntime.ts --state-dir <old data dir>/claude-runtime\n");
    process.exit(2);
  }
  await serve(NodePath.resolve(stateDir));
}
