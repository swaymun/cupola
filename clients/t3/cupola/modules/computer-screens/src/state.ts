/**
 * What this group keeps per host, beside `computer-sessions`'s state: the discovery worker, the
 * remote screens, whether a browser permission prompt is up, and the Mac dialog seam. In the Rust
 * host these are fields of `ComputerSessionSupervisor` (`source_discovery`, `streams`) and
 * statics (`BROWSER_PERMISSION_ASKING`), stopped by its `shutdown`.
 */
import type { Serde } from "@cupola/module-rpc-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SourceDiscovery } from "./discovery.ts";
import { openUrl, type Steps } from "./permissions.ts";
import { Streams } from "./streams.ts";

export interface Screens {
  readonly discovery: SourceDiscovery;
  readonly streams: Streams;
  /** crates/wonderd/src/computer_sessions.rs BROWSER_PERMISSION_ASKING: one Automation prompt at a time. */
  browserPermissionAsking: boolean;
  /**
   * crates/wonderd/src/mac_dialogs.rs observe: the last snapshot of the Mac's dialogs, once the
   * dialog watcher has one (group `mac-dialogs`). A host that watches no dialogs has none.
   */
  observeMacDialogs: () => Serde.Value | undefined;
  /**
   * Why the Mac's dialogs cannot be checked, in words for the person (computer viewing off, a helper
   * that stopped or never answered); undefined while a check is still running or once one succeeded.
   */
  macDialogsUnavailable: () => string | undefined;
  /**
   * Opens a System Settings pane on this Mac (permissions.ts `openUrl`). Tests replace it: a test
   * never opens System Settings, which would take the focus of the person at the Mac.
   */
  openSettings: (url: string) => Steps<void>;
  /** Stops discovery and every remote screen (part of the Rust supervisor's `shutdown`). */
  readonly shutdown: Effect.Effect<void>;
}

export function makeScreens(): Screens {
  const discovery = new SourceDiscovery();
  const streams = new Streams();
  return {
    discovery,
    streams,
    browserPermissionAsking: false,
    observeMacDialogs: () => undefined,
    macDialogsUnavailable: () => undefined,
    openSettings: openUrl,
    shutdown: Effect.andThen(discovery.shutdown(), streams.shutdown()),
  };
}

export class ScreensState extends Context.Service<ScreensState, Screens>()(
  "@cupola/module-computer-screens/state/ScreensState",
) {}

/** The host's screens state, stopped with the host. */
export const layer = Layer.effect(
  ScreensState,
  Effect.gen(function* () {
    const screens = makeScreens();
    yield* Effect.addFinalizer(() => screens.shutdown);
    return ScreensState.of(screens);
  }),
);

