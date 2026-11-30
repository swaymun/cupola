/**
 * The route handlers of group `computer-dock`, from crates/wonderd/src/computer_sessions.rs:
 * `installed_apps`, `dock`, `installed_app_icon` and `open_app`. Each takes its extractors as
 * arguments, as the Rust handler does.
 */
import { Sessions, type State as ComputerState, Wire } from "@cupola/module-computer-sessions";
import { Http } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as Apps from "./apps.ts";
import type { AppsHost } from "./host.ts";

type AppState = ComputerState.AppState;
type Device = Http.AuthenticatedDevice | undefined;
type Answer = Effect.Effect<Http.HostResponse>;

/** `owner_device(authenticated)?` as an answer. */
const withOwner = (authenticated: Device, handle: (device: Http.AuthenticatedDevice) => Answer): Answer => {
  const owner = Sessions.ownerDevice(authenticated);
  return Result.isFailure(owner) ? Effect.succeed(owner.failure) : handle(owner.success);
};

/**
 * crates/wonderd/src/computer_sessions.rs installed_apps: installed Mac apps for the phone's
 * launcher, by name. Icons come separately (`installedAppIcon`) so the list stays small.
 */
export function installedApps(_state: AppState, host: AppsHost, authenticated: Device): Answer {
  return withOwner(authenticated, () => {
    if (host.platform !== "macos") {
      return Effect.succeed(
        Http.jsonValue(200, { available: false, apps: [], reason: "Opening apps from your phone works with a Mac." }),
      );
    }
    return Effect.map(host.catalog, (apps) =>
      Http.jsonValue(200, { available: true, apps: apps.map((app) => ({ id: app.id, name: app.name })) }),
    );
  });
}

/**
 * crates/wonderd/src/computer_sessions.rs dock: the host's dock for the phone's "Windows & apps"
 * menu, pinned apps then apps in use; `available` is false when this computer has no dock to read.
 */
export function dock(state: AppState, host: AppsHost, authenticated: Device): Answer {
  return withOwner(authenticated, () =>
    Effect.map(host.dock(state.config.computerUseBin), (found) => Http.jsonValue(200, Apps.dockJson(found))),
  );
}

/** crates/wonderd/src/computer_sessions.rs InstalledAppQuery */
export interface InstalledAppQuery {
  readonly id: string;
}

/** axum `Query<InstalledAppQuery>`: one required `id`; other fields are ignored. */
export function installedAppQuery(query: string | undefined): Http.Extracted<InstalledAppQuery> {
  let id: string | undefined;
  for (const [name, value] of Http.queryPairs(query)) {
    if (name !== "id") continue;
    if (id !== undefined) return Result.fail(Http.queryRejected("duplicate field `id`"));
    id = value;
  }
  return id === undefined ? Result.fail(Http.queryRejected("missing field `id`")) : Result.succeed({ id });
}

/** Base64 in JSON like window icons, so the phone's signed JSON client reads it. */
const base64Png = (png: Uint8Array): Http.HostResponse =>
  Http.jsonValue(200, { iconPNG: Buffer.from(png).toString("base64") }, [["cache-control", "private, max-age=86400"]]);

/** crates/wonderd/src/computer_sessions.rs installed_app_icon */
export function installedAppIcon(host: AppsHost, authenticated: Device, query: InstalledAppQuery): Answer {
  return withOwner(authenticated, () => {
    if (!Apps.validBundleId(query.id)) return Effect.succeed(Http.text(400, "Invalid app"));
    // Dock icons are already normalised when the dock was read.
    const last = host.lastDock();
    const docked = last === undefined ? undefined : Apps.findDockApp(last, query.id)?.icon;
    if (docked !== undefined) return Effect.succeed(base64Png(docked));
    return Effect.map(host.catalog, (apps) => {
      const app = apps.find((found) => found.id === query.id);
      const png = app === undefined ? undefined : Apps.iconPng(app.path);
      return png === undefined ? Http.status(404) : base64Png(png);
    });
  });
}

/**
 * crates/wonderd/src/computer_sessions.rs open_app: opens an installed app on the computer.
 * Launching is input, so it needs the phone's current control lease for this view, renewed like
 * a heartbeat.
 */
export function openApp(
  state: AppState,
  host: AppsHost,
  authenticated: Device,
  id: string,
  request: { readonly binding: Wire.LeaseBindingRequest; readonly bundleId: string },
): Answer {
  return state.supervisor.withSessionControl(id, (control) =>
    control.lock.withPermits(1)(
      withOwner(authenticated, (device) =>
        Effect.gen(function* () {
          if (!Wire.validateBindingRequest(request.binding) || !Apps.validBundleId(request.bundleId)) {
            return Http.text(400, "open app request is invalid");
          }
          const owned = yield* Sessions.ownedSession(state, id, device.deviceId);
          if (Result.isFailure(owned)) return owned.failure;
          const session = owned.success;
          const binding = request.binding;
          if (!Wire.sessionBindingMatches(session, binding.generation, binding.geometryRevision, binding.sourceId)) {
            return Http.json(
              409,
              Sessions.controlResponse(
                state,
                false,
                false,
                "stale",
                "The computer view changed. The app was not opened.",
                undefined,
                undefined,
              ),
            );
          }
          // Opening an app launches it on the Mac, never inside a simulator.
          if (session.sourceKind._tag === "Some" && session.sourceKind.value === "simulator") {
            return Http.jsonValue(409, { opened: false, reason: "Open apps from the simulator’s Home Screen." });
          }
          const apps = yield* host.catalog;
          const helper = state.config.computerUseBin;
          const catalogApp = apps.find((app) => app.id === request.bundleId);
          // Linux and Windows apps are known from the dock, not a folder scan.
          const dockApp =
            catalogApp === undefined ? Apps.findDockApp(yield* host.dock(helper), request.bundleId)?.id : undefined;
          if (catalogApp === undefined && dockApp === undefined) {
            return Http.jsonValue(404, { opened: false, reason: "That app is no longer installed on this computer." });
          }
          const lease = yield* Sessions.renewControl(state, device, session, binding);
          if (Result.isFailure(lease)) return lease.failure;
          const launched =
            catalogApp !== undefined
              ? yield* host.launch(catalogApp)
              : yield* host.launchDockApp(helper, dockApp ?? request.bundleId);
          return launched
            ? Http.jsonValue(200, { opened: true, lease: Wire.leaseResponse(lease.success) })
            : Http.jsonValue(502, { opened: false, reason: "The computer could not open that app." });
        }),
      ),
    ),
  );
}
