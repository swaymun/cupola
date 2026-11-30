/**
 * Status shared between the desktop watcher, the loop and the HTTP handler
 * (crates/wonderd/src/live_activity.rs `Hub`, `Reported`). The Rust fields are `std::sync::Mutex`es
 * held for one synchronous step; on one JavaScript thread they are plain fields.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { type Aggregate, cloneAggregate, type Desktop, type Phase } from "./tracker.ts";

/**
 * `tokio::sync::Notify`, as the loop uses it: `notifyOne` wakes the one waiter, or stores one
 * permit when nobody waits. Here the loop never consumes it while waiting (see `changed`), so a
 * race against the tick cannot lose it.
 */
export class Notify {
  private permit = false;
  private readonly listeners = new Set<() => void>();

  notifyOne(): void {
    this.permit = true;
    for (const listener of [...this.listeners]) listener();
  }

  /** Takes the stored permit, if there is one. */
  take(): boolean {
    const had = this.permit;
    this.permit = false;
    return had;
  }

  get pending(): boolean {
    return this.permit;
  }

  /** Completes once a permit is stored (at once if one is), without taking it. */
  readonly changed: Effect.Effect<void> = Effect.callback<void>((resume) => {
    if (this.permit) {
      resume(Effect.void);
      return;
    }
    const listener = () => {
      this.listeners.delete(listener);
      resume(Effect.void);
    };
    this.listeners.add(listener);
    return Effect.sync(() => this.listeners.delete(listener));
  });
}

/** crates/wonderd/src/live_activity.rs Reported: what one registration's Worker last accepted from this Mac. */
export interface Reported {
  readonly encoded: string;
  readonly at: number;
  readonly nextAttempt: number;
  readonly failures: number;
  /** The Worker asked for another report then (a push-start waiting out the phone's own card). Seconds; `bigint` because the Worker chooses it (`as_i64`). */
  readonly revisitAt: bigint | undefined;
}

/** `Reported::default()`. */
export const REPORTED_DEFAULT: Reported = { encoded: "", at: 0, nextAttempt: 0, failures: 0, revisitAt: undefined };

export interface HubOptions {
  /**
   * Record the loop's callback boundaries (`observation`, `aggregation`, `wake`, `event`, and
   * `disabled` when notifications are off), with `performance.now()`. The Rust host records them
   * only in its test build; tests turn this on.
   */
  readonly milestones?: boolean;
}

/** crates/wonderd/src/live_activity.rs Hub */
export class Hub {
  /** Callback boundaries for the real-loop fixture (`HubOptions.milestones`). */
  readonly milestones: Array<readonly [string, number]> = [];
  private readonly recordMilestones: boolean;
  private readonly milestoneListeners = new Set<(name: string) => void>();
  desktop = new Map<string, Desktop>();
  /** Threads kept for one reading after they vanished without an ending (an unreadable record is not an exit). */
  held = new Set<string>();
  /** How desktop work ended since the loop last read it. */
  desktopEnded = new Map<string, Phase>();
  current: Aggregate | undefined = undefined;
  /** What each registration's Worker last accepted from this Mac. */
  readonly reported = new Map<string, Reported>();
  readonly wake = new Notify();

  constructor(options: HubOptions = {}) {
    this.recordMilestones = options.milestones === true;
  }

  milestone(name: string): void {
    if (!this.recordMilestones) return;
    this.milestones.push([name, performance.now()]);
    for (const listener of [...this.milestoneListeners]) listener(name);
  }

  /** For tests: resolves at the next `name` milestone. */
  milestoneArrives(name: string): Promise<void> {
    return new Promise((resolve) => {
      const listener = (seen: string) => {
        if (seen !== name) return;
        this.milestoneListeners.delete(listener);
        resolve();
      };
      this.milestoneListeners.add(listener);
    });
  }

  // crates/wonderd/src/live_activity.rs Hub::notification_policy_changed
  notificationPolicyChanged(): void {
    this.wake.notifyOne();
  }

  /**
   * crates/wonderd/src/live_activity.rs Hub::desktop_reading. The watcher's full reading of
   * followed threads, with how any that stopped working ended. A thread that vanished without an
   * ending stays for one more reading, so one unreadable record does not end the work.
   */
  desktopReading(reading: Map<string, Desktop>, ended: ReadonlyArray<readonly [string, Phase]>): void {
    const next = new Map(reading);
    const nextHeld = new Set<string>();
    for (const [id, state] of this.desktop) {
      const explained = ended.some(([endedId]) => endedId === id);
      if (!next.has(id) && !explained && !this.held.has(id)) {
        next.set(id, state);
        nextHeld.add(id);
      }
    }
    this.held = nextHeld;
    const changed = !sameDesktop(this.desktop, next);
    this.desktop = next;
    for (const [id, phase] of ended) this.desktopEnded.set(id, phase);
    if (changed) this.wake.notifyOne();
  }

  /** crates/wonderd/src/live_activity.rs Hub::current: the host-wide state the status truth table reads. */
  currentAggregate(): Aggregate | undefined {
    return this.current === undefined ? undefined : cloneAggregate(this.current);
  }
}

const sameDesktop = (left: ReadonlyMap<string, Desktop>, right: ReadonlyMap<string, Desktop>): boolean =>
  left.size === right.size && [...left].every(([id, state]) => right.get(id) === state);

/** The host's one `Hub` (`AppState.live_activity`). */
export class LiveActivityHub extends Context.Service<LiveActivityHub, Hub>()(
  "@cupola/module-live-activity/hub/LiveActivityHub",
) {}
