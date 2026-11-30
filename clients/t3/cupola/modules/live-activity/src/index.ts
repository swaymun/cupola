/**
 * Cupola's `live-activity` module: the phone's Live Activity and Dynamic Island rows this computer
 * reports to the push Worker.
 *
 * The phone shows ONE Live Activity for all its computers. Each computer reports only its own chats
 * (one row per chat) to the push Worker, which keeps the rows per registration, merges every
 * computer's rows into one state and pushes it to the phone's card. A row is a truncated chat title
 * and Project name, a status, a start time and a random route per device: never a provider,
 * message, command, file name or conversation ID. Ported from crates/wonderd/src/live_activity.rs.
 *
 * - `tracker.ts`: the aggregate and its rows (pure).
 * - `hub.ts`: the state the desktop watcher, the loop and the route share (`LiveActivityHub`).
 * - `chatActivity.ts`: what the module reads about chats (`ChatActivity`); `layerNone` is no chats.
 * - `shellChats.ts`: `ChatActivity` from T3's shell stream (`layerShell`), the host's default.
 * - `report.ts`: the loop, and the reports to the Worker.
 * - `register.ts`: `POST /api/v1/push/live-activity`.
 */
import { Router } from "@cupola/module-rpc-core";
import type { LiveActivity as LiveActivityStore } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import type { ChatActivity } from "./chatActivity.ts";
import { Hub, LiveActivityHub } from "./hub.ts";
import { register, ROUTE } from "./register.ts";
import { runLoop } from "./report.ts";
import { layerShell } from "./shellChats.ts";

export * from "./chatActivity.ts";
export * from "./hub.ts";
export * from "./register.ts";
export * from "./report.ts";
export * from "./shellChats.ts";
export * from "./tracker.ts";

export interface LayerOptions {
  /** Where chat activity comes from; T3's shell stream by default (`layerShell`). */
  readonly chats?: Layer.Layer<ChatActivity, never, LiveActivityStore.LiveActivityStore>;
  /** The host's hub; a fresh one by default. Tests pass theirs to drive and observe it. */
  readonly hub?: Hub;
  /** Run the reporting loop with the host (`spawn` in main.rs); true by default. */
  readonly loop?: boolean;
}

/** The module: its route and, unless `loop: false`, the reporting loop for the host's lifetime. */
export const layerWith = (options: LayerOptions = {}) => {
  const given = options.hub;
  const hub = Layer.sync(LiveActivityHub, () => LiveActivityHub.of(given ?? new Hub()));
  // The push Worker is reached with `fetch` (reqwest in Rust).
  const services = Layer.mergeAll(hub, options.chats ?? layerShell, FetchHttpClient.layer);
  const routes = Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* Router.HostRouter;
      const context = yield* Effect.context<
        Effect.Services<ReturnType<typeof register>> | Effect.Services<typeof runLoop>
      >();
      // crates/wonderd/src/lib.rs router: `.route("/api/v1/push/live-activity", post(live_activity::register))`
      yield* router.add({
        method: "POST",
        path: ROUTE,
        handler: (route) => register(route).pipe(Effect.provideContext(context)),
      });
      if (options.loop !== false) yield* Effect.forkScoped(runLoop.pipe(Effect.provideContext(context)));
    }),
  );
  return routes.pipe(Layer.provide(services));
};

export const layer = layerWith();
