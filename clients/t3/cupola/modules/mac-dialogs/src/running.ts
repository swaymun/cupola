/**
 * Which conversations read as working, for the dialog watcher: crates/wonder-store
 * `running_conversations` (unfinished work: queued, in flight or running). In the fork every chat is
 * a T3 thread, so this is the threads T3's shell stream shows with a live status
 * (contracts `LIVE_SHELL_STATUSES`; queued work counts on purpose, as it does in Rust).
 */
import { readShellThread } from "@cupola/module-push/shell";
import * as Option from "effect/Option";

/** contracts `LIVE_SHELL_STATUSES` */
export const LIVE_STATUSES: ReadonlySet<string> = new Set(["queued", "preparing", "starting", "running", "waiting"]);

type JsonObject = { readonly [key: string]: unknown };
const object = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;

export class RunningThreads {
  readonly #live = new Set<string>();

  live(): ReadonlySet<string> {
    return this.#live;
  }

  #observe(value: unknown, active: boolean): void {
    const thread = readShellThread(value);
    if (Option.isNone(thread)) return;
    if (active && LIVE_STATUSES.has(thread.value.status)) this.#live.add(thread.value.id);
    else this.#live.delete(thread.value.id);
  }

  /** One item of T3's shell stream, as it is on the wire (`subscribeShell`). */
  apply(item: unknown): void {
    const entry = object(item);
    const kind = entry?.["kind"];
    if (entry === undefined || typeof kind !== "string") return;
    if (kind === "snapshot") {
      // A snapshot after a reconnect is the whole truth.
      this.#live.clear();
      const snapshot = object(entry["snapshot"]);
      for (const thread of Array.isArray(snapshot?.["threads"]) ? (snapshot["threads"] as ReadonlyArray<unknown>) : []) {
        this.#observe(thread, true);
      }
    } else if (kind === "thread.updated") {
      this.#observe(entry["thread"], entry["location"] === "active");
    } else if (kind === "thread.removed" && typeof entry["threadId"] === "string") {
      this.#live.delete(entry["threadId"]);
    }
  }
}
