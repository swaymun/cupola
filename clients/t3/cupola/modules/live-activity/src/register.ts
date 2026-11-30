/**
 * `POST /api/v1/push/live-activity`: the phone's word about its one card, signed over its pairing
 * and forwarded to the Worker, which owns the tokens and the dismissal gate.
 *
 * Ported from crates/wonderd/src/live_activity.rs (`Registration`, `register`). The signed action
 * check it calls (crates/wonderd/src/lib.rs `verify_signed_action`, `action_body_sha256`) is the
 * relay module's (`@cupola/module-relay/signedAction`), the host's one copy.
 */
import {
  actionBodySha256,
  makeVerifySignedAction,
  type SignedActionFields,
  signedActionFields,
} from "@cupola/module-relay/signedAction";
import { Decode, Http, type Router, Serde } from "@cupola/module-rpc-core";
import { LiveActivity as LiveActivityStore } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { LiveActivityHub } from "./hub.ts";
import { asBool, send, valueField } from "./report.ts";

export const ROUTE = "/api/v1/push/live-activity";

/** crates/wonderd/src/live_activity.rs Registration */
export interface Registration {
  /**
   * `update` (a running activity's token), `start` (push-to-start), `ended` (that activity ended
   * on the phone: forget its token), `dismissed` (the owner swiped the card away) or `foreground`
   * (the owner opened Cupola again). An empty `update` or `start` token turns Live Activities off.
   */
  readonly kind: string;
  /** Hex APNs token; empty for `dismissed`, `foreground` and turning off. */
  readonly token: string;
  readonly action: SignedActionFields;
}

/** `Registration` on the wire: `kind`, `token` and the signed action's fields, and no other key. */
export const Registration: Decode.De<Registration> = Decode.map(
  Decode.flattened({ kind: Schema.String, token: Schema.String }, signedActionFields),
  ({ kind, token, flat }) => ({ kind, token, action: flat }),
);

/**
 * crates/wonderd/src/live_activity.rs register. Replies with the combined state when a token
 * registers, so the phone paints it at once.
 */
export const register = Effect.fn("liveActivity.register")(function* ({ request, authority }: Router.RouteContext) {
  // Extractors in order: `Extension<AuthenticatedDevice>`, then `Json<Registration>`.
  const device = authority.device;
  if (device === undefined) return Http.missingExtension("wonderd::AuthenticatedDevice");
  const body = Http.jsonBody(request, Registration);
  if (Result.isFailure(body)) return body.failure;
  const registration = body.success;
  const hub = yield* LiveActivityHub;
  const store = yield* LiveActivityStore.LiveActivityStore;
  const { kind, token } = registration;
  const stateOnly = kind === "dismissed" || kind === "foreground";
  // `token.len()` is bytes; every accepted token is ASCII hex, so its bytes are its characters.
  const validToken = stateOnly ? token === "" : token === "" || /^[0-9a-fA-F]{32,512}$/.test(token);
  if (
    !["update", "start", "ended", "dismissed", "foreground"].includes(kind) ||
    !validToken ||
    (kind === "ended" && token === "")
  ) {
    return Http.status(400);
  }
  const verifySignedAction = yield* makeVerifySignedAction;
  const verified = yield* verifySignedAction(
    device,
    "push.liveActivity",
    ROUTE,
    actionBodySha256([kind, token]),
    registration.action,
    "active",
  );
  if (Result.isFailure(verified)) return Http.text(401, verified.failure);
  const targets = yield* Effect.result(store.liveActivityRegistrations);
  if (Result.isFailure(targets)) return Http.status(503);
  const target = targets.success.find((candidate) => candidate.deviceId === device.deviceId);
  if (target === undefined) {
    // Live Activities follow the Mac only with notifications on.
    return Http.text(409, "Turn on notifications for this computer to keep Live Activities current.");
  }
  const forwarded: Serde.Writable =
    token === "" ? (kind === "update" || kind === "start" ? { kind: "off" } : { kind }) : { kind, token };
  const sent = yield* send(target, "activity-state", forwarded);
  if (sent._tag !== "Delivered") return Http.status(503);
  // A new card stores rows now: report this Mac's chats again at once.
  if (kind === "update" || kind === "start") {
    hub.reported.delete(target.registrationId);
    hub.wake.notifyOne();
  }
  const reply = sent.reply;
  const answer: { [key: string]: Serde.Writable } = {
    registered: !stateOnly && (asBool(valueField(reply, "registered")) ?? false),
  };
  if (asBool(valueField(reply, "dismissed")) === true && kind === "update") answer.dismissed = true;
  const state = valueField(reply, "state");
  if (state !== null) answer.state = state;
  return Http.jsonValue(200, answer);
});
