/**
 * Cupola's `events` module: the host event stream. Cursors and the checkpoint, `events.subscribe` /
 * `events.unsubscribe` over Cupola RPC, and the `/api/v1/events` socket, all replaying the committed
 * journal (`@cupola/store` `Sync`). Ported from crates/wonderd/src/sync.rs, the event parts of
 * crates/wonderd/src/rpc/server.rs and crates/wonderd/src/lib.rs (`publish_event`, `events_socket`).
 *
 * Other modules publish with `eventBus` (`publish`); the bus belongs to the host state, so every
 * module sees the same one.
 */
import { Pairing } from "@cupola/module-rpc-core/pairingState";
import { HostRouter } from "@cupola/module-rpc-core/router";
import { RpcMethods } from "@cupola/module-rpc-core/server";
import { HostConfig, HostState } from "@cupola/module-rpc-core/state";
import { Sync } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { EVENT_KEEPALIVE, type Keepalive, checkpoint, eventsSocket } from "./socket.ts";
import { makeSubscriptionHandlers } from "./subscriptions.ts";

export {
  encodeEvent,
  type EventBus,
  eventBus,
  type EventContext,
  eventEnvelope,
  eventFrameFits,
  eventValue,
  FRAME_INTERVAL_MS,
  rfc3339,
} from "./bus.ts";
export {
  JOURNAL_ACTIVE_MS,
  JOURNAL_POLL_MS,
  JOURNAL_QUIET_POLL_MS,
  JournalWake,
  makeJournalWake,
  Receiver,
  Signal,
} from "./journal.ts";
export { EVENT_KEEPALIVE, type Keepalive, MAX_EVENT_CLIENT_MESSAGE_BYTES, streamEvents } from "./socket.ts";
export { MAX_SUBSCRIPTIONS, subscriptionFrame } from "./subscriptions.ts";
export {
  makeUpgradePublisher,
  readUpgradeEvent,
  UPGRADE_CATEGORY,
  UPGRADE_PROGRESS_INTERVAL_MS,
  upgradeEvent,
  type UpgradeProgress,
  type UpgradePublisher,
  type UpgradeState,
} from "./upgrade.ts";

export interface Options {
  /** The event socket's probe timing (tests shorten it, as the Rust tests do). */
  readonly keepalive?: Keepalive;
}

/** The module's routes and protocol methods, with the given socket timing. */
export const layerWith = (options: Options = {}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HostRouter;
      const methods = yield* RpcMethods;
      const services = yield* Effect.context<HostConfig | HostState | Pairing | Sync.SyncStore>();
      const socket = eventsSocket(options.keepalive ?? EVENT_KEEPALIVE);
      yield* router.add({
        method: "GET",
        path: "/api/v1/sync/checkpoint",
        handler: () => Effect.provideContext(checkpoint(), services),
      });
      yield* router.add({
        method: "GET",
        path: "/api/v1/events",
        handler: (context) => Effect.provideContext(socket(context), services),
      });
      const handlers = yield* makeSubscriptionHandlers;
      yield* methods.register("events.subscribe", handlers.subscribe);
      yield* methods.register("events.unsubscribe", handlers.unsubscribe);
    }),
  );

export const layer = layerWith();
