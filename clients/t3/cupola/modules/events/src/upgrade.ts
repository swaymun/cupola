/**
 * The upgrade's progress as a host event: "Moving your chats… n of m" after Cupola replaces the
 * Rust host (plans/desktop-client/CUTOVER.md, section 1).
 *
 * It is an `activity` event, not a new `WonderEvent` variant: every shipped reader (the phone's
 * `EventBody`, the extension, an older host's replay) already decodes `activity` with its category,
 * state and JSON `detail`, and treats a category it does not know as a host-wide change.
 *
 *     { "type": "activity",
 *       "data": { "category": "host_upgrade", "state": "moving", "detail": "{\"done\":3,\"total\":12}" } }
 *
 * - `state` is `moving` while chats move, `finished` once every chat has moved (`done == total`),
 *   or `failed` when this start could not finish; `detail` then also has `message`, in words for
 *   the owner, and the next start continues where this one stopped.
 * - `done` and `total` count the chats the owner sees in a list (helper chats move with their
 *   parent and are not counted). `total` is 0 when the old host had no chats.
 * - No conversation id: it is about the host. Published only on a start that moves chats; a later
 *   start publishes nothing.
 * - Readers subscribe as for any host event (`events.subscribe` over the sealed channel, or
 *   `/api/v1/events`). A reader that joins late sees the next one; `moving` events come at most
 *   once a second, and the first (0 of m) and the last are always sent.
 */
import { Sync } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { EventBus } from "./bus.ts";

/** The `activity` category of the upgrade's progress events. */
export const UPGRADE_CATEGORY = "host_upgrade";
/** The least time between two `moving` events. */
export const UPGRADE_PROGRESS_INTERVAL_MS = 1_000;

export type UpgradeState = "moving" | "finished" | "failed";

export interface UpgradeProgress {
  readonly state: UpgradeState;
  /** Chats moved so far. */
  readonly done: number;
  /** Chats to move. */
  readonly total: number;
  /** `failed` only: what went wrong, for the owner. */
  readonly message?: string;
}

/** The event for `progress`. `detail` keys are written in a fixed order: done, total, message. */
export function upgradeEvent(progress: UpgradeProgress): Sync.WonderEvent {
  const detail: Record<string, unknown> = { done: progress.done, total: progress.total };
  if (progress.message !== undefined) detail.message = progress.message;
  return {
    type: "activity",
    data: { category: UPGRADE_CATEGORY, state: progress.state, detail: Option.some(JSON.stringify(detail)) },
  };
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** The progress an event carries, or `undefined` when it is not a well-formed upgrade event. */
export function readUpgradeEvent(event: Sync.WonderEvent): UpgradeProgress | undefined {
  if (event.type !== "activity" || event.data.category !== UPGRADE_CATEGORY) return undefined;
  const state = event.data.state;
  if (state !== "moving" && state !== "finished" && state !== "failed") return undefined;
  if (Option.isNone(event.data.detail)) return undefined;
  let detail: unknown;
  try {
    detail = JSON.parse(event.data.detail.value);
  } catch {
    return undefined;
  }
  if (detail === null || typeof detail !== "object") return undefined;
  const { done, total, message } = detail as Record<string, unknown>;
  if (!isCount(done) || !isCount(total) || done > total) return undefined;
  if (message !== undefined && typeof message !== "string") return undefined;
  return { state, done, total, ...(message === undefined ? {} : { message }) };
}

export interface UpgradePublisher {
  /** n of m. Coalesced: the first, the last (n == m) and at most one a second in between; a repeat is never sent. */
  readonly moving: (done: number, total: number) => Effect.Effect<void>;
  readonly finished: (done: number, total: number) => Effect.Effect<void>;
  readonly failed: (message: string) => Effect.Effect<void>;
}

/**
 * Publishes the upgrade's progress on `bus`. A journal write that fails is logged and dropped: the
 * progress is a courtesy, and it must never stop the chats from moving.
 */
export const makeUpgradePublisher = (bus: EventBus): UpgradePublisher => {
  let last: { done: number; total: number } = { done: 0, total: 0 };
  let sent: { done: number; total: number; at: number } | undefined;
  const publish = (progress: UpgradeProgress) =>
    bus.publish(upgradeEvent(progress)).pipe(
      Effect.asVoid,
      Effect.catch((cause) => Effect.logWarning("The upgrade's progress event could not be journaled", cause)),
    );
  return {
    moving: Effect.fn("UpgradePublisher.moving")(function* (done: number, total: number) {
      const now = yield* Clock.currentTimeMillis;
      last = { done, total };
      if (sent !== undefined && sent.done === done && sent.total === total) return;
      const due = sent === undefined || done >= total || now - sent.at >= UPGRADE_PROGRESS_INTERVAL_MS;
      if (!due) return;
      sent = { done, total, at: now };
      yield* publish({ state: "moving", done, total });
    }),
    finished: (done, total) => publish({ state: "finished", done, total }),
    failed: (message) => Effect.suspend(() => publish({ state: "failed", ...last, message })),
  };
};
