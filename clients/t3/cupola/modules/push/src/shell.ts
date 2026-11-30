/**
 * Run and attention state of Cupola's own chats, from T3's thread shell.
 *
 * In the Rust host a finished reply, a failure, an approval and a question each wrote to the chat
 * journal, and triggers on those tables made the push intents. T3 owns chats now, so this reads
 * T3's shell stream (`orchestration.subscribeShell`: one item per thread change) and makes the
 * same intents from the change between two sightings of a thread. The stream's client is
 * `shellClient.ts`; this file is the mapping, and touches no socket.
 *
 * | T3 thread shell | Push kind | Source key (`external:` + ) |
 * | --- | --- | --- |
 * | a run ends `completed`, no background work left | `completed` | `t3:<thread>:<run>:completed` |
 * | a run ends `failed` | `attention` | `t3:<thread>:<run>:failed` |
 * | a blocking approval request appears | `attention` | `t3:<thread>:approval:<request>` |
 * | a blocking question appears | `attention` | `t3:<thread>:question:<request>` |
 * | that request is gone before it was sent | (withdrawn) | the same key |
 * | a run ends `interrupted`, `cancelled`, `rolled_back` | none: the owner stopped it | |
 */
import * as Option from "effect/Option";

/** contracts `LIVE_SHELL_STATUSES` */
const LIVE_STATUSES: ReadonlySet<string> = new Set(["queued", "preparing", "starting", "running", "waiting"]);
/** Requests that wait for the owner's decision (contracts `ProviderRequestKind`). */
const APPROVAL_KINDS: ReadonlySet<string> = new Set(["command", "file-read", "file-change", "permission"]);
/** Requests that wait for the owner's words. */
const QUESTION_KINDS: ReadonlySet<string> = new Set(["user_input", "mcp-elicitation"]);

/** The fields of contracts `OrchestrationV2ThreadShell` that push reads. */
export interface ShellThread {
  readonly id: string;
  readonly title: string;
  /** contracts `isListedThreadLineage`: not a subagent's thread, not a side chat. */
  readonly listed: boolean;
  readonly status: string;
  readonly latestRunId: Option.Option<string>;
  /** The latest run answers a background task's progress line, not the owner. */
  readonly backgroundWake: boolean;
  readonly request: Option.Option<{ readonly id: string; readonly kind: string; readonly blocking: boolean }>;
  readonly pendingBackgroundTasks: number;
  /** The newest visible message when the assistant wrote it. */
  readonly reply: Option.Option<string>;
}

type JsonObject = { readonly [key: string]: unknown };
const object = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** One thread of a shell item as it is on the wire; none when it is not a thread shell. */
export function readShellThread(value: unknown): Option.Option<ShellThread> {
  const thread = object(value);
  const id = text(thread?.["id"]);
  const status = text(thread?.["status"]);
  if (thread === undefined || id === undefined || status === undefined) return Option.none();
  const lineage = object(thread["lineage"]);
  const pending = object(thread["pendingRuntimeRequest"]);
  const requestId = text(pending?.["id"]);
  const message = object(thread["latestVisibleMessage"]);
  const tasks = thread["pendingBackgroundTasks"];
  return Option.some({
    id,
    title: text(thread["title"]) ?? "",
    listed: lineage?.["relationshipToParent"] !== "subagent" && lineage?.["sideChat"] !== true,
    status,
    latestRunId: Option.fromUndefinedOr(text(thread["latestRunId"])),
    backgroundWake: thread["latestRunBackgroundWake"] === true,
    request:
      pending === undefined || requestId === undefined
        ? Option.none()
        : Option.some({
            id: requestId,
            kind: text(pending["kind"]) ?? "",
            // Absent from older servers, where every request blocks.
            blocking: pending["blocking"] !== false,
          }),
    pendingBackgroundTasks: Array.isArray(tasks) ? tasks.length : 0,
    reply: message?.["role"] === "assistant" ? Option.fromUndefinedOr(text(message["text"])) : Option.none(),
  });
}

/** What the last sighting of a thread left to compare the next one with. */
export interface Seen {
  readonly status: string;
  readonly latestRunId: Option.Option<string>;
  /** The source key of the request already notified. */
  readonly request: Option.Option<{ readonly id: string; readonly sourceKey: string }>;
  /** A run finished while background work it started still ran: its notification waits for that. */
  readonly held: boolean;
}

export type ShellPush =
  | {
      readonly _tag: "Enqueue";
      /** Without the `external:` the store adds. */
      readonly sourceKey: string;
      readonly conversationId: string;
      readonly kind: "completed" | "attention";
      readonly body: Option.Option<string>;
    }
  | { readonly _tag: "Withdraw"; readonly sourceKey: string };

const requestSourceKey = (thread: ShellThread): Option.Option<{ readonly id: string; readonly sourceKey: string }> =>
  Option.flatMap(thread.request, (request) => {
    if (!request.blocking) return Option.none();
    const what = APPROVAL_KINDS.has(request.kind) ? "approval" : QUESTION_KINDS.has(request.kind) ? "question" : undefined;
    return what === undefined
      ? Option.none()
      : Option.some({ id: request.id, sourceKey: `t3:${thread.id}:${what}:${request.id}` });
  });

/**
 * The change between two sightings of a thread. The first sighting only records the state, so a
 * restart does not replay what already happened (as `claude_transition` in external.ts).
 */
export function shellTransition(
  previous: Seen | undefined,
  thread: ShellThread,
): { readonly seen: Seen; readonly pushes: ReadonlyArray<ShellPush> } {
  const request = thread.listed ? requestSourceKey(thread) : Option.none();
  if (previous === undefined || !thread.listed) {
    return {
      seen: { status: thread.status, latestRunId: thread.latestRunId, request, held: false },
      pushes: [],
    };
  }
  const pushes: ShellPush[] = [];
  const before = Option.getOrUndefined(previous.request);
  const now = Option.getOrUndefined(request);
  if (before !== undefined && before.id !== now?.id) pushes.push({ _tag: "Withdraw", sourceKey: before.sourceKey });
  if (now !== undefined && now.id !== before?.id) {
    pushes.push({ _tag: "Enqueue", sourceKey: now.sourceKey, conversationId: thread.id, kind: "attention", body: Option.none() });
  }

  const run = Option.getOrElse(thread.latestRunId, () => "run");
  const live = LIVE_STATUSES.has(thread.status);
  const anotherRun = Option.getOrUndefined(previous.latestRunId) !== Option.getOrUndefined(thread.latestRunId);
  const ended = !live && (LIVE_STATUSES.has(previous.status) || anotherRun);
  let held = live ? false : previous.held;
  const completed = (): ShellPush => ({
    _tag: "Enqueue",
    sourceKey: `t3:${thread.id}:${run}:completed`,
    conversationId: thread.id,
    kind: "completed",
    body: Option.filter(thread.reply, (reply) => reply.trim() !== ""),
  });
  if (ended) {
    if (thread.status === "failed") {
      held = false;
      pushes.push({ _tag: "Enqueue", sourceKey: `t3:${thread.id}:${run}:failed`, conversationId: thread.id, kind: "attention", body: Option.none() });
    } else if (thread.status !== "completed") {
      // Stopped by the owner: no notification, as for the Rust host's own Stop.
      held = false;
    } else if (thread.backgroundWake) {
      // A progress line woke it; the work that wrote the line goes on.
    } else if (thread.pendingBackgroundTasks > 0) {
      held = true;
    } else {
      held = false;
      pushes.push(completed());
    }
  } else if (previous.held && thread.status === "completed" && thread.pendingBackgroundTasks === 0) {
    held = false;
    pushes.push(completed());
  }
  return { seen: { status: thread.status, latestRunId: thread.latestRunId, request, held }, pushes };
}

/** At most this many reply texts are kept for notifications still to be sent. */
export const MAX_KEPT_REPLIES = 512;

/**
 * What the shell stream has shown: every thread's title and last sighting, and the reply text of
 * the completions it queued. In memory only: after a restart the first snapshot fills it again,
 * and a completion queued before the restart is sent as "A reply finished."
 */
export class ShellDirectory {
  readonly #threads = new Map<string, { title: string; seen: Seen }>();
  readonly #replies = new Map<string, string>();

  title(conversationId: string): Option.Option<string> {
    return Option.fromUndefinedOr(this.#threads.get(conversationId)?.title);
  }

  /** `sourceKey` as the store keeps it, with `external:`. */
  reply(sourceKey: string): Option.Option<string> {
    return Option.fromUndefinedOr(this.#replies.get(sourceKey));
  }

  get size(): number {
    return this.#threads.size;
  }

  #observe(value: unknown, notify: boolean): ReadonlyArray<ShellPush> {
    const read = readShellThread(value);
    if (Option.isNone(read)) return [];
    const thread = read.value;
    const known = this.#threads.get(thread.id);
    const { seen, pushes } = shellTransition(notify ? known?.seen : undefined, thread);
    this.#threads.set(thread.id, { title: thread.title, seen });
    for (const push of pushes) {
      if (push._tag !== "Enqueue" || Option.isNone(push.body)) continue;
      this.#replies.set(`external:${push.sourceKey}`, push.body.value);
      if (this.#replies.size > MAX_KEPT_REPLIES) {
        const oldest = this.#replies.keys().next();
        if (oldest.done !== true) this.#replies.delete(oldest.value);
      }
    }
    return pushes;
  }

  /**
   * One item of the shell stream, as it is on the wire. A snapshot after a reconnect is compared
   * with what was seen before the connection dropped, so nothing that ended meanwhile is lost.
   */
  apply(item: unknown): ReadonlyArray<ShellPush> {
    const entry = object(item);
    const kind = text(entry?.["kind"]);
    if (entry === undefined || kind === undefined) return [];
    if (kind === "snapshot") {
      const snapshot = object(entry["snapshot"]);
      const active = Array.isArray(snapshot?.["threads"]) ? (snapshot["threads"] as ReadonlyArray<unknown>) : [];
      const archived = Array.isArray(snapshot?.["archivedThreads"])
        ? (snapshot["archivedThreads"] as ReadonlyArray<unknown>)
        : [];
      const pushes = active.flatMap((thread) => this.#observe(thread, true));
      for (const thread of archived) this.#observe(thread, false);
      return pushes;
    }
    if (kind === "thread.updated") return this.#observe(entry["thread"], entry["location"] === "active");
    if (kind === "thread.removed") {
      const id = text(entry["threadId"]);
      if (id !== undefined) this.#threads.delete(id);
    }
    return [];
  }
}
