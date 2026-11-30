/**
 * What a Live Activity needs from the store: the registrations to report this Mac's chats to,
 * per-chat routes, and how Wonder-owned turns ended. The ActivityKit tokens and the card's state
 * live in the push Worker, which merges every computer's rows into one card. Nothing here stores
 * or returns conversation text. There is no table of its own: it reads the push tables,
 * `cupola_devices` and `cupola_events`.
 *
 * Ported from crates/wonder-store/src/live_activity.rs, one Rust function to one member, same
 * order. Not here, because they read chat tables (T3 owns chats): `live_activity_thread_label`
 * (Project and thread names) and `owned_activity` (running turns, pending approvals, unanswered
 * questions), with its `OwnedActivity` type.
 */
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { StoreError } from "./Errors.ts";
import * as Sql from "./Sql.ts";

/** crates/wonder-store/src/live_activity.rs LiveActivityTarget: a phone registration to report to. */
export const LiveActivityTarget = Schema.Struct({
  deviceId: Schema.String,
  registrationId: Schema.String,
  endpoint: Schema.String,
  senderSecret: Schema.String,
});
export type LiveActivityTarget = typeof LiveActivityTarget.Type;

const OwnedOutcome = Schema.Struct({ conversation: Schema.String, state: Schema.String });

export class LiveActivityStore extends Context.Service<
  LiveActivityStore,
  {
    /**
     * Registrations of devices that may still receive pushes: where this Mac reports its chats
     * for the phone's one Live Activity.
     */
    readonly liveActivityRegistrations: Effect.Effect<
      ReadonlyArray<LiveActivityTarget>,
      StoreError
    >;
    /**
     * A random route for this device to `conversation`, resolved by the existing route lookup,
     * so the push carries no conversation ID.
     */
    readonly liveActivityRoute: (
      device: string,
      conversation: string,
    ) => Effect.Effect<string, StoreError>;
    /**
     * The device's route to `conversation`, reused while recent (routes are pruned after a week)
     * so a row's route stays stable between pushes and an unchanged state is not re-sent.
     */
    readonly liveActivityThreadRoute: (
      device: string,
      conversation: string,
    ) => Effect.Effect<string, StoreError>;
    /**
     * The conversation (`""` when the event has none) and outcome of the newest Wonder-owned turn
     * on this Mac: the delivery state its final event published.
     */
    readonly newestOwnedOutcome: Effect.Effect<
      Option.Option<readonly [conversation: string, state: string]>,
      StoreError
    >;
    /**
     * How a conversation's newest Wonder-owned turn ended, from the same event (the event ledger
     * is indexed by conversation).
     */
    readonly latestOwnedOutcome: (
      conversation: string,
    ) => Effect.Effect<Option.Option<string>, StoreError>;
  }
>()("@cupola/store/LiveActivity/LiveActivityStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // crates/wonder-store/src/live_activity.rs live_activity_route
  const liveActivityRoute = Effect.fn("LiveActivityStore.liveActivityRoute")(function* (
    device: string,
    conversation: string,
  ) {
    const route = SecureRandom.uuidV4Unsafe();
    yield* Sql.execute(
      "liveActivityRoute",
      sql`INSERT INTO cupola_push_routes(id,device_id,conversation_id) VALUES(${route},${device},${conversation})`,
    );
    return route;
  });

  return LiveActivityStore.of({
    // crates/wonder-store/src/live_activity.rs live_activity_registrations
    liveActivityRegistrations: Sql.all(
      "liveActivityRegistrations",
      LiveActivityTarget,
      sql`SELECT r.device_id AS "deviceId",r.id AS "registrationId",r.endpoint,r.sender_secret AS "senderSecret" FROM cupola_push_registrations r JOIN cupola_devices d ON d.id=r.device_id AND d.revoked_at IS NULL AND d.forgotten=0 WHERE r.revoked=0 ORDER BY r.rowid`,
    ),

    liveActivityRoute,

    // crates/wonder-store/src/live_activity.rs live_activity_thread_route
    liveActivityThreadRoute: Effect.fn("LiveActivityStore.liveActivityThreadRoute")(function* (
      device,
      conversation,
    ) {
      const existing = yield* Sql.scalarOptional(
        "liveActivityThreadRoute",
        Schema.String,
        sql`SELECT id AS value FROM cupola_push_routes WHERE device_id=${device} AND conversation_id=${conversation} AND created_at>unixepoch()-518400 ORDER BY created_at DESC,rowid DESC LIMIT 1`,
      );
      return Option.isSome(existing)
        ? existing.value
        : yield* liveActivityRoute(device, conversation);
    }),

    // crates/wonder-store/src/live_activity.rs newest_owned_outcome
    newestOwnedOutcome: Sql.optional(
      "newestOwnedOutcome",
      OwnedOutcome,
      sql`SELECT COALESCE(json_extract(payload_json,'$.conversationId'),'') AS conversation,json_extract(payload_json,'$.event.data.state') AS state FROM cupola_events WHERE json_extract(payload_json,'$.event.type')='message_state' ORDER BY rowid DESC LIMIT 1`,
    ).pipe(Effect.map(Option.map((row) => [row.conversation, row.state] as const))),

    // crates/wonder-store/src/live_activity.rs latest_owned_outcome
    latestOwnedOutcome: Effect.fn("LiveActivityStore.latestOwnedOutcome")((conversation) =>
      Sql.scalarOptional(
        "latestOwnedOutcome",
        Schema.String,
        sql`SELECT json_extract(payload_json,'$.event.data.state') AS value FROM cupola_events WHERE json_extract(payload_json,'$.conversationId')=${conversation} AND json_extract(payload_json,'$.event.type')='message_state' ORDER BY rowid DESC LIMIT 1`,
      ),
    ),
  });
});

export const layer = Layer.effect(LiveActivityStore, make);
