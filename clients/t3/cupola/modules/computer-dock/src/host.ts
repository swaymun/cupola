/**
 * What the launcher asks of the computer itself: the installed-app catalog, the Dock, and opening
 * an app. In the Rust host these are functions of crates/wonderd/src/computer_apps.rs with
 * process-wide caches (`CATALOG`, `DOCK`), replaced in its test build by `cfg(test)` statics
 * (`set_catalog_for_test`, `TEST_DOCK`, `LAUNCHED`); here they are one value per host, and a test
 * builds its own.
 */
import { State as ComputerState } from "@cupola/module-computer-sessions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Apps from "./apps.ts";

export interface AppsHost {
  /** `std::env::consts::OS`: installed apps and launching by bundle ID are a Mac's. */
  readonly platform: ComputerState.Platform;
  /** crates/wonderd/src/computer_apps.rs catalog: the installed apps, rescanned when stale. */
  readonly catalog: Effect.Effect<ReadonlyArray<Apps.InstalledApp>>;
  /** crates/wonderd/src/computer_apps.rs dock: the host's dock, cached for a few seconds. */
  readonly dock: (helper: string | undefined) => Effect.Effect<Apps.Dock>;
  /** crates/wonderd/src/computer_apps.rs last_dock: the most recent dock answer (even if stale). */
  readonly lastDock: () => Apps.Dock | undefined;
  /** crates/wonderd/src/computer_apps.rs launch: true when the app opened. */
  readonly launch: (app: Apps.InstalledApp) => Effect.Effect<boolean>;
  /** crates/wonderd/src/computer_apps.rs launch_dock_app */
  readonly launchDockApp: (helper: string | undefined, id: string) => Effect.Effect<boolean>;
}

/** The computer's own launcher: the Applications folders, the Dock (macOS) or the helper (Linux, Windows). */
export function makeLiveAppsHost(
  platform: ComputerState.Platform,
  env: Readonly<Record<string, string | undefined>>,
): AppsHost {
  let catalog: { readonly at: number; readonly apps: ReadonlyArray<Apps.InstalledApp> } | undefined;
  let dock: { readonly at: number; readonly dock: Apps.Dock } | undefined;
  return {
    platform,
    catalog: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (catalog !== undefined && now - catalog.at < Apps.RESCAN_AFTER_MS) return catalog.apps;
      const apps = Apps.scan(Apps.defaultRoots(env));
      catalog = { at: yield* Clock.currentTimeMillis, apps };
      return apps;
    }),
    dock: Effect.fn("computerDock.dock")(function* (helper: string | undefined) {
        const now = yield* Clock.currentTimeMillis;
        if (dock !== undefined && now - dock.at < Apps.DOCK_CACHE_FOR_MS) return dock.dock;
        const fresh =
          platform === "macos" ? yield* Apps.readMacDock(env) : ((yield* Apps.helperDock(helper)) ?? Apps.NO_DOCK);
        dock = { at: yield* Clock.currentTimeMillis, dock: fresh };
        return fresh;
    }),
    lastDock: () => dock?.dock,
    launch: (app) => Apps.launch(platform, app),
    launchDockApp: (helper, id) => Apps.launchDockApp(platform, helper, id),
  };
}

export class AppsHostService extends Context.Service<AppsHostService, AppsHost>()(
  "@cupola/module-computer-dock/host/AppsHostService",
) {}

/** The host's launcher, on the platform and environment computer viewing was configured with. */
export const layer = Layer.effect(
  AppsHostService,
  Effect.map(ComputerState.ComputerState, (state) =>
    AppsHostService.of(makeLiveAppsHost(state.config.platform, state.config.env)),
  ),
);
