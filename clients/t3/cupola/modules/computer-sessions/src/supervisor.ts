// @effect-diagnostics nodeBuiltinImport:off -- a fresh handshake id per helper launch.
/**
 * The supervisor of the host's one computer view: it starts the helper, speaks its JSON lines,
 * keeps the signaling state, relays the phone's signaling and input, and ends the view when the
 * helper, the phone or a deadline says so. Agent takeover requests live here too.
 *
 * Ported from crates/wonderd/src/computer_sessions.rs: ComputerSessionSupervisor and its
 * takeover methods, SignalingHandle, HelperCommand, the view's timers, supervise_helper,
 * apply_helper_value_with_signaling, reconcile_media_state, fail_session, end_session_for_owner,
 * log_session_end and stop_child.
 *
 * Rust runs `supervise_helper` as a task around one `tokio::select!`. Here it is one fiber that
 * waits for whichever of the same sources is ready (the helper's output and exit, a stop, a
 * command, viewer activity, a revocation, a deadline) and handles one at a time, in turn.
 */
import * as NodeCrypto from "node:crypto";

import { Serde } from "@cupola/module-rpc-core";
import type { ComputerSessions, Errors, Sync } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { Channel, Oneshot } from "./channel.ts";
import {
  type ExitStatus,
  HelperLineError,
  launchHelper,
  type LaunchedHelper,
  LineBuffer,
  MAX_SESSION_HELPER_LINE_BYTES,
  signalNumber,
  writeHelperRequest,
} from "./helper.ts";
import { isOpening, SignalingState, type ViewPhase } from "./signalingState.ts";
import { type AppState, type EventContext, nowMillis, nowText, providerAvailable, textAt } from "./state.ts";
import {
  asBool,
  asStoredU64,
  asStr,
  asU64,
  CONTROL_CONSENT_TIMEOUT_SECONDS,
  diagnosticCode,
  helperControlBlock,
  helperId,
  type HelperFrameMetadata,
  helperSimulatorControl,
  helperSource,
  type HelperStatus,
  helperStatus,
  leaseBindingForSession,
  MAX_SIGNALING_CANDIDATE_BYTES,
  MAX_SIGNALING_CANDIDATES,
  member,
  pointer,
  rectJson,
  type SimulatorControl,
  UNAVAILABLE_REASON,
  validSdp,
  validSignalingText,
  verifiedHelperControlCapability,
  verifiedHelperQualityCapability,
  verifiedHelperWindowControlCapability,
} from "./wire.ts";

export type { SimulatorControl } from "./wire.ts";

type StoredComputerSession = ComputerSessions.StoredComputerSession;
type StoredComputerControlLease = ComputerSessions.StoredComputerControlLease;
type JsonObject = { readonly [key: string]: Serde.Value };

/**
 * The first replies after launch. The Python helper imports aiortc and numpy first, which took
 * 2.8 s cold on a 2-vCPU Ubuntu 24.04 VM and more on a busy one, so Linux gets a longer budget.
 */
export const helperStartupTimeout = (platform: string): Duration.Duration =>
  Duration.seconds(platform === "linux" ? 20 : 5);
export const HELPER_STARTUP_TIMEOUT = helperStartupTimeout(process.platform === "linux" ? "linux" : "other");
/** How long the host keeps reading after a helper exits, so its last report is applied before the exit is. */
export const HELPER_EXIT_DRAIN = Duration.millis(500);
/** A helper normally exits right after closing its output. One that stays up longer is stopped. */
export const HELPER_OUTPUT_CLOSED_GRACE = Duration.millis(500);
/** A helper that no longer reads its input cannot hold up its own stop. */
export const HELPER_STOP_WRITE_TIMEOUT = Duration.millis(250);
export const HELPER_COMMAND_DELIVERY_TIMEOUT = Duration.seconds(2);
export const HELPER_CONSENT_TIMEOUT = Duration.seconds(CONTROL_CONSENT_TIMEOUT_SECONDS);
export const VIEWER_ACTIVITY_LEASE = Duration.seconds(30);
/**
 * How long a dropped connection may take to come back before the view ends. Shorter than the
 * viewer lease, so the view still ends this way when the phone has gone for good.
 */
export const PEER_RECOVERY_GRACE = Duration.seconds(15);
/**
 * How long the view may take, from asking for it until the first picture is showing. Only the
 * helper and the phone's own link move it forward: the phone's polls renew the idle lease and
 * never this one.
 */
export const OPENING_DEADLINE = Duration.seconds(20);

/** crates/wonderd/src/computer_sessions.rs ViewTimings: the host's clocks for one view, so tests can shorten them. */
export interface ViewTimings {
  readonly viewerActivityLease: Duration.Duration;
  readonly openingDeadline: Duration.Duration;
}

export const DEFAULT_VIEW_TIMINGS: ViewTimings = {
  viewerActivityLease: VIEWER_ACTIVITY_LEASE,
  openingDeadline: OPENING_DEADLINE,
};

/** Waits until `deadline` (milliseconds on the host's clock); returns at once when it has passed. */
export const sleepUntil = (deadline: number): Effect.Effect<void> =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    deadline <= now ? Effect.void : Effect.sleep(Duration.millis(deadline - now)),
  );

/** crates/wonderd/src/computer_sessions.rs ViewerActivityLease */
export class ViewerActivityLease {
  deadline: number;
  readonly duration: number;

  private constructor(duration: number, now: number) {
    this.duration = duration;
    this.deadline = now + duration;
  }

  static withDuration(duration: Duration.Duration, now: number): ViewerActivityLease {
    return new ViewerActivityLease(Duration.toMillis(duration), now);
  }

  reset(now: number): void {
    this.deadline = now + this.duration;
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs OpeningDeadline. Ends a view that is still opening when
 * its budget runs out: armed while the view is in an opening phase, disarmed in every other
 * phase, and restarted each time the view re-enters one.
 */
export class OpeningDeadline {
  deadline: number;
  armed = false;
  readonly budget: number;

  private constructor(budget: number, now: number) {
    this.budget = budget;
    this.deadline = now + budget;
  }

  static withBudget(budget: Duration.Duration, now: number): OpeningDeadline {
    return new OpeningDeadline(Duration.toMillis(budget), now);
  }

  sync(phase: ViewPhase, now: number): void {
    const opening = isOpening(phase);
    if (opening && !this.armed) this.deadline = now + this.budget;
    this.armed = opening;
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs PeerRecoveryTimer. Ends a view whose connection
 * dropped and did not come back in time. It runs on its own clock: the phone's polls stop exactly
 * when its network is down.
 */
export class PeerRecoveryTimer {
  deadline: number | undefined = undefined;
  readonly grace: number;

  private constructor(grace: number) {
    this.grace = grace;
  }

  static withGrace(grace: Duration.Duration): PeerRecoveryTimer {
    return new PeerRecoveryTimer(Duration.toMillis(grace));
  }

  /** Follows the signaling state: armed from the first drop, disarmed once the connection is back. */
  sync(interruptedSince: number | undefined): void {
    this.deadline = interruptedSince === undefined ? undefined : interruptedSince + this.grace;
  }

  armed(): boolean {
    return this.deadline !== undefined;
  }
}

/** crates/wonderd/src/computer_sessions.rs SupervisorStartError */
export type SupervisorStartError = "Conflict" | "Unavailable" | "Spawn";

/** crates/wonderd/src/computer_sessions.rs SupervisorStartError::reason */
export function startErrorReason(error: SupervisorStartError): string {
  if (error === "Conflict") return "computer_provider_conflict";
  return error === "Unavailable" ? UNAVAILABLE_REASON : "computer_provider_failed_to_start";
}

/** crates/wonderd/src/computer_sessions.rs StopCommand */
export interface StopCommand {
  readonly reason: string;
  readonly endSession: boolean;
}

/** crates/wonderd/src/computer_sessions.rs HelperCommand */
export type HelperCommand =
  | { readonly _tag: "RemoteAnswer"; readonly peerRevision: string; readonly sdp: string; readonly delivered: Oneshot<boolean> }
  | {
      readonly _tag: "RemoteCandidate";
      readonly peerRevision: string;
      readonly sequence: number;
      readonly candidate: string;
      readonly sdpMid: string | undefined;
      readonly sdpMLineIndex: number;
      readonly usernameFragment: string | undefined;
      readonly delivered: Oneshot<boolean>;
    }
  | { readonly _tag: "CloseSignal"; readonly peerRevision: string; readonly reason: string; readonly delivered: Oneshot<boolean> }
  | {
      readonly _tag: "Control";
      readonly method: string;
      readonly params: Serde.Value;
      readonly response: Oneshot<Result.Result<Serde.Value, string>>;
    };

/** A command nobody will run: its waiting side learns the sender is gone. */
function dropCommand(command: HelperCommand): void {
  if (command._tag === "Control") command.response.drop();
  else command.delivered.drop();
}

/** crates/wonderd/src/computer_sessions.rs SignalingHandle */
export class SignalingHandle {
  readonly signaling: SignalingState;
  readonly commands: Channel<HelperCommand>;
  readonly viewerActivity: Channel<true>;

  constructor(signaling: SignalingState, commands: Channel<HelperCommand>, viewerActivity: Channel<true>) {
    this.signaling = signaling;
    this.commands = commands;
    this.viewerActivity = viewerActivity;
  }

  /**
   * The channel is deliberately coalescing: one pending wakeup is enough to move the lease
   * forward after a burst of valid requests.
   */
  markViewerActive(): void {
    this.viewerActivity.trySend(true);
  }

  /** crates/wonderd/src/computer_sessions.rs SignalingHandle::request */
  request(method: string, params: Serde.Value): Effect.Effect<Result.Result<Serde.Value, string>> {
    const commands = this.commands;
    return Effect.gen(function* () {
      const response = new Oneshot<Result.Result<Serde.Value, string>>();
      if (!(yield* commands.send({ _tag: "Control", method, params, response }))) {
        return Result.fail("computer helper is unavailable");
      }
      const limit =
        method === "control.consent"
          ? HELPER_CONSENT_TIMEOUT
          : method === "control.input"
            ? // Input has an eight-second execution budget. Heartbeats and release still have the
              // independent two-second admission deadline.
              Duration.seconds(10)
            : method === "capture.setQuality" || method === "capture.rebind"
              ? Duration.seconds(8)
              : HELPER_COMMAND_DELIVERY_TIMEOUT;
      const answered = yield* Effect.timeoutOption(response.recv, limit);
      if (Option.isNone(answered)) return Result.fail("computer helper did not acknowledge the request");
      return answered.value._tag === "Sent" ? answered.value.value : Result.fail("computer helper is unavailable");
    });
  }
}

/** crates/wonderd/src/computer_sessions.rs ManagedHelper */
export interface ManagedHelper {
  readonly sessionId: string;
  readonly ownerDeviceId: string;
  stop: Oneshot<StopCommand> | undefined;
  readonly join: Fiber.Fiber<void>;
  readonly signaling: SignalingState;
  readonly commands: Channel<HelperCommand>;
  readonly viewerActivity: Channel<true>;
}

/** crates/wonderd/src/computer_sessions.rs PendingControlConsent */
export interface PendingControlConsent {
  readonly leaseId: string;
  readonly cancel: Oneshot<void>;
}

/**
 * crates/wonderd/src/computer_sessions.rs SessionControl behind its lock (SessionControlLock):
 * `lock` is the tokio mutex a handler holds, `inputBatches` the one that serializes input.
 */
export class SessionControl {
  readonly lock = Semaphore.makeUnsafe(1);
  readonly inputBatches = Semaphore.makeUnsafe(1);
  pendingConsent: PendingControlConsent | undefined = undefined;
  /** Handlers working with this session now (the `Arc`'s strong count). */
  holders = 0;

  /** crates/wonderd/src/computer_sessions.rs SessionControl::cancel_consent */
  cancelConsent(leaseId?: string): void {
    if (leaseId !== undefined && this.pendingConsent?.leaseId !== leaseId) return;
    const pending = this.pendingConsent;
    this.pendingConsent = undefined;
    pending?.cancel.send(undefined);
  }
}

// ----- Agent takeover requests -----

/** Push key prefix for a takeover request. crates/wonderd/src/computer_sessions.rs TAKEOVER_PUSH_PREFIX */
export const TAKEOVER_PUSH_PREFIX = "external:computer-takeover:";
/** Ended requests stay this long, so a retried call gets the same answer. */
export const TAKEOVER_RETENTION_SECONDS = 3600;
export const MAX_TAKEOVERS = 64;

/** crates/wonderd/src/computer_sessions.rs TakeoverState (`as_str`) */
export type TakeoverState =
  /** Waiting for the owner to take control. */
  | "waiting"
  /** The owner holds control; the agent waits for it to be given back. */
  | "in_control"
  | "returned"
  | "declined"
  | "expired"
  /** The reply that asked ended first. */
  | "cancelled";

/** crates/wonderd/src/computer_sessions.rs TakeoverState::ended */
export const takeoverEnded = (state: TakeoverState): boolean => state !== "waiting" && state !== "in_control";

/**
 * crates/wonderd/src/computer_sessions.rs TakeoverRequest. One agent's request that the owner
 * take over the computer (for example to sign in). Kept in memory: a request lives only as long
 * as the reply that waits on it. Times are milliseconds since the Unix epoch.
 */
export interface TakeoverRequest {
  readonly conversationId: string;
  readonly agent: string;
  readonly reason: string;
  readonly app: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
  state: TakeoverState;
  /** Set only after native consent and activation both succeeded. */
  control: { readonly sessionId: string; readonly leaseId: string } | undefined;
  endedAt: number | undefined;
}

/** crates/wonderd/src/computer_sessions.rs TakeoverOpen */
export interface TakeoverOpen {
  readonly id: string;
  readonly conversationId: string;
  readonly agent: string;
  readonly reason: string;
  readonly app: string | undefined;
  readonly timeout: Duration.Duration;
}

const simulatorSource = (sourceId: Option.Option<string>): boolean =>
  Option.isSome(sourceId) && sourceId.value.startsWith("simulator:");

/** crates/wonderd/src/computer_sessions.rs ComputerSessionSupervisor */
export class ComputerSessionSupervisor {
  active: ManagedHelper | undefined = undefined;
  /**
   * The one owner of the host's viewer lifecycle: active-row lookup, replacement, helper stop and
   * reap, retirement and the next reservation run under it, so two opens cannot both pass the
   * one-viewer check. Take a session's control lock before this one, never after.
   */
  readonly lifecycle = Semaphore.makeUnsafe(1);
  /**
   * The session whose helper reported the capabilities below. A late stop or status from another
   * session cannot change the live viewer's.
   */
  capabilitySession: string | undefined = undefined;
  readonly sessionControls = new Map<string, SessionControl>();
  controlCapable = false;
  windowControlBlocked = false;
  controlBlock = 0;
  qualityCapable = false;
  simulatorControl: SimulatorControl | undefined = undefined;
  /** By request id; Rust keeps a `BTreeMap`, so every walk here goes in id order. */
  readonly takeovers = new Map<string, TakeoverRequest>();

  private takeoverEntries(): Array<[string, TakeoverRequest]> {
    return [...this.takeovers.entries()].toSorted(([left], [right]) => Serde.compareStr(left, right));
  }

  /**
   * crates/wonderd/src/computer_sessions.rs open_takeover. Records a request; true when it is
   * new. A retry with the same id keeps the original request, deadline included.
   */
  openTakeover(open: TakeoverOpen, now: number): boolean {
    for (const [id, request] of this.takeoverEntries()) {
      if (request.endedAt !== undefined && Math.trunc((now - request.endedAt) / 1000) >= TAKEOVER_RETENTION_SECONDS) {
        this.takeovers.delete(id);
      }
    }
    if (this.takeovers.has(open.id)) return false;
    // Bounded: the oldest ended requests go first.
    while (this.takeovers.size >= MAX_TAKEOVERS) {
      let oldest: [string, TakeoverRequest] | undefined;
      for (const entry of this.takeoverEntries()) {
        const open_ = !takeoverEnded(entry[1].state);
        const best = oldest === undefined ? undefined : !takeoverEnded(oldest[1].state);
        if (
          oldest === undefined ||
          Number(open_) < Number(best) ||
          (open_ === best && entry[1].createdAt < oldest[1].createdAt)
        ) {
          oldest = entry;
        }
      }
      if (oldest === undefined) break;
      this.takeovers.delete(oldest[0]);
    }
    this.takeovers.set(open.id, {
      conversationId: open.conversationId,
      agent: open.agent,
      reason: open.reason,
      app: open.app,
      createdAt: now,
      expiresAt: now + Duration.toMillis(open.timeout),
      state: "waiting",
      control: undefined,
      endedAt: undefined,
    });
    return true;
  }

  /**
   * crates/wonderd/src/computer_sessions.rs advance_takeover. Deadlines are independent of
   * leases: losing a reservation or heartbeat is never evidence that the owner finished.
   */
  advanceTakeover(id: string, now: number): TakeoverState | undefined {
    const request = this.takeovers.get(id);
    if (request === undefined) return undefined;
    if (!takeoverEnded(request.state) && now >= request.expiresAt) {
      request.state = "expired";
      request.endedAt = now;
    }
    return request.state;
  }

  /** crates/wonderd/src/computer_sessions.rs takeover_accepts_control */
  takeoverAcceptsControl(id: string, session: StoredComputerSession, now: number): boolean {
    const request = this.takeovers.get(id);
    return (
      request !== undefined &&
      !takeoverEnded(request.state) &&
      now < request.expiresAt &&
      request.conversationId === session.conversationId &&
      !simulatorSource(session.sourceId)
    );
  }

  /** crates/wonderd/src/computer_sessions.rs takeover_lease_matches */
  takeoverLeaseMatches(id: string | undefined, leaseId: string): boolean {
    return this.takeoverEntries().every(
      ([requestId, request]) =>
        request.control === undefined || request.control.leaseId !== leaseId || requestId === id,
    );
  }

  /**
   * crates/wonderd/src/computer_sessions.rs activate_takeover. Called inside the session's
   * acquisition boundary, after native success.
   */
  activateTakeover(id: string, session: StoredComputerSession, lease: StoredComputerControlLease, now: number): void {
    for (const [other, request] of this.takeovers) {
      if (other !== id && request.control?.leaseId === lease.id) return;
    }
    const request = this.takeovers.get(id);
    if (request === undefined) return;
    if (
      takeoverEnded(request.state) ||
      now >= request.expiresAt ||
      request.conversationId !== session.conversationId ||
      !leaseBindingForSession(lease, session) ||
      lease.status !== "active" ||
      lease.expiresAt <= textAt(now) ||
      simulatorSource(lease.sourceId)
    ) {
      return;
    }
    request.control = { sessionId: session.id, leaseId: lease.id };
    request.state = "in_control";
  }

  /**
   * crates/wonderd/src/computer_sessions.rs expire_takeover_control. A lost connection is not
   * hand-back. End only the binding we checked, so a late poll cannot erase a new acquisition.
   */
  expireTakeoverControl(id: string, leaseId: string, now: number): void {
    const request = this.takeovers.get(id);
    if (request !== undefined && request.state === "in_control" && request.control?.leaseId === leaseId) {
      request.state = "expired";
      request.control = undefined;
      request.endedAt = now;
    }
  }

  /**
   * crates/wonderd/src/computer_sessions.rs return_takeover. Called only after the owner
   * explicitly releases this exact active lease.
   */
  returnTakeover(lease: StoredComputerControlLease, now: number): void {
    if (lease.status !== "active" || lease.expiresAt <= textAt(now)) return;
    for (const request of this.takeovers.values()) {
      if (
        request.state === "in_control" &&
        now < request.expiresAt &&
        request.control?.sessionId === lease.sessionId &&
        request.control.leaseId === lease.id
      ) {
        request.state = "returned";
        request.endedAt = now;
      }
    }
  }

  /** crates/wonderd/src/computer_sessions.rs decline_takeover: the owner said not now. */
  declineTakeover(id: string, now: number): boolean {
    return this.endTakeover(id, "declined", now);
  }

  /** crates/wonderd/src/computer_sessions.rs cancel_takeover */
  cancelTakeover(id: string, now: number): boolean {
    return this.endTakeover(id, "cancelled", now);
  }

  /** crates/wonderd/src/computer_sessions.rs end_takeover: only an open request can be ended. */
  endTakeover(id: string, state: TakeoverState, now: number): boolean {
    const request = this.takeovers.get(id);
    if (request === undefined || takeoverEnded(request.state)) return false;
    request.state = state;
    request.endedAt = now;
    return true;
  }

  /** crates/wonderd/src/computer_sessions.rs takeover: a copy, as the Rust `cloned()`. */
  takeover(id: string): TakeoverRequest | undefined {
    const request = this.takeovers.get(id);
    return request === undefined ? undefined : { ...request };
  }

  /** crates/wonderd/src/computer_sessions.rs open_takeovers: oldest first. */
  openTakeovers(): Array<readonly [string, TakeoverRequest]> {
    return this.takeoverEntries()
      .filter(([, request]) => !takeoverEnded(request.state))
      .map(([id, request]) => [id, { ...request }] as const)
      .toSorted(([, left], [, right]) => left.createdAt - right.createdAt);
  }

  /** crates/wonderd/src/computer_sessions.rs session_control */
  sessionControl(id: string): SessionControl {
    let control = this.sessionControls.get(id);
    if (control === undefined) {
      control = new SessionControl();
      this.sessionControls.set(id, control);
    }
    return control;
  }

  /**
   * Runs `use` holding this session's control (not its lock), as a Rust handler holds the `Arc`:
   * the control and its pending consent last while any handler works with the session.
   */
  withSessionControl<A, E>(id: string, use: (control: SessionControl) => Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const control = this.sessionControl(id);
        control.holders += 1;
        return control;
      }),
      use,
      (control) =>
        Effect.sync(() => {
          control.holders -= 1;
          if (control.holders <= 0 && this.sessionControls.get(id) === control) this.sessionControls.delete(id);
        }),
    );
  }

  /** crates/wonderd/src/computer_sessions.rs set_control_capable */
  setControlCapable(value: boolean): void {
    this.controlCapable = value;
    if (!value) {
      this.qualityCapable = false;
      this.simulatorControl = undefined;
    }
  }

  /** crates/wonderd/src/computer_sessions.rs simulator_control_for: only an answer for this exact simulator counts. */
  simulatorControlFor(sourceId: string | undefined): SimulatorControl | undefined {
    return this.simulatorControl !== undefined && this.simulatorControl.sourceId === sourceId
      ? this.simulatorControl
      : undefined;
  }

  /** crates/wonderd/src/computer_sessions.rs set_simulator_control */
  setSimulatorControl(value: SimulatorControl | undefined): void {
    this.simulatorControl = value;
  }

  /** crates/wonderd/src/computer_sessions.rs claim_capabilities: a starting helper owns the capabilities until it reports its own. */
  claimCapabilities(sessionId: string): void {
    this.capabilitySession = sessionId;
    this.setControlCapable(false);
  }

  /**
   * crates/wonderd/src/computer_sessions.rs set_session_capabilities. Applies a helper's reported
   * capabilities only while its session owns them. Returns whether they were applied.
   */
  setSessionCapabilities(sessionId: string, value: Serde.Value): boolean {
    if (this.capabilitySession !== sessionId) return false;
    this.controlBlock = helperControlBlock(value);
    this.windowControlBlocked = !verifiedHelperWindowControlCapability(value);
    this.setControlCapable(verifiedHelperControlCapability(value));
    this.setQualityCapable(verifiedHelperQualityCapability(value));
    return true;
  }

  /** crates/wonderd/src/computer_sessions.rs release_capabilities: ending one session clears only the capabilities it owns. */
  releaseCapabilities(sessionId: string): void {
    if (this.capabilitySession === sessionId) {
      this.capabilitySession = undefined;
      this.setControlCapable(false);
    }
  }

  /** crates/wonderd/src/computer_sessions.rs set_quality_capable */
  setQualityCapable(value: boolean): void {
    this.qualityCapable = value;
  }

  /** crates/wonderd/src/computer_sessions.rs start */
  start(state: AppState, session: StoredComputerSession): Effect.Effect<Result.Result<void, SupervisorStartError>> {
    return this.startWithTimings(state, session, DEFAULT_VIEW_TIMINGS);
  }

  /** crates/wonderd/src/computer_sessions.rs start_with_timings */
  startWithTimings(
    state: AppState,
    session: StoredComputerSession,
    timings: ViewTimings,
  ): Effect.Effect<Result.Result<void, SupervisorStartError>> {
    return this.lifecycle.withPermits(1)(this.startReserved(state, session, timings));
  }

  /**
   * crates/wonderd/src/computer_sessions.rs start_reserved. Starts the durable active session's
   * helper. The caller holds `lifecycle`.
   */
  startReserved(
    state: AppState,
    session: StoredComputerSession,
    timings: ViewTimings,
  ): Effect.Effect<Result.Result<void, SupervisorStartError>> {
    const supervisor = this;
    return Effect.gen(function* () {
      if (!providerAvailable(state)) return Result.fail("Unavailable" as const);

      const durable = yield* Effect.result(state.store.activeComputerSessionForHost(state.hostInstallationId));
      if (Result.isFailure(durable)) return Result.fail("Conflict" as const);
      if (Option.isSome(durable.success) && durable.success.value.id !== session.id) {
        return Result.fail("Conflict" as const);
      }

      const current = supervisor.active;
      if (current !== undefined) {
        if (current.sessionId === session.id && current.ownerDeviceId === session.ownerDeviceId) {
          return Result.succeed(undefined);
        }
        if (current.sessionId === session.id) return Result.fail("Conflict" as const);
      }
      // The durable row names this session as the host's viewer, so a helper still held for
      // another one (a failed capture, a replaced view) is left over: retire it before reserving
      // the next.
      supervisor.active = undefined;
      if (current !== undefined) {
        supervisor.releaseCapabilities(current.sessionId);
        yield* supervisor.retireHelper(current, "viewer_replaced");
      }

      const binary = state.config.computerUseBin;
      if (binary === undefined) return Result.fail("Unavailable" as const);
      supervisor.claimCapabilities(session.id);
      const handshake = NodeCrypto.randomUUID();
      const helper = yield* launchHelper(state.config, binary, handshake);
      if (helper === undefined) return Result.fail("Spawn" as const);
      const stop = new Oneshot<StopCommand>();
      const commands = new Channel<HelperCommand>(64);
      const viewerActivity = new Channel<true>(1);
      const signaling = new SignalingState();
      // Subscribed before the helper runs, so no revocation is missed.
      const scope = yield* Scope.make();
      const revocations = yield* PubSub.subscribe(state.revocations).pipe(Effect.provideService(Scope.Scope, scope));
      const revoked = new Channel<string>(Number.POSITIVE_INFINITY);
      yield* Effect.forkIn(
        Effect.forever(Effect.map(PubSub.take(revocations), (deviceId) => void revoked.trySend(deviceId))),
        scope,
      );
      const join = yield* Effect.forkDetach(
        superviseHelper(supervisor, state, session, handshake, helper, stop, revoked, commands, viewerActivity, timings, signaling).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              // `kill_on_drop`, and the receivers going out of scope with the task.
              if (helper.child.exitCode === null && helper.child.signalCode === null) helper.child.kill("SIGKILL");
              for (const command of commands.close()) dropCommand(command);
              viewerActivity.close();
              return Scope.close(scope, Exit.void);
            }),
          ),
        ),
      );
      if (supervisor.active !== undefined) {
        supervisor.releaseCapabilities(session.id);
        stop.send({ reason: "provider_conflict", endSession: false });
        yield* reapJoin(join, Duration.seconds(1));
        return Result.fail("Conflict" as const);
      }
      supervisor.active = {
        sessionId: session.id,
        ownerDeviceId: session.ownerDeviceId,
        stop,
        join,
        signaling,
        commands,
        viewerActivity,
      };
      return Result.succeed(undefined);
    });
  }

  /** crates/wonderd/src/computer_sessions.rs stop */
  stop(state: AppState, sessionId: string, reason: string): Effect.Effect<void> {
    return this.lifecycle.withPermits(1)(this.stopReserved(state, sessionId, reason));
  }

  /**
   * crates/wonderd/src/computer_sessions.rs stop_reserved. Stops only this session's helper and
   * input. A late stop for a session that is no longer the viewer leaves the live one's control
   * untouched. The caller holds `lifecycle`.
   */
  stopReserved(state: AppState, sessionId: string, reason: string): Effect.Effect<void> {
    const supervisor = this;
    return Effect.gen(function* () {
      const managed = supervisor.active;
      if (managed !== undefined && managed.sessionId === sessionId) {
        supervisor.releaseCapabilities(sessionId);
        supervisor.active = undefined;
        yield* supervisor.retireHelper(managed, reason);
      }
      yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(sessionId, yield* nowText));
    });
  }

  /** crates/wonderd/src/computer_sessions.rs retire_helper: ends a helper already taken out of the slot, within the reap bound. */
  retireHelper(managed: ManagedHelper, reason: string): Effect.Effect<void> {
    this.releaseCapabilities(managed.sessionId);
    const stop = managed.stop;
    managed.stop = undefined;
    stop?.send({ reason, endSession: false });
    return reapJoin(managed.join, Duration.seconds(3));
  }

  /**
   * crates/wonderd/src/computer_sessions.rs shutdown. The Rust function also stops source
   * discovery and remote screens, which are group `computer-screens`'s.
   */
  shutdown(state: AppState): Effect.Effect<void> {
    return this.shutdownCapture(state);
  }

  /** crates/wonderd/src/computer_sessions.rs shutdown_capture */
  shutdownCapture(state: AppState): Effect.Effect<void> {
    const supervisor = this;
    return Effect.gen(function* () {
      const managed = supervisor.active;
      supervisor.active = undefined;
      if (managed === undefined) {
        supervisor.setControlCapable(false);
        return;
      }
      const now = yield* nowText;
      const session = Option.getOrUndefined(
        yield* Effect.orElseSucceed(state.store.computerSession(managed.sessionId), () => Option.none()),
      );
      if (session !== undefined && session.state !== "ended") {
        const ended = Option.getOrUndefined(
          yield* Effect.orElseSucceed(
            state.store.endComputerSession(session.id, session.ownerDeviceId, Option.some(session.generation), now),
            () => Option.none(),
          ),
        );
        if (ended !== undefined) {
          yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(ended.id, now));
          yield* publishSessionEvent(state, ended);
        }
      }
      const stop = managed.stop;
      managed.stop = undefined;
      stop?.send({ reason: "daemon_shutdown", endSession: false });
      yield* reapJoin(managed.join, Duration.seconds(3));
      supervisor.setControlCapable(false);
    });
  }

  /** crates/wonderd/src/computer_sessions.rs retire_durable_sessions */
  retireDurableSessions(state: AppState): Effect.Effect<void> {
    return Effect.gen(function* () {
      const sessions = yield* Effect.orElseSucceed(
        state.store.activeComputerSessionsForHost(state.hostInstallationId),
        () => [] as ReadonlyArray<StoredComputerSession>,
      );
      for (const session of sessions) {
        const now = yield* nowText;
        const ended = Option.getOrUndefined(
          yield* Effect.orElseSucceed(
            state.store.endComputerSession(session.id, session.ownerDeviceId, Option.some(session.generation), now),
            () => Option.none(),
          ),
        );
        if (ended !== undefined) {
          yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(ended.id, now));
          yield* publishSessionEvent(state, ended);
        }
      }
    });
  }

  /** crates/wonderd/src/computer_sessions.rs clear_if */
  clearIf(sessionId: string): void {
    if (this.active !== undefined && this.active.sessionId === sessionId) {
      this.releaseCapabilities(sessionId);
      this.active = undefined;
    }
  }

  /** crates/wonderd/src/computer_sessions.rs signaling_handle */
  signalingHandle(sessionId: string, ownerDeviceId: string): SignalingHandle | undefined {
    const managed = this.active;
    if (managed === undefined || managed.sessionId !== sessionId || managed.ownerDeviceId !== ownerDeviceId) {
      return undefined;
    }
    return new SignalingHandle(managed.signaling, managed.commands, managed.viewerActivity);
  }
}

/** crates/wonderd/src/computer_sessions.rs reap_join */
function reapJoin(join: Fiber.Fiber<void>, wait: Duration.Duration): Effect.Effect<void> {
  return Effect.gen(function* () {
    const done = yield* Effect.timeoutOption(Effect.exit(Fiber.join(join)), wait);
    if (Option.isNone(done)) yield* Fiber.interrupt(join);
  });
}

/** crates/wonderd/src/lib.rs publish_event_with_context, for `WonderEvent::ComputerSessionChanged`. */
export function publishSessionChanged(
  state: AppState,
  session: StoredComputerSession,
  context: EventContext,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const envelope: Sync.HostEventEnvelope = {
      eventId: NodeCrypto.randomUUID(),
      hostEpoch: state.hostEpoch,
      sequence: 0,
      occurredAt: yield* nowText,
      requestId: Option.fromUndefinedOr(context.requestId),
      deviceId: Option.none(),
      conversationId: Option.fromUndefinedOr(context.conversationId),
      messageId: Option.none(),
      threadId: Option.none(),
      turnId: Option.none(),
      itemId: Option.none(),
      approvalId: Option.none(),
      event: {
        type: "computer_session_changed",
        data: { session_id: session.id, generation: session.generation, state: session.state },
      },
    };
    const committed = yield* Effect.result(state.sync.commitEvent(envelope));
    if (Result.isSuccess(committed)) yield* PubSub.publish(state.events, committed.success);
  });
}

/** crates/wonderd/src/computer_sessions.rs publish_session_event */
export function publishSessionEvent(state: AppState, session: StoredComputerSession): Effect.Effect<void> {
  return publishSessionChanged(state, session, { conversationId: session.conversationId });
}

/** crates/wonderd/src/computer_sessions.rs refused_startup_pick: the reason a helper refused the startup `capture.pick` (id 3). */
export function refusedStartupPick(value: Serde.Value, startupPending: ReadonlySet<string>): string | undefined {
  if (helperId(member(value, "id")) !== "3" || !startupPending.has("3")) return undefined;
  // Python reports a missing X11 desktop as an RPC error; native helpers report an unaccepted
  // pick. Both carry the same actionable reason.
  const error = asStr(pointer(value, "error", "code"));
  if (error === undefined && pointer(value, "result", "accepted") !== false) return undefined;
  const code = error ?? asStr(pointer(value, "result", "errorCode"));
  return code !== undefined && diagnosticCode(code) === code ? code : "source_not_found";
}

/**
 * crates/wonderd/src/computer_sessions.rs OpenTimeline. Milliseconds from launching the helper to
 * each startup hop (the first time each is seen), so a slow opening names where it waited.
 */
export class OpenTimeline {
  readonly hops = new Map<string, number>();
  logged = false;

  static hopOf(value: Serde.Value): string | undefined {
    if (asU64(member(value, "id")) === 1n) return "capabilities";
    switch (asStr(member(value, "event"))) {
      case "capture.sourceSelected":
        return "sourceSelected";
      case "signal.offer":
        return "offer";
      case "capture.frameMetadata":
        return "firstFrame";
      case "signal.peerState": {
        const peerState = asStr(member(value, "state"));
        return peerState === "connected" || peerState === "completed" ? "peerConnected" : undefined;
      }
      default:
        return undefined;
    }
  }

  /** Records the hop `value` is, if new. True once, the moment the opening is complete. */
  observe(value: Serde.Value, elapsedMs: number): boolean {
    const hop = OpenTimeline.hopOf(value);
    if (hop !== undefined && !this.hops.has(hop)) this.hops.set(hop, Math.trunc(elapsedMs));
    const complete = !this.logged && this.hops.has("peerConnected") && this.hops.has("firstFrame");
    this.logged ||= complete;
    return complete;
  }

  log(state: AppState, session: StoredComputerSession): void {
    const sourceKind = Option.getOrUndefined(session.sourceKind);
    state.logger.record("info", "computer_session_opened", {
      session: session.id,
      sourceKind: sourceKind === undefined ? null : diagnosticCode(sourceKind),
      hopsMs: Object.fromEntries(this.hops),
    });
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs log_session_end. One content-free record per computer
 * view that stops: its first stored cause, the stage it reached, what closed it and how the
 * helper exited. Never titles, SDP, helper output or per-frame data.
 */
export function logSessionEnd(
  state: AppState,
  session: StoredComputerSession,
  stage: string,
  closedBy: string,
  exit: ExitStatus | undefined,
  elapsedMs: number,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const current = Option.getOrUndefined(
      yield* Effect.orElseSucceed(state.store.computerSession(session.id), () => Option.none()),
    );
    const failure = current === undefined ? undefined : Option.getOrUndefined(current.failureReason);
    const reason = failure === undefined ? undefined : diagnosticCode(failure);
    const sourceKind = Option.getOrUndefined(session.sourceKind);
    const fields = {
      session: session.id,
      stage,
      reason: reason ?? null,
      closedBy: diagnosticCode(closedBy),
      elapsedMs: Math.trunc(elapsedMs),
      sourceKind: sourceKind === undefined ? null : diagnosticCode(sourceKind),
      quality: diagnosticCode(session.videoQuality),
      platform: state.config.platform,
      ...(exit?.code === undefined ? {} : { helperExitCode: exit.code }),
      ...(exit?.signal === undefined ? {} : { helperSignal: exit.signal }),
    };
    state.logger.record(reason === undefined ? "info" : "warn", "computer_session_ended", fields);
    // The same content-free line in the host's log, so a view that failed says why (FIX-HOST-LIVE).
    yield* (reason === undefined ? Effect.logInfo : Effect.logWarning)("computer_session_ended").pipe(
      Effect.annotateLogs(fields),
    );
  });
}

/** crates/wonderd/src/computer_sessions.rs HelperValueAction */
export type HelperValueAction =
  | { readonly _tag: "None" }
  | {
      readonly _tag: "ControlRevoked";
      readonly leaseId: string;
      readonly requestId: string;
      readonly generation: number;
      readonly geometryRevision: number;
      readonly sourceId: string | undefined;
      readonly reason: string;
    }
  | { readonly _tag: "StartCapture" }
  | { readonly _tag: "StopCapture"; readonly reason: string }
  | { readonly _tag: "ProtocolError" };

const NONE: HelperValueAction = { _tag: "None" };
const PROTOCOL_ERROR: HelperValueAction = { _tag: "ProtocolError" };

/** crates/wonderd/src/computer_sessions.rs apply_helper_value (a test helper in Rust): false for a protocol error. */
export function applyHelperValue(
  state: AppState,
  session: StoredComputerSession,
  value: Serde.Value,
): Effect.Effect<boolean, Errors.StoreError> {
  return Effect.map(
    applyHelperValueWithSignaling(state, session, value, new SignalingState()),
    (action) => action._tag !== "ProtocolError",
  );
}

const PEER_STATES = ["new", "checking", "connected", "completed", "failed", "disconnected", "closed", "unknown"];
const CAPTURE_STATES = [
  "awaitingSource",
  "ready",
  "starting",
  "capturing",
  "paused",
  "suspended",
  "idle",
  "permissionDenied",
  "sourceRemoved",
  "failed",
  "stopped",
  "helperRestarted",
];
const TERMINAL_CAPTURE_STATES = ["permissionDenied", "sourceRemoved", "failed", "stopped", "helperRestarted"];

/** crates/wonderd/src/computer_sessions.rs apply_helper_value_with_signaling */
export function applyHelperValueWithSignaling(
  state: AppState,
  launched: StoredComputerSession,
  value: Serde.Value,
  signaling: SignalingState,
): Effect.Effect<HelperValueAction, Errors.StoreError> {
  return Effect.gen(function* () {
    if (member(value, "error") !== undefined) return PROTOCOL_ERROR;

    const event = asStr(member(value, "event"));
    if (event !== undefined) {
      const eventSession = asStr(member(value, "sessionID"));
      const eventGeneration = asU64(member(value, "generation"));
      const eventPeerRevision = asStr(member(value, "peerRevision"));
      if (
        event.startsWith("signal.") &&
        (eventSession === undefined ||
          eventGeneration === undefined ||
          eventPeerRevision === undefined ||
          !validSignalingText(eventPeerRevision, 128))
      ) {
        return PROTOCOL_ERROR;
      }
      const sameSession = eventSession === launched.id && eventGeneration === BigInt(launched.generation);
      if ((eventSession !== undefined || eventGeneration !== undefined) && !sameSession) return NONE;
      if (event.startsWith("signal.") && event !== "signal.peerReady") {
        if (signaling.peerRevision !== undefined && signaling.peerRevision !== eventPeerRevision) return NONE;
      }
      switch (event) {
        case "control.textFocus": {
          const text = (key: string, maximum: number): string | undefined => {
            const found = asStr(member(value, key));
            return found !== undefined && found !== "" && validSignalingText(found, maximum) ? found : undefined;
          };
          const leaseId = text("leaseID", 128);
          const requestId = text("requestID", 160);
          const geometryRevision = asU64(member(value, "geometryRevision"));
          const textInput = asBool(member(value, "textInput"));
          if (
            leaseId === undefined ||
            requestId === undefined ||
            eventSession === undefined ||
            geometryRevision === undefined ||
            textInput === undefined
          ) {
            return PROTOCOL_ERROR;
          }
          // The computer reads focus while control may be ending. Only the session's live lease
          // moves the phone's keyboard.
          const now = yield* nowText;
          const lease = Option.getOrUndefined(
            yield* Effect.orElseSucceed(state.store.computerControlLease(leaseId), () => Option.none()),
          );
          const live =
            lease !== undefined &&
            lease.status === "active" &&
            lease.expiresAt > now &&
            lease.sessionId === launched.id &&
            lease.sessionGeneration === launched.generation &&
            lease.clientRequestId === requestId;
          const revoked = signaling.revokedLease?.[0] === leaseId;
          if (!live || revoked) {
            // Control has ended; there is nothing to type into.
            signaling.textInputFocused = undefined;
          } else if (geometryRevision >= BigInt(signaling.sourceBindingRevision)) {
            // A report from the view before a window switch is stale.
            signaling.textInputFocused = textInput;
          }
          return NONE;
        }
        case "control.revoked": {
          if (!sameSession) return PROTOCOL_ERROR;
          const reason = asStr(member(value, "reason"));
          if (reason === undefined || !validSignalingText(reason, 128)) return PROTOCOL_ERROR;
          const leaseId = asStr(member(value, "leaseID"));
          if (leaseId === undefined || !validSignalingText(leaseId, 128)) return PROTOCOL_ERROR;
          const requestId = asStr(member(value, "requestID"));
          if (requestId === undefined || !validSignalingText(requestId, 160)) return PROTOCOL_ERROR;
          const geometryRevision = asStoredU64(member(value, "geometryRevision"));
          if (geometryRevision === undefined) return PROTOCOL_ERROR;
          const given = member(value, "sourceID");
          let sourceId: string | undefined;
          if (given === undefined || given === null) sourceId = undefined;
          else if (typeof given === "string" && validSignalingText(given, 160)) sourceId = given;
          else return PROTOCOL_ERROR;
          return {
            _tag: "ControlRevoked",
            leaseId,
            requestId,
            generation: launched.generation,
            geometryRevision,
            sourceId,
            reason,
          };
        }
        case "signal.peerReady":
          if (signaling.peerRevision === undefined) {
            signaling.peerRevision = eventPeerRevision;
            signaling.closed = false;
            signaling.peerState = "new";
            signaling.peerInterruptedSince = undefined;
            signaling.firstFrameObserved = false;
          }
          return NONE;
        case "signal.offer": {
          const sdp = asStr(member(value, "sdp"));
          if (sdp === undefined) return PROTOCOL_ERROR;
          if (asStr(member(value, "type")) !== "offer" || !validSdp(sdp)) return PROTOCOL_ERROR;
          if (signaling.closed) return NONE;
          signaling.peerRevision ??= eventPeerRevision;
          // Kept as the helper sent it: `signalingSnapshot` ranks Tailscale last for the route a poll
          // arrives on.
          const offer = { type: "offer", sdp };
          if (signaling.offer !== undefined) {
            return signaling.offer.type === offer.type && signaling.offer.sdp === offer.sdp ? NONE : PROTOCOL_ERROR;
          }
          signaling.offer = offer;
          return NONE;
        }
        case "signal.candidate": {
          const given = asStr(member(value, "candidate"));
          if (given === undefined) return PROTOCOL_ERROR;
          const line = asU64(member(value, "sdpMLineIndex"));
          if (line === undefined || line > 0x7fff_ffffn) return PROTOCOL_ERROR;
          const sdpMLineIndex = Number(line);
          if (
            Buffer.byteLength(given, "utf8") > MAX_SIGNALING_CANDIDATE_BYTES ||
            !given.startsWith("candidate:") ||
            /\p{Cc}/u.test(given)
          ) {
            return PROTOCOL_ERROR;
          }
          const sdpMid = asStr(member(value, "sdpMid"));
          if (sdpMid !== undefined && !validSignalingText(sdpMid, 128)) return PROTOCOL_ERROR;
          const usernameFragment = asStr(member(value, "usernameFragment"));
          if (usernameFragment !== undefined && !validSignalingText(usernameFragment, 256)) return PROTOCOL_ERROR;
          const candidate = given;
          if (
            signaling.localCandidates.some(
              (existing) =>
                existing.candidate === candidate &&
                existing.sdpMid === sdpMid &&
                existing.sdpMLineIndex === sdpMLineIndex &&
                existing.usernameFragment === usernameFragment,
            )
          ) {
            return NONE;
          }
          if (signaling.localCandidates.length >= MAX_SIGNALING_CANDIDATES) return PROTOCOL_ERROR;
          const last = signaling.localCandidates.at(-1);
          signaling.localCandidates.push({
            sequence: last === undefined ? 1 : last.sequence + 1,
            candidate,
            sdpMid,
            sdpMLineIndex,
            usernameFragment,
          });
          return NONE;
        }
        case "signal.peerState": {
          const peerState = asStr(member(value, "state"));
          if (peerState === undefined || !PEER_STATES.includes(peerState)) return PROTOCOL_ERROR;
          // `disconnected` is transient: WebRTC keeps checking and usually reconnects after a
          // roam. The supervisor's grace timer, not this report, ends a view that does not recover.
          const terminal = peerState === "failed" || peerState === "closed";
          signaling.peerState = peerState;
          if (peerState === "connected" || peerState === "completed") signaling.peerInterruptedSince = undefined;
          else if (peerState === "disconnected") signaling.peerInterruptedSince ??= yield* nowMillis;
          if (terminal) signaling.fail(peerState === "closed" ? "peer_connection_closed" : "peer_connection_failed");
          yield* reconcileMediaState(state, launched, signaling);
          return terminal ? { _tag: "StopCapture", reason: "peer_connection_terminal" } : NONE;
        }
        case "signal.failed": {
          const reason = asStr(member(value, "reason"));
          if (reason === undefined || !validSignalingText(reason, 128)) return PROTOCOL_ERROR;
          signaling.fail(reason);
          yield* reconcileMediaState(state, launched, signaling);
          return { _tag: "StopCapture", reason: "peer_connection_failed" };
        }
        case "signal.closed": {
          const reason = asStr(member(value, "reason"));
          if (reason === undefined || !validSignalingText(reason, 128)) return PROTOCOL_ERROR;
          signaling.closed = true;
          signaling.peerState = "closed";
          signaling.clearEphemeral(reason);
          yield* reconcileMediaState(state, launched, signaling);
          return { _tag: "StopCapture", reason: "publisher_closed" };
        }
        case "signal.answerApplied":
          return NONE;
        default:
          if (event.startsWith("signal.")) return PROTOCOL_ERROR;
      }
    }
    const statusValue = pointer(value, "result", "status") ?? member(value, "status");
    if (statusValue === undefined) {
      return member(value, "id") !== undefined || member(value, "event") !== undefined ? NONE : PROTOCOL_ERROR;
    }
    const status = helperStatus(statusValue);
    if (status === undefined) return PROTOCOL_ERROR;
    // A late event from a previous helper or session is ignored, never applied to the current
    // durable row.
    if (status.sessionId !== launched.id || status.generation !== launched.generation) return NONE;
    if (!CAPTURE_STATES.includes(status.state)) return PROTOCOL_ERROR;
    if (signaling.sourceRebinding) return NONE;
    // Supervision outlives a view. Compare against the durable current binding, not the source
    // snapshot with which this helper was originally launched.
    const session = Option.getOrUndefined(yield* state.store.computerSession(launched.id));
    if (session === undefined) return NONE;
    const boundSource = Option.getOrUndefined(session.sourceId);
    if (
      session.state === "ended" ||
      session.state === "failed" ||
      (status.geometryRevision !== undefined && status.geometryRevision < session.geometryRevision) ||
      // Preparation can publish the revision before its first source is selected. Only an
      // established binding makes this mismatch stale.
      (boundSource !== undefined &&
        status.geometryRevision === session.geometryRevision &&
        status.sourceId !== undefined &&
        status.sourceId !== boundSource)
    ) {
      return NONE;
    }
    const frameMetadata = event === "capture.frameMetadata";
    const identityValidFrameMetadata = frameMetadata && frameMetadataMatchesSession(status.lastFrame, session);
    const capturePrepared = event === "capture.prepared";
    // The helper reports `awaitingSource` once prepared, before it applies the pick the host
    // sends right after. A session that already names its source is still preparing then:
    // relaying it would briefly tell the phone to choose what to share on the Mac.
    const captureState = status.state === "awaitingSource" && boundSource !== undefined ? "preparing" : status.state;
    // Recheck after the database read: a rebind may have completed while this old event was
    // reading its previous source snapshot.
    if (signaling.sourceRebinding || (status.geometryRevision ?? 0) < signaling.sourceBindingRevision) return NONE;
    const captureChanged =
      capturePrepared ||
      signaling.captureState !== captureState ||
      (identityValidFrameMetadata &&
        (!signaling.firstFrameObserved || signaling.frameGeometryRevision !== status.geometryRevision));
    if (capturePrepared) {
      signaling.clearEphemeral();
      signaling.closed = false;
      signaling.peerState = "new";
    }
    if (identityValidFrameMetadata) {
      signaling.firstFrameObserved = true;
      signaling.frameGeometryRevision = status.geometryRevision;
    }
    signaling.captureState = captureState;
    if (TERMINAL_CAPTURE_STATES.includes(status.state)) {
      signaling.fail(status.reason ?? status.message ?? "helper_capture_failed");
    }
    if (frameMetadata && !captureChanged) return NONE;
    const [stateValue, failureReason] = signaling.desiredState();
    const source = helperSource(member(value, "source"));
    const frame = identityValidFrameMetadata ? status.lastFrame : undefined;
    const contentRect = source?.contentRect;
    const updated = Option.getOrUndefined(
      yield* state.store.transitionComputerSession(
        session.id,
        session.generation,
        stateValue,
        Option.fromUndefinedOr(status.sourceId ?? source?.id),
        Option.fromUndefinedOr(source?.title),
        Option.fromUndefinedOr(source?.kind),
        Option.fromUndefinedOr(frame?.sourceWidth ?? source?.width),
        Option.fromUndefinedOr(frame?.sourceHeight ?? source?.height),
        Option.fromUndefinedOr(frame?.scale ?? source?.scale),
        Option.fromUndefinedOr(contentRect === undefined ? undefined : rectJson(contentRect)),
        status.geometryRevision ?? 0,
        Option.fromUndefinedOr(failureReason),
        yield* nowText,
      ),
    );
    // A terminal capture state retires the helper now rather than at the viewer timeout, so a
    // retry can open the next view at once.
    if (stateValue === "failed") {
      if (updated !== undefined) {
        yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(session.id, updated.updatedAt));
        yield* publishSessionEvent(state, updated);
      }
      return { _tag: "StopCapture", reason: "capture_terminal" };
    }
    if (updated === undefined) return NONE;
    yield* publishSessionEvent(state, updated);
    return eventIsSourceSelected(value, status) ? { _tag: "StartCapture" } : NONE;
  });
}

/** crates/wonderd/src/computer_sessions.rs event_is_source_selected */
export function eventIsSourceSelected(value: Serde.Value, status: HelperStatus): boolean {
  return asStr(member(value, "event")) === "capture.sourceSelected" && status.state === "ready";
}

/** crates/wonderd/src/computer_sessions.rs frame_metadata_matches_session */
export function frameMetadataMatchesSession(
  frame: HelperFrameMetadata | undefined,
  session: StoredComputerSession,
): boolean {
  return frame !== undefined && frame.sessionId === session.id && frame.generation === session.generation;
}

/** crates/wonderd/src/computer_sessions.rs reconcile_media_state */
export function reconcileMediaState(
  state: AppState,
  session: StoredComputerSession,
  signaling: SignalingState,
): Effect.Effect<void, Errors.StoreError> {
  return Effect.gen(function* () {
    if (signaling.sourceRebinding) return;
    const [desired, failureReason] = signaling.desiredState();
    const current = Option.getOrUndefined(yield* state.store.computerSession(session.id));
    if (current === undefined) return;
    // A failed view keeps its first failure reason.
    if (current.state === "ended" || current.state === "failed") return;
    if (current.state === desired && Option.getOrUndefined(current.failureReason) === failureReason) return;
    const updated = Option.getOrUndefined(
      yield* Effect.orElseSucceed(
        state.store.transitionComputerSession(
          session.id,
          session.generation,
          desired,
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          current.geometryRevision,
          Option.fromUndefinedOr(failureReason),
          yield* nowText,
        ),
        () => Option.none(),
      ),
    );
    if (updated === undefined) return;
    if (desired === "failed") {
      yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(session.id, updated.updatedAt));
    }
    yield* publishSessionEvent(state, updated);
  });
}

/** crates/wonderd/src/computer_sessions.rs fail_session */
export function failSession(state: AppState, session: StoredComputerSession, reason: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* nowText;
    // The helper may have advanced the source binding since launch; a launch-time revision would
    // no longer match and leave the view open.
    const current = Option.getOrUndefined(
      yield* Effect.orElseSucceed(state.store.computerSession(session.id), () => Option.none()),
    );
    const geometryRevision =
      current === undefined ? session.geometryRevision : Math.max(current.geometryRevision, session.geometryRevision);
    const updated = Option.getOrUndefined(
      yield* Effect.orElseSucceed(
        state.store.transitionComputerSession(
          session.id,
          session.generation,
          "failed",
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          geometryRevision,
          Option.some(reason),
          now,
        ),
        () => Option.none(),
      ),
    );
    if (updated !== undefined) {
      yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(session.id, now));
      yield* publishSessionEvent(state, updated);
    }
  });
}

/** crates/wonderd/src/computer_sessions.rs end_session_for_owner */
export function endSessionForOwner(
  state: AppState,
  session: StoredComputerSession,
  reason: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* nowText;
    if (reason === "viewer_timeout") {
      const current = Option.getOrUndefined(
        yield* Effect.orElseSucceed(state.store.computerSession(session.id), () => Option.none()),
      );
      const known = ["preparing", "awaitingSource", "live", "paused", "stale", "failed", "ended", "unavailable"];
      if (current !== undefined && known.includes(current.state)) {
        yield* Effect.ignore(
          state.store.transitionComputerSession(
            current.id,
            current.generation,
            current.state as ComputerSessions.ComputerSessionState,
            Option.none(),
            Option.none(),
            Option.none(),
            Option.none(),
            Option.none(),
            Option.none(),
            Option.none(),
            current.geometryRevision,
            Option.some(reason),
            now,
          ),
        );
      }
    }
    const ended = Option.getOrUndefined(
      yield* Effect.orElseSucceed(
        state.store.endComputerSession(session.id, session.ownerDeviceId, Option.some(session.generation), now),
        () => Option.none(),
      ),
    );
    if (ended !== undefined) yield* publishSessionEvent(state, ended);
    yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(session.id, now));
  });
}

/** How the helper process ended, once it has. */
interface ChildExit {
  status: ExitStatus | undefined;
  exited: boolean;
  readonly wait: Effect.Effect<void>;
}

/** `child.wait()`: one watch on the process for the whole supervision. */
function watchExit(helper: LaunchedHelper, mail: Channel<ProcessMail>): ChildExit {
  const waiters: Array<() => void> = [];
  const exit: ChildExit = {
    status: undefined,
    exited: false,
    wait: Effect.callback<void>((resume) => {
      if (exit.exited) return resume(Effect.void);
      const waiter = (): void => resume(Effect.void);
      waiters.push(waiter);
      return Effect.sync(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
      });
    }),
  };
  const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exit.exited) return;
    exit.exited = true;
    exit.status = { code: code ?? undefined, signal: signalNumber(signal) };
    mail.trySend({ _tag: "Exit" });
    for (const waiter of waiters.splice(0)) waiter();
  };
  if (helper.child.exitCode !== null || helper.child.signalCode !== null) {
    settle(helper.child.exitCode, helper.child.signalCode);
  } else {
    helper.child.once("exit", settle);
  }
  return exit;
}

/**
 * crates/wonderd/src/computer_sessions.rs stop_child. Stops and reaps the helper within about a
 * second, whatever state it is in.
 */
export function stopChild(helper: LaunchedHelper, exit: ChildExit, handshake: string): Effect.Effect<ExitStatus | undefined> {
  return Effect.gen(function* () {
    // Release held native input before asking the helper to exit. The helper repeats this in its
    // stop handler for crash and timeout races.
    yield* Effect.timeoutOption(
      writeHelperRequest(helper.stdin, 98, "control.releaseAll", { handshake }),
      HELPER_STOP_WRITE_TIMEOUT,
    );
    yield* Effect.timeoutOption(writeHelperRequest(helper.stdin, 99, "stop", { handshake }), HELPER_STOP_WRITE_TIMEOUT);
    // Close the pipe so a helper reading its input sees the end.
    yield* Effect.timeoutOption(
      Effect.callback<void>((resume) => {
        if (helper.stdin.destroyed || helper.stdin.writableEnded) return resume(Effect.void);
        helper.stdin.end(() => resume(Effect.void));
      }),
      HELPER_STOP_WRITE_TIMEOUT,
    );
    const reaped = yield* Effect.timeoutOption(exit.wait, Duration.millis(750));
    if (Option.isNone(reaped)) {
      helper.child.kill("SIGKILL");
      yield* exit.wait;
    }
    return exit.status;
  });
}

type ProcessMail =
  | { readonly _tag: "Line"; readonly raw: Uint8Array }
  | { readonly _tag: "ReadError"; readonly kind: "InvalidData" | "Other" }
  | { readonly _tag: "Eof" }
  | { readonly _tag: "Exit" };

/** The helper's output as lines, in the order written; reading stops at the first refusal. */
function readLines(helper: LaunchedHelper, mail: Channel<ProcessMail>): void {
  const buffer = new LineBuffer(MAX_SESSION_HELPER_LINE_BYTES);
  let done = false;
  const finish = (last: ProcessMail): void => {
    if (done) return;
    done = true;
    mail.trySend(last);
    helper.stdout.removeAllListeners("data");
    helper.stdout.resume();
  };
  helper.stdout.on("data", (chunk: Buffer) => {
    if (done) return;
    try {
      for (const raw of buffer.push(chunk)) mail.trySend({ _tag: "Line", raw });
    } catch (error) {
      finish({
        _tag: "ReadError",
        kind: Schema.is(HelperLineError)(error) && error.kind === "InvalidData" ? "InvalidData" : "Other",
      });
    }
  });
  helper.stdout.once("end", () => {
    try {
      buffer.end();
      finish({ _tag: "Eof" });
    } catch {
      finish({ _tag: "ReadError", kind: "Other" });
    }
  });
  helper.stdout.once("error", () => finish({ _tag: "ReadError", kind: "Other" }));
}

const withParams = (common: JsonObject, extra: JsonObject): JsonObject => ({ ...common, ...extra });

/** crates/wonderd/src/computer_sessions.rs supervise_helper */
export function superviseHelper(
  supervisor: ComputerSessionSupervisor,
  state: AppState,
  session: StoredComputerSession,
  handshake: string,
  helper: LaunchedHelper,
  stopRx: Oneshot<StopCommand>,
  revocations: Channel<string>,
  commandRx: Channel<HelperCommand>,
  viewerActivityRx: Channel<true>,
  timings: ViewTimings,
  signaling: SignalingState,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const stdin = helper.stdin;
    const sourceId = Option.getOrUndefined(session.sourceId);
    const common: JsonObject = { sessionID: session.id, generation: session.generation, handshake };
    const prepareParams = withParams(common, {
      viewerCount: 1,
      sourceID: sourceId ?? null,
      videoQuality: session.videoQuality,
      videoMaxFramesPerSecond: session.videoMaxFps,
    });
    const pickParams = sourceId === undefined ? common : withParams(common, { sourceID: sourceId });
    const startupPending = new Set(["2", "3"]);
    const pendingControl = new Map<number, Oneshot<Result.Result<Serde.Value, string>>>();
    const mail = new Channel<ProcessMail>(Number.POSITIVE_INFINITY);
    const exit = watchExit(helper, mail);
    readLines(helper, mail);
    let nextCommandId = 4;
    const started = yield* nowMillis;
    const startupDeadline = started + Duration.toMillis(helperStartupTimeout(state.config.platform));
    const viewerActivityLease = ViewerActivityLease.withDuration(timings.viewerActivityLease, started);
    const openingDeadline = OpeningDeadline.withBudget(timings.openingDeadline, started);
    let viewerActivityOpen = true;
    const peerRecovery = PeerRecoveryTimer.withGrace(PEER_RECOVERY_GRACE);
    let intentionalStop: StopCommand | undefined;
    const openTimeline = new OpenTimeline();
    // Set once the helper process has exited; reading then continues until its output ends or
    // the drain deadline passes.
    let helperExited = false;
    let exitDrainDeadline: number | undefined;
    let outputEnded = false;

    const stopWith = (reason: string, endSession = false): void => {
      intentionalStop = { reason, endSession };
    };
    const send = (method: string, params: Serde.Value): Effect.Effect<boolean> =>
      writeHelperRequest(stdin, nextCommandId, method, params);

    // A simulator session asks about its exact device; other sessions send the same request as before.
    const simulatorSourceId = Option.getOrUndefined(session.sourceKind) === "simulator" ? sourceId : undefined;
    const capabilitiesParams: JsonObject =
      simulatorSourceId === undefined ? { handshake } : { handshake, sourceID: simulatorSourceId };
    if (
      !(yield* writeHelperRequest(stdin, 1, "capabilities", capabilitiesParams)) ||
      !(yield* writeHelperRequest(stdin, 2, "capture.prepare", prepareParams)) ||
      !(yield* writeHelperRequest(stdin, 3, "capture.pick", pickParams))
    ) {
      yield* failSession(state, session, "helper_write_failed");
      stopWith("helper_write_failed");
    }

    /** One line of the helper's output. */
    const onLine = (raw: Uint8Array): Effect.Effect<void> =>
      Effect.gen(function* () {
        const parsed = Serde.parseSlice(raw);
        if (Result.isFailure(parsed)) {
          yield* failSession(state, session, "helper_invalid_json");
          return stopWith("helper_invalid_json");
        }
        const value = parsed.success;
        if (openTimeline.observe(value, (yield* nowMillis) - started)) openTimeline.log(state, session);
        const refused = refusedStartupPick(value, startupPending);
        if (refused !== undefined) {
          // The chosen window or display could not be selected (it closed before sharing began).
          // Nothing else will move the view on.
          yield* failSession(state, session, refused);
          return stopWith("capture_pick_refused");
        }
        const numericId = asU64(member(value, "id"));
        if (numericId === 1n) {
          // Another session's late report must not change the live view.
          if (supervisor.setSessionCapabilities(session.id, value) && simulatorSourceId !== undefined) {
            supervisor.setSimulatorControl(helperSimulatorControl(value, simulatorSourceId));
            // The answer can follow the view going live; tell the phone.
            const current = Option.getOrUndefined(
              yield* Effect.orElseSucceed(state.store.computerSession(session.id), () => Option.none()),
            );
            if (current !== undefined) yield* publishSessionEvent(state, current);
          }
          signaling.clipboardCapable = asU64(pointer(value, "result", "clipboard", "version")) === 1n;
          // Older helpers do not know capability negotiation; that response is optional so
          // view-only startup remains compatible.
          if (member(value, "error") !== undefined) return;
        }
        const id = helperId(member(value, "id"));
        if (id !== undefined) startupPending.delete(id);
        if (numericId !== undefined) {
          const key = numericId <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(numericId) : -1;
          const response = pendingControl.get(key);
          if (response !== undefined) {
            pendingControl.delete(key);
            const code = asStr(pointer(value, "error", "code"));
            const result = member(value, "result");
            response.send(
              code !== undefined
                ? Result.fail(code)
                : result !== undefined
                  ? Result.succeed(result)
                  : Result.fail("helper response was invalid"),
            );
            return;
          }
        }
        const applied = yield* Effect.result(applyHelperValueWithSignaling(state, session, value, signaling));
        if (Result.isFailure(applied)) {
          yield* failSession(state, session, "helper_state_update_failed");
          return stopWith("helper_state_update_failed");
        }
        const action = applied.success;
        switch (action._tag) {
          case "ControlRevoked": {
            signaling.textInputFocused = undefined;
            signaling.revokedLease = [action.leaseId, action.reason];
            const lease = Option.getOrUndefined(
              yield* Effect.orElseSucceed(state.store.computerControlLease(action.leaseId), () => Option.none()),
            );
            if (
              lease !== undefined &&
              lease.clientRequestId === action.requestId &&
              lease.sessionId === session.id &&
              lease.ownerDeviceId === session.ownerDeviceId &&
              lease.hostInstallationId === session.hostInstallationId &&
              lease.conversationId === session.conversationId &&
              lease.sessionGeneration === action.generation &&
              ((lease.geometryRevision === action.geometryRevision &&
                Option.getOrUndefined(lease.sourceId) === action.sourceId) ||
                // A local Stop can arrive after helper rebind but before its durable source
                // commit. It still owns this exact session, lease and consent, and must win.
                (signaling.sourceRebinding && action.geometryRevision > lease.geometryRevision))
            ) {
              yield* Effect.ignore(
                state.store.releaseComputerControlLease(action.leaseId, session.ownerDeviceId, yield* nowText),
              );
            }
            return;
          }
          case "StartCapture":
            yield* send("capture.start", common);
            nextCommandId += 1;
            return;
          case "StopCapture":
            yield* send("capture.stop", withParams(common, { reason: action.reason }));
            return stopWith(action.reason);
          case "None":
            return;
          case "ProtocolError":
            yield* failSession(state, session, "helper_protocol_error");
            return stopWith("helper_protocol_error");
        }
      });

    /** One command from a handler. */
    const onCommand = (command: HelperCommand): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (command._tag === "Control") {
          const extra = command.params;
          const fullParams =
            extra !== null && typeof extra === "object" && !Array.isArray(extra) && !(extra instanceof Serde.Float)
              ? withParams(common, extra as JsonObject)
              : common;
          const commandId = nextCommandId;
          pendingControl.set(commandId, command.response);
          if (!(yield* writeHelperRequest(stdin, commandId, command.method, fullParams))) {
            pendingControl.delete(commandId);
            command.response.send(Result.fail("helper_write_failed"));
            yield* failSession(state, session, "helper_write_failed");
            return stopWith("helper_write_failed");
          }
          nextCommandId += 1;
          return;
        }
        let method: string;
        let params: JsonObject;
        if (command._tag === "RemoteAnswer") {
          method = "signal.answer";
          params = withParams(common, { peerRevision: command.peerRevision, sdp: command.sdp });
        } else if (command._tag === "RemoteCandidate") {
          method = "signal.candidate";
          params = withParams(common, {
            peerRevision: command.peerRevision,
            sequence: command.sequence,
            candidate: command.candidate,
            sdpMid: command.sdpMid ?? null,
            sdpMLineIndex: command.sdpMLineIndex,
            usernameFragment: command.usernameFragment ?? null,
          });
        } else {
          method = "signal.close";
          params = withParams(common, { peerRevision: command.peerRevision, reason: command.reason });
        }
        const wasDelivered = yield* send(method, params);
        if (command._tag === "RemoteAnswer") {
          if (wasDelivered) signaling.commitAnswer(command.sdp);
          else signaling.rollbackAnswer(command.sdp);
        } else if (command._tag === "RemoteCandidate") {
          if (wasDelivered) signaling.commitCandidate(command.sequence);
          else signaling.rollbackCandidate(command.sequence);
        } else if (wasDelivered) {
          signaling.closed = true;
          signaling.peerState = "closed";
          signaling.clearEphemeral(command.reason);
        }
        command.delivered.send(wasDelivered);
        if (!wasDelivered) {
          yield* failSession(state, session, "helper_write_failed");
          return stopWith("helper_write_failed");
        }
        nextCommandId += 1;
      });

    /** A deadline that passed while nothing else was ready. True when one was handled. */
    const onDeadline = (now: number): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (peerRecovery.deadline !== undefined && now >= peerRecovery.deadline) {
          // A reconnect that raced the deadline wins.
          if (signaling.peerInterruptedSince === undefined) return true;
          signaling.fail("peer_connection_disconnected");
          if (Result.isFailure(yield* Effect.result(reconcileMediaState(state, session, signaling)))) {
            yield* failSession(state, session, "helper_state_update_failed");
          }
          yield* send("capture.stop", withParams(common, { reason: "peer_connection_terminal" }));
          stopWith("peer_connection_disconnected");
          return true;
        }
        if (openingDeadline.armed && now >= openingDeadline.deadline) {
          // Polling, answers and candidates all wake this loop, but only a phase change moves the
          // deadline, so reaching it with the view still opening means no picture is coming. A
          // frame that raced the deadline wins.
          if (!isOpening(signaling.phase())) return true;
          signaling.fail("first_frame_timeout");
          if (Result.isFailure(yield* Effect.result(reconcileMediaState(state, session, signaling)))) {
            yield* failSession(state, session, "helper_state_update_failed");
          }
          yield* send("capture.stop", withParams(common, { reason: "first_frame_timeout" }));
          stopWith("first_frame_timeout");
          return true;
        }
        if (startupPending.size > 0 && now >= startupDeadline) {
          yield* failSession(state, session, "helper_startup_timeout");
          stopWith("helper_startup_timeout");
          return true;
        }
        if (now >= viewerActivityLease.deadline) {
          // A valid request can race the deadline after coalescing into the one-slot channel.
          // Honor that activity before failing closed.
          if (viewerActivityRx.tryRecv() !== undefined) {
            viewerActivityLease.reset(now);
            return true;
          }
          stopWith("viewer_timeout", true);
          return true;
        }
        return false;
      });

    let turn = 0;
    while (intentionalStop === undefined && !outputEnded) {
      const now = yield* nowMillis;
      openingDeadline.sync(signaling.phase(), now);
      const wasInterrupted = peerRecovery.armed();
      peerRecovery.sync(signaling.peerInterruptedSince);
      if (!wasInterrupted && peerRecovery.armed()) {
        // Nothing the phone sends can arrive now: end control and let go of held keys and
        // buttons instead of waiting for the lease.
        yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(session.id, yield* nowText));
        yield* send("control.releaseAll", common);
        nextCommandId += 1;
      }

      // The branches of the Rust `select!`, tried in turn from a moving start so none starves.
      const branches: ReadonlyArray<() => Effect.Effect<boolean>> = [
        () =>
          Effect.gen(function* () {
            const item = mail.tryRecv();
            if (item === undefined) return false;
            if (item._tag === "Exit") {
              helperExited = true;
              exitDrainDeadline = (yield* nowMillis) + Duration.toMillis(HELPER_EXIT_DRAIN);
            } else if (item._tag === "Line") yield* onLine(item.raw);
            else if (item._tag === "Eof") outputEnded = true;
            else {
              const reason = item.kind === "InvalidData" ? "helper_line_too_large" : "helper_read_failed";
              yield* failSession(state, session, reason);
              stopWith(reason);
            }
            return true;
          }),
        () =>
          Effect.sync(() => {
            if (!stopRx.settled) return false;
            const received = stopRx.outcome;
            intentionalStop =
              received !== undefined && received._tag === "Sent"
                ? received.value
                : { reason: "supervisor_dropped", endSession: true };
            return true;
          }),
        () =>
          Effect.gen(function* () {
            const command = commandRx.tryRecv();
            if (command === undefined) {
              if (!commandRx.closed) return false;
              stopWith("signaling_channel_closed", true);
              return true;
            }
            yield* onCommand(command);
            return true;
          }),
        () =>
          Effect.gen(function* () {
            if (!viewerActivityOpen) return false;
            if (viewerActivityRx.tryRecv() !== undefined) {
              viewerActivityLease.reset(yield* nowMillis);
              return true;
            }
            if (!viewerActivityRx.closed) return false;
            viewerActivityOpen = false;
            return true;
          }),
        () =>
          Effect.sync(() => {
            const deviceId = revocations.tryRecv();
            if (deviceId === undefined) return false;
            if (deviceId === session.ownerDeviceId) stopWith("owner_revoked", true);
            return true;
          }),
      ];
      let handled = false;
      for (let offset = 0; offset < branches.length && !handled; offset += 1) {
        handled = yield* branches[(turn + offset) % branches.length]!();
      }
      turn += 1;
      if (handled) continue;
      if (helperExited && exitDrainDeadline !== undefined && now >= exitDrainDeadline) break;
      if (yield* onDeadline(now)) continue;

      const deadlines = [viewerActivityLease.deadline];
      if (helperExited && exitDrainDeadline !== undefined) deadlines.push(exitDrainDeadline);
      if (peerRecovery.deadline !== undefined) deadlines.push(peerRecovery.deadline);
      if (openingDeadline.armed) deadlines.push(openingDeadline.deadline);
      if (startupPending.size > 0) deadlines.push(startupDeadline);
      yield* Effect.raceAll([
        mail.ready,
        stopRx.ready,
        commandRx.ready,
        ...(viewerActivityOpen ? [viewerActivityRx.ready] : []),
        revocations.ready,
        sleepUntil(Math.min(...deadlines)),
      ]);
    }

    for (const response of pendingControl.values()) response.send(Result.fail("computer helper stopped"));
    pendingControl.clear();

    const stage = startupPending.size > 0 ? "startup" : signaling.shared ? "sharing" : "connecting";
    let closedBy: string;
    let exitStatus: ExitStatus | undefined;
    // TypeScript narrows `intentionalStop` to `undefined` here, because the closures above assign it.
    const stopped = intentionalStop as StopCommand | undefined;
    if (stopped !== undefined) {
      exitStatus = yield* stopChild(helper, exit, handshake);
      if (stopped.endSession) yield* endSessionForOwner(state, session, stopped.reason);
      closedBy = stopped.reason;
    } else if (helperExited) {
      yield* failSession(state, session, "helper_exited");
      closedBy = "helper_exited";
      exitStatus = exit.status;
    } else {
      // Output ended while the process may still run. Never wait on it unbounded: that would
      // keep the only computer view taken.
      const waited = yield* Effect.timeoutOption(exit.wait, HELPER_OUTPUT_CLOSED_GRACE);
      if (Option.isSome(waited)) {
        yield* failSession(state, session, "helper_exited");
        closedBy = "helper_exited";
        exitStatus = exit.status;
      } else {
        yield* failSession(state, session, "helper_output_closed");
        exitStatus = yield* stopChild(helper, exit, handshake);
        closedBy = "helper_output_closed";
      }
    }
    // The record comes before the slot frees: whoever sees the view gone (the next view, a test,
    // a diagnostics reader) finds why it ended.
    yield* logSessionEnd(state, session, stage, closedBy, exitStatus, (yield* nowMillis) - started);
    supervisor.clearIf(session.id);
  });
}
