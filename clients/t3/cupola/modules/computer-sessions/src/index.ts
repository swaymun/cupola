/**
 * Cupola's `computer-sessions` module: a paired device's live view of the computer. It opens a
 * view (one at a time per host), reads it, changes its quality or source, takes and gives back
 * control with a lease, relays input, and ends it; and it lists and declines agent takeover requests.
 * Which computer use an agent has is its own harness's (or the user's own MCP configuration's):
 * Cupola does not choose, inject or override it.
 *
 * The capture and input themselves stay in the existing helper (the Swift helper on macOS,
 * crates/wonderd/computer-helper on Linux and Windows): the host starts it and pipes JSON over
 * stdio, as the Rust host does. `supervisor.ts` is that conversation; `sessions.ts` the routes;
 * `wire.ts` the request and response shapes.
 *
 * Other modules build on this one: `computer-signaling` serves the signaling routes over the same
 * state (`layerStateLive`), and `computer-dock` opens apps with `Sessions.renewControl`.
 */
import { Decode, Http, Router } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as Sessions from "./sessions.ts";
import { type AppState, ComputerState, layerConfigFromEnv, layerState } from "./state.ts";
import * as Wire from "./wire.ts";

export * as Channel from "./channel.ts";
export * as Helper from "./helper.ts";
export * as LinuxDesktop from "./linuxDesktop.ts";
export * as Sessions from "./sessions.ts";
export * as SignalingState from "./signalingState.ts";
export * as State from "./state.ts";
export * as Supervisor from "./supervisor.ts";
export * as Wire from "./wire.ts";

/** The state of the running host: one supervisor, shared by every module that serves a computer view. */
export const layerStateLive = layerState.pipe(Layer.provide(layerConfigFromEnv));

type Handler = (context: Router.RouteContext) => Effect.Effect<Http.HostResponse>;

/** A handler that takes the path's `{id}`, as axum's `Path<String>`. */
const withId =
  (handle: (id: string, context: Router.RouteContext) => Effect.Effect<Http.HostResponse>): Handler =>
  (context) => {
    const id = Router.pathParam(context, "id");
    return Result.isFailure(id) ? Effect.succeed(id.failure) : handle(id.success, context);
  };

/** A handler that takes a JSON body after the path's id, as axum's `Json<T>`. */
const withBody =
  <T>(
    de: Decode.De<T>,
    handle: (id: string, body: T, context: Router.RouteContext) => Effect.Effect<Http.HostResponse>,
  ): Handler =>
  withId((id, context) => {
    const body = Http.jsonBody(context.request, de);
    return Result.isFailure(body) ? Effect.succeed(body.failure) : handle(id, body.success, context);
  });

/** A handler that takes `?generation=` after the path's id, as axum's `Query<GenerationQuery>`. */
const withGeneration =
  (
    handle: (id: string, query: Wire.GenerationQuery, context: Router.RouteContext) => Effect.Effect<Http.HostResponse>,
  ): Handler =>
  withId((id, context) => {
    const query = Wire.generationQuery(context.request.query);
    return Result.isFailure(query) ? Effect.succeed(query.failure) : handle(id, query.success, context);
  });

const decoder = new TextDecoder();

/**
 * A computer-view route whose refusals (any 4xx or 5xx) are also written to the host's log with
 * the route, the status and the host's own words, so a phone's "could not open computer view"
 * has its reason on the computer (FIX-HOST-LIVE). The answer itself is unchanged.
 */
export const loggingRefusals = (route: Router.Route): Router.Route => ({
  ...route,
  handler: (context) =>
    Effect.tap(route.handler(context), (response) =>
      response.status < 400
        ? Effect.void
        : Effect.logWarning("computer_view_refused").pipe(
            Effect.annotateLogs({
              route: `${route.method} ${route.path}`,
              status: response.status,
              reason: decoder.decode(response.body.subarray(0, 300)),
            }),
          ),
    ),
});

export const addRoutes = Effect.fn("computerSessions.addRoutes")(function* (state: AppState) {
  const host = yield* Router.HostRouter;
  const router = { add: (route: Router.Route) => host.add(loggingRefusals(route)) };
  const session = "/api/v1/computer/sessions/{id}";

  // crates/wonderd/src/computer_sessions.rs create
  yield* router.add({
    method: "POST",
    path: "/api/v1/computer/sessions",
    handler: ({ request, authority }) => {
      const body = Http.jsonBody(request, Wire.StartRequest);
      return Result.isFailure(body)
        ? Effect.succeed(body.failure)
        : Sessions.create(state, authority.device, body.success);
    },
  });
  yield* router.add({
    method: "GET",
    path: session,
    handler: withGeneration((id, query, { authority }) => Sessions.read(state, authority.device, id, query)),
  });
  yield* router.add({
    method: "DELETE",
    path: session,
    handler: withGeneration((id, query, { authority }) => Sessions.end(state, authority.device, id, query)),
  });
  yield* router.add({
    method: "POST",
    path: `${session}/quality`,
    handler: withBody(Wire.QualityRequest, (id, body, { authority }) =>
      Sessions.setQuality(state, authority.device, id, body),
    ),
  });
  yield* router.add({
    method: "POST",
    path: `${session}/admission`,
    handler: withBody(Wire.AdmissionRequest, (id, body, { authority }) =>
      Sessions.admit(state, authority.device, id, body),
    ),
  });
  yield* router.add({
    method: "POST",
    path: `${session}/control/acquire`,
    handler: withBody(Wire.AcquireControlRequest, (id, body, { authority }) =>
      Sessions.acquireControl(state, authority.device, id, body),
    ),
  });
  yield* router.add({
    method: "POST",
    path: `${session}/control/heartbeat`,
    handler: withBody(Wire.LeaseBindingRequest, (id, body, { authority }) =>
      Sessions.heartbeatControl(state, authority.device, id, body),
    ),
  });
  yield* router.add({
    method: "POST",
    path: `${session}/control/input`,
    handler: withBody(Wire.InputBatchRequest, (id, body, { authority }) =>
      Sessions.inputControl(state, authority.device, id, body),
    ),
  });
  yield* router.add({
    method: "POST",
    path: `${session}/control/release`,
    handler: withBody(Wire.LeaseBindingRequest, (id, body, { authority }) =>
      Sessions.releaseControl(state, authority.device, id, body),
    ),
  });
  yield* router.add({
    method: "POST",
    path: `${session}/control/resume`,
    handler: withBody(Wire.LeaseBindingRequest, (id, body, { authority }) =>
      Sessions.resumeControl(state, authority.device, id, body),
    ),
  });
  yield* router.add({
    method: "GET",
    path: "/api/v1/computer/takeover-requests",
    handler: ({ authority }) => Sessions.takeoverRequests(state, authority.device),
  });
  yield* router.add({
    method: "POST",
    path: "/api/v1/computer/takeover-requests/{id}/decline",
    handler: withId((id, { authority }) => Sessions.declineTakeover(state, authority.device, id)),
  });
});

export const layer = Layer.effectDiscard(Effect.flatMap(ComputerState, addRoutes)).pipe(
  Layer.provide(layerStateLive),
);
