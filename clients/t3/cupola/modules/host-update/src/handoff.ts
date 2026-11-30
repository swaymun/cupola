/**
 * What crates/wonderd/src/update_handoff.rs does around an update, as far as Cupola's host owns it.
 *
 * In the Rust host this file paused the host's own chat runtime: it found the running replies,
 * saved a continuation for each, interrupted them and continued them after the restart. In the
 * fork the chats and their runtimes are T3's, so that part reaches this module through the
 * `UpdateWork` seam; the computer-sharing part of "unsafe work" is Cupola's store.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class UpdateWorkUnavailable extends Schema.TaggedError<UpdateWorkUnavailable>()("UpdateWorkUnavailable", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** A pause that could not be made safely; `reason` is the owner-facing sentence. */
export class UpdatePauseRefused extends Schema.TaggedError<UpdatePauseRefused>()("UpdatePauseRefused", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * The chat runtime's side of an update: how many replies run (update_admission.rs
 * `running_replies`, "uncertain" ones excluded), whether a chat holds work that cannot be
 * paused (wonder-store `has_unsafe_update_work`, its message part), and the pause itself
 * (update_handoff.rs `pause` after its unsafe-work check).
 */
export class UpdateWork extends Context.Service<
  UpdateWork,
  {
    readonly runningReplies: Effect.Effect<number, UpdateWorkUnavailable>;
    readonly hasUnsafeChatWork: Effect.Effect<boolean, UpdateWorkUnavailable>;
    readonly pauseChat: (request: string) => Effect.Effect<void, UpdatePauseRefused>;
  }
>()("@cupola/module-host-update/handoff/UpdateWork") {}

/**
 * No chat runtime reaches Cupola's host yet: T3's server runs beside it and its turns are not
 * wired to this seam. Until they are, nothing counts as running and nothing is paused.
 */
export const layerNoChatRuntime = Layer.succeed(
  UpdateWork,
  UpdateWork.of({
    runningReplies: Effect.succeed(0),
    hasUnsafeChatWork: Effect.succeed(false),
    pauseChat: Effect.fn("UpdateWork.pauseChat")(function* () {}),
  }),
);

/** crates/wonderd/src/update_handoff.rs pause: the refusal for work an update cannot pause. */
export const UNSAFE_WORK = "Finish computer sharing or wait for work to be accepted before updating.";

/**
 * crates/wonderd/src/update_handoff.rs pause. `hasUnsafeUpdateWork` is the store's check (computer
 * sessions and control leases) and the chat runtime's together.
 */
export const pause = (
  work: UpdateWork["Service"],
  hasUnsafeUpdateWork: Effect.Effect<boolean, UpdateWorkUnavailable>,
  request: string,
): Effect.Effect<void, UpdatePauseRefused> =>
  Effect.gen(function* () {
    const unsafeWork = yield* hasUnsafeUpdateWork.pipe(
      Effect.mapError((error) => new UpdatePauseRefused({ reason: error.reason })),
    );
    if (unsafeWork) return yield* new UpdatePauseRefused({ reason: UNSAFE_WORK });
    yield* work.pauseChat(request);
  });
