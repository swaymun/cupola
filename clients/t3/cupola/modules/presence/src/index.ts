/**
 * Cupola's `presence` module: a device's signed presence report, so a computer stops pushing to
 * a phone that is looking at the chat.
 *
 * Ported from crates/wonderd/src/push.rs (`Presence`, `presence`). The signature check is the
 * relay module's (`@cupola/module-relay/signedAction`); the table is `@cupola/store` `Push`.
 */
import { actionBodySha256, makeVerifySignedAction, signedActionFields } from "@cupola/module-relay/signedAction";
import { Decode, Http, Router } from "@cupola/module-rpc-core";
import { Push } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/**
 * crates/wonderd/src/push.rs Presence. `conversationId` is the conversation open on screen while
 * in the foreground ("" for none): only that conversation stays quiet. Older phones omit it and
 * keep the whole computer quiet while in the foreground.
 */
export const Presence = Decode.flattened(
  {
    state: Schema.String,
    conversationId: Decode.option(Schema.String),
  },
  signedActionFields,
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* Router.HostRouter;
    const store = yield* Push.PushStore;
    const verifySignedAction = yield* makeVerifySignedAction;

    // crates/wonderd/src/push.rs presence
    yield* router.add({
      method: "POST",
      path: "/api/v1/push/presence",
      handler: Effect.fn("presence.presence")(function* (context: Router.RouteContext) {
        const device = context.authority.device;
        if (device === undefined) return Http.missingExtension("wonderd::AuthenticatedDevice");
        const body = Http.jsonBody(context.request, Presence);
        if (Result.isFailure(body)) return body.failure;
        const request = body.success;
        const conversation = Option.fromUndefinedOr(request.conversationId);
        if (
          !(request.state === "foreground" || request.state === "background") ||
          Option.match(conversation, {
            onNone: () => false,
            onSome: (id) => Buffer.byteLength(id, "utf8") > 256 || /\p{Cc}/u.test(id),
          })
        ) {
          return Http.status(400);
        }
        const verified = yield* verifySignedAction(
          device,
          "push.presence",
          "/api/v1/push/presence",
          actionBodySha256(
            Option.match(conversation, {
              onNone: () => [request.state],
              onSome: (id) => [request.state, id],
            }),
          ),
          request.flat,
          "active",
        );
        if (Result.isFailure(verified)) return Http.text(401, verified.failure);
        const updated = yield* Effect.result(
          store.pushPresence(
            device.deviceId,
            request.state === "foreground",
            conversation,
            // Within a minute of now (checked above), so exact as a number.
            Number(request.flat.issuedAtMs ?? 0n),
            yield* Clock.currentTimeMillis,
          ),
        );
        return Result.isSuccess(updated) ? Http.jsonValue(200, { updated: true }) : Http.status(503);
      }),
    });
  }),
);
