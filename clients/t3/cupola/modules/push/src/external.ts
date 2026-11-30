// @effect-diagnostics nodeBuiltinImport:off -- Codex rollout logs are found by walking a local folder.
/**
 * Notifications for followed chats whose turn runs outside Cupola: Claude Code (desktop app or
 * terminal) and the Codex app on this computer. Cupola receives no runtime events for that work,
 * so the Rust host's watcher read the same local records that show those chats as working.
 *
 * Ported from crates/wonderd/src/external_push.rs: what one poll makes of a session
 * (`claude_transition`, `codex_transition`, `PromptWatch`, `Sighting`), the push each outcome
 * becomes (`Notify::push`, the `notify_*` source keys) and the rollout index. The poll loop itself
 * (`spawn`, `poll_followed`) reads which chats follow a desktop session and those sessions' live
 * records, which are Rust chat tables and `desktop_activity.rs`; see README, "Not ported".
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type Push } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  type ClaudeSessionActivity,
  type ExternalActivity,
  processExited,
  type ProcessIdentity,
  PromptLog,
  sameProcess,
} from "./promptLog.ts";

/** crates/wonderd/src/external_push.rs POLL, in seconds. */
export const POLL_SECONDS = 4;
/** crates/wonderd/src/external_push.rs CODEX_INDEX_REFRESH, in seconds: how often unknown Codex rollout paths are looked up again. */
export const CODEX_INDEX_REFRESH_SECONDS = 300;

/**
 * crates/wonderd/src/external_push.rs Notify.
 * - `Attention`: waiting on the owner at the computer (a permission prompt or question).
 * - `Failed`: the turn ended without finishing: it failed, or its process exited.
 * - `Ended`: the process exited and its transcript cannot tell how the reply ended.
 */
export type Notify = "Completed" | "Attention" | "Failed" | "Ended";

/**
 * crates/wonderd/src/external_push.rs claude_transition. A Claude session's transition between
 * two polls. The first sighting only records the state, so a restart does not replay old prompts.
 * `exited` is whether the process that held the session is known to have exited; an unreadable
 * record alone is never an exit. `finished` is what its transcript says about the reply then
 * (none: it cannot tell).
 */
export function claudeTransition(
  previous: Option.Option<ExternalActivity>,
  current: Option.Option<ExternalActivity>,
  exited: boolean,
  finished: Option.Option<boolean>,
): Option.Option<Notify> {
  if (Option.isNone(previous)) return Option.none();
  const before = previous.value;
  const now = Option.getOrUndefined(current);
  if (now === "Waiting") return before === "Waiting" ? Option.none() : Option.some("Attention");
  if ((before === "Working" || before === "Waiting") && now === "Idle") return Option.some("Completed");
  if ((before === "Working" || before === "Waiting") && now === undefined && exited) {
    return Option.some(
      Option.match(finished, { onNone: () => "Ended", onSome: (done) => (done ? "Completed" : "Failed") }),
    );
  }
  return Option.none();
}

/** crates/wonderd/src/codex_activity.rs Activity: the newest turn of a Codex thread. */
export interface CodexActivity {
  readonly turn: string;
  readonly status: string;
  readonly reply: Option.Option<string>;
}

/**
 * crates/wonderd/src/external_push.rs codex_transition. A Codex thread's transition: the turn
 * that was open has ended. Completed notifies with its reply, failed asks for attention, and a
 * turn the owner interrupted at the computer notifies nothing, as for Cupola's own Stop.
 */
export function codexTransition(
  previousOpen: Option.Option<string>,
  activity: CodexActivity,
): Option.Option<readonly [turn: string, notify: Notify, reply: string]> {
  if (Option.isNone(previousOpen) || activity.turn !== previousOpen.value) return Option.none();
  const notify: Notify | undefined =
    activity.status === "completed" ? "Completed" : activity.status === "failed" ? "Failed" : undefined;
  if (notify === undefined) return Option.none();
  return Option.some([activity.turn, notify, Option.getOrElse(activity.reply, () => "")]);
}

/**
 * crates/wonderd/src/external_push.rs SETTLE_POLLS. Idle polls in a row before a reply counts as
 * final: a wakeup queued as the reply ended starts the next turn within one poll.
 */
export const SETTLE_POLLS = 2;
/**
 * crates/wonderd/src/external_push.rs QUIET_POLLS. Background work the transcript does not account
 * for may still wake the session: it must stay quiet this long before its newest reply counts as
 * final.
 */
export const QUIET_POLLS = Math.trunc(120 / POLL_SECONDS);

/** crates/wonderd/src/external_push.rs Answered: a prompt the owner sent in Claude at the computer, and the reply it ended with. */
export interface Answered {
  readonly prompt: string;
  readonly reply: Option.Option<string>;
}

/**
 * crates/wonderd/src/external_push.rs PromptWatch. One followed Claude session's prompts, for
 * completion notifications. Only a prompt the owner sent notifies, once, after the last turn that
 * follows it: turns Claude Code starts by itself never notify on their own, and while a task the
 * conversation started runs, or its report waits to be taken in, the prompt waits however long
 * that takes. A new prompt starts clean.
 *
 * The watch begins clean at the transcript's end and follows prompts sent after that. A prompt
 * already under way when it began gets no completion notification; its questions, approvals and
 * failures still notify through `claudeTransition`.
 */
export class PromptWatch {
  path: string | undefined = undefined;
  #log = new PromptLog();
  /** The newest prompt already notified, or cut short by an exit. */
  #done: string | undefined = undefined;
  /** The prompt waiting for its final reply, and the polls in a row it has been settled. */
  #pending: { prompt: string; quiet: number } | undefined = undefined;

  /** crates/wonderd/src/external_push.rs PromptWatch::restarted: another process now holds the session; the reports the old one queued went with it. */
  restarted(): void {
    this.#log.queued = [];
  }

  /**
   * crates/wonderd/src/external_push.rs PromptWatch::poll. One poll of the session: its activity
   * (none: no live record), any background work, and whether its process is known to have exited.
   */
  poll(path: string, state: Option.Option<ExternalActivity>, background: boolean, exited: boolean): Option.Option<Answered> {
    if (this.path !== path) {
      this.path = undefined;
      this.#log = new PromptLog();
      this.#done = undefined;
      this.#pending = undefined;
      if (!this.#log.read(path)) return Option.none();
      this.path = path;
      return Option.none();
    }
    const log = this.#log;
    if (!log.read(path)) return Option.none();
    // Reports its process queued went with it.
    if (exited) log.queued = [];
    const idleNow = Option.getOrUndefined(state) === "Idle";
    // Nothing runs in the background: tasks that never reported back were stopped some other
    // way. Their queued reports still wake the session.
    if (idleNow && !background && !log.running) log.tasks.clear();
    const prompt = log.prompt;
    if (prompt === undefined || prompt === this.#done) {
      this.#pending = undefined;
      return Option.none();
    }
    if (this.#pending === undefined || this.#pending.prompt !== prompt) this.#pending = { prompt, quiet: 0 };
    const pending = this.#pending;
    const ended = log.replied && !log.running;
    if (exited && !ended) {
      // Its reply was cut short: the exit notifies as a failure.
      this.#done = prompt;
      this.#pending = undefined;
      return Option.none();
    }
    const idle = idleNow && ended;
    // A queued report will wake the session; or the record shows background work, and the
    // transcript names tasks the conversation started that have not reported back.
    const more = log.queued.length > 0 || (background && log.tasks.size > 0);
    pending.quiet = idle && !more ? pending.quiet + 1 : 0;
    const settle = background ? QUIET_POLLS : SETTLE_POLLS;
    if ((exited && ended) || pending.quiet >= settle) {
      this.#done = prompt;
      this.#pending = undefined;
      return Option.some({ prompt, reply: Option.fromUndefinedOr(log.reply) });
    }
    return Option.none();
  }
}

/** crates/wonderd/src/external_push.rs ClaudeSeen: what the watcher last saw of a Claude session. */
export interface ClaudeSeen {
  /** None while its record is missing. */
  readonly state: Option.Option<ExternalActivity>;
  readonly process: ProcessIdentity;
  readonly cwd: string | undefined;
}

/** crates/wonderd/src/external_push.rs Sighting: a Claude session's process this poll, against the one last seen. */
export interface Sighting {
  /** Known to have exited (its record is gone too). */
  readonly exited: boolean;
  /** Another process holds the session now. */
  readonly restarted: boolean;
  /** What to remember for the next poll. */
  readonly seen: Option.Option<ClaudeSeen>;
}

/**
 * crates/wonderd/src/external_push.rs Sighting::of. A missing record keeps the process it last
 * named until that process is known to have exited, or the record names another: either ends the
 * reports it queued, which a later prompt must not wait for.
 */
export function sightingOf(
  previous: Option.Option<ClaudeSeen>,
  activity: Option.Option<ClaudeSessionActivity>,
): Sighting {
  if (Option.isNone(activity)) {
    const exited = Option.isSome(previous) && processExited(previous.value.process);
    return {
      exited,
      restarted: false,
      seen: exited ? Option.none() : Option.map(previous, (seen) => ({ ...seen, state: Option.none() })),
    };
  }
  const current = activity.value;
  return {
    exited: false,
    restarted: Option.isSome(previous) && !sameProcess(previous.value.process, current.process),
    seen: Option.some({ state: Option.some(current.state), process: current.process, cwd: current.cwd }),
  };
}

/**
 * crates/wonderd/src/external_push.rs Notify::push. The push kind, and the outcome its source key
 * ends with (which the notification's wording follows; see delivery.ts `pushPreview`).
 */
export function notifyPush(notify: Notify): readonly [kind: string, outcome: string] {
  switch (notify) {
    case "Completed":
      return ["completed", "completed"];
    case "Attention":
      return ["attention", "attention"];
    case "Failed":
      return ["attention", "failed"];
    case "Ended":
      return ["attention", "ended"];
  }
}

/**
 * crates/wonderd/src/external_push.rs notify_claude, after its `wonder_owns_turn` check: a
 * session waiting, failed or ended. `marker` is when the record's status changed.
 */
export const notifyClaude = (
  store: Push.PushStore["Service"],
  conversation: string,
  session: string,
  notify: Notify,
  marker: number,
) => {
  const [kind, outcome] = notifyPush(notify);
  return Effect.ignore(
    store.enqueueExternalPush(`claude:${session}:${marker}:${outcome}`, conversation, kind, Option.none()),
  );
};

/**
 * crates/wonderd/src/external_push.rs notify_answered, after its checks that the turn was not
 * Cupola's own: the owner's prompt at the computer has its final reply. Without closing text the
 * notification says only that Claude finished.
 */
export const notifyAnswered = (
  store: Push.PushStore["Service"],
  conversation: string,
  session: string,
  answered: Answered,
) => {
  const [kind, outcome] = notifyPush("Completed");
  return Effect.ignore(
    store.enqueueExternalPush(`claude:${session}:${answered.prompt}:${outcome}`, conversation, kind, answered.reply),
  );
};

/** crates/wonderd/src/external_push.rs notify_codex, after its checks that the turn was not Cupola's own. */
export const notifyCodex = (
  store: Push.PushStore["Service"],
  conversation: string,
  thread: string,
  turn: string,
  notify: Notify,
  reply: string,
) => {
  const [kind, outcome] = notifyPush(notify);
  // `reply.trim().is_empty()`
  const body = notify === "Completed" && /[^\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/.test(reply);
  return Effect.ignore(
    store.enqueueExternalPush(
      `codex:${thread}:${turn}:${outcome}`,
      conversation,
      kind,
      body ? Option.some(reply) : Option.none(),
    ),
  );
};

/** crates/wonderd/src/external_push.rs codex_sessions_dir */
export function codexSessionsDir(env: Readonly<Record<string, string | undefined>>): Option.Option<string> {
  const home = env["CODEX_HOME"];
  if (home !== undefined) return Option.some(NodePath.join(home, "sessions"));
  const user = env["HOME"];
  return user === undefined ? Option.none() : Option.some(NodePath.join(user, ".codex/sessions"));
}

/**
 * crates/wonderd/src/external_push.rs index_rollouts_in. Finds rollout logs for the wanted threads
 * by file name (`sessions/YYYY/MM/DD/rollout-<time>-<thread>.jsonl`): at most three folders deep
 * and 200,000 entries.
 */
export function indexRolloutsIn(root: string, wanted: ReadonlyArray<string>, found: Map<string, string>): void {
  const threads = new Set(wanted);
  const stack: Array<readonly [dir: string, depth: number]> = [[root, 0]];
  let visited = 0;
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [dir, depth] = next;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > 200_000) return;
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) {
        stack.push([path, depth + 1]);
      } else if (entry.isFile()) {
        const name = entry.name;
        if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
        const stem = Buffer.from(name.slice("rollout-".length, -".jsonl".length), "utf8");
        if (stem.length <= 36) continue;
        const tail = stem.subarray(stem.length - 36);
        const thread = tail.toString("utf8");
        // Rust slices by bytes and would panic inside a character; such a name is no thread.
        if (Buffer.from(thread, "utf8").equals(tail) && threads.has(thread)) found.set(thread, path);
      }
    }
  }
}
