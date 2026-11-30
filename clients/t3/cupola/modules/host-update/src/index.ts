/**
 * Cupola's `host-update` module: restarting the host for an update: what would be interrupted,
 * the durable pause, cancel, and continuations after restart.
 *
 * `layer` adds `GET /api/v1/host/update/work`, `POST /api/v1/host/update/prepare` and
 * `POST /api/v1/host/update/cancel` (RPC `update.work`, `update.prepare`, `update.cancel`, which
 * rpc-core routes here). Ported from crates/wonderd/src/update_admission.rs (routes, lease,
 * barrier) and the parts of update_handoff.rs that are not the Rust host's own chat runtime;
 * see handoff.ts for the seam the chat runtime plugs into. Cupola's own releases (the feed, the
 * check, the verified download `cupola update` installs) are release.ts; `GET /api/v1/host/update`
 * is updateRoute.ts.
 */
import { Decode, Http, Router, State } from "@cupola/module-rpc-core";
import { ComputerSessions } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { admitsWork, makeUpdateAdmission, type UpdateAdmissionShape } from "./admission.ts";
import { layerNoChatRuntime, UpdateWork, UpdateWorkUnavailable } from "./handoff.ts";
import { layerUpdateRoute } from "./updateRoute.ts";

export * from "./admission.ts";
export * from "./handoff.ts";
export * as Release from "./release.ts";
export * from "./updateRoute.ts";
export * as Install from "./install.ts";

/** The host's one admission (Rust: `AppState::update_admission`). */
export class UpdateAdmission extends Context.Service<UpdateAdmission, UpdateAdmissionShape>()(
  "@cupola/module-host-update/UpdateAdmission",
) {}

/** The admission over the chat runtime (`UpdateWork`) and the store's computer-sharing check. */
export const layerAdmission = Layer.effect(
  UpdateAdmission,
  Effect.gen(function* () {
    const work = yield* UpdateWork;
    const store = yield* ComputerSessions.ComputerSessionStore;
    const state = yield* State.HostState;
    return yield* makeUpdateAdmission(
      work,
      store
        .hasUnsafeUpdateWork(state.hostInstallationId)
        .pipe(Effect.mapError((error) => new UpdateWorkUnavailable({ reason: error.message }))),
    );
  }),
);

/**
 * crates/wonderd/src/update_admission.rs guard_new_work: a request that admits new work waits for
 * the barrier and is refused while an update holds its lease; anything else passes. The routes
 * that admit work (`admitsWork`) call this around their handler.
 */
export const guardNewWork = <E, R>(
  admission: UpdateAdmissionShape,
  method: string,
  path: string,
  next: Effect.Effect<Http.HostResponse, E, R>,
): Effect.Effect<Http.HostResponse, E, R> => {
  if (!admitsWork(method, path)) return next;
  return Effect.flatMap(admission.claimGuard, (guard) =>
    Option.match(guard, {
      onNone: () => Effect.succeed(Http.text(409, "Cupola is preparing to update. Try again shortly.")),
      onSome: (release) => Effect.ensuring(next, release),
    }),
  );
};

const HYPHENATED = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** `uuid::Uuid::parse_str(text).is_ok()`: simple, hyphenated, braced or URN form. */
export function isUuid(text: string): boolean {
  if (/^[0-9a-fA-F]{32}$/.test(text) || HYPHENATED.test(text)) return true;
  if (text.length === 38 && text.startsWith("{") && text.endsWith("}")) return HYPHENATED.test(text.slice(1, -1));
  return text.length === 45 && text.startsWith("urn:uuid:") && HYPHENATED.test(text.slice(9));
}

/** crates/wonderd/src/update_admission.rs UpdateRequest */
const UpdateRequest = Schema.Struct({
  requestId: Schema.String,
  consentedRunning: Decode.option(Decode.U64),
});

const NOT_A_UUID = "requestId must be a UUID";

export const layerRoutes = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* Router.HostRouter;
    const admission = yield* UpdateAdmission;

    /** crates/wonderd/src/update_admission.rs prepare */
    const prepare: Router.Handler = Effect.fn("hostUpdate.prepare")(function* ({ request, authority }) {
      const body = Http.jsonBody(request, UpdateRequest);
      if (Result.isFailure(body)) return body.failure;
      if (!authority.localOwner) return Http.status(403);
      const { requestId, consentedRunning } = body.success;
      if (!isUuid(requestId)) return Http.text(400, NOT_A_UUID);
      const prepared = yield* Effect.result(admission.prepareConsentedUpdate(requestId, consentedRunning));
      if (Result.isFailure(prepared)) return Http.text(prepared.failure.status, prepared.failure.detail);
      const expiresAt = DateTime.formatIso(DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 60_000));
      return Http.json(200, { ready: true, requestId, expiresAt });
    });

    /**
     * crates/wonderd/src/update_admission.rs work: what a restart would interrupt, without pausing
     * anything, so `wonder update` can ask first.
     */
    const work: Router.Handler = Effect.fn("hostUpdate.work")(function* ({ authority }) {
      if (!authority.localOwner) return Http.status(403);
      const running = yield* Effect.result(admission.runningReplies);
      const blocked = yield* Effect.result(admission.hasUnsafeUpdateWork);
      if (Result.isFailure(running) || Result.isFailure(blocked)) return Http.status(503);
      return Http.json(200, { running: running.success, blocksUpdate: blocked.success });
    });

    /** crates/wonderd/src/update_admission.rs cancel */
    const cancel: Router.Handler = Effect.fn("hostUpdate.cancel")(function* ({ request, authority }) {
      const body = Http.jsonBody(request, UpdateRequest);
      if (Result.isFailure(body)) return body.failure;
      if (!authority.localOwner) return Http.status(403);
      if (!isUuid(body.success.requestId)) return Http.text(400, NOT_A_UUID);
      if (!(yield* admission.cancelLease(body.success.requestId))) return Http.status(409);
      return Http.status(204);
    });

    yield* router.add({ method: "POST", path: "/api/v1/host/update/prepare", handler: prepare });
    yield* router.add({ method: "POST", path: "/api/v1/host/update/cancel", handler: cancel });
    yield* router.add({ method: "GET", path: "/api/v1/host/update/work", handler: work });
  }),
);

/**
 * The routes over one admission, with no chat runtime wired in yet (`layerNoChatRuntime`), and
 * `GET /api/v1/host/update` (updateRoute.ts) over the host's own environment.
 */
export const layer = Layer.merge(
  layerRoutes.pipe(Layer.provide(layerAdmission), Layer.provide(layerNoChatRuntime)),
  layerUpdateRoute(),
);
