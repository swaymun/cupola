/**
 * What the Live Activity reads about chats. In the Rust host these were store queries over the
 * chat tables; in the fork T3 owns chats, and they come from T3's shell stream (the same subscriber
 * that feeds push): `layerShell` in shellChats.ts. `layerNone` (no chats) is for a host without T3.
 *
 * Each member names the Rust function it stands for. The outcomes default to the ported store
 * (`LiveActivityStore`, which reads `message_state` events from `cupola_events`).
 */
import { LiveActivity as LiveActivityStore } from "@cupola/store";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** A chat read failed; the loop skips this evaluation, as Rust's `.ok()?` did. */
export class ChatActivityError extends Schema.TaggedError<ChatActivityError>()("ChatActivityError", {
  operation: Schema.String,
}) {}

/** crates/wonder-store ChatNotificationLevel */
export type ChatNotificationLevel = "default" | "follow" | "mute";

/** crates/wonder-store/src/live_activity.rs OwnedActivity: Wonder-owned work right now. */
export interface OwnedActivity {
  /** Top-level conversations with a turn in progress (child tasks count as their verified parent Project thread). */
  readonly running: ReadonlyArray<string>;
  /** Conversations a pending approval belongs to; `""` for one not routed yet. */
  readonly approvals: ReadonlyArray<string>;
  /** Conversations with an unanswered question. */
  readonly questions: ReadonlyArray<string>;
}

export class ChatActivity extends Context.Service<
  ChatActivity,
  {
    /** crates/wonderd/src/projects.rs visible_conversations: the conversations shown in Chats. */
    readonly visibleConversations: Effect.Effect<ReadonlyArray<string>, ChatActivityError>;
    /** wonder-store muted_notification_conversations */
    readonly mutedNotificationConversations: Effect.Effect<ReadonlyArray<string>, ChatActivityError>;
    /** wonder-store chat_notification_level: the owner's choice for one chat, if any. */
    readonly chatNotificationLevel: (
      conversation: string,
    ) => Effect.Effect<Option.Option<ChatNotificationLevel>, ChatActivityError>;
    /** wonder-store owned_activity: running turns, pending approvals, questions unanswered at `nowMs`. */
    readonly ownedActivity: (nowMs: number) => Effect.Effect<OwnedActivity, ChatActivityError>;
    /** wonder-store owning_project_conversation: a child task's verified parent Project conversation. */
    readonly owningProjectConversation: (
      conversation: string,
    ) => Effect.Effect<Option.Option<string>, ChatActivityError>;
    /** wonder-store live_activity_thread_label: a Project thread's name and its Project's name. */
    readonly liveActivityThreadLabel: (
      conversation: string,
    ) => Effect.Effect<Option.Option<readonly [title: string, project: string]>, ChatActivityError>;
    /** wonder-store newest_owned_outcome: the conversation and final state of the newest Wonder-owned turn. */
    readonly newestOwnedOutcome: Effect.Effect<
      Option.Option<readonly [conversation: string, state: string]>,
      ChatActivityError
    >;
    /** wonder-store latest_owned_outcome: how a conversation's newest Wonder-owned turn ended. */
    readonly latestOwnedOutcome: (conversation: string) => Effect.Effect<Option.Option<string>, ChatActivityError>;
    /**
     * `state.events.subscribe()`: one element per host event that may change chat activity. The
     * loop coalesces bursts; when the stream ends, the loop ends (the broadcast closed).
     */
    readonly changes: Stream.Stream<void>;
  }
>()("@cupola/module-live-activity/chatActivity") {}

/** No chats: nothing runs, nothing is muted or labelled. Outcomes are the store's. Changes never come. */
export const layerNone: Layer.Layer<ChatActivity, never, LiveActivityStore.LiveActivityStore> = Layer.effect(
  ChatActivity,
  Effect.gen(function* () {
    const store = yield* LiveActivityStore.LiveActivityStore;
    const failed = (operation: string) => () => new ChatActivityError({ operation });
    const nothing = Effect.fn("ChatActivity.none")(function* (_conversation: string | number) {
      return Option.none<never>();
    });
    return ChatActivity.of({
      visibleConversations: Effect.succeed([]),
      mutedNotificationConversations: Effect.succeed([]),
      chatNotificationLevel: nothing,
      ownedActivity: Effect.fn("ChatActivity.ownedActivity")(function* (_nowMs: number) {
        return { running: [], approvals: [], questions: [] };
      }),
      owningProjectConversation: nothing,
      liveActivityThreadLabel: nothing,
      newestOwnedOutcome: store.newestOwnedOutcome.pipe(Effect.mapError(failed("newestOwnedOutcome"))),
      latestOwnedOutcome: Effect.fn("ChatActivity.latestOwnedOutcome")(function* (conversation: string) {
        return yield* store.latestOwnedOutcome(conversation).pipe(Effect.mapError(failed("latestOwnedOutcome")));
      }),
      changes: Stream.never,
    });
  }),
);
