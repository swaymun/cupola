/**
 * Sending: what a queued delivery says, the one HTTP attempt it gets per claim, and the loop that
 * drains revocations and the outbox. Ported from crates/wonderd/src/push.rs (`delivery_preview`,
 * `deliver_push`, `spawn`, `verify_account_registration`, `store_verified_registration`) and the
 * part of crates/wonder-store/src/push.rs `push_preview` that does not read Rust's chat tables.
 */
import { Http, State } from "@cupola/module-rpc-core";
import { HostName, Push, Sync } from "@cupola/store";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { encryptPreview, type PushPreview } from "./preview.ts";
import { buildRequest, PushTransport } from "./transport.ts";

/** crates/wonderd/src/computer_sessions.rs TAKEOVER_PUSH_PREFIX */
export const TAKEOVER_PUSH_PREFIX = "external:computer-takeover:";
/** crates/wonder-store/src/computer_sessions.rs HOST_VIEW_CONVERSATION_ID */
export const HOST_VIEW_CONVERSATION_ID = "wonder-host-view";
/** The source keys of runs and requests in Cupola's own chats (T3's threads), after `external:`. */
export const T3_SOURCE_PREFIX = "t3:";

/** What the notification's words are read from could not be read (Rust: `sqlx::Error`). */
export class PushPreviewUnavailable extends Schema.TaggedError<PushPreviewUnavailable>()(
  "PushPreviewUnavailable",
  { reason: Schema.String },
) {}

/**
 * What `push_preview` and `delivery_preview` read outside the push tables. In Rust these were
 * chat tables and other groups' state; here the thread shell subscriber (`shell.ts`) answers for
 * chats, and the groups that are not ported yet answer "nothing".
 */
export class PushSources extends Context.Service<
  PushSources,
  {
    /** `chat_notification_level(conversation) == Mute` */
    readonly muted: (conversationId: string) => Effect.Effect<boolean, PushPreviewUnavailable>;
    /** The chat's title, as the phone lists it. */
    readonly title: (conversationId: string) => Effect.Effect<Option.Option<string>, PushPreviewUnavailable>;
    /** The reply an intent was recorded with (`push_intents.preview_body`). */
    readonly reply: (sourceKey: string) => Effect.Effect<Option.Option<string>, PushPreviewUnavailable>;
    /** crates/wonderd/src/computer_sessions.rs takeover_push_preview: title and body, while it still stands. */
    readonly takeoverPreview: (sourceKey: string) => Effect.Effect<Option.Option<readonly [string, string]>>;
    /** crates/wonderd/src/mac_dialogs.rs snapshot()["count"] */
    readonly macDialogCount: Effect.Effect<number>;
  }
>()("@cupola/module-push/delivery/PushSources") {}

const parseJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));

/** `value.trim()` as Rust trims (Unicode White_Space). */
const rustTrim = (value: string): string =>
  value.replace(/^[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, "");

/** Label and body of a notification about a run or request in one of Cupola's own chats. */
function ownChatWords(external: string, kind: string, reply: Option.Option<string>): readonly [string, string] {
  if (external.includes(":approval:")) return ["Approval requested", ""];
  if (external.includes(":question:")) return ["Question", ""];
  if (kind === "completed") {
    return ["", Option.match(reply, { onNone: () => "A reply finished.", onSome: Push.plainReply })];
  }
  if (external.endsWith(":uncertain")) {
    return ["Needs attention", "This task ended, but Cupola couldn't tell how. Open Cupola to review it."];
  }
  return ["Needs attention", "This task could not finish. Open Cupola to review it."];
}

/** Registration: the account check and the store, as the `register` route uses them. */
export const makeRegistration = Effect.gen(function* () {
  const store = yield* Push.PushStore;
  const transport = yield* PushTransport;

  /**
   * crates/wonderd/src/push.rs verify_account_registration. Push belongs to a Cupola account: the
   * service must confirm that this registration exists and was enrolled by a signed-in account
   * session (`{"id": id, "account": true}`) before the computer stores its capability. An older
   * or self-hosted service without accounts is refused.
   */
  const verifyAccountRegistration = Effect.fn("push.verifyAccountRegistration")(function* (
    endpoint: string,
    id: string,
    senderSecret: string,
  ) {
    // The computer never accepts an unproven or caller-selected service endpoint.
    const request = buildRequest(`${endpoint}/v1/registrations/${id}/status`, senderSecret, {});
    if (Option.isNone(request)) return false;
    const answer = yield* transport.execute(request.value, true);
    if (Option.isNone(answer) || answer.value.status !== 200 || Option.isNone(answer.value.body)) return false;
    const body = parseJson(answer.value.body.value);
    if (Option.isNone(body) || typeof body.value !== "object" || body.value === null) return false;
    const fields = body.value as { readonly id?: unknown; readonly account?: unknown };
    return fields.id === id && fields.account === true;
  });

  /** crates/wonderd/src/push.rs store_verified_registration */
  const storeVerifiedRegistration = Effect.fn("push.storeVerifiedRegistration")(function* (
    deviceId: string,
    endpoint: string,
    id: string,
    senderSecret: string,
    previewKey: Option.Option<string>,
  ) {
    if (!(yield* verifyAccountRegistration(endpoint, id, senderSecret))) {
      return Http.text(503, "Push registration could not be verified with a Cupola account.");
    }
    const registered = yield* Effect.result(store.registerPush(deviceId, id, endpoint, senderSecret));
    if (Result.isFailure(registered)) return Http.status(409);
    if (Option.isSome(previewKey)) {
      const keyed = yield* Effect.result(store.registerPushPreview(deviceId, id, previewKey.value));
      if (Result.isFailure(keyed)) return Http.status(409);
    }
    return Http.jsonValue(200, { registered: true });
  });

  return { verifyAccountRegistration, storeVerifiedRegistration };
});

export const makeDelivery = Effect.gen(function* () {
  const store = yield* Push.PushStore;
  const sync = yield* Sync.SyncStore;
  const hostNames = yield* HostName.HostNameStore;
  const state = yield* State.HostState;
  const config = yield* State.HostConfig;
  const transport = yield* PushTransport;
  const sources = yield* PushSources;

  /**
   * crates/wonder-store/src/push.rs push_preview, for the intents this host can make: work outside
   * Cupola (`external:claude:…`, `external:codex:…`), a computer notice, and runs and requests of
   * Cupola's own chats (`external:t3:…`). None when the content is gone.
   */
  const pushPreview = Effect.fn("push.pushPreview")(function* (delivery: Push.PushDelivery) {
    const found = yield* sources.title(delivery.conversationId);
    const chat = Option.match(found, { onNone: () => "", onSome: rustTrim });
    const title = chat === "" ? "Cupola" : chat;
    if (!delivery.sourceKey.startsWith("external:")) return Option.none<PushPreview>();
    const external = delivery.sourceKey.slice("external:".length);
    const stored = yield* sources.reply(delivery.sourceKey);
    const agent = external.startsWith("claude:") ? "Claude" : "Codex";
    let readThrough = Option.none<{ readonly hostEpoch: string; readonly sequence: number }>();
    let label: string;
    let body: string;
    if (external.startsWith(T3_SOURCE_PREFIX)) {
      [label, body] = ownChatWords(external, delivery.kind, stored);
    } else if (external.startsWith("mac-permission:")) {
      // Window observation belongs to the computer, never to this turn.
      label = "A Mac dialog needs you";
      body = "Open Computer in Cupola to view the dialog, or review it on your Mac.";
    } else if (external.endsWith(":failed")) {
      label = "Needs attention";
      body = `${agent} could not finish this task on your computer. Open Cupola to review it.`;
    } else if (external.endsWith(":ended")) {
      label = "Needs attention";
      body = `${agent} stopped on your computer, but Cupola couldn't tell whether the task finished. Open Cupola to review it.`;
    } else if (delivery.kind === "attention") {
      label = "Waiting on your computer";
      body = `${agent} is asking for permission or an answer on your computer. Respond there to continue.`;
    } else {
      // The reply is in the agent's own history, not a Cupola event: it is read once the phone
      // has seen everything the host had recorded when this notification was made.
      const sequence = yield* sync
        .committedSequence(state.hostEpoch)
        .pipe(Effect.mapError((cause) => new PushPreviewUnavailable({ reason: cause.message })));
      readThrough = Option.some({ hostEpoch: state.hostEpoch, sequence });
      label = "";
      body = Option.match(stored, {
        onNone: () => `${agent} finished replying on your computer.`,
        onSome: Push.plainReply,
      });
    }
    const macDialog = delivery.sourceKey.startsWith("external:mac-permission:");
    const full = macDialog ? label : label === "" ? title : `${Push.excerpt(title, 100)} · ${label}`;
    const preview: PushPreview = {
      conversationId: macDialog ? HOST_VIEW_CONVERSATION_ID : delivery.conversationId,
      approval: Option.none(),
      question: Option.none(),
      readThrough,
      title: Push.excerpt(full, 160),
      body: Push.excerpt(rustTrim(body) === "" ? "Open Cupola to review this request." : body, 1000),
      open: Option.none(),
    };
    return Option.some(preview);
  });

  /**
   * crates/wonderd/src/push.rs delivery_preview. The real transport preparation boundary:
   * cancelled computer snapshots never become alerts, and their content always addresses the
   * computer.
   */
  const deliveryPreview = Effect.fn("push.deliveryPreview")(function* (delivery: Push.PushDelivery) {
    // Recheck after distribution: a mute also applies to retries already queued.
    if (yield* sources.muted(delivery.conversationId)) return Option.none<PushPreview>();
    const found = yield* pushPreview(delivery);
    if (Option.isNone(found)) return found;
    const preview = found.value;
    if (delivery.sourceKey.startsWith(TAKEOVER_PUSH_PREFIX)) {
      const takeover = yield* sources.takeoverPreview(delivery.sourceKey);
      if (Option.isNone(takeover)) return Option.none<PushPreview>();
      return Option.some({ ...preview, title: takeover.value[0], body: takeover.value[1] });
    }
    if (delivery.sourceKey.startsWith("external:mac-permission:computer:")) {
      const count = yield* sources.macDialogCount;
      if (count === 0) return Option.none<PushPreview>();
      const chosen = yield* Effect.result(hostNames.hostName);
      const name =
        Result.isSuccess(chosen) && Option.isSome(chosen.success) ? chosen.success.value : config.systemHostName;
      return Option.some({
        ...preview,
        title: name,
        body: `${count} ${count === 1 ? "dialog" : "dialogs"} waiting`,
        conversationId: HOST_VIEW_CONVERSATION_ID,
      });
    }
    return Option.some(preview);
  });

  /**
   * crates/wonder-store/src/push.rs begin_push_attempt with the check the Rust statement made
   * against the chat tables and the store's port left to this module: a muted chat is refused.
   */
  const beginPushAttempt = Effect.fn("push.beginPushAttempt")(function* (delivery: Push.PushDelivery) {
    const muted = yield* Effect.result(sources.muted(delivery.conversationId));
    if (Result.isFailure(muted) || muted.success) return Option.none<Push.PushAttempt>();
    const begun = yield* Effect.result(store.beginPushAttempt(delivery));
    return Result.isSuccess(begun) ? begun.success : Option.none<Push.PushAttempt>();
  });

  /** crates/wonderd/src/push.rs deliver_push */
  const deliverPush = Effect.fn("push.deliverPush")(function* (delivery: Push.PushDelivery) {
    const prepared = yield* Effect.result(deliveryPreview(delivery));
    if (Result.isFailure(prepared)) {
      yield* Effect.ignore(store.finishPushClaim(delivery, "pending"));
      return;
    }
    if (Option.isNone(prepared.success)) {
      yield* Effect.ignore(store.finishPushClaim(delivery, "cancelled"));
      return;
    }
    const preview = prepared.success.value;
    const encrypted = Option.flatMap(delivery.previewKey, (key) =>
      encryptPreview(key, delivery.registrationId, delivery.routeId, delivery.id, preview, state.hostInstallationId),
    );
    const request = buildRequest(`${delivery.endpoint}/v1/registrations/${delivery.registrationId}/send`, delivery.senderSecret, {
      eventId: delivery.id,
      routeId: delivery.routeId,
      kind: delivery.kind,
      ...(Option.isSome(encrypted) ? { preview: encrypted.value } : {}),
    });
    if (Option.isNone(request)) {
      yield* Effect.ignore(store.finishPushClaim(delivery, "pending"));
      return;
    }
    const begun = yield* beginPushAttempt(delivery);
    if (Option.isNone(begun)) return;
    const attempt = begun.value;
    const answer = yield* transport.execute(request.value, false);
    const status = Option.match(answer, { onNone: () => 0, onSome: (got) => got.status });
    let outcome: string;
    if (status >= 200 && status < 300) outcome = "delivered";
    else if (status === 410) {
      // /send reports 410 registration_gone for a missing registration or an invalid APNs
      // token. No delivery can use that capability again.
      yield* Effect.ignore(store.retirePushRegistration(attempt));
      return;
    } else if ([400, 401, 403, 404, 409].includes(status)) outcome = "failed";
    else if (attempt.attempts >= 5) outcome = "failed";
    else outcome = "pending";
    yield* Effect.ignore(store.finishPushAttempt(attempt, outcome));
  });

  /** One turn of the loop in crates/wonderd/src/push.rs spawn. */
  const tick = Effect.gen(function* () {
    // Revocation remains queued across restart and takes priority.
    const revocation = yield* Effect.result(store.nextPushRevocation);
    if (Result.isSuccess(revocation) && Option.isSome(revocation.success)) {
      const record = revocation.success.value;
      const request = buildRequest(`${record.endpoint}/v1/registrations/${record.id}/revoke`, record.senderSecret, {});
      if (Option.isSome(request)) {
        const answer = yield* transport.execute(request.value, false);
        if (Option.isSome(answer)) {
          const status = answer.value.status;
          if ((status >= 200 && status < 300) || status === 410) {
            yield* Effect.ignore(store.finishPushRevocation(record.id));
          }
        }
      }
    }
    const distributed = yield* Effect.result(store.distributePush);
    if (Result.isFailure(distributed)) return;
    for (let sent = 0; sent < 10; sent += 1) {
      const next = yield* Effect.result(store.nextPush);
      if (Result.isFailure(next) || Option.isNone(next.success)) break;
      yield* deliverPush(next.success.value);
    }
  });

  return { pushPreview, deliveryPreview, beginPushAttempt, deliverPush, tick };
});

export type Delivery = Effect.Success<typeof makeDelivery>;

/** crates/wonderd/src/push.rs spawn: `tokio::time::interval(Duration::from_secs(3))`, first tick at once. */
export const LOOP_INTERVAL = Duration.seconds(3);
