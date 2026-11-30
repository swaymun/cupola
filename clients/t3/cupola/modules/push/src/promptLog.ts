// @effect-diagnostics nodeBuiltinImport:off -- a Claude Code transcript is a local file, read as the Rust host read it.
/**
 * The owner's newest prompt in a Claude Code session and the reply it ended on, read forward
 * through the session's transcript. Ported from crates/wonderd/src/desktop_activity.rs: the part
 * `external_push.rs` builds on (`PromptLog`, `user_entry`, `ExternalActivity`,
 * `ProcessIdentity`). The rest of that file (finding live sessions, stopping them) belongs to
 * the groups that show and control desktop sessions.
 */
import * as NodeFS from "node:fs";

/** crates/wonderd/src/desktop_activity.rs ExternalActivity */
export type ExternalActivity = "Idle" | "Working" | "Waiting";

/** crates/wonderd/src/desktop_activity.rs ProcessIdentity: a process ID with its start time, which fences PID reuse. */
export interface ProcessIdentity {
  readonly pid: number;
  /** Seconds and microseconds; none where the platform does not tell (Rust: everywhere but macOS). */
  readonly start: readonly [number, number] | undefined;
}

/** crates/wonderd/src/platform.rs process_alive: signal 0 reaches it, or it exists but is not ours. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * crates/wonderd/src/desktop_activity.rs process_start. Rust reads it from `proc_pidinfo` on
 * macOS and has none elsewhere; Node has no such call, so there is none on any platform here.
 */
export function processStart(_pid: number): readonly [number, number] | undefined {
  return undefined;
}

/** crates/wonderd/src/desktop_activity.rs process_identity */
export const processIdentity = (pid: number): ProcessIdentity => ({ pid, start: processStart(pid) });

export const sameProcess = (left: ProcessIdentity, right: ProcessIdentity): boolean =>
  left.pid === right.pid && left.start?.[0] === right.start?.[0] && left.start?.[1] === right.start?.[1];

/**
 * crates/wonderd/src/desktop_activity.rs ProcessIdentity::exited. Known to have exited: no process
 * has this ID, or another process started under it. Unknown start times are never an exit.
 */
export function processExited(identity: ProcessIdentity): boolean {
  if (!processAlive(identity.pid)) return true;
  const now = processStart(identity.pid);
  if (identity.start === undefined || now === undefined) return false;
  return identity.start[0] !== now[0] || identity.start[1] !== now[1];
}

/** crates/wonderd/src/desktop_activity.rs ClaudeSessionActivity */
export interface ClaudeSessionActivity {
  readonly state: ExternalActivity;
  /** Background agents, commands or monitors still run after its reply, and may wake it again. */
  readonly background: boolean;
  /** When the record's status last changed, in ms since the epoch. */
  readonly statusAt: number | undefined;
  readonly cwd: string | undefined;
  /** The Claude Code process holding the session, to tell an exit from a record that could not be read. */
  readonly process: ProcessIdentity;
}

type Json = unknown;
type JsonObject = { readonly [key: string]: Json };
const isObject = (value: Json): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** `Value::get` */
const get = (value: Json, key: string): Json =>
  isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
/** `Value::pointer` for object keys. */
const pointer = (value: Json, ...path: ReadonlyArray<string>): Json => path.reduce(get, value);
const str = (value: Json): string | undefined => (typeof value === "string" ? value : undefined);

/** `str::trim_start` (Unicode White_Space). */
const trimStart = (value: string): string =>
  value.replace(/^[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/, "");
const trim = (value: string): string =>
  trimStart(value).replace(/[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/, "");

/**
 * crates/wonderd/src/desktop_activity.rs main_message. A message in the session's main
 * conversation: not a subagent's, nor context Claude Code adds for itself.
 */
function mainMessage(entry: Json): boolean {
  const flag = (name: string): boolean => get(entry, name) === true;
  const parent = get(entry, "parent_tool_use_id");
  return !(
    flag("isSidechain") ||
    flag("isMeta") ||
    flag("is_meta") ||
    flag("isCompactSummary") ||
    (parent !== undefined && parent !== null)
  );
}

/** crates/wonderd/src/desktop_activity.rs assistant_continues: a reply that stopped to call a tool (or has no stop yet) goes on. */
function assistantContinues(entry: Json): boolean {
  const reason = str(pointer(entry, "message", "stop_reason"));
  return reason === undefined || reason === "tool_use" || reason === "pause_turn";
}

/** crates/wonderd/src/desktop_activity.rs text_blocks */
function textBlocks(entry: Json): ReadonlyArray<string> {
  const content = pointer(entry, "message", "content");
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return (content as ReadonlyArray<Json>).flatMap((block) => {
    const text = str(get(block, "text"));
    return text === undefined ? [] : [text];
  });
}

/** crates/wonderd/src/desktop_activity.rs interrupted */
function interrupted(entry: Json): boolean {
  const first = textBlocks(entry)[0];
  return first !== undefined && trimStart(first).startsWith("[Request interrupted by user");
}

/**
 * crates/wonderd/src/desktop_activity.rs UserEntry: who wrote a user message in a Claude Code
 * session's main conversation.
 * - `Prompt`: the owner's prompt.
 * - `Wake`: Claude Code woke the session itself (a background task reported back, a schedule ran).
 * - `ToolResult`: a tool's result; the turn goes on.
 * - `Interrupt`: the owner stopped the reply.
 * - `Local`: output of a command that ran without a reply from Claude.
 */
export type UserEntry = "Prompt" | "Wake" | "ToolResult" | "Interrupt" | "Local";

/** What Claude Code writes in the owner's place, in transcripts that predate its `origin` field. */
const GENERATED_TAGS = ["<task-notification", "<scheduled-task", "<ci-monitor-event"];
const LOCAL_TAGS = [
  "<local-command-stdout",
  "<local-command-stderr",
  "<local-command-caveat",
  "<bash-input",
  "<bash-stdout",
  "<bash-stderr",
];
const OUTPUT_TAGS = ["<local-command-stdout", "<local-command-stderr", "<bash-stdout", "<bash-stderr"];

/** crates/wonderd/src/desktop_activity.rs local_command_output */
function localCommandOutput(entry: Json): boolean {
  const text = trimStart(textBlocks(entry).join(""));
  return OUTPUT_TAGS.some((tag) => text.startsWith(tag));
}

/** crates/wonderd/src/desktop_activity.rs only_reminders: text made only of `<system-reminder>` blocks. */
function onlyReminders(input: string): boolean {
  const OPEN = "<system-reminder>";
  const CLOSE = "</system-reminder>";
  let text = input;
  let any = false;
  for (;;) {
    text = trimStart(text);
    if (text === "") return any;
    if (!text.startsWith(OPEN)) return false;
    const end = text.indexOf(CLOSE, OPEN.length);
    if (end < 0) return false;
    text = text.slice(end + CLOSE.length);
    any = true;
  }
}

/** crates/wonderd/src/desktop_activity.rs user_entry */
export function userEntry(entry: Json): UserEntry {
  if (interrupted(entry)) return "Interrupt";
  const content = pointer(entry, "message", "content");
  if (Array.isArray(content) && (content as ReadonlyArray<Json>).some((block) => get(block, "type") === "tool_result")) {
    return "ToolResult";
  }
  const text = trimStart(textBlocks(entry).join(""));
  if (LOCAL_TAGS.some((tag) => text.startsWith(tag))) return "Local";
  // Claude Code records who started a turn (2.1.281 and later).
  const kind = str(pointer(entry, "origin", "kind"));
  if (kind !== undefined) return kind === "human" ? "Prompt" : "Wake";
  const turnOrigin = str(get(entry, "turnOrigin"));
  if (
    !(turnOrigin === undefined || turnOrigin === "human" || turnOrigin === "sdk") ||
    str(get(entry, "promptSource")) === "system" ||
    GENERATED_TAGS.some((tag) => text.startsWith(tag)) ||
    onlyReminders(text)
  ) {
    return "Wake";
  }
  return "Prompt";
}

/** Unread transcript beyond this is skipped: the read begins again at its end, as a first read does. */
export const MAX_UNREAD_BYTES = 32 * 1024 * 1024;
/** At most this many unfinished background tasks, and as many queued reports, are kept per session. */
export const MAX_TASKS = 256;

/**
 * crates/wonderd/src/desktop_activity.rs task_started. The background task a tool result started,
 * which reports back when it ends: a background command, an agent run in the background, or a
 * monitor that expires.
 */
function taskStarted(entry: Json): string | undefined {
  const result = get(entry, "toolUseResult");
  if (result === undefined) return undefined;
  const field = (name: string): string | undefined => str(get(result, name));
  return (
    field("backgroundTaskId") ??
    (field("status") === "async_launched" ? field("agentId") : undefined) ??
    (get(result, "persistent") === false ? field("taskId") : undefined)
  );
}

/**
 * crates/wonderd/src/desktop_activity.rs task_reports. The tasks each task notification in `text`
 * names, and whether it reports them as ended: it carries a status, which a monitor's event does not.
 */
function taskReports(text: string): ReadonlyArray<readonly [task: string, ended: boolean]> {
  return text
    .split("<task-notification>")
    .slice(1)
    .flatMap((part) => {
      const body = part.split("</task-notification>")[0] ?? part;
      const ended = body.includes("<status>");
      return body
        .split("<task-id>")
        .slice(1)
        .flatMap((rest) => {
          const close = rest.indexOf("</task-id>");
          return close < 0 ? [] : [[trim(rest.slice(0, close)), ended] as const];
        });
    });
}

const NEWLINE = 0x0a;

/** crates/wonderd/src/desktop_activity.rs PromptLog */
export class PromptLog {
  #read = false;
  /** Just past the last complete line read, or inside the record the first read began in (`partial`). */
  #offset = 0;
  /** The rest of that record is still to be skipped. */
  #partial = false;
  /**
   * The newest prompt the owner sent (its entry's uuid). Cleared when the owner stopped its
   * reply, or it was a command that needs no reply.
   */
  prompt: string | undefined = undefined;
  /** Claude has written to the conversation since that prompt. */
  replied = false;
  /** The newest turn was started by that prompt, not by a wakeup. */
  ownerTurn = false;
  /** The main turn is unfinished. */
  running = false;
  /**
   * The text the conversation's newest reply ended on. Undefined when its last step was a tool
   * call with no text after it: earlier text in the reply was commentary, not its answer.
   */
  reply: string | undefined = undefined;
  /** The API message `reply` came from (Claude Code writes a line per block). */
  #replyMessage: string | undefined = undefined;
  /**
   * Background agents, commands and monitors the conversation started since that prompt that
   * have not reported back yet, by task ID. A persistent monitor never ends and is not kept.
   */
  readonly tasks = new Set<string>();
  /**
   * Task reports Claude Code has queued since that prompt that no turn has taken in yet, oldest
   * first. Each wakes the session (or joins the running turn).
   */
  queued: string[] = [];

  #reset(offset: number, partial: boolean): void {
    this.#read = true;
    this.#offset = offset;
    this.#partial = partial;
    this.prompt = undefined;
    this.replied = false;
    this.ownerTurn = false;
    this.running = false;
    this.reply = undefined;
    this.#replyMessage = undefined;
    this.tasks.clear();
    this.queued = [];
  }

  /**
   * crates/wonderd/src/desktop_activity.rs PromptLog::read. Reads the lines added since the
   * previous read. The first read (or one after the file shrank, or grew by more than
   * `MAX_UNREAD_BYTES`) reads nothing and knows nothing: it begins at the transcript's end, and
   * the log follows only what is written after it. A line still being written waits for the next
   * read. False when the file cannot be read.
   */
  read(path: string): boolean {
    let file: number;
    try {
      file = NodeFS.openSync(path, "r");
    } catch {
      return false;
    }
    try {
      const length = NodeFS.fstatSync(file).size;
      if (!this.#read || length < this.#offset || length - this.#offset > MAX_UNREAD_BYTES) {
        // The newest record may still be being written.
        const last = Buffer.from("\n");
        if (length > 0 && NodeFS.readSync(file, last, 0, 1, length - 1) !== 1) return false;
        this.#reset(length, last[0] !== NEWLINE);
        return true;
      }
      const bytes = Buffer.alloc(length - this.#offset);
      let filled = 0;
      while (filled < bytes.length) {
        const got = NodeFS.readSync(file, bytes, filled, bytes.length - filled, this.#offset + filled);
        if (got === 0) break;
        filled += got;
      }
      const unread = bytes.subarray(0, filled);
      let position = this.#offset;
      let start = 0;
      if (this.#partial && unread.length > 0) {
        const end = unread.indexOf(NEWLINE);
        const rest = end < 0 ? unread.length : end + 1;
        position += rest;
        start = rest;
        this.#partial = end < 0;
      }
      for (;;) {
        const end = unread.indexOf(NEWLINE, start);
        if (end < 0) break;
        this.#accept(unread.subarray(start, end + 1), position);
        position += end + 1 - start;
        start = end + 1;
      }
      this.#offset = position;
      return true;
    } catch {
      return false;
    } finally {
      NodeFS.closeSync(file);
    }
  }

  /** crates/wonderd/src/desktop_activity.rs PromptLog::accept */
  #accept(line: Uint8Array, position: number): void {
    let entry: Json;
    try {
      entry = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
    } catch {
      return;
    }
    if (!mainMessage(entry)) return;
    // A task's report is queued as soon as it is sent. An idle session takes it in as a new
    // turn; a running turn takes it in as an attachment, and its queue entry is then removed.
    const type = str(get(entry, "type"));
    const operation = str(get(entry, "operation"));
    if (type === "queue-operation" && operation === "enqueue") {
      const text = str(get(entry, "content"));
      if (text !== undefined && taskReports(text).length > 0) {
        this.#endTasks(text);
        if (this.queued.length < MAX_TASKS) this.queued.push(text);
      }
    } else if (type === "queue-operation" && operation === "remove") {
      const text = str(get(entry, "content"));
      if (text !== undefined) this.#takeIn(text);
    } else if (type === "attachment") {
      const text = str(pointer(entry, "attachment", "prompt"));
      if (text !== undefined) this.#takeIn(text);
    }
    if (type === "user") {
      switch (userEntry(entry)) {
        case "Prompt": {
          this.prompt = str(get(entry, "uuid")) ?? `@${position}`;
          this.replied = false;
          this.ownerTurn = true;
          this.running = true;
          this.reply = undefined;
          this.#replyMessage = undefined;
          // The owner has moved on: work earlier prompts left outstanding, or reports that may
          // never be taken in, never hold this prompt.
          this.tasks.clear();
          this.queued = [];
          break;
        }
        case "Wake": {
          this.ownerTurn = false;
          this.running = true;
          for (const text of textBlocks(entry)) this.#takeIn(text);
          break;
        }
        case "ToolResult": {
          this.running = true;
          const task = taskStarted(entry);
          if (task !== undefined && this.tasks.size < MAX_TASKS) this.tasks.add(task);
          // A task the conversation stopped itself.
          const stopped = str(pointer(entry, "toolUseResult", "task_id"));
          if (stopped !== undefined) this.tasks.delete(stopped);
          break;
        }
        case "Interrupt": {
          this.running = false;
          this.prompt = undefined;
          break;
        }
        case "Local": {
          // A command that Claude does not answer (`/compact`, `/model`) is over once it prints
          // its result.
          if (localCommandOutput(entry)) this.running = false;
          if (!this.replied) this.prompt = undefined;
          break;
        }
      }
    } else if (type === "assistant") {
      this.running = assistantContinues(entry);
      this.replied = this.prompt !== undefined;
      this.#takeReply(entry);
    }
  }

  /** crates/wonderd/src/desktop_activity.rs PromptLog::end_tasks */
  #endTasks(text: string): void {
    for (const [task, ended] of taskReports(text)) if (ended) this.tasks.delete(task);
  }

  /**
   * crates/wonderd/src/desktop_activity.rs PromptLog::take_in. A turn took in a report (the same
   * text Claude Code queued). Older reports from its tasks still queued will not come: Claude
   * Code dropped them for it (seen with a command's progress report).
   */
  #takeIn(text: string): void {
    this.#endTasks(text);
    const at = this.queued.indexOf(text);
    if (at < 0) return;
    const tasks = new Set(taskReports(text).map(([task]) => task));
    this.queued = this.queued.filter(
      (queued, index) => index > at || !taskReports(queued).some(([task]) => tasks.has(task)),
    );
  }

  /** crates/wonderd/src/desktop_activity.rs PromptLog::take_reply */
  #takeReply(entry: Json): void {
    const message = str(pointer(entry, "message", "id"));
    const blocks = pointer(entry, "message", "content");
    if (!Array.isArray(blocks)) return;
    for (const block of blocks as ReadonlyArray<Json>) {
      const type = str(get(block, "type"));
      if (type === "text") {
        const text = str(get(block, "text")) ?? "";
        if (trim(text) === "") continue;
        if (this.reply !== undefined && message !== undefined && this.#replyMessage === message) {
          this.reply = `${this.reply}\n${text}`;
        } else {
          this.reply = text;
        }
        this.#replyMessage = message;
      } else if (type === "tool_use" || type === "server_tool_use") {
        this.reply = undefined;
        this.#replyMessage = undefined;
      }
    }
  }
}
