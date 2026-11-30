/**
 * Cupola's `computer-dock` module: the phone's app launcher. The installed apps (a Mac's
 * Applications folders), the host's Dock (macOS reads the Dock's preferences; Linux and Windows
 * ask the computer helper), app icons, and opening an app in a view the phone controls.
 *
 * Ported from crates/wonderd/src/computer_apps.rs and the launcher handlers of
 * crates/wonderd/src/computer_sessions.rs. It serves over `computer-sessions`'s state
 * (`layerStateLive`) and renews control with its `Sessions.renewControl`.
 */
import { layerStateLive, loggingRefusals, State as ComputerState, Wire } from "@cupola/module-computer-sessions";
import { Http, Router } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as Dock from "./dock.ts";
import { type AppsHost, AppsHostService, layer as layerHost } from "./host.ts";

export * as Apps from "./apps.ts";
export * as Dock from "./dock.ts";
export * as Host from "./host.ts";

export const addRoutes = Effect.fn("computerDock.addRoutes")(function* (
  state: ComputerState.AppState,
  host: AppsHost,
) {
  const routes = yield* Router.HostRouter;
  // Refusals are written to the host's log too (computer-sessions `loggingRefusals`).
  const router = { add: (route: Router.Route) => routes.add(loggingRefusals(route)) };
  yield* router.add({
    method: "GET",
    path: "/api/v1/computer/apps",
    handler: ({ authority }) => Dock.installedApps(state, host, authority.device),
  });
  yield* router.add({
    method: "GET",
    path: "/api/v1/computer/dock",
    handler: ({ authority }) => Dock.dock(state, host, authority.device),
  });
  yield* router.add({
    method: "GET",
    path: "/api/v1/computer/apps/icon",
    handler: ({ request, authority }) => {
      const query = Dock.installedAppQuery(request.query);
      return Result.isFailure(query)
        ? Effect.succeed(query.failure)
        : Dock.installedAppIcon(host, authority.device, query.success);
    },
  });
  yield* router.add({
    method: "POST",
    path: "/api/v1/computer/sessions/{id}/apps/open",
    handler: (context) => {
      const id = Router.pathParam(context, "id");
      if (Result.isFailure(id)) return Effect.succeed(id.failure);
      const body = Http.jsonBody(context.request, Wire.OpenAppRequest);
      return Result.isFailure(body)
        ? Effect.succeed(body.failure)
        : Dock.openApp(state, host, context.authority.device, id.success, body.success);
    },
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* addRoutes(yield* ComputerState.ComputerState, yield* AppsHostService);
  }),
).pipe(Layer.provide(layerHost), Layer.provide(layerStateLive));
