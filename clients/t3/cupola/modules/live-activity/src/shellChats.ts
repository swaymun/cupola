/**
 * `ChatActivity` from T3's thread shell (`orchestration.subscribeShell`), the stream push and
 * mac-dialogs already follow: which chats Chats lists, which run, which wait on an approval or a
 * question, and each chat's title and Project name. `ShellChats` is the mapping and touches no
 * socket; `layerShell` feeds it from T3's server in this process (`runShellClient`).
 *
 * T3 has no per-chat notification level, so nothing is muted (as in push). Outcomes are the
 * store's, as in `layerNone`.
 */
import { readShellThread } from "@cupola/module-push/shell";
import { runShellClient } from "@cupola/module-push/shellClient";
import { LiveActivity as LiveActivityStore } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as ServerConfig from "t3/src/config.ts";

import { ChatActivity, ChatActivityError, layerNone, type OwnedActivity } from "./chatActivity.ts";

/** contracts `LIVE_SHELL_STATUSES` */
const LIVE_STATUSES: ReadonlySet<string> = new Set(["queued", "preparing", "starting", "running", "waiting"]);
/** Requests that wait for the owner's decision (contracts `ProviderRequestKind`). */
const APPROVAL_KINDS: ReadonlySet<string> = new Set(["command", "file-read", "file-change", "permission"]);
/** Requests that wait for the owner's words. */
const QUESTION_KINDS: ReadonlySet<string> = new Set(["user_input", "mcp-elicitation"]);

type JsonObject = { readonly [key: string]: unknown };
const object = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const array = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

interface Chat {
  readonly title: string;
  readonly projectId: string | undefined;
  /** Listed in Chats: active, not a subagent's thread, not a side chat. */
  readonly listed: boolean;
  /** The listed thread a subagent's thread belongs to. */
  readonly root: string | undefined;
  readonly live: boolean;
  readonly waitingOn: "approval" | "question" | undefined;
}

/** What T3's shell stream has shown, as `ChatActivity` reads it. In memory; a snapshot refills it. */
export class ShellChats {
  readonly #chats = new Map<string, Chat>();
  readonly #projects = new Map<string, string>();

  #observe(value: unknown, active: boolean): void {
    const read = readShellThread(value);
    if (Option.isNone(read)) return;
    const thread = read.value;
    const raw = object(value);
    const request = Option.getOrUndefined(thread.request);
    const waitingOn =
      request === undefined || !request.blocking
        ? undefined
        : APPROVAL_KINDS.has(request.kind)
          ? "approval"
          : QUESTION_KINDS.has(request.kind)
            ? "question"
            : undefined;
    this.#chats.set(thread.id, {
      title: thread.title,
      projectId: text(raw?.["projectId"]),
      listed: active && thread.listed,
      root: text(object(raw?.["lineage"])?.["rootThreadId"]),
      live: active && LIVE_STATUSES.has(thread.status),
      waitingOn: active ? waitingOn : undefined,
    });
  }

  #project(value: unknown): void {
    const project = object(value);
    const id = text(project?.["id"]);
    if (id !== undefined) this.#projects.set(id, text(project?.["title"]) ?? "");
  }

  /** One item of the shell stream, as it is on the wire. A snapshot is the whole truth. */
  apply(item: unknown): void {
    const entry = object(item);
    const kind = text(entry?.["kind"]);
    if (entry === undefined || kind === undefined) return;
    if (kind === "snapshot") {
      const snapshot = object(entry["snapshot"]);
      this.#chats.clear();
      this.#projects.clear();
      for (const project of array(snapshot?.["projects"])) this.#project(project);
      for (const thread of array(snapshot?.["threads"])) this.#observe(thread, true);
      for (const thread of array(snapshot?.["archivedThreads"])) this.#observe(thread, false);
    } else if (kind === "thread.updated") {
      this.#observe(entry["thread"], entry["location"] === "active");
    } else if (kind === "thread.removed") {
      const id = text(entry["threadId"]);
      if (id !== undefined) this.#chats.delete(id);
    } else if (kind === "project.updated") {
      this.#project(entry["project"]);
    } else if (kind === "project.removed") {
      const id = text(entry["projectId"]);
      if (id !== undefined) this.#projects.delete(id);
    }
  }

  visible(): ReadonlyArray<string> {
    return [...this.#chats].filter(([, chat]) => chat.listed).map(([id]) => id);
  }

  owned(): OwnedActivity {
    const running: string[] = [];
    const approvals: string[] = [];
    const questions: string[] = [];
    for (const [id, chat] of this.#chats) {
      // A subagent's work is its listed parent's (the loop resolves questions to it itself).
      const owner = chat.listed ? id : this.parent(id);
      if (chat.live && owner !== undefined && !running.includes(owner)) running.push(owner);
      if (chat.waitingOn === "approval" && owner !== undefined) approvals.push(owner);
      if (chat.waitingOn === "question") questions.push(id);
    }
    return { running, approvals, questions };
  }

  /** The listed thread an unlisted one belongs to. */
  parent(id: string): string | undefined {
    const chat = this.#chats.get(id);
    if (chat === undefined || chat.listed || chat.root === undefined || chat.root === id) return undefined;
    return this.#chats.get(chat.root)?.listed === true ? chat.root : undefined;
  }

  label(id: string): readonly [title: string, project: string] | undefined {
    const chat = this.#chats.get(id);
    if (chat === undefined) return undefined;
    return [chat.title, chat.projectId === undefined ? "" : (this.#projects.get(chat.projectId) ?? "")];
  }
}

/** `ChatActivity` over `chats`; `changes` is one element per `publish`. */
export const layerFrom = (
  chats: ShellChats,
  changes: PubSub.PubSub<void>,
): Layer.Layer<ChatActivity, never, LiveActivityStore.LiveActivityStore> =>
  Layer.effect(
    ChatActivity,
    Effect.gen(function* () {
      const store = yield* LiveActivityStore.LiveActivityStore;
      const failed = (operation: string) => () => new ChatActivityError({ operation });
      return ChatActivity.of({
        visibleConversations: Effect.sync(() => chats.visible()),
        mutedNotificationConversations: Effect.succeed([]),
        chatNotificationLevel: Effect.fn("ChatActivity.chatNotificationLevel")(function* (_conversation: string) {
          return Option.none();
        }),
        ownedActivity: Effect.fn("ChatActivity.ownedActivity")(function* (_nowMs: number) {
          return chats.owned();
        }),
        owningProjectConversation: Effect.fn("ChatActivity.owningProjectConversation")(function* (conversation: string) {
          return Option.fromUndefinedOr(chats.parent(conversation));
        }),
        liveActivityThreadLabel: Effect.fn("ChatActivity.liveActivityThreadLabel")(function* (conversation: string) {
          return Option.fromUndefinedOr(chats.label(conversation));
        }),
        newestOwnedOutcome: store.newestOwnedOutcome.pipe(Effect.mapError(failed("newestOwnedOutcome"))),
        latestOwnedOutcome: Effect.fn("ChatActivity.latestOwnedOutcome")(function* (conversation: string) {
          return yield* store.latestOwnedOutcome(conversation).pipe(Effect.mapError(failed("latestOwnedOutcome")));
        }),
        changes: Stream.fromPubSub(changes),
      });
    }),
  );

/**
 * The host's chats: T3's shell stream when T3's server runs in this process, `layerNone` otherwise
 * (a module test with no T3).
 */
export const layerShell: Layer.Layer<ChatActivity, never, LiveActivityStore.LiveActivityStore> = Layer.unwrap(
  Effect.gen(function* () {
    const t3 = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    if (Option.isNone(t3)) return layerNone;
    const chats = new ShellChats();
    const changes = yield* PubSub.sliding<void>(1);
    yield* Effect.forkScoped(
      runShellClient({
        port: t3.value.port,
        bootstrapSecret: t3.value.desktopBootstrapSecret,
        bootstrapToken: t3.value.desktopBootstrapToken,
        onItem: (item) =>
          Effect.suspend(() => {
            chats.apply(item);
            return PubSub.publish(changes, undefined);
          }).pipe(Effect.asVoid),
      }),
    );
    return layerFrom(chats, changes);
  }),
);
