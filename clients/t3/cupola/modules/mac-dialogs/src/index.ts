// @effect-diagnostics nodeBuiltinImport:off -- event ids are node:crypto UUIDs, as other modules make them.
/**
 * Cupola's `mac-dialogs` module: macOS dialogs waiting for the person at the Mac while a turn runs
 * (privacy prompts, passwords, download confirmations). Ported from crates/wonderd/src/mac_dialogs.rs
 *
 * It has no route of its own. It fills the seam `computer-screens` left for it: the dialog count
 * `GET /api/v1/computer/sources/windows?macDialogs=true` answers. Cupola never brings a dialog's
 * window forward or crops to it: the phone's alert opens the computer's main screen. A turn runs when T3's shell
 * stream says a thread is live (`RunningThreads`), which is when the watcher starts.
 */
import * as NodeCrypto from "node:crypto";

import { Helper, layerStateLive, State as ComputerStateModule, Wire } from "@cupola/module-computer-sessions";
import { State as ScreensStateModule } from "@cupola/module-computer-screens";
import * as MacDialogCount from "@cupola/module-push/macDialogCount";
import { runShellClient } from "@cupola/module-push/shellClient";
import type { Sync } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as ServerConfig from "t3/src/config.ts";

import { computerPushStore, MacDialogs } from "./dialogs.ts";
import { RunningThreads } from "./running.ts";
import { startWatcher, TIMING, type Timing } from "./watcher.ts";

export * from "./dialogs.ts";
export * from "./running.ts";
export * from "./watcher.ts";

type AppState = ComputerStateModule.AppState;

/** crates/wonderd/src/lib.rs publish_event_with_context: the `mac_dialogs` activity, host-scoped. */
export const publishActivity = (state: AppState, detail: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const envelope: Sync.HostEventEnvelope = {
      eventId: NodeCrypto.randomUUID(),
      hostEpoch: state.hostEpoch,
      sequence: 0,
      occurredAt: yield* ComputerStateModule.nowText,
      requestId: Option.none(),
      deviceId: Option.none(),
      conversationId: Option.none(),
      messageId: Option.none(),
      threadId: Option.none(),
      turnId: Option.none(),
      itemId: Option.none(),
      approvalId: Option.none(),
      event: { type: "activity", data: { category: "mac_dialogs", state: "changed", detail: Option.some(detail) } },
    };
    const committed = yield* Effect.result(state.sync.commitEvent(envelope));
    if (Result.isFailure(committed)) return false;
    yield* PubSub.publish(state.events, committed.success);
    return true;
  });

export interface Wiring {
  readonly dialogs: MacDialogs;
  readonly running: RunningThreads;
  /** Every running conversation now: T3's live threads and the followed ones running in another app. */
  readonly runningNow: () => ReadonlySet<string>;
  /** `sync_computer_push` with the conversations running now. */
  readonly sync: (running: ReadonlySet<string>) => Effect.Effect<void>;
  /** `clear_gone` */
  readonly clearGone: Effect.Effect<void>;
}

/**
 * The module's state over the computer state, and the seams it fills there, in `computer-screens`
 * (the snapshot) and in `push` (the count a computer alert is sent with).
 */
export const wire = (
  state: AppState,
  screens: ScreensStateModule.Screens,
  macDialogCount?: MacDialogCount.Cell,
): Wiring => {
  const dialogs = new MacDialogs();
  const running = new RunningThreads();
  const runningNow = () => new Set([...running.live(), ...dialogs.externalRunning]);
  const sync = (now: ReadonlySet<string>) =>
    dialogs.syncComputerPush(state.hostInstallationId, now, (detail) => publishActivity(state, detail), computerPushStore(state.push));
  const clearGone = Effect.suspend(() => sync(runningNow()));
  screens.observeMacDialogs = () => dialogs.observe();
  screens.macDialogsUnavailable = () => dialogs.unavailable;
  if (macDialogCount !== undefined) macDialogCount.count = () => dialogs.count();
  return { dialogs, running, runningNow, sync, clearGone };
};

/**
 * Starts the watcher for as long as the scope lasts: on macOS, with a computer helper
 * (crates/wonderd/src/mac_dialogs.rs spawn returns at once otherwise). A Mac without the helper
 * answers the dialog count with computer viewing's off reason.
 */
export const runWatcher = Effect.fn("macDialogs.runWatcher")(function* (state: AppState, wiring: Wiring, timing: Timing = TIMING) {
    const binary = state.config.computerUseBin;
    if (state.config.platform !== "macos") return;
    // A Mac host without the helper cannot check its dialogs: say so instead of "Checking" forever.
    if (binary === undefined) {
      wiring.dialogs.unavailable = Wire.UNAVAILABLE_REASON;
      return;
    }
    const services = yield* Effect.context<never>();
    const run = <A>(effect: Effect.Effect<A>) => Effect.runPromiseWith(services)(effect);
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        startWatcher({
          dialogs: wiring.dialogs,
          spawn: (args) => Helper.helperProcess(state.config, binary, args, { stdio: ["pipe", "pipe", "ignore"] }),
          running: () => Promise.resolve(wiring.runningNow()),
          sync: (running) => run(wiring.sync(running)),
          log: (fields) => state.logger.record("warn", "mac_dialog_watcher_failed", fields),
          timing,
        }),
      ),
      (watcher) => Effect.promise(() => watcher.stop()),
    );
});

/** Follows T3's shell stream for live threads, when T3 runs in this process. */
const followT3 = Effect.fn("macDialogs.followT3")(function* (running: RunningThreads) {
    const t3 = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    if (Option.isNone(t3)) return;
    yield* Effect.forkScoped(
      runShellClient({
        port: t3.value.port,
        bootstrapSecret: t3.value.desktopBootstrapSecret,
        bootstrapToken: t3.value.desktopBootstrapToken,
        onItem: (item) => Effect.sync(() => running.apply(item)),
      }),
    );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const state = yield* ComputerStateModule.ComputerState;
    const screens = yield* ScreensStateModule.ScreensState;
    const wiring = wire(state, screens, yield* MacDialogCount.MacDialogCount);
    yield* followT3(wiring.running);
    yield* runWatcher(state, wiring);
  }),
).pipe(Layer.provide(Layer.mergeAll(layerStateLive, ScreensStateModule.layer, MacDialogCount.layer)));
