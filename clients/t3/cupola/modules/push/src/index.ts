/**
 * Cupola's `push` module: push notifications: config, registration, revocation, routes, the
 * preview encryption, the sending loop, and where notifications come from.
 *
 * `layerRoutes` adds the group's four routes. `layerSending` runs the loop that sends what is
 * queued, and the subscription to T3's thread shell that queues a notification when a chat's run
 * ends or needs the owner (`shell.ts`). `layer` is both. Ported from crates/wonderd/src/push.rs
 * and external_push.rs; the tables are `@cupola/store` `Push`.
 */
import {
  actionBodySha256,
  makeVerifySignedAction,
  SignedActionFields,
  signedActionFields,
} from "@cupola/module-relay/signedAction";
import { Decode, Http, Router } from "@cupola/module-rpc-core";
import { Push } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as ServerConfig from "t3/src/config.ts";

import * as Config from "./config.ts";
import { LOOP_INTERVAL, makeDelivery, makeRegistration, PushSources } from "./delivery.ts";
import * as MacDialogCount from "./macDialogCount.ts";
import { ShellDirectory, type ShellPush } from "./shell.ts";
import { runShellClient } from "./shellClient.ts";
import { layerFetch, PushTransport } from "./transport.ts";

export * as Config from "./config.ts";
export * as Delivery from "./delivery.ts";
export * as External from "./external.ts";
export * as MacDialogCount from "./macDialogCount.ts";
export * as Preview from "./preview.ts";
export * as PromptLog from "./promptLog.ts";
export * as Shell from "./shell.ts";
export * as Transport from "./transport.ts";

/** axum `Extension<AuthenticatedDevice>`: only a paired device's own request has one. */
export const requireDevice = (context: Router.RouteContext): Http.Extracted<Http.AuthenticatedDevice> =>
  context.authority.device === undefined
    ? Result.fail(Http.missingExtension("wonderd::AuthenticatedDevice"))
    : Result.succeed(context.authority.device);

/** crates/wonderd/src/push.rs Registration */
const Registration = Decode.flattened(
  {
    id: Schema.String,
    senderSecret: Schema.String,
    previewKey: Decode.option(Schema.String),
  },
  signedActionFields,
);

export interface RouteOptions {
  /** The host's environment, read on every call as the Rust host reads it. */
  readonly env?: () => Config.Env;
}

const transportOrFetch = Effect.map(Effect.serviceOption(PushTransport), (given) =>
  Option.isSome(given) ? Layer.succeed(PushTransport, given.value) : layerFetch,
);

export const layerRoutesWith = (options: RouteOptions = {}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* Router.HostRouter;
      const store = yield* Push.PushStore;
      const verifySignedAction = yield* makeVerifySignedAction;
      const env = options.env ?? (() => process.env);
      const registration = yield* makeRegistration.pipe(Effect.provide(yield* transportOrFetch));

      // crates/wonderd/src/push.rs config
      yield* router.add({
        method: "GET",
        path: "/api/v1/push/config",
        handler: () => Effect.sync(() => Http.jsonValue(200, Config.configuration(env()))),
      });

      // crates/wonderd/src/push.rs register
      yield* router.add({
        method: "POST",
        path: "/api/v1/push/registration",
        handler: Effect.fn("push.register")(function* (context: Router.RouteContext) {
          const device = requireDevice(context);
          if (Result.isFailure(device)) return device.failure;
          const body = Http.jsonBody(context.request, Registration);
          if (Result.isFailure(body)) return body.failure;
          const request = body.success;
          const endpoint = Config.endpoint(env());
          if (Option.isNone(endpoint)) return Http.status(503);
          const previewKey = Option.fromUndefinedOr(request.previewKey);
          if (
            !Config.isUuid(request.id) ||
            Option.match(previewKey, {
              onNone: () => false,
              onSome: (key) =>
                Option.match(Config.decodeBase64Url(key), { onNone: () => true, onSome: (bytes) => bytes.length !== 32 }),
            }) ||
            Buffer.byteLength(request.senderSecret, "utf8") !== 43 ||
            !/^[A-Za-z0-9_-]*$/.test(request.senderSecret)
          ) {
            return Http.status(400);
          }
          const verified = yield* verifySignedAction(
            device.success,
            "push.register",
            "/api/v1/push/registration",
            actionBodySha256(
              Option.match(previewKey, {
                onNone: () => [request.id, request.senderSecret],
                onSome: (key) => [request.id, request.senderSecret, key],
              }),
            ),
            request.flat,
            "active",
          );
          if (Result.isFailure(verified)) return Http.text(401, verified.failure);
          return yield* registration.storeVerifiedRegistration(
            device.success.deviceId,
            endpoint.value,
            request.id,
            request.senderSecret,
            previewKey,
          );
        }),
      });

      // crates/wonderd/src/push.rs revoke
      yield* router.add({
        method: "POST",
        path: "/api/v1/push/revoke",
        handler: Effect.fn("push.revoke")(function* (context: Router.RouteContext) {
          const device = requireDevice(context);
          if (Result.isFailure(device)) return device.failure;
          const body = Http.jsonBody(context.request, SignedActionFields);
          if (Result.isFailure(body)) return body.failure;
          const verified = yield* verifySignedAction(
            device.success,
            "push.revoke",
            "/api/v1/push/revoke",
            actionBodySha256([]),
            body.success,
            "active",
          );
          if (Result.isFailure(verified)) return Http.text(401, verified.failure);
          const revoked = yield* Effect.result(store.revokePush(device.success.deviceId));
          return Result.isSuccess(revoked) ? Http.jsonValue(200, { revoked: true }) : Http.status(503);
        }),
      });

      // crates/wonderd/src/push.rs route
      yield* router.add({
        method: "GET",
        path: "/api/v1/push/routes/{route}",
        handler: Effect.fn("push.route")(function* (context: Router.RouteContext) {
          const device = requireDevice(context);
          if (Result.isFailure(device)) return device.failure;
          const param = Router.pathParam(context, "route");
          if (Result.isFailure(param)) return param.failure;
          if (!Config.isUuid(param.success)) return Http.status(400);
          const found = yield* Effect.result(store.pushRoute(device.success.deviceId, param.success));
          if (Result.isFailure(found)) return Http.status(503);
          return Option.match(found.success, {
            onNone: () => Http.status(404),
            onSome: (conversationId) => Http.jsonValue(200, { conversationId }),
          });
        }),
      });
    }),
  );

export const layerRoutes = layerRoutesWith();

/**
 * What the shell subscriber knows, as `push_preview` asks for it, and the Mac dialog count group
 * `mac-dialogs` keeps; other groups' notices are not ported.
 */
export const directorySources = (
  directory: ShellDirectory,
  macDialogs: MacDialogCount.Cell = { count: () => 0 },
): PushSources["Service"] =>
  PushSources.of({
    // T3 has no per-chat notification level: nothing is muted.
    muted: Effect.fn("PushSources.muted")((_conversationId: string) => Effect.succeed(false)),
    title: Effect.fn("PushSources.title")((conversationId: string) => Effect.sync(() => directory.title(conversationId))),
    reply: Effect.fn("PushSources.reply")((sourceKey: string) => Effect.sync(() => directory.reply(sourceKey))),
    takeoverPreview: Effect.fn("PushSources.takeoverPreview")((_sourceKey: string) => Effect.succeedNone),
    macDialogCount: Effect.sync(() => macDialogs.count()),
  });

/** Records what the shell mapping decided: a new intent, or one whose reason ended before it was sent. */
export const applyShellPushes = (store: Push.PushStore["Service"], pushes: ReadonlyArray<ShellPush>) =>
  Effect.forEach(
    pushes,
    (push) =>
      Effect.ignore(
        push._tag === "Enqueue"
          ? store.enqueueExternalPush(push.sourceKey, push.conversationId, push.kind, push.body)
          : store.withdrawExternalPush(push.sourceKey),
      ),
    { discard: true },
  );

/**
 * crates/wonderd/src/push.rs spawn, and the source of intents for Cupola's own chats. Both run
 * for as long as the server does.
 */
export const layerSending = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Push.PushStore;
    const directory = new ShellDirectory();
    const given = yield* Effect.serviceOption(PushSources);
    const macDialogs = yield* MacDialogCount.MacDialogCount;
    const delivery = yield* makeDelivery.pipe(
      Effect.provide(yield* transportOrFetch),
      Effect.provideService(PushSources, Option.getOrElse(given, () => directorySources(directory, macDialogs))),
    );
    yield* Effect.forkScoped(Effect.repeat(delivery.tick, Schedule.fixed(LOOP_INTERVAL)));

    // T3's server in this process; absent in a module test, where nothing subscribes.
    const t3 = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    if (Option.isSome(t3)) {
      yield* Effect.forkScoped(
        runShellClient({
          port: t3.value.port,
          bootstrapSecret: t3.value.desktopBootstrapSecret,
          bootstrapToken: t3.value.desktopBootstrapToken,
          onItem: (item) => applyShellPushes(store, directory.apply(item)),
        }),
      );
    }
  }),
).pipe(Layer.provide(MacDialogCount.layer));

export const layer = Layer.mergeAll(layerRoutes, layerSending);
