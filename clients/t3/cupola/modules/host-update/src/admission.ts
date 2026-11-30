/**
 * Fence new work while the host persists and pauses update continuations. Cancellation, expiry or
 * a replacement host recovers the durable handoff.
 *
 * Ported from crates/wonderd/src/update_admission.rs. Rust's `tokio::sync::Mutex<Option<Lease>>`
 * is a one-permit semaphore beside the lease; a held `claim_guard` is a taken permit, and
 * `Instant` is Effect's `Clock`, so tests move it with `TestClock`.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { pause, type UpdateWork, type UpdateWorkUnavailable } from "./handoff.ts";

/** crates/wonderd/src/update_admission.rs LEASE_DURATION */
export const LEASE_DURATION_MS = 60_000;

/** crates/wonderd/src/update_admission.rs WORK_STARTED: `wonder update` reads it as "ask again". */
export const WORK_STARTED = "Agents started working after you were asked";

/** `(StatusCode, String)`: the refusal a route answers as plain text. */
export class UpdateAdmissionError extends Schema.TaggedError<UpdateAdmissionError>()("UpdateAdmissionError", {
  status: Schema.Number,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** crates/wonderd/src/update_admission.rs Lease */
interface Lease {
  readonly requestId: string;
  expires: number;
}

export interface UpdateAdmissionShape {
  /**
   * `claim_guard`: the barrier scheduler claims and HTTP admissions share. `Some(release)` while
   * no update holds a lease (then the pause is lifted); hold it until the work is admitted.
   */
  readonly claimGuard: Effect.Effect<Option.Option<Effect.Effect<void>>>;
  /** `work_paused` */
  readonly workPaused: () => boolean;
  /**
   * `dispatch_guard`: runs `effect` under the dispatch lock once no update has paused work.
   * Background automation reaches dispatch after the HTTP admission finished.
   */
  readonly withDispatchGuard: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** `prepare_update` (Rust: tests only): pauses whatever runs. */
  readonly prepareUpdate: (requestId: string) => Effect.Effect<void, UpdateAdmissionError>;
  /**
   * `prepare_consented_update`: `consentedRunning` is how many running replies the owner agreed
   * to interrupt; more than that refuses before anything is paused. Undefined pauses whatever runs.
   */
  readonly prepareConsentedUpdate: (
    requestId: string,
    consentedRunning: bigint | undefined,
  ) => Effect.Effect<void, UpdateAdmissionError>;
  /** `cancel_lease`: false when another update holds the lease. */
  readonly cancelLease: (requestId: string) => Effect.Effect<boolean>;
  /** `running_replies` */
  readonly runningReplies: Effect.Effect<number, UpdateWorkUnavailable>;
  /** wonder-store `has_unsafe_update_work`: the store's part and the chat runtime's. */
  readonly hasUnsafeUpdateWork: Effect.Effect<boolean, UpdateWorkUnavailable>;
}

/**
 * crates/wonderd/src/update_admission.rs UpdateAdmission, over the chat runtime `work` and the
 * store's unsafe-work check.
 */
export const makeUpdateAdmission = (
  work: UpdateWork["Service"],
  storeHasUnsafeWork: Effect.Effect<boolean, UpdateWorkUnavailable>,
): Effect.Effect<UpdateAdmissionShape> =>
  Effect.gen(function* () {
    const leaseLock = yield* Semaphore.make(1);
    const dispatchLock = yield* Semaphore.make(1);
    let lease: Lease | undefined;
    let paused = false;

    const hasUnsafeUpdateWork = Effect.gen(function* () {
      if (yield* storeHasUnsafeWork) return true;
      return yield* work.hasUnsafeChatWork;
    });

    /** `UpdateAdmission::current`, with the lease lock held. */
    const current = Effect.map(Clock.currentTimeMillis, (now) => {
      if (lease !== undefined && lease.expires <= now) lease = undefined;
      return lease !== undefined;
    });

    const claimGuard = Effect.uninterruptible(
      Effect.gen(function* () {
        yield* leaseLock.take(1);
        if (yield* current) {
          yield* leaseLock.release(1);
          return Option.none<Effect.Effect<void>>();
        }
        paused = false;
        let held = true;
        const release = Effect.suspend(() => {
          if (!held) return Effect.void;
          held = false;
          return Effect.asVoid(leaseLock.release(1));
        });
        return Option.some(release);
      }),
    );

    const withDispatchGuard = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        for (;;) {
          while (paused) yield* Effect.sleep("100 millis");
          yield* dispatchLock.take(1);
          if (!paused) break;
          yield* dispatchLock.release(1);
        }
        return yield* effect.pipe(Effect.ensuring(dispatchLock.release(1)));
      });

    const refuse = (status: number, detail: string) => new UpdateAdmissionError({ status, detail });

    const prepareConsentedUpdate = (requestId: string, consentedRunning: bigint | undefined) =>
      leaseLock.withPermits(1)(
        Effect.gen(function* () {
          if ((yield* current) && lease !== undefined && lease.requestId !== requestId) {
            return yield* refuse(409, "Another update is being prepared.");
          }
          // Answer before the caller's 30 s HTTP timeout when a chat update is still being saved;
          // the caller retries.
          const dispatch = yield* dispatchLock.take(1).pipe(Effect.timeoutOption("20 seconds"));
          if (Option.isNone(dispatch)) {
            return yield* refuse(409, "Cupola is still saving a chat update. The update will retry.");
          }
          return yield* Effect.gen(function* () {
            // New work is admitted only through `claimGuard` and dispatch, and both locks are held
            // here, so this count cannot grow before the pause.
            if (consentedRunning !== undefined) {
              const running = yield* work.runningReplies.pipe(
                Effect.mapError(() => refuse(503, "Cupola could not check what is running.")),
              );
              if (BigInt(running) > consentedRunning) {
                return yield* refuse(409, `${WORK_STARTED} (${running} running).`);
              }
            }
            paused = true;
            lease = { requestId, expires: (yield* Clock.currentTimeMillis) + LEASE_DURATION_MS };
            const paused_ = yield* Effect.result(
              pause(work, hasUnsafeUpdateWork, requestId).pipe(Effect.timeoutOption("25 seconds")),
            );
            if (Result.isSuccess(paused_) && Option.isSome(paused_.success)) {
              if (lease !== undefined) lease.expires = (yield* Clock.currentTimeMillis) + LEASE_DURATION_MS;
              return;
            }
            lease = undefined;
            paused = false;
            return yield* refuse(
              409,
              Result.isFailure(paused_)
                ? paused_.failure.reason
                : "Work could not be safely paused. The update will retry.",
            );
          }).pipe(Effect.ensuring(dispatchLock.release(1)));
        }),
      );

    const cancelLease = (requestId: string) =>
      leaseLock.withPermits(1)(
        Effect.gen(function* () {
          if (yield* current) {
            if (lease !== undefined && lease.requestId !== requestId) return false;
            lease = undefined;
          }
          paused = false;
          return true;
        }),
      );

    return {
      claimGuard,
      workPaused: () => paused,
      withDispatchGuard,
      prepareUpdate: (requestId) => prepareConsentedUpdate(requestId, undefined),
      prepareConsentedUpdate,
      cancelLease,
      runningReplies: work.runningReplies,
      hasUnsafeUpdateWork,
    } satisfies UpdateAdmissionShape;
  });

/** crates/wonderd/src/update_admission.rs admits_work: the routes that persist new work. */
export function admitsWork(method: string, path: string): boolean {
  if (method === "PUT" && path.startsWith("/api/v1/conversations/") && path.endsWith("/goal")) return true;
  if (method !== "POST") return false;
  // These routes persist a new user turn, automation, or computer session/control lease. Project
  // creation checks this lease inside create_thread after exact receipt replay.
  return (
    (path.startsWith("/api/v1/conversations/") && (path.endsWith("/messages") || path.endsWith("/steer"))) ||
    (path.startsWith("/api/v1/messages/") && path.endsWith("/retry")) ||
    (path.startsWith("/api/v1/automations/") && path.endsWith("/run")) ||
    path === "/api/v1/computer/sessions" ||
    (path.startsWith("/api/v1/computer/sessions/") &&
      (path.endsWith("/admission") || path.endsWith("/control/acquire") || path.endsWith("/control/resume")))
  );
}
