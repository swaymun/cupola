// @effect-diagnostics nodeBuiltinImport:off -- a scratch folder and helper scripts for tests.
/**
 * What the Rust tests of crates/wonderd/src/computer_sessions.rs build on, for their translations:
 * `fixture()` (`crate::ingestion::tests::fixture`: an `AppState` over an in-memory store and a
 * scratch folder), the session rows the supervisor tests start from, helper scripts, and the
 * hand-built `ManagedHelper` many tests put in the supervisor's slot.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers/promises";

import { Decode, type Http, Serde } from "@cupola/module-rpc-core";
import { ComputerSessions, Sync } from "@cupola/store";
import * as StoreTesting from "@cupola/store/testing";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { Channel, Oneshot } from "../src/channel.ts";
import { SignalingState } from "../src/signalingState.ts";
import { type AppState, makeAppStateWith } from "../src/state.ts";
import type { HelperCommand, ManagedHelper, StopCommand } from "../src/supervisor.ts";

export type StoredComputerSession = ComputerSessions.StoredComputerSession;
export type StoredComputerControlLease = ComputerSessions.StoredComputerControlLease;

export interface Fixture {
  /** The scratch folder (`tempfile::TempDir`); removed by `close`. */
  readonly directory: string;
  readonly state: AppState;
  /** Runs an effect on the fixture's runtime (its store, with the raw `SqlClient`, and its clock). */
  readonly run: <A, E>(effect: Effect.Effect<A, E, FixtureServices>) => Promise<A>;
  /** `tokio::time::advance`: only with `{ paused: true }`. */
  readonly advance: (duration: Duration.Input) => Promise<void>;
  /** Every event the module published, oldest first (`state.events.subscribe()` from the start). */
  readonly events: Array<Sync.HostEventEnvelope>;
  readonly close: () => Promise<void>;
}

/** What an effect run on the fixture may use. */
export type FixtureServices = Layer.Success<typeof StoreTesting.layerMemory>;

export interface FixtureOptions {
  /**
   * `tokio::time::pause()` / `#[tokio::test(start_paused = true)]`: the host's timers run on a
   * test clock that moves only with `advance`. Rust's paused clock also moves by itself when
   * every task is idle; here a test advances it where the Rust test relied on that.
   */
  readonly paused?: boolean;
}

/** `crate::ingestion::tests::fixture()`: computer viewing off, no helper, host installation `test`. */
export async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-computer-"));
  const layer = options.paused === true ? Layer.merge(StoreTesting.layerMemory, TestClock.layer()) : StoreTesting.layerMemory;
  const runtime = ManagedRuntime.make(layer);
  const events: Array<Sync.HostEventEnvelope> = [];
  const hostPath = process.env["PATH"];
  const scope = await runtime.runPromise(Scope.make());
  const state = await runtime.runPromise(
    Effect.gen(function* () {
      const sync = yield* Sync.SyncStore;
      yield* sync.startEventEpoch("test-epoch");
      const built = yield* makeAppStateWith(
        {
          hostInstallationId: "test",
          hostEpoch: "test-epoch",
          revocations: yield* PubSub.unbounded<string>(),
          systemHostName: "Test Computer",
        },
        {
          computerUseEnabled: false,
          computerUseBin: undefined,
          env: { HOME: directory, PATH: hostPath },
          platform: "linux",
        },
      );
      const subscription = yield* PubSub.subscribe(built.events).pipe(Effect.provideService(Scope.Scope, scope));
      yield* Effect.forkDetach(
        Effect.forever(Effect.map(PubSub.take(subscription), (event) => void events.push(event))),
      );
      return built;
    }).pipe(Effect.orDie),
  );
  return {
    directory,
    state,
    events,
    run: (effect) => runtime.runPromise(effect),
    advance: (duration) => runtime.runPromise(TestClock.adjust(duration)),
    close: async () => {
      await runtime.runPromise(state.supervisor.shutdown(state));
      await runtime.runPromise(Scope.close(scope, Exit.void));
      await runtime.dispose();
      NodeFS.rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** `serde_json::json!`: plain data as the `Value` the module reads (floats as `Serde.Float`). */
export function json(plain: unknown): Serde.Value {
  return Result.getOrThrow(Serde.parse(JSON.stringify(plain)));
}

/** `serde_json::from_value::<T>(json!(…)).unwrap()` for a request type. */
export function request<T>(de: Decode.De<T>, plain: unknown): T {
  return Result.getOrThrow(Decode.fromStr(de, JSON.stringify(plain)));
}

/** The same, as serde's verdict: the value, or the error's text. */
export function tryRequest<T>(de: Decode.De<T>, plain: unknown): { ok: true; value: T } | { ok: false; error: string } {
  const read = Decode.fromStr(de, JSON.stringify(plain));
  return Result.isSuccess(read) ? { ok: true, value: read.success } : { ok: false, error: read.failure.message };
}

export interface Reply {
  readonly status: number;
  readonly text: string;
  /** The body as JSON; `null` when it is empty or not JSON (the Rust tests' `unwrap_or(Value::Null)`). */
  // oxlint-disable-next-line typescript/no-explicit-any -- test assertions index into arbitrary JSON, as `serde_json::Value` indexing does.
  readonly json: any;
}

/** `(reply.status(), body as JSON)` of a handler's answer. */
export function reply(response: Http.HostResponse): Reply {
  const text = Buffer.from(response.body).toString("utf8");
  let parsed: unknown = null;
  if (text !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  return { status: response.status, text, json: parsed };
}

/** `AuthenticatedDevice { device_id, session_binding: "fixture" }` */
export const device = (deviceId: string): Http.AuthenticatedDevice => ({ deviceId, sessionBinding: "fixture" });

/** supervisor_tests `session()` */
export function session(overrides: Partial<ComputerSessions.ComputerSessionCreate> = {}): ComputerSessions.ComputerSessionCreate {
  return {
    id: "fake-session",
    clientRequestId: "fake-request",
    ownerDeviceId: "fake-phone",
    hostInstallationId: "test",
    conversationId: "fake-chat",
    generation: 1,
    state: "preparing",
    videoQuality: "standard",
    videoMaxFps: 15,
    sourceId: Option.none(),
    sourceName: Option.none(),
    sourceKind: Option.none(),
    sourceWidth: Option.none(),
    sourceHeight: Option.none(),
    sourceScale: Option.none(),
    cropJson: Option.none(),
    geometryRevision: 0,
    failureReason: Option.none(),
    now: "now",
    ...overrides,
  };
}

/** supervisor_tests `stored_session()` */
export function storedSession(overrides: Partial<StoredComputerSession> = {}): StoredComputerSession {
  return {
    id: "session",
    clientRequestId: "request",
    ownerDeviceId: "owner",
    hostInstallationId: "host",
    conversationId: "conversation",
    generation: 3,
    state: "preparing",
    videoQuality: "standard",
    videoMaxFps: 15,
    sourceId: Option.none(),
    sourceName: Option.none(),
    sourceKind: Option.none(),
    sourceWidth: Option.none(),
    sourceHeight: Option.none(),
    sourceScale: Option.none(),
    cropJson: Option.none(),
    geometryRevision: 0,
    failureReason: Option.none(),
    createdAt: "now",
    updatedAt: "now",
    lastStateAt: "now",
    endedAt: Option.none(),
    ...overrides,
  };
}

/** Writes an executable script (`std::fs::write` + mode 0o755) and returns its path. */
export function script(directory: string, name: string, contents: string): string {
  const path = NodePath.join(directory, name);
  NodeFS.writeFileSync(path, contents, { mode: 0o755 });
  NodeFS.chmodSync(path, 0o755);
  return path;
}

/** `state.computer_use_enabled = true; state.computer_use_bin = Some(helper)` */
export function useHelper(state: AppState, helper: string): void {
  state.config.computerUseEnabled = true;
  state.config.computerUseBin = helper;
}

export interface FakeHelper {
  readonly managed: ManagedHelper;
  /** The receiving end of `commands` (`requests` in the Rust tests): `tryRecv()` and `recv`. */
  readonly requests: Channel<HelperCommand>;
  readonly activity: Channel<true>;
  readonly stop: Oneshot<StopCommand>;
  readonly signaling: SignalingState;
}

/**
 * The `ManagedHelper` the Rust tests build by hand and put in `supervisor.active`: no process,
 * only the channels, so the test plays the helper by answering `requests`.
 */
export function fakeHelper(
  state: AppState,
  owner: { readonly sessionId: string; readonly ownerDeviceId: string },
  options: { readonly signaling?: SignalingState; readonly capacity?: number } = {},
): FakeHelper {
  const requests = new Channel<HelperCommand>(options.capacity ?? 8);
  const activity = new Channel<true>(1);
  const stop = new Oneshot<StopCommand>();
  const signaling = options.signaling ?? new SignalingState();
  const managed: ManagedHelper = {
    sessionId: owner.sessionId,
    ownerDeviceId: owner.ownerDeviceId,
    stop,
    join: Effect.runFork(Effect.void),
    signaling,
    commands: requests,
    viewerActivity: activity,
  };
  state.supervisor.active = managed;
  return { managed, requests, activity, stop, signaling };
}

/** Waits, without sleeping, until `check` holds; fails with `what` after `limit`. */
export async function eventually<T>(
  what: string,
  check: () => Promise<T | undefined | false | null> | T | undefined | false | null,
  limit: Duration.Input = Duration.seconds(10),
): Promise<T> {
  const deadline = performance.now() + Duration.toMillis(Duration.fromInputUnsafe(limit));
  for (;;) {
    const found = await check();
    if (found !== undefined && found !== false && found !== null) return found;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await NodeTimers.setTimeout(5);
  }
}
