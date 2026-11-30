/**
 * Cupola's `computer-screens` module: what can be shown. The window and simulator sources the
 * phone's picker lists (asked of one persistent helper worker), the browser permission prompt,
 * and the remote screens agents share with `wonder_stream_screen` (allow, decline, stop, frame).
 *
 * Ported from crates/wonderd/src/computer_sessions.rs (`simulator_sources` … `discover_sources`,
 * the remote screen routes) and crates/wonderd/src/thread_tools/stream.rs (`Streams`). It serves
 * over `computer-sessions`'s state (`layerStateLive`: the configuration, the helper's environment,
 * the daemon log) and keeps its own (`ScreensState`).
 */
import { layerStateLive, loggingRefusals, State as ComputerState } from "@cupola/module-computer-sessions";
import { Http, Router } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as Screens from "./screens.ts";
import { layer as layerScreens, type Screens as ScreensShape, ScreensState } from "./state.ts";

export * as Discovery from "./discovery.ts";
export * as Permissions from "./permissions.ts";
export * as Screens from "./screens.ts";
export * as State from "./state.ts";
export * as Streams from "./streams.ts";

type Handler = (context: Router.RouteContext) => Effect.Effect<Http.HostResponse>;

/** A handler that takes the path's `{id}`, as axum's `Path<String>`. */
const withId =
  (handle: (id: string, context: Router.RouteContext) => Effect.Effect<Http.HostResponse>): Handler =>
  (context) => {
    const id = Router.pathParam(context, "id");
    return Result.isFailure(id) ? Effect.succeed(id.failure) : handle(id.success, context);
  };

export const addRoutes = Effect.fn("computerScreens.addRoutes")(function* (
  state: ComputerState.AppState,
  screens: ScreensShape,
) {
  const host = yield* Router.HostRouter;
  // Refusals are written to the host's log too (computer-sessions `loggingRefusals`).
  const router = { add: (route: Router.Route) => host.add(loggingRefusals(route)) };
  // A host that only answers as a Mac (the browser tests' seam) never runs `open` (screens.ts `testOpener`).
  const opener = Screens.testOpener(state.config);
  if (opener !== undefined) screens.openSettings = opener;
  yield* router.add({
    method: "GET",
    path: "/api/v1/computer/sources/windows",
    handler: ({ request, authority }) => {
      const query = Screens.windowSourceQuery(request.query);
      return Result.isFailure(query)
        ? Effect.succeed(query.failure)
        : Screens.windowSources(state, screens, authority.device, query.success);
    },
  });
  yield* router.add({
    method: "GET",
    path: "/api/v1/computer/sources/simulators",
    handler: ({ authority }) => Screens.simulatorSources(state, screens, authority.device),
  });
  yield* router.add({
    method: "POST",
    path: "/api/v1/computer/sources/windows/browser-permission",
    handler: ({ authority }) => Screens.askBrowserPermission(state, screens, authority.device),
  });
  yield* router.add({
    method: "GET",
    path: "/api/v1/computer/permissions",
    handler: ({ authority }) => Screens.permissionsStatus(state.config, authority),
  });
  yield* router.add({
    method: "POST",
    path: "/api/v1/computer/permissions/{permission}/open",
    handler: (context) => {
      const permission = Router.pathParam(context, "permission");
      return Result.isFailure(permission)
        ? Effect.succeed(permission.failure)
        : Screens.openPermission(state.config, screens, context.authority, permission.success);
    },
  });
  yield* router.add({
    method: "GET",
    path: "/api/v1/computer/streams",
    handler: ({ authority }) => Screens.remoteStreams(screens, authority.device),
  });
  yield* router.add({
    method: "POST",
    path: "/api/v1/computer/streams/{id}/allow",
    handler: withId((id, { authority }) => Screens.allowRemoteStream(screens, authority.device, id)),
  });
  yield* router.add({
    method: "POST",
    path: "/api/v1/computer/streams/{id}/decline",
    handler: withId((id, { authority }) => Screens.declineRemoteStream(screens, authority.device, id)),
  });
  yield* router.add({
    method: "POST",
    path: "/api/v1/computer/streams/{id}/stop",
    handler: withId((id, { authority }) => Screens.stopRemoteStream(screens, authority.device, id)),
  });
  yield* router.add({
    method: "GET",
    path: "/api/v1/computer/streams/{id}/frame",
    handler: withId((id, { request, authority }) => {
      const query = Screens.remoteFrameQuery(request.query);
      return Result.isFailure(query)
        ? Effect.succeed(query.failure)
        : Screens.remoteStreamFrame(screens, authority.device, id, query.success);
    }),
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* addRoutes(yield* ComputerState.ComputerState, yield* ScreensState);
  }),
).pipe(Layer.provide(Layer.merge(layerStateLive, layerScreens)));
