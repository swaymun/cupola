// @effect-diagnostics nodeBuiltinImport:off -- fresh ids for sessions and leases.
/**
 * The routes of a computer view: open, read, quality, source, admission, control (acquire,
 * heartbeat, input, release, resume), end, and agent takeover requests.
 *
 * Ported from crates/wonderd/src/computer_sessions.rs: `create` through `end`, and the takeover
 * request handlers. Each handler takes what its axum extractors gave the Rust one: the state, the
 * paired device (undefined for the owner at the computer), the path's id and the decoded body.
 */
import * as NodeCrypto from "node:crypto";

import { Decode, Http, Serde } from "@cupola/module-rpc-core";
import type { ComputerSessions } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import { Oneshot } from "./channel.ts";
import { type AppState, nowMillis, nowText, providerAvailable, textAt } from "./state.ts";
import {
  DEFAULT_VIEW_TIMINGS,
  failSession,
  logSessionEnd,
  publishSessionChanged,
  publishSessionEvent,
  type SessionControl,
  type SignalingHandle,
  startErrorReason,
  TAKEOVER_PUSH_PREFIX,
  type TakeoverOpen,
  type TakeoverRequest,
  type TakeoverState,
  takeoverEnded,
} from "./supervisor.ts";
import * as Wire from "./wire.ts";

type StoredComputerSession = ComputerSessions.StoredComputerSession;
type StoredComputerControlLease = ComputerSessions.StoredComputerControlLease;
type Device = Http.AuthenticatedDevice | undefined;
type Answer = Effect.Effect<Http.HostResponse>;

const none = Option.none();
const some = Option.fromUndefinedOr;
const orUndefined = Option.getOrUndefined;

/** A tokio `MutexGuard` a handler takes, may drop early, and always drops on its way out. */
class Guard {
  held = false;
  readonly semaphore: Semaphore.Semaphore;

  constructor(semaphore: Semaphore.Semaphore) {
    this.semaphore = semaphore;
  }

  get take(): Effect.Effect<void> {
    return Effect.map(Semaphore.take(this.semaphore, 1), () => {
      this.held = true;
    });
  }

  get drop(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (!this.held) return Effect.void;
      this.held = false;
      return Effect.asVoid(Semaphore.release(this.semaphore, 1));
    });
  }
}

/** Runs a handler's body and drops every guard it still holds, as the end of a Rust scope does. */
const scoped = <A>(guards: ReadonlyArray<Guard>, body: Effect.Effect<A>): Effect.Effect<A> =>
  Effect.ensuring(
    body,
    Effect.forEach(guards.toReversed(), (guard) => guard.drop, { discard: true }),
  );

/** A database failure of an insert that a unique index refused (`is_unique_violation`). */
function isUniqueViolation(error: unknown): boolean {
  for (let cause: unknown = error, depth = 0; cause !== null && cause !== undefined && depth < 8; depth += 1) {
    if (typeof cause !== "object") return false;
    const message = (cause as { readonly message?: unknown }).message;
    if (typeof message === "string" && message.includes("UNIQUE constraint failed")) return true;
    cause = (cause as { readonly cause?: unknown }).cause;
  }
  return false;
}

/** crates/wonderd/src/computer_sessions.rs capability */
export function capability(state: AppState): Wire.Capability {
  return providerAvailable(state)
    ? { available: true, action: "retry", reason: Wire.CAPTURE_AVAILABLE_REASON }
    : { available: false, action: Wire.UNAVAILABLE_ACTION, reason: Wire.UNAVAILABLE_REASON };
}

/** crates/wonderd/src/computer_sessions.rs control_capability */
export function controlCapability(state: AppState): Wire.ControlCapability {
  return Wire.blockedControlCapability(state.supervisor.controlCapable, state.supervisor.controlBlock);
}

/**
 * crates/wonderd/src/computer_sessions.rs session_control_capability. Window control follows the
 * helper's source capability. Mac windows remain unavailable pending native acceptance;
 * Windows and Linux use their verified input.
 */
export function sessionControlCapability(state: AppState, session: StoredComputerSession): Wire.ControlCapability {
  const sourceKind = orUndefined(session.sourceKind);
  if (sourceKind === "simulator") {
    return Wire.simulatorControlCapability(
      state.supervisor.simulatorControlFor(orUndefined(session.sourceId)),
      state.supervisor.controlBlock,
    );
  }
  const control = controlCapability(state);
  if (control.available && sourceKind === "window" && state.supervisor.windowControlBlocked) {
    return { ...Wire.controlCapabilityFor(false), action: "none", reason: Wire.WINDOW_VIEW_ONLY_REASON };
  }
  return control;
}

export const leaseResponse = Wire.leaseResponse;

/** crates/wonderd/src/computer_sessions.rs control_response */
export function controlResponse(
  state: AppState,
  granted: boolean,
  acknowledged: boolean,
  status: string,
  reason: string,
  lease: StoredComputerControlLease | undefined,
  clipboardText: string | undefined,
): Wire.ControlActionResponse {
  return {
    granted,
    acknowledged,
    status,
    reason,
    lease: lease === undefined ? null : Wire.leaseResponse(lease),
    control: controlCapability(state),
    ...(clipboardText === undefined ? {} : { clipboardText }),
  };
}

/** crates/wonderd/src/computer_sessions.rs SessionResponse, in the struct's order. */
export type SessionResponse = {
  readonly id: string;
  readonly clientRequestId: string;
  readonly ownerDeviceId: string;
  readonly hostInstallationId: string;
  readonly conversationId: string;
  readonly generation: number;
  readonly state: string;
  readonly videoQuality: string;
  readonly videoMaxFramesPerSecond: number;
  readonly supportsLiveQualityChange: boolean;
  readonly supportsControlSourceRebind: boolean;
  readonly source: {
    readonly id: string | null;
    readonly name: string | null;
    readonly kind: string | null;
    readonly width: number | null;
    readonly height: number | null;
    readonly scale: Serde.Float | null;
    readonly crop: { readonly [key: string]: Serde.Float } | null;
  };
  readonly geometryRevision: number;
  readonly failureReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastStateAt: string;
  readonly endedAt: string | null;
  readonly capability: Wire.Capability;
  readonly control: Wire.ControlCapability;
};

/** crates/wonderd/src/computer_sessions.rs response */
export function response(state: AppState, session: StoredComputerSession): SessionResponse {
  const sourceKind = orUndefined(session.sourceKind);
  const failure = orUndefined(session.failureReason);
  const scale = orUndefined(session.sourceScale);
  const cropJson = orUndefined(session.cropJson);
  // `serde_json::from_str::<CropRequest>(&value).ok()`
  const crop = cropJson === undefined ? undefined : Result.getOrUndefined(Decode.fromStr(Wire.CropRequest, cropJson));
  return {
    id: session.id,
    clientRequestId: session.clientRequestId,
    ownerDeviceId: session.ownerDeviceId,
    hostInstallationId: session.hostInstallationId,
    conversationId: session.conversationId,
    generation: session.generation,
    state: session.state,
    videoQuality: session.videoQuality,
    videoMaxFramesPerSecond: session.videoMaxFps,
    supportsLiveQualityChange: state.supervisor.qualityCapable,
    supportsControlSourceRebind: true,
    source: {
      id: Option.getOrNull(session.sourceId),
      name: Option.getOrNull(session.sourceName),
      kind: sourceKind ?? null,
      width: Option.getOrNull(session.sourceWidth),
      height: Option.getOrNull(session.sourceHeight),
      scale: scale === undefined ? null : new Serde.Float(scale),
      crop:
        crop === undefined
          ? null
          : {
              x: new Serde.Float(crop.x),
              y: new Serde.Float(crop.y),
              width: new Serde.Float(crop.width),
              height: new Serde.Float(crop.height),
            },
    },
    geometryRevision: session.geometryRevision,
    failureReason: failure === undefined ? null : Wire.failureWords(failure, sourceKind),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    lastStateAt: session.lastStateAt,
    endedAt: Option.getOrNull(session.endedAt),
    capability: capability(state),
    control: sessionControlCapability(state, session),
  };
}

const sessionJson = (code: number, state: AppState, session: StoredComputerSession): Http.HostResponse =>
  Http.json(code, response(state, session));

const controlJson = (code: number, reply: Wire.ControlActionResponse): Http.HostResponse =>
  Http.json(code, reply);

/** crates/wonderd/src/computer_sessions.rs lease_matches_request */
export function leaseMatchesRequest(
  lease: StoredComputerControlLease,
  state: AppState,
  session: StoredComputerSession,
  request: Wire.AcquireControlRequest,
): boolean {
  return (
    lease.ownerDeviceId === session.ownerDeviceId &&
    lease.hostInstallationId === state.hostInstallationId &&
    lease.sessionId === session.id &&
    lease.conversationId === session.conversationId &&
    Wire.sameU64(request.generation, lease.sessionGeneration) &&
    Wire.sameU64(request.geometryRevision, lease.geometryRevision) &&
    orUndefined(lease.sourceId) === request.sourceId &&
    lease.clientRequestId === request.clientRequestId
  );
}

/** crates/wonderd/src/computer_sessions.rs control_unavailable */
export function controlUnavailable(state: AppState, session: StoredComputerSession): Http.HostResponse {
  const control = sessionControlCapability(state, session);
  const failure = orUndefined(session.failureReason);
  const reason = control.available
    ? failure === undefined
      ? "The computer view is not live. Wait for it to reconnect, then try again."
      : Wire.failureWords(failure, orUndefined(session.sourceKind))
    : control.reason;
  const reply = controlResponse(state, false, false, "unavailable", reason, undefined, undefined);
  reply.control = control;
  return controlJson(503, reply);
}

/** crates/wonderd/src/computer_sessions.rs owner_device */
export function ownerDevice(authenticated: Device): Result.Result<Http.AuthenticatedDevice, Http.HostResponse> {
  return authenticated === undefined
    ? Result.fail(Http.text(401, "paired device required"))
    : Result.succeed(authenticated);
}

/** crates/wonderd/src/computer_sessions.rs owned_session */
export function ownedSession(
  state: AppState,
  id: string,
  deviceId: string,
): Effect.Effect<Result.Result<StoredComputerSession, Http.HostResponse>> {
  return Effect.gen(function* () {
    const found = yield* Effect.result(state.store.computerSession(id));
    if (Result.isFailure(found)) return Result.fail(Http.text(500, "computer session unavailable"));
    const session = orUndefined(found.success);
    if (
      session === undefined ||
      session.ownerDeviceId !== deviceId ||
      session.hostInstallationId !== state.hostInstallationId
    ) {
      return Result.fail(Http.status(404));
    }
    return Result.succeed(session);
  });
}

/** crates/wonderd/src/computer_sessions.rs ViewerConflictResponse (`deviceName` left out when none). */
const viewerConflict = (
  code: string,
  message: string,
  deviceName: string | undefined,
  sessionId: string,
  generation: number | bigint,
): Http.HostResponse =>
  Http.json(409, { code, message, ...(deviceName === undefined ? {} : { deviceName }), sessionId, generation });

/** crates/wonderd/src/computer_sessions.rs view_changed */
export const viewChanged = (sessionId: string, generation: number | bigint): Http.HostResponse =>
  viewerConflict("viewChanged", "The computer view changed. Close this screen and try again.", undefined, sessionId, generation);

/**
 * crates/wonderd/src/computer_sessions.rs viewer_admission. Decides whether this open may replace
 * the host's current view: the same device reopening replaces its own view; another device must
 * ask to take over. Returns the view to replace.
 */
export function viewerAdmission(
  state: AppState,
  device: Http.AuthenticatedDevice,
  replaces: Wire.ViewerReplacement | undefined,
  takeOver: boolean,
): Effect.Effect<Result.Result<StoredComputerSession | undefined, Http.HostResponse>> {
  return Effect.gen(function* () {
    const unverified = Http.text(500, "computer session availability could not be verified");
    const found = yield* Effect.result(state.store.activeComputerSessionForHost(state.hostInstallationId));
    if (Result.isFailure(found)) return Result.fail(unverified);
    const listed = yield* Effect.result(state.devices.listOwnerDevices);
    if (Result.isFailure(listed)) return Result.fail(unverified);
    const devices = listed.success;
    // A revoked device can never open a view or end someone else's.
    if (!devices.some((known) => known.id === device.deviceId && Option.isNone(known.revokedAt))) {
      return Result.fail(Http.text(401, "paired device required"));
    }
    const active = orUndefined(found.success);
    if (active === undefined) {
      // Taking over a view that has since closed is a stale decision; the person should see the
      // computer is free before opening it. A device reopening its own closed view opens a new one.
      return replaces !== undefined && takeOver
        ? Result.fail(viewChanged(replaces.sessionId, replaces.generation))
        : Result.succeed(undefined);
    }
    if (
      replaces !== undefined &&
      (replaces.sessionId !== active.id || !Wire.sameU64(replaces.generation, active.generation))
    ) {
      return Result.fail(viewChanged(active.id, active.generation));
    }
    const viewer = devices.find((known) => known.id === active.ownerDeviceId && Option.isNone(known.revokedAt));
    // A view held by a forgotten or revoked device has no one to ask.
    if (active.ownerDeviceId === device.deviceId || takeOver || viewer === undefined) return Result.succeed(active);
    const label = viewer.label.trim();
    const deviceName = label === "" ? undefined : label;
    const message =
      deviceName === undefined
        ? "This computer is being viewed on another device."
        : `This computer is being viewed on ${deviceName}.`;
    return Result.fail(viewerConflict("viewerBusy", message, deviceName, active.id, active.generation));
  });
}

/** crates/wonderd/src/computer_sessions.rs device_is_paired */
export function deviceIsPaired(state: AppState, deviceId: string): Effect.Effect<boolean> {
  return Effect.match(state.devices.listOwnerDevices, {
    onSuccess: (devices) => devices.some((known) => known.id === deviceId && Option.isNone(known.revokedAt)),
    onFailure: () => false,
  });
}

/**
 * crates/wonderd/src/computer_sessions.rs retire_viewer. Ends the replaced view: its pending
 * consent, lease and helper go with it, so the new view inherits no control. The caller holds
 * `lifecycle` and the old view's input lock. Returns false when the view changed meanwhile.
 */
export function retireViewer(state: AppState, old: StoredComputerSession, input: SessionControl): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    input.cancelConsent();
    const ended = orUndefined(
      yield* Effect.orElseSucceed(
        state.store.endComputerSession(old.id, old.ownerDeviceId, Option.some(old.generation), yield* nowText),
        () => Option.none(),
      ),
    );
    if (ended === undefined) return false;
    yield* state.supervisor.stopReserved(state, ended.id, "viewer_replaced");
    yield* publishSessionEvent(state, ended);
    return true;
  });
}

/** crates/wonderd/src/computer_sessions.rs create */
export function create(state: AppState, authenticated: Device, request: Wire.StartRequest): Answer {
  const supervisor = state.supervisor;
  const lifecycle = new Guard(supervisor.lifecycle);
  const guards: Guard[] = [];
  const body = (replacedControl: (id: string) => SessionControl): Answer =>
    Effect.gen(function* () {
      const owner = ownerDevice(authenticated);
      if (Result.isFailure(owner)) return owner.failure;
      const device = owner.success;
      if (
        !Wire.validateText(request.clientRequestId, 160) ||
        !Wire.validateText(request.conversationId, 160) ||
        request.hostInstallationId !== state.hostInstallationId ||
        (request.generation ?? 1n) !== 1n
      ) {
        return Http.text(400, "computer session request is invalid");
      }
      if (request.rebind !== undefined) {
        const existing = orUndefined(
          yield* Effect.orElseSucceed(
            state.store.computerSessionByRequest(device.deviceId, request.clientRequestId),
            () => Option.none(),
          ),
        );
        if (
          existing === undefined ||
          existing.conversationId !== request.conversationId ||
          existing.hostInstallationId !== request.hostInstallationId
        ) {
          return Http.text(404, "computer session is unavailable");
        }
        return yield* setSource(state, device, existing.id, request.rebind);
      }
      const quality = Wire.requestedVideoQuality(request.videoQuality, request.videoMaxHeight);
      if (Result.isFailure(quality)) return Http.text(400, quality.failure);
      const videoQuality = quality.success;
      const fps = Wire.requestedVideoFps(request.videoMaxFramesPerSecond, Wire.MIN_VIDEO_FPS);
      if (Result.isFailure(fps)) return Http.text(400, fps.failure);
      const videoMaxFps = fps.success;
      // An older phone's `mac-dialog` source intent opens the main screen: Cupola no longer brings
      // a dialog's window forward or crops to it.
      const fields = Wire.sourceFields(request.source?.id === "mac-dialog" ? undefined : request.source);
      if (Result.isFailure(fields)) return Http.text(400, fields.failure);
      const source = fields.success;
      if (!(yield* state.conversationAllowed(request.conversationId))) {
        return Http.text(404, "conversation is unavailable");
      }
      const sameRequest = (existing: StoredComputerSession): boolean =>
        existing.conversationId === request.conversationId &&
        existing.hostInstallationId === state.hostInstallationId &&
        existing.videoQuality === videoQuality &&
        existing.videoMaxFps === videoMaxFps;
      const bound = yield* Effect.result(
        state.store.computerSessionByRequest(device.deviceId, request.clientRequestId),
      );
      if (Result.isFailure(bound)) return Http.text(500, "computer session unavailable");
      const existing = orUndefined(bound.success);
      if (existing !== undefined) {
        if (!sameRequest(existing)) return Http.text(409, "client request is already bound to another session");
        if (
          providerAvailable(state) &&
          ["preparing", "awaitingSource", "paused", "stale", "live"].includes(existing.state)
        ) {
          yield* supervisor.start(state, existing);
        }
        return sessionJson(200, state, existing);
      }
      if (request.takeOver && request.replaces === undefined) {
        return Http.text(400, "computer session request is invalid");
      }
      let replacing: StoredComputerSession | undefined;
      if (providerAvailable(state)) {
        const admitted = yield* viewerAdmission(state, device, request.replaces, request.takeOver);
        if (Result.isFailure(admitted)) return admitted.failure;
        replacing = admitted.success;
      }
      const captureAvailable = providerAvailable(state);
      const now = yield* nowText;
      const session: ComputerSessions.ComputerSessionCreate = {
        id: NodeCrypto.randomUUID(),
        clientRequestId: request.clientRequestId,
        ownerDeviceId: device.deviceId,
        hostInstallationId: state.hostInstallationId,
        conversationId: request.conversationId,
        generation: 1,
        state: captureAvailable ? "preparing" : "unavailable",
        videoQuality,
        videoMaxFps,
        sourceId: some(source.id),
        sourceName: some(source.name),
        sourceKind: some(source.kind),
        sourceWidth: some(source.width),
        sourceHeight: some(source.height),
        sourceScale: some(source.scale),
        cropJson: some(source.cropJson),
        geometryRevision: 0,
        failureReason: captureAvailable ? none : Option.some(Wire.UNAVAILABLE_REASON),
        now,
      };
      // Recheck and replace under the host's lifecycle owner, taking the old view's input lock
      // first (the order every handler uses).
      const replacedInput = replacing === undefined ? undefined : replacedControl(replacing.id);
      const replacedGuard = replacedInput === undefined ? undefined : new Guard(replacedInput.lock);
      if (replacedGuard !== undefined) {
        guards.push(replacedGuard);
        yield* replacedGuard.take;
      }
      guards.push(lifecycle);
      yield* lifecycle.take;
      if (captureAvailable) {
        // Decide again under the owner: the device may have been revoked, or the view closed or
        // replaced, while this open waited for the locks.
        const again = yield* viewerAdmission(state, device, request.replaces, request.takeOver);
        if (Result.isFailure(again)) return again.failure;
        const current = again.success;
        // Undefined: the device's own view closed meanwhile, so nothing is replaced.
        if (
          current !== undefined &&
          (replacing === undefined || current.id !== replacing.id || current.generation !== replacing.generation)
        ) {
          return viewChanged(current.id, current.generation);
        }
        if (current !== undefined && replacedInput !== undefined) {
          if (!(yield* retireViewer(state, current, replacedInput))) {
            return viewChanged(current.id, current.generation);
          }
        }
      }
      if (replacedGuard !== undefined) yield* replacedGuard.drop;
      const inserted = yield* Effect.result(state.store.insertComputerSession(session));
      let stored: StoredComputerSession;
      if (Result.isSuccess(inserted)) stored = inserted.success;
      else if (isUniqueViolation(inserted.failure)) {
        const raced = orUndefined(
          yield* Effect.orElseSucceed(
            state.store.computerSessionByRequest(device.deviceId, request.clientRequestId),
            () => Option.none(),
          ),
        );
        if (raced === undefined || !sameRequest(raced)) {
          return Http.text(409, "client request is already bound to another session");
        }
        stored = raced;
      } else return Http.text(500, "computer session could not be saved");
      if (captureAvailable) {
        const started = yield* supervisor.startReserved(state, stored, DEFAULT_VIEW_TIMINGS);
        if (Result.isFailure(started)) {
          const error = started.failure;
          if (error === "Conflict") {
            yield* Effect.ignore(
              state.store.endComputerSession(stored.id, device.deviceId, Option.some(stored.generation), now),
            );
            return Http.text(409, "another computer session is already preparing on this computer");
          }
          yield* Effect.ignore(
            state.store.transitionComputerSession(
              stored.id,
              stored.generation,
              "failed",
              none,
              none,
              none,
              none,
              none,
              none,
              none,
              stored.geometryRevision,
              Option.some(startErrorReason(error)),
              now,
            ),
          );
          const closedBy = error === "Unavailable" ? "computer_provider_unavailable" : "computer_provider_failed_to_start";
          yield* logSessionEnd(state, stored, "launch", closedBy, undefined, 0);
        }
      }
      // The new helper listens for revocations from here on; one sent before it subscribed is
      // visible in the store, so end the view now rather than miss it.
      if (!(yield* deviceIsPaired(state, device.deviceId))) {
        yield* supervisor.stopReserved(state, stored.id, "owner_revoked");
        const ended = orUndefined(
          yield* Effect.orElseSucceed(state.store.endComputerSession(stored.id, device.deviceId, none, now), () =>
            Option.none(),
          ),
        );
        if (ended !== undefined) yield* publishSessionEvent(state, ended);
        return Http.text(401, "paired device required");
      }
      yield* lifecycle.drop;
      const fresh = orUndefined(
        yield* Effect.orElseSucceed(state.store.computerSession(stored.id), () => Option.none()),
      );
      const saved = fresh ?? stored;
      yield* publishSessionChanged(state, saved, {
        requestId: saved.clientRequestId,
        conversationId: saved.conversationId,
      });
      return sessionJson(201, state, saved);
    });
  // The old view's control is held like the Rust `Arc` from the moment it is looked up.
  const held: Array<{ readonly id: string; readonly control: SessionControl }> = [];
  return scoped(
    guards,
    body((id) => {
      const control = supervisor.sessionControl(id);
      control.holders += 1;
      held.push({ id, control });
      return control;
    }),
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        for (const { id, control } of held) {
          control.holders -= 1;
          if (control.holders <= 0 && supervisor.sessionControls.get(id) === control) {
            supervisor.sessionControls.delete(id);
          }
        }
      }),
    ),
  );
}

/** crates/wonderd/src/computer_sessions.rs read */
export function read(state: AppState, authenticated: Device, id: string, query: Wire.GenerationQuery): Answer {
  return Effect.gen(function* () {
    const owner = ownerDevice(authenticated);
    if (Result.isFailure(owner)) return owner.failure;
    const owned = yield* ownedSession(state, id, owner.success.deviceId);
    if (Result.isFailure(owned)) return owned.failure;
    const session = owned.success;
    if (query.generation !== undefined && !Wire.sameU64(query.generation, session.generation)) {
      return Http.text(409, "computer session generation mismatch");
    }
    return sessionJson(200, state, session);
  });
}

/** Runs a handler under the session's control lock, held from its first line to its return. */
const locked = (state: AppState, id: string, body: (control: SessionControl) => Answer): Answer =>
  state.supervisor.withSessionControl(id, (control) => control.lock.withPermits(1)(body(control)));

/** crates/wonderd/src/computer_sessions.rs set_quality */
export function setQuality(state: AppState, authenticated: Device, id: string, request: Wire.QualityRequest): Answer {
  return locked(state, id, () =>
    Effect.gen(function* () {
      const owner = ownerDevice(authenticated);
      if (Result.isFailure(owner)) return owner.failure;
      const device = owner.success;
      const owned = yield* ownedSession(state, id, device.deviceId);
      if (Result.isFailure(owned)) return owned.failure;
      const session = owned.success;
      if (!Wire.sameU64(request.generation, session.generation) || !["live", "paused"].includes(session.state)) {
        return Http.text(409, "computer session is not live");
      }
      const quality = Wire.requestedVideoQuality(request.videoQuality, request.videoMaxHeight);
      if (Result.isFailure(quality)) return Http.text(400, quality.failure);
      const fps = Wire.requestedVideoFps(request.videoMaxFramesPerSecond, session.videoMaxFps);
      if (Result.isFailure(fps)) return Http.text(400, fps.failure);
      if (quality.success === session.videoQuality && fps.success === session.videoMaxFps) {
        return sessionJson(200, state, session);
      }
      if (!state.supervisor.qualityCapable) return Http.text(503, "live quality change is unavailable");
      const handle = state.supervisor.signalingHandle(session.id, device.deviceId);
      if (handle === undefined) return Http.text(503, "computer publisher is unavailable");
      const changed = yield* handle.request("capture.setQuality", {
        videoQuality: quality.success,
        videoMaxFramesPerSecond: fps.success,
      });
      if (Result.isFailure(changed) || Wire.asBool(Wire.member(changed.success, "accepted")) !== true) {
        return Http.text(503, "computer quality could not be changed");
      }
      const updated = yield* Effect.result(
        state.store.updateComputerSessionVideoQuality(
          session.id,
          device.deviceId,
          session.generation,
          quality.success,
          fps.success,
          yield* nowText,
        ),
      );
      if (Result.isFailure(updated)) return Http.text(500, "computer quality was not saved");
      const saved = orUndefined(updated.success);
      return saved === undefined ? Http.text(409, "computer session changed") : sessionJson(200, state, saved);
    }),
  );
}

/** crates/wonderd/src/computer_sessions.rs SourceRebindResponse (`reason` left out when none). */
const rebindJson = (
  state: AppState,
  accepted: boolean,
  reason: string | undefined,
  session: StoredComputerSession,
  lease: StoredComputerControlLease | undefined,
): Http.HostResponse =>
  Http.json(200, {
    accepted,
    ...(reason === undefined ? {} : { reason }),
    session: response(state, session),
    lease: lease === undefined ? null : Wire.leaseResponse(lease),
  });

/**
 * crates/wonderd/src/computer_sessions.rs set_source. The view is a binding of one session and
 * lease, never a new control request. Hold the delivery boundary through helper drain, rebind and
 * the durable compare-and-set.
 */
export function setSource(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.SourceRebindRequest,
): Answer {
  const owner = ownerDevice(authenticated);
  if (Result.isFailure(owner)) return Effect.succeed(owner.failure);
  const device = owner.success;
  return locked(state, id, (control) =>
    Effect.gen(function* () {
      const owned = yield* ownedSession(state, id, device.deviceId);
      if (Result.isFailure(owned)) return owned.failure;
      const session = owned.success;
      if (
        session.state !== "live" ||
        !Wire.sessionBindingMatches(session, request.generation, request.geometryRevision, request.sourceId)
      ) {
        return Http.text(409, "The computer view changed. Reopen the window menu and try again.");
      }
      const fields = Wire.sourceFields(request.source);
      if (
        Result.isFailure(fields) ||
        (fields.success.kind !== undefined && !["window", "display"].includes(fields.success.kind))
      ) {
        return Http.text(400, "Choose an application window or Whole screen.");
      }
      const selected = fields.success;
      const now = yield* nowText;
      const active = yield* Effect.result(state.store.activeComputerControlLeaseForSession(session.id, now));
      if (Result.isFailure(active)) {
        return Http.text(503, "Control could not be checked. Try choosing the window again.");
      }
      const lease = orUndefined(active.success);
      if (
        lease?.id !== request.leaseId ||
        (lease !== undefined && !Wire.leaseBindingForSession(lease, session)) ||
        control.pendingConsent !== undefined
      ) {
        return Http.text(409, "Control changed. Refresh this view before choosing another window.");
      }
      if (lease !== undefined && selected.kind === "window" && state.supervisor.windowControlBlocked) {
        return rebindJson(
          state,
          false,
          "Give control back before choosing a Mac window. Show the whole screen to control the Mac.",
          session,
          lease,
        );
      }
      const handle = state.supervisor.signalingHandle(id, device.deviceId);
      if (handle === undefined) {
        return Http.text(503, "The computer view is unavailable. Reopen it and try again.");
      }
      const params = {
        ...(lease === undefined
          ? {
              sessionID: session.id,
              generation: session.generation,
              sourceID: Option.getOrNull(session.sourceId),
              geometryRevision: session.geometryRevision,
            }
          : Wire.controlIdentityParams(session, lease)),
        nextSourceID: selected.id ?? null,
      };
      handle.signaling.sourceRebinding = true;
      const result = yield* handle.request("capture.rebind", params);
      const boundSource = orUndefined(session.sourceId);
      // Only an explicit refusal with the unchanged live binding proves that native delivery did
      // not move. Timeouts, protocol errors and changed geometry remain ambiguous and must still
      // revoke the view below.
      const refusedUnchanged = (() => {
        if (Result.isFailure(result)) return false;
        if (Wire.asBool(Wire.member(result.success, "accepted")) !== false) return false;
        const status = Wire.helperStatus(Wire.member(result.success, "status") ?? null);
        return (
          status !== undefined &&
          (status.state === "capturing" || status.state === "suspended") &&
          status.sessionId === session.id &&
          status.generation === session.generation &&
          status.sourceId === boundSource &&
          status.geometryRevision === session.geometryRevision
        );
      })();
      if (refusedUnchanged) {
        handle.signaling.sourceRebinding = false;
        return rebindJson(
          state,
          false,
          "That window could not be opened. It may have closed. Choose another window.",
          session,
          lease,
        );
      }
      const rebound = yield* Effect.gen(function* () {
        if (Result.isFailure(result)) return undefined;
        const value = result.success;
        if (Wire.asBool(Wire.member(value, "accepted")) !== true) return undefined;
        const statusValue = Wire.member(value, "status") ?? null;
        const status = Wire.helperStatus(statusValue);
        if (
          status === undefined ||
          status.sessionId !== session.id ||
          status.generation !== session.generation ||
          status.state !== "capturing"
        ) {
          return undefined;
        }
        const source = Wire.helperSource(Wire.member(value, "source") ?? null);
        if (source === undefined) return undefined;
        // The renderer needs the encoded frame's aspect as well as the native window's crop. Mac
        // keeps a fixed-size padded encoder across rebinds; waiting for its next metadata event
        // would briefly mis-map the video.
        const encodedSize = (key: string): number | undefined => {
          const size = Wire.asU64(Wire.pointer(statusValue, "configuration", key));
          return size !== undefined && size >= 1n && size <= 16_384n ? Number(size) : undefined;
        };
        if (status.geometryRevision === undefined) return undefined;
        const next: StoredComputerSession = {
          ...session,
          sourceId: some(source.id),
          sourceName: some(source.title),
          sourceKind: some(source.kind),
          sourceWidth: some(encodedSize("width") ?? source.width),
          sourceHeight: some(encodedSize("height") ?? source.height),
          sourceScale: some(source.scale),
          cropJson: some(source.contentRect === undefined ? undefined : Wire.rectJson(source.contentRect)),
          geometryRevision: status.geometryRevision,
        };
        if (source.id !== status.sourceId || (source.kind !== "window" && source.kind !== "display")) {
          return undefined;
        }
        const at = yield* nowMillis;
        const moved = yield* Effect.result(
          state.store.rebindComputerSessionSource(
            session,
            next,
            some(request.leaseId),
            textAt(at),
            textAt(at + Wire.CONTROL_EXPIRY_SECONDS * 1000),
          ),
        );
        return Result.isSuccess(moved) ? orUndefined(moved.success) : undefined;
      });
      if (rebound !== undefined) {
        handle.signaling.sourceBindingRevision = rebound[0].geometryRevision;
        handle.signaling.captureState = "capturing";
      }
      handle.signaling.sourceRebinding = false;
      if (rebound !== undefined) {
        const [updated, moved] = rebound;
        yield* publishSessionEvent(state, updated);
        return rebindJson(state, true, undefined, updated, orUndefined(moved));
      }
      // A timeout may follow native delivery. Never replay it or let the previous view's lease
      // remain usable against the new source.
      yield* failSession(state, session, "source_rebind_failed");
      yield* state.supervisor.stop(state, id, "source_rebind_failed");
      return Http.text(503, "The window could not be changed safely. Reopen computer view and try again.");
    }),
  );
}

/** crates/wonderd/src/computer_sessions.rs admit */
export function admit(state: AppState, authenticated: Device, id: string, request: Wire.AdmissionRequest): Answer {
  return Effect.gen(function* () {
    const owner = ownerDevice(authenticated);
    if (Result.isFailure(owner)) return owner.failure;
    if (request.role !== "viewer" && request.role !== "publisher") {
      return Http.text(400, "computer session role is invalid");
    }
    const owned = yield* ownedSession(state, id, owner.success.deviceId);
    if (Result.isFailure(owned)) return owned.failure;
    if (!Wire.sameU64(request.generation, owned.success.generation)) {
      return Http.text(409, "computer session generation mismatch");
    }
    return Http.json(503, {
      session: response(state, owned.success),
      role: request.role,
      granted: false,
      admission: null,
      capability: capability(state),
    });
  });
}

const ended = (status: string): string => (status === "expired" ? "expired" : "released");

/** crates/wonderd/src/computer_sessions.rs acquire_control */
export function acquireControl(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.AcquireControlRequest,
): Answer {
  const supervisor = state.supervisor;
  return supervisor.withSessionControl(id, (control) => {
    const guard = new Guard(control.lock);
    return scoped(
      [guard],
      Effect.gen(function* () {
        yield* guard.take;
        const owner = ownerDevice(authenticated);
        if (Result.isFailure(owner)) return owner.failure;
        const device = owner.success;
        if (
          !Wire.validateText(request.clientRequestId, 160) ||
          (request.sourceId !== undefined && !Wire.validateText(request.sourceId, 160))
        ) {
          return Http.text(400, "control lease request is invalid");
        }
        const owned = yield* ownedSession(state, id, device.deviceId);
        if (Result.isFailure(owned)) return owned.failure;
        const session = owned.success;
        if (!Wire.sessionBindingMatches(session, request.generation, request.geometryRevision, request.sourceId)) {
          return controlJson(
            409,
            controlResponse(state, false, false, "stale", "The computer view changed. Refresh before taking control.", undefined, undefined),
          );
        }
        const takeoverId = request.takeoverRequestId;
        if (takeoverId !== undefined && !supervisor.takeoverAcceptsControl(takeoverId, session, yield* nowMillis)) {
          return Http.text(
            409,
            "This takeover request has ended or belongs to another chat. Open its chat and try again.",
          );
        }
        // A retry cannot turn a reservation into activation before its native decision. Other
        // operations, especially end and release, remain available.
        if (control.pendingConsent !== undefined) {
          return Http.text(409, "Control is waiting for approval on the computer.");
        }
        // The durable single-owner index remains authoritative across sessions.
        const known = yield* Effect.result(
          state.store.computerControlLeaseByRequest(device.deviceId, request.clientRequestId),
        );
        if (Result.isFailure(known)) return Http.text(503, "control lease is unavailable");
        let existing = orUndefined(known.success);
        const generation = Wire.storedU64(request.generation);
        const geometryRevision = Wire.storedU64(request.geometryRevision);
        const leaseCreate = (now: string, expiresAt: string): ComputerSessions.ComputerControlLeaseCreate => ({
          id: NodeCrypto.randomUUID(),
          clientRequestId: request.clientRequestId,
          sessionId: session.id,
          ownerDeviceId: device.deviceId,
          hostInstallationId: state.hostInstallationId,
          conversationId: session.conversationId,
          sessionGeneration: generation,
          sourceId: some(request.sourceId),
          geometryRevision,
          now,
          expiresAt,
        });
        const checkedAt = yield* nowText;
        if (existing !== undefined && existing.status === "active" && existing.expiresAt <= checkedAt) {
          const probed = yield* Effect.result(
            state.store.acquireComputerControlLease(leaseCreate(checkedAt, checkedAt)),
          );
          if (Result.isFailure(probed) || probed.success._tag !== "Existing") {
            return Http.text(503, "control lease could not be reconciled");
          }
          existing = probed.success.lease;
        }
        const alreadyEnded = (lease: StoredComputerControlLease): Http.HostResponse =>
          controlJson(
            409,
            controlResponse(
              state,
              false,
              false,
              ended(lease.status),
              "This control request has already ended. Start a new control request.",
              lease,
              undefined,
            ),
          );
        if (existing !== undefined) {
          if (!supervisor.takeoverLeaseMatches(takeoverId, existing.id)) {
            return Http.text(409, "This control request already answers a different takeover request.");
          }
          if (!leaseMatchesRequest(existing, state, session, request)) {
            return Http.text(409, "client request is already bound to another control lease");
          }
          if (existing.status !== "active") return alreadyEnded(existing);
        }
        if (session.state !== "live" || !sessionControlCapability(state, session).available) {
          return controlUnavailable(state, session);
        }
        const handle = supervisor.signalingHandle(session.id, device.deviceId);
        if (handle === undefined) return controlUnavailable(state, session);

        const wasExisting = existing !== undefined;
        let lease: StoredComputerControlLease;
        if (existing !== undefined) lease = existing;
        else {
          // Reserve the single-owner slot for the full local-consent window. Once consent
          // returns, the lease is reduced to the normal heartbeat lifetime before the helper is
          // allowed to activate control.
          const at = yield* nowMillis;
          const acquired = yield* Effect.result(
            state.store.acquireComputerControlLease(
              leaseCreate(textAt(at), textAt(at + Wire.CONTROL_CONSENT_RESERVATION_SECONDS * 1000)),
            ),
          );
          if (Result.isFailure(acquired)) return Http.text(500, "control lease could not be saved");
          const outcome = acquired.success;
          if (outcome._tag === "Granted") lease = outcome.lease;
          else if (outcome._tag === "Existing") {
            if (outcome.lease.status !== "active") return alreadyEnded(outcome.lease);
            lease = outcome.lease;
          } else if (outcome._tag === "Busy") {
            return controlJson(
              409,
              controlResponse(state, false, false, "busy", "Another device is controlling the computer.", undefined, undefined),
            );
          } else {
            return controlJson(
              409,
              controlResponse(
                state,
                false,
                false,
                "rejected",
                "This control request is already bound to another computer view.",
                undefined,
                undefined,
              ),
            );
          }
        }
        const consentIdentityParams = Wire.controlIdentityParams(session, lease);
        const cancel = new Oneshot<void>();
        if (!wasExisting) control.pendingConsent = { leaseId: lease.id, cancel };
        // Consent may wait for the owner for two minutes. Never hold the delivery boundary while
        // waiting: end and release must be able to cancel it promptly.
        yield* guard.drop;
        let controlDisabled = false;
        let consentGranted = true;
        if (!wasExisting) {
          const decision = yield* Effect.raceFirst(
            Effect.as(cancel.recv, Result.fail("control request cancelled") as Result.Result<Serde.Value, string>),
            handle.request("control.consent", consentIdentityParams),
          );
          // `biased`: a cancellation that is already in wins over an answer that raced it.
          if (cancel.settled || Result.isFailure(decision)) consentGranted = false;
          else {
            controlDisabled = Wire.asStr(Wire.member(decision.success, "reason")) === "control_disabled";
            consentGranted = Wire.asBool(Wire.member(decision.success, "granted")) === true;
          }
        }
        yield* guard.take;
        if (!wasExisting) {
          if (control.pendingConsent?.leaseId !== lease.id) {
            // End or release won, even if a late consent answer raced cancellation.
            const current = orUndefined(
              yield* Effect.orElseSucceed(state.store.computerControlLease(lease.id), () => Option.none()),
            );
            return controlJson(
              409,
              controlResponse(state, false, false, "released", "This control request was cancelled.", current, undefined),
            );
          }
          control.pendingConsent = undefined;
        }
        let activated = false;
        if (consentGranted) {
          const at = yield* nowMillis;
          const refreshed = orUndefined(
            yield* Effect.orElseSucceed(
              state.store.heartbeatComputerControlLease(
                lease.id,
                device.deviceId,
                state.hostInstallationId,
                session.id,
                session.conversationId,
                generation,
                some(request.sourceId),
                geometryRevision,
                textAt(at),
                textAt(at + Wire.CONTROL_EXPIRY_SECONDS * 1000),
              ),
              () => Option.none(),
            ),
          );
          if (refreshed !== undefined) {
            lease = refreshed;
            const activation = yield* handle.request("control.activate", Wire.controlIdentityParams(session, lease));
            if (Result.isSuccess(activation)) {
              controlDisabled ||= Wire.asStr(Wire.member(activation.success, "reason")) === "control_disabled";
              activated = Wire.asBool(Wire.member(activation.success, "activated")) === true;
            }
          }
        }
        if (activated) {
          if (takeoverId !== undefined) supervisor.activateTakeover(takeoverId, session, lease, yield* nowMillis);
          const reply = controlResponse(
            state,
            true,
            true,
            "active",
            wasExisting ? "Control already granted." : "Control granted.",
            lease,
            undefined,
          );
          reply.control = sessionControlCapability(state, session);
          return controlJson(200, reply);
        }
        // Consent, activation, and helper loss all roll back the durable reservation. The
        // released request ID is terminal and cannot reprompt.
        yield* Effect.ignore(state.store.releaseComputerControlLease(lease.id, device.deviceId, yield* nowText));
        yield* handle.request("control.release", Wire.controlIdentityParams(session, lease));
        const current = orUndefined(
          yield* Effect.orElseSucceed(state.store.computerControlLease(lease.id), () => Option.none()),
        );
        return controlJson(
          409,
          controlResponse(
            state,
            false,
            true,
            "rejected",
            controlDisabled
              ? Wire.CONTROL_DISABLED_REASON
              : "Control was not allowed or is no longer available on the computer.",
            current,
            undefined,
          ),
        );
      }),
    );
  });
}

/** crates/wonderd/src/computer_sessions.rs heartbeat_control */
export function heartbeatControl(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.LeaseBindingRequest,
): Answer {
  return locked(state, id, () =>
    Effect.gen(function* () {
      const owner = ownerDevice(authenticated);
      if (Result.isFailure(owner)) return owner.failure;
      const device = owner.success;
      if (!Wire.validateBindingRequest(request)) return Http.text(400, "control lease request is invalid");
      const owned = yield* ownedSession(state, id, device.deviceId);
      if (Result.isFailure(owned)) return owned.failure;
      const session = owned.success;
      if (!Wire.sessionBindingMatches(session, request.generation, request.geometryRevision, request.sourceId)) {
        return controlJson(
          409,
          controlResponse(state, false, false, "stale", "The computer view changed. Control was not renewed.", undefined, undefined),
        );
      }
      const sessionControl = sessionControlCapability(state, session);
      const renewed = yield* renewControl(state, device, session, request);
      if (Result.isFailure(renewed)) return renewed.failure;
      const reply = controlResponse(state, false, true, "active", "Control renewed.", renewed.success, undefined);
      reply.control = sessionControl;
      return controlJson(200, reply);
    }),
  );
}

/**
 * crates/wonderd/src/computer_sessions.rs renew_control. Renews the phone's control lease with
 * the store and the helper, or says why control ended. Launching an app (group `computer-dock`)
 * proves control the same way as a heartbeat.
 */
export function renewControl(
  state: AppState,
  device: Http.AuthenticatedDevice,
  session: StoredComputerSession,
  request: Wire.LeaseBindingRequest,
): Effect.Effect<Result.Result<StoredComputerControlLease, Http.HostResponse>> {
  return Effect.gen(function* () {
    if (!sessionControlCapability(state, session).available || session.state !== "live") {
      return Result.fail(controlUnavailable(state, session));
    }
    const at = yield* nowMillis;
    const now = textAt(at);
    const renewed = yield* Effect.result(
      state.store.heartbeatComputerControlLease(
        request.leaseId,
        device.deviceId,
        state.hostInstallationId,
        session.id,
        session.conversationId,
        Wire.storedU64(request.generation),
        some(request.sourceId),
        Wire.storedU64(request.geometryRevision),
        now,
        textAt(at + Wire.CONTROL_EXPIRY_SECONDS * 1000),
      ),
    );
    if (Result.isFailure(renewed)) return Result.fail(Http.text(500, "control lease unavailable"));
    const lease = orUndefined(renewed.success);
    if (lease === undefined) {
      return Result.fail(
        controlJson(
          409,
          controlResponse(
            state,
            false,
            false,
            "expired",
            "Control expired or no longer matches this computer view.",
            undefined,
            undefined,
          ),
        ),
      );
    }
    const handle = state.supervisor.signalingHandle(session.id, device.deviceId);
    if (handle === undefined) {
      yield* Effect.ignore(state.store.releaseComputerControlLease(lease.id, device.deviceId, now));
      return Result.fail(controlUnavailable(state, session));
    }
    const helperResponse = yield* handle.request("control.heartbeat", Wire.controlIdentityParams(session, lease));
    const answered = Result.isSuccess(helperResponse) ? helperResponse.success : undefined;
    const helperDisabled = Wire.asStr(Wire.member(answered, "reason")) === "control_disabled";
    if (Wire.asBool(Wire.member(answered, "renewed")) !== true) {
      yield* Effect.ignore(state.store.releaseComputerControlLease(lease.id, device.deviceId, now));
      const current = orUndefined(
        yield* Effect.orElseSucceed(state.store.computerControlLease(lease.id), () => Option.none()),
      );
      return Result.fail(
        controlJson(
          409,
          controlResponse(
            state,
            false,
            false,
            "expired",
            helperDisabled
              ? Wire.CONTROL_DISABLED_REASON
              : "Control expired or is no longer available on the computer.",
            current,
            undefined,
          ),
        ),
      );
    }
    return Result.succeed(lease);
  });
}

/**
 * crates/wonderd/src/computer_sessions.rs input_refusal_code. Turns a refusal into the code
 * `inputFailureReason` explains. The store reports a lease that no longer matches as one phrase;
 * tell apart a lease the computer ended (and why), one that timed out, and a changed view.
 */
export function inputRefusalCode(
  state: AppState,
  handle: SignalingHandle,
  leaseId: string,
  storeReason: string,
): Effect.Effect<string> {
  return Effect.gen(function* () {
    switch (storeReason) {
      case "lease binding is stale":
      case "lease not found":
      case "lease ended":
      case "lease_not_active":
        break;
      case "computer session is stale":
      case "session not found":
        return "view_changed";
      case "input sequence must increase by one":
      case "input sequence was not accepted":
        return "input_out_of_order";
      case "lease unavailable":
      case "session unavailable":
        return "lease_unavailable";
      default:
        // Helper transport failures are plain sentences, not codes.
        return storeReason.startsWith("computer helper") || storeReason.startsWith("helper")
          ? "helper_unavailable"
          : storeReason;
    }
    const revoked = handle.signaling.revokedLease;
    if (revoked !== undefined && revoked[0] === leaseId) return revoked[1];
    if (storeReason === "lease_not_active") return storeReason;
    const now = yield* nowText;
    const found = yield* Effect.result(state.store.computerControlLease(leaseId));
    if (Result.isFailure(found)) return "lease_unavailable";
    const lease = orUndefined(found.success);
    if (lease === undefined) return "lease_released";
    if (lease.status === "expired") return "lease_expired";
    if (lease.status === "active") return lease.expiresAt <= now ? "lease_expired" : "view_changed";
    return "lease_released";
  });
}

/** crates/wonderd/src/computer_sessions.rs input_control */
export function inputControl(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.InputBatchRequest,
): Answer {
  return state.supervisor.withSessionControl(id, (control) => {
    const batch = new Guard(control.inputBatches);
    const input = new Guard(control.lock);
    const refused = (code: number, status: string, reason: string): Http.HostResponse =>
      controlJson(code, controlResponse(state, false, false, status, reason, undefined, undefined));
    return scoped(
      [batch, input],
      Effect.gen(function* () {
        // `control.lock().await.input_batches.clone()`: the batch lock is read under the control lock.
        yield* input.take;
        yield* input.drop;
        yield* batch.take;
        yield* input.take;
        const owner = ownerDevice(authenticated);
        if (Result.isFailure(owner)) return owner.failure;
        const device = owner.success;
        const valid = Wire.validateInputBatch(request);
        if (Result.isFailure(valid)) return Http.text(400, valid.failure);
        const owned = yield* ownedSession(state, id, device.deviceId);
        if (Result.isFailure(owned)) return owned.failure;
        const session = owned.success;
        if (!Wire.sessionBindingMatches(session, request.generation, request.geometryRevision, request.sourceId)) {
          return refused(409, "stale", "The computer view changed. Input was discarded.");
        }
        if (request.actions.some((action) => action.type === "releaseAll")) {
          // Release-all is deliberately a separate authenticated release path. It never waits
          // behind or replays an uncertain input batch.
          return Http.text(400, "release-all must use the release endpoint");
        }
        if (!sessionControlCapability(state, session).available || session.state !== "live") {
          return controlUnavailable(state, session);
        }
        const sourceKind = orUndefined(session.sourceKind);
        if (!Wire.actionsFitSource(sourceKind, request.actions)) {
          return Http.text(400, "input batch does not fit this view");
        }
        if (sourceKind === "simulator" && !Wire.simulatorTypeable(request.actions)) {
          const reply = controlResponse(state, false, false, "unsupported", Wire.SIMULATOR_TEXT_REASON, undefined, undefined);
          reply.control = sessionControlCapability(state, session);
          return controlJson(422, reply);
        }
        const handle = state.supervisor.signalingHandle(session.id, device.deviceId);
        if (handle === undefined) return controlUnavailable(state, session);
        const binding = [
          request.leaseId,
          device.deviceId,
          state.hostInstallationId,
          session.id,
          session.conversationId,
          Wire.storedU64(request.generation),
          some(request.sourceId),
          Wire.storedU64(request.geometryRevision),
          Wire.storedU64(request.sequence),
        ] as const;
        const prepared = yield* Effect.result(state.store.prepareComputerInputBatch(...binding, yield* nowText));
        if (Result.isFailure(prepared)) {
          const code = yield* inputRefusalCode(state, handle, request.leaseId, prepared.failure.reason);
          return refused(409, "rejected", Wire.inputFailureReason(code));
        }
        const lease = prepared.success;
        const params = {
          ...Wire.controlIdentityParams(session, lease),
          sequence: request.sequence,
          actions: Wire.inputActionsValue(request.actions),
        };
        // Input execution is serialized above, independently of heartbeat, release and source
        // changes. Those can invalidate the helper generation.
        yield* input.drop;
        const delivered = yield* handle.request("control.input", params);
        yield* input.take;
        if (Result.isFailure(delivered)) {
          const code = yield* inputRefusalCode(state, handle, request.leaseId, delivered.failure);
          return refused(503, "unavailable", Wire.inputFailureReason(code));
        }
        const helperResult = delivered.success;
        if (Wire.asBool(Wire.member(helperResult, "accepted")) !== true) {
          const reason = Wire.asStr(Wire.member(helperResult, "reason")) ?? "input_delivery_failed";
          const code = yield* inputRefusalCode(state, handle, request.leaseId, reason);
          return refused(409, "rejected", Wire.inputFailureReason(code));
        }
        const completedAt = yield* nowText;
        const advanced = yield* Effect.result(state.store.advanceComputerInputBatch(...binding, completedAt));
        if (Result.isFailure(advanced)) {
          const recovery = Wire.acceptedInputRecovery();
          yield* Effect.ignore(state.store.releaseComputerControlLease(lease.id, device.deviceId, completedAt));
          yield* handle.request("control.release", Wire.controlIdentityParams(session, lease));
          return controlJson(
            200,
            controlResponse(state, false, recovery.acknowledged, recovery.status, recovery.reason, undefined, undefined),
          );
        }
        const clipboardText = Wire.asStr(Wire.member(helperResult, "clipboardText"));
        const copyRequested = request.actions.some(
          (action) => action.type === "clipboard" && action.operation === "copyToPhone",
        );
        const reason =
          copyRequested && clipboardText === undefined
            ? Wire.clipboardCopyReason(Wire.asStr(Wire.member(helperResult, "clipboardReason")))
            : "Input accepted.";
        const reply = controlResponse(state, false, true, "active", reason, advanced.success, clipboardText);
        reply.control = sessionControlCapability(state, session);
        return controlJson(200, reply);
      }),
    );
  });
}

/** crates/wonderd/src/computer_sessions.rs release_control */
export function releaseControl(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.LeaseBindingRequest,
): Answer {
  return locked(state, id, (control) =>
    Effect.gen(function* () {
      const owner = ownerDevice(authenticated);
      if (Result.isFailure(owner)) return owner.failure;
      const device = owner.success;
      if (!Wire.validateBindingRequest(request)) return Http.text(400, "control release request is invalid");
      const owned = yield* ownedSession(state, id, device.deviceId);
      if (Result.isFailure(owned)) return owned.failure;
      const session = owned.success;
      const found = yield* Effect.result(state.store.computerControlLease(request.leaseId));
      if (Result.isFailure(found)) return Http.text(500, "control release unavailable");
      const lease = orUndefined(found.success);
      if (
        lease === undefined ||
        lease.ownerDeviceId !== device.deviceId ||
        lease.hostInstallationId !== state.hostInstallationId ||
        lease.sessionId !== session.id ||
        lease.conversationId !== session.conversationId ||
        !Wire.sameU64(request.generation, lease.sessionGeneration) ||
        !Wire.sameU64(request.geometryRevision, lease.geometryRevision) ||
        orUndefined(lease.sourceId) !== request.sourceId
      ) {
        return Http.status(204);
      }
      control.cancelConsent(lease.id);
      const at = yield* nowMillis;
      if (state.supervisor.controlCapable) {
        const handle = state.supervisor.signalingHandle(session.id, device.deviceId);
        if (handle !== undefined) {
          yield* handle.request("control.release", Wire.controlIdentityParams(session, lease));
        }
      }
      const released = yield* Effect.result(
        state.store.releaseComputerControlLease(request.leaseId, device.deviceId, textAt(at)),
      );
      if (Result.isFailure(released)) return Http.text(500, "control release unavailable");
      const done = orUndefined(released.success);
      if (done === undefined) return Http.status(204);
      // Only this authenticated hand-back route can complete a request. Expired or lost leases
      // and acquisition rollbacks cannot do so.
      state.supervisor.returnTakeover(lease, yield* nowMillis);
      return controlJson(
        200,
        controlResponse(
          state,
          false,
          true,
          "released",
          "Control released. The computer is ready for the Project when it reports a fresh state.",
          done,
          undefined,
        ),
      );
    }),
  );
}

/** crates/wonderd/src/computer_sessions.rs resume_control */
export function resumeControl(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.LeaseBindingRequest,
): Answer {
  return Effect.gen(function* () {
    const owner = ownerDevice(authenticated);
    if (Result.isFailure(owner)) return owner.failure;
    if (!Wire.validateBindingRequest(request)) return Http.text(400, "control resume request is invalid");
    const owned = yield* ownedSession(state, id, owner.success.deviceId);
    if (Result.isFailure(owned)) return owned.failure;
    return controlJson(
      409,
      controlResponse(
        state,
        false,
        false,
        "unsupported",
        "Project pause/resume is not acknowledged by this runtime, so handback cannot claim success.",
        undefined,
        undefined,
      ),
    );
  });
}

/** crates/wonderd/src/computer_sessions.rs end */
export function end(state: AppState, authenticated: Device, id: string, query: Wire.GenerationQuery): Answer {
  return locked(state, id, (control) =>
    Effect.gen(function* () {
      const owner = ownerDevice(authenticated);
      if (Result.isFailure(owner)) return owner.failure;
      const device = owner.success;
      const found = yield* Effect.result(state.store.computerSession(id));
      if (Result.isFailure(found)) return Http.text(500, "computer session unavailable");
      const current = orUndefined(found.success);
      if (
        current === undefined ||
        current.ownerDeviceId !== device.deviceId ||
        current.hostInstallationId !== state.hostInstallationId
      ) {
        return Http.status(204);
      }
      if (current.state === "ended") {
        yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(current.id, yield* nowText));
        return Http.status(204);
      }
      if (query.generation !== undefined && !Wire.sameU64(query.generation, current.generation)) {
        return Http.text(409, "computer session generation mismatch");
      }
      control.cancelConsent();
      const closed = yield* Effect.result(
        state.store.endComputerSession(
          id,
          device.deviceId,
          query.generation === undefined ? none : Option.some(Wire.storedU64(query.generation)),
          yield* nowText,
        ),
      );
      if (Result.isFailure(closed)) return Http.text(409, "computer session generation mismatch");
      const done = orUndefined(closed.success);
      if (done === undefined) return Http.status(204);
      yield* Effect.ignore(state.store.releaseComputerControlLeaseForSession(done.id, yield* nowText));
      yield* state.supervisor.stop(state, done.id, "session_deleted");
      yield* publishSessionEvent(state, done);
      return Http.status(204);
    }),
  );
}

// ----- Agent takeover requests -----

/**
 * crates/wonderd/src/computer_sessions.rs owner_has_control. Whether the owner holds phone
 * control of this computer's screen or a window now. Simulator control stays inside the
 * simulator, so it leaves the agent's computer use alone.
 */
export const ownerHasControl = Effect.fn("computerSessions.ownerHasControl")(function* (state: AppState) {
  const now = yield* nowText;
  for (const session of yield* state.store.activeComputerSessionsForHost(state.hostInstallationId)) {
    const lease = orUndefined(yield* state.store.activeComputerControlLeaseForSession(session.id, now));
    const source = lease === undefined ? undefined : orUndefined(lease.sourceId);
    if (lease !== undefined && !(source !== undefined && source.startsWith("simulator:"))) return true;
  }
  return false;
});

/** crates/wonderd/src/computer_sessions.rs request_takeover: opens a request and tells the owner's phones. Idempotent per id. */
export function requestTakeover(state: AppState, open: TakeoverOpen): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (state.supervisor.openTakeover(open, yield* nowMillis)) {
      yield* Effect.ignore(
        state.push.enqueueExternalPush(`computer-takeover:${open.id}`, open.conversationId, "attention", Option.none()),
      );
    }
  });
}

/** crates/wonderd/src/computer_sessions.rs takeover_state: the recorded request state, applying its deadline; undefined when unknown. */
export function takeoverState(state: AppState, id: string): Effect.Effect<TakeoverState | undefined> {
  const supervisor = state.supervisor;
  return Effect.gen(function* () {
    const request = supervisor.takeover(id);
    const held = request !== undefined && request.state === "in_control" ? request.control : undefined;
    if (held !== undefined) {
      // Serialize with activation and explicit hand-back. In particular, never expire the
      // request between releasing its lease and recording Returned. Database errors preserve the
      // current state.
      yield* supervisor.withSessionControl(held.sessionId, (boundary) =>
        boundary.lock.withPermits(1)(
          Effect.gen(function* () {
            const lease = yield* Effect.result(state.store.computerControlLease(held.leaseId));
            const session = yield* Effect.result(state.store.computerSession(held.sessionId));
            if (Result.isFailure(lease) || Result.isFailure(session)) return;
            const now = yield* nowText;
            const foundLease = orUndefined(lease.success);
            const foundSession = orUndefined(session.success);
            const active =
              foundLease !== undefined &&
              foundSession !== undefined &&
              foundLease.status === "active" &&
              foundLease.expiresAt > now &&
              Wire.leaseBindingForSession(foundLease, foundSession) &&
              !["ended", "failed", "unavailable"].includes(foundSession.state);
            if (!active) supervisor.expireTakeoverControl(id, held.leaseId, yield* nowMillis);
          }),
        ),
      );
    }
    const next = supervisor.advanceTakeover(id, yield* nowMillis);
    if (next !== undefined && takeoverEnded(next)) yield* withdrawTakeoverPush(state, id);
    return next;
  });
}

/** crates/wonderd/src/computer_sessions.rs withdraw_takeover_push */
export function withdrawTakeoverPush(state: AppState, id: string): Effect.Effect<void> {
  return Effect.ignore(state.push.withdrawExternalPush(`computer-takeover:${id}`));
}

/**
 * crates/wonderd/src/computer_sessions.rs takeover_push_preview. The alert for a takeover
 * request, or undefined once it has ended (a request that ended before its push went out never alerts).
 */
export function takeoverPushPreview(
  state: AppState,
  sourceKey: string,
): Effect.Effect<readonly [title: string, body: string] | undefined> {
  return Effect.gen(function* () {
    if (!sourceKey.startsWith(TAKEOVER_PUSH_PREFIX)) return undefined;
    const request = state.supervisor.takeover(sourceKey.slice(TAKEOVER_PUSH_PREFIX.length));
    if (request === undefined || takeoverEnded(request.state)) return undefined;
    const computer = yield* state.hostName;
    const stop = /[.!?]$/.test(request.reason) ? "" : ".";
    return [
      `${request.agent} needs you on ${computer}`,
      `${request.reason}${stop} Open Cupola to take control.`,
    ] as const;
  });
}

/** crates/wonderd/src/computer_sessions.rs takeover_response */
const takeoverResponse = (id: string, request: TakeoverRequest): Serde.Writable => ({
  id,
  conversationId: request.conversationId,
  agent: request.agent,
  reason: request.reason,
  app: request.app ?? null,
  state: request.state,
  requestedAt: textAt(request.createdAt),
  expiresAt: textAt(request.expiresAt),
});

/** crates/wonderd/src/computer_sessions.rs takeover_requests: open takeover requests, oldest first, for the phone's Take control card. */
export function takeoverRequests(state: AppState, authenticated: Device): Answer {
  return Effect.gen(function* () {
    const owner = ownerDevice(authenticated);
    if (Result.isFailure(owner)) return owner.failure;
    // Finish expired or lost bindings even when the waiting reply is no longer polling, so a
    // disconnected request cannot leave a stale control card.
    for (const [id] of state.supervisor.openTakeovers()) yield* takeoverState(state, id);
    // `json!` turns each request into a `Value`, so every object's keys are written sorted.
    return Http.jsonValue(200, {
      requests: state.supervisor.openTakeovers().map(([id, request]) => takeoverResponse(id, request)),
    });
  });
}

/** crates/wonderd/src/computer_sessions.rs decline_takeover: the owner's Not now. */
export function declineTakeover(state: AppState, authenticated: Device, id: string): Answer {
  return Effect.gen(function* () {
    const owner = ownerDevice(authenticated);
    if (Result.isFailure(owner)) return owner.failure;
    if (state.supervisor.declineTakeover(id, yield* nowMillis)) {
      yield* withdrawTakeoverPush(state, id);
      return Http.status(204);
    }
    // Already answered (returned, expired or declined): nothing to do.
    return state.supervisor.takeover(id) === undefined ? Http.text(404, "This request has ended.") : Http.status(204);
  });
}
