/**
 * Cupola's `computer-signaling` module: WebRTC signaling for a computer view. The host has no
 * WebRTC of its own: it relays the helper's offer and candidates to the phone (poll), and the
 * phone's answer, candidates and close to the helper, each bound to the view's generation and the
 * helper's peer revision. A poll also carries the shared clipboard of a controlling phone.
 *
 * Ported from crates/wonderd/src/computer_sessions.rs: signal_poll, signal_answer,
 * signal_candidate and signal_close. The signaling state itself and the helper are
 * `computer-sessions`'s (`SignalingState`, `Supervisor`); this module serves the four routes over
 * that module's state.
 */
import {
  Channel,
  Sessions,
  SignalingState,
  State as ComputerState,
  Supervisor,
  Wire,
  layerStateLive,
  loggingRefusals,
} from "@cupola/module-computer-sessions";
import { Decode, Http, Router } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

type AppState = ComputerState.AppState;
type Device = Http.AuthenticatedDevice | undefined;
type Answer = Effect.Effect<Http.HostResponse>;

const unavailable = (): Http.HostResponse => Http.text(503, "computer publisher is unavailable");

/** crates/wonderd/src/computer_sessions.rs signaling_handle (the route's 404 for a view with no helper). */
function signalingHandle(
  state: AppState,
  sessionId: string,
  deviceId: string,
): Result.Result<Supervisor.SignalingHandle, Http.HostResponse> {
  const handle = state.supervisor.signalingHandle(sessionId, deviceId);
  return handle === undefined ? Result.fail(Http.status(404)) : Result.succeed(handle);
}

/** The session and helper a signaling request names, after the checks every signaling route makes. */
const bound = Effect.fn("computerSignaling.bound")(function* (
  state: AppState,
  authenticated: Device,
  id: string,
  binding: Wire.SignalingBinding,
) {
  const owner = Sessions.ownerDevice(authenticated);
  if (Result.isFailure(owner)) return Result.fail(owner.failure);
  const owned = yield* Sessions.ownedSession(state, id, owner.success.deviceId);
  if (Result.isFailure(owned)) return Result.fail(owned.failure);
  const session = owned.success;
  const refused = Wire.signalBindingError(session, binding);
  if (refused !== undefined) return Result.fail(refused);
  const handle = signalingHandle(state, session.id, owner.success.deviceId);
  if (Result.isFailure(handle)) return Result.fail(handle.failure);
  return Result.succeed({ session, handle: handle.success });
});

/** The request's peer revision, checked against the helper's current peer. */
function peerRevision(
  signaling: SignalingState.SignalingState,
  binding: Wire.SignalingBinding,
): Result.Result<string, Http.HostResponse> {
  const revision = binding.peerRevision;
  if (revision === undefined || !Wire.validSignalingText(revision, 128)) {
    return Result.fail(Http.text(400, "computer peer revision is invalid"));
  }
  if (signaling.peerRevision !== revision) return Result.fail(Http.text(409, "computer peer revision mismatch"));
  return Result.succeed(revision);
}

/** Hands a command to the helper's supervisor and waits for it to be written. */
const deliver = (
  handle: Supervisor.SignalingHandle,
  command: (delivered: Channel.Oneshot<boolean>) => Supervisor.HelperCommand,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const delivered = new Channel.Oneshot<boolean>();
    if (!handle.commands.trySend(command(delivered))) return false;
    const answered = yield* Effect.timeoutOption(delivered.recv, Supervisor.HELPER_COMMAND_DELIVERY_TIMEOUT);
    return Option.isSome(answered) && answered.value._tag === "Sent" && answered.value.value;
  });

/** crates/wonderd/src/computer_sessions.rs signal_poll */
export function signalPoll(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.SignalingPollRequest,
  tailscaleRoute = false,
): Answer {
  return Effect.gen(function* () {
    const found = yield* bound(state, authenticated, id, request.binding);
    if (Result.isFailure(found)) return found.failure;
    const { session, handle } = found.success;
    const requested = request.clipboardSubscriptionId;
    if (requested !== undefined && !Wire.validSignalingText(requested, 128)) {
      return Http.text(400, "clipboard subscription is invalid");
    }
    handle.markViewerActive();
    // Old clients omit the subscription and never read clipboard content. Unknown helper methods
    // stay optional, so older and non-Mac helpers still provide video.
    const signaling = handle.signaling;
    const capable = signaling.clipboardCapable;
    // Skip the helper unless a subscription is starting, active, or still needs its stop delivered.
    const forward = capable === true && (requested !== undefined || signaling.clipboardSubscribed);
    if (forward && requested !== undefined) signaling.clipboardSubscribed = true;
    const pending =
      requested === undefined ? undefined : Wire.clipboardUnavailable(requested, request.clipboardCursor);
    let clipboard: Wire.ClipboardResponse | undefined;
    if (forward) {
      const answered = yield* handle.request("clipboard.poll", {
        subscriptionID: requested ?? null,
        cursor: request.clipboardCursor,
      });
      const reply = Result.isSuccess(answered) ? Wire.clipboardResponse(answered.success, requested) : undefined;
      if (requested === undefined && reply?.status === "off") signaling.clipboardSubscribed = false;
      clipboard = reply ?? pending;
    } else if (capable === undefined) clipboard = pending;
    const snapshot = SignalingState.signalingSnapshot(
      session.id,
      session.generation,
      Option.getOrUndefined(session.sourceKind),
      signaling,
      request.cursor,
      tailscaleRoute,
    );
    // `clipboard` is declared before `textInputFocused` in the Rust struct.
    const { textInputFocused, ...rest } = snapshot;
    return Http.json(200, {
      ...rest,
      ...(clipboard === undefined ? {} : { clipboard }),
      ...(textInputFocused === undefined ? {} : { textInputFocused }),
    });
  });
}

/** crates/wonderd/src/computer_sessions.rs signal_answer */
export function signalAnswer(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.SignalingAnswerRequest,
): Answer {
  return Effect.gen(function* () {
    const owner = Sessions.ownerDevice(authenticated);
    if (Result.isFailure(owner)) return owner.failure;
    if (request.type !== "answer" || !Wire.validSdp(request.sdp)) {
      return Http.text(400, "computer answer is invalid");
    }
    const found = yield* bound(state, authenticated, id, request.binding);
    if (Result.isFailure(found)) return found.failure;
    const { handle } = found.success;
    const signaling = handle.signaling;
    const revision = peerRevision(signaling, request.binding);
    if (Result.isFailure(revision)) return revision.failure;
    const reserved = signaling.reserveAnswer(request.sdp);
    if (Result.isFailure(reserved)) return Http.text(409, reserved.failure);
    handle.markViewerActive();
    if (!reserved.success) return Http.jsonValue(200, { accepted: true, duplicate: true });
    const delivered = yield* deliver(handle, (sent) => ({
      _tag: "RemoteAnswer",
      peerRevision: revision.success,
      sdp: request.sdp,
      delivered: sent,
    }));
    if (!delivered) {
      signaling.rollbackAnswer(request.sdp);
      return unavailable();
    }
    return Http.jsonValue(200, { accepted: true });
  });
}

/** crates/wonderd/src/computer_sessions.rs signal_candidate */
export function signalCandidate(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.SignalingCandidateRequest,
  tailscaleRoute = false,
): Answer {
  return Effect.gen(function* () {
    const owner = Sessions.ownerDevice(authenticated);
    if (Result.isFailure(owner)) return owner.failure;
    if (!Wire.validIceCandidate(request)) return Http.text(400, "computer ICE candidate is invalid");
    const found = yield* bound(state, authenticated, id, request.binding);
    if (Result.isFailure(found)) return found.failure;
    const { handle } = found.success;
    const signaling = handle.signaling;
    const candidate = Wire.forwardedCandidate(request, tailscaleRoute);
    const revision = peerRevision(signaling, request.binding);
    if (Result.isFailure(revision)) return revision.failure;
    // Reserved as the phone sent it, so a retry after the phone changed route is still a duplicate.
    const reserved = signaling.reserveCandidate(Wire.forwardedCandidate(request, true));
    if (Result.isFailure(reserved)) {
      return Http.text(reserved.failure === "computer ICE candidate limit reached" ? 413 : 409, reserved.failure);
    }
    handle.markViewerActive();
    if (!reserved.success) return Http.jsonValue(200, { accepted: true, duplicate: true });
    const delivered = yield* deliver(handle, (sent) => ({
      _tag: "RemoteCandidate",
      peerRevision: revision.success,
      sequence: candidate.sequence,
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
      usernameFragment: candidate.usernameFragment,
      delivered: sent,
    }));
    if (!delivered) {
      signaling.rollbackCandidate(candidate.sequence);
      return unavailable();
    }
    return Http.jsonValue(200, { accepted: true, duplicate: false });
  });
}

/** crates/wonderd/src/computer_sessions.rs signal_close */
export function signalClose(
  state: AppState,
  authenticated: Device,
  id: string,
  request: Wire.SignalingCloseRequest,
): Answer {
  return Effect.gen(function* () {
    const found = yield* bound(state, authenticated, id, request.binding);
    if (Result.isFailure(found)) return found.failure;
    const { session, handle } = found.success;
    const reason = request.reason ?? "closed_by_viewer";
    if (!Wire.validSignalingText(reason, 128)) return Http.text(400, "computer close reason is invalid");
    const revision = peerRevision(handle.signaling, request.binding);
    if (Result.isFailure(revision)) return revision.failure;
    handle.markViewerActive();
    const delivered = yield* deliver(handle, (sent) => ({
      _tag: "CloseSignal",
      peerRevision: revision.success,
      reason,
      delivered: sent,
    }));
    if (!delivered) return unavailable();
    yield* Effect.ignore(Supervisor.reconcileMediaState(state, session, handle.signaling));
    return Http.jsonValue(200, {
      accepted: true,
      closed: true,
      sessionId: session.id,
      generation: session.generation,
    });
  });
}

/** crates/wonderd/src/lib.rs router: the signaling routes' `DefaultBodyLimit::max(96 * 1024)`. */
export const MAX_SIGNALING_BODY_BYTES = 96 * 1024;

/** crates/wonderd/src/lib.rs no_store_signaling: every signaling answer, refusals included. */
const noStore = (response: Http.HostResponse): Http.HostResponse =>
  Http.setHeader(response, "cache-control", "no-store");

/** A signaling route: the path's id, then the JSON body, as the Rust handlers' extractors. */
const route =
  <T>(de: Decode.De<T>, handle: (device: Device, id: string, body: T, tailscaleRoute: boolean) => Answer) =>
  (context: Router.RouteContext): Answer => {
    const id = Router.pathParam(context, "id");
    if (Result.isFailure(id)) return Effect.succeed(noStore(id.failure));
    const body = Http.jsonBody(context.request, de, MAX_SIGNALING_BODY_BYTES);
    return Result.isFailure(body)
      ? Effect.succeed(noStore(body.failure))
      : Effect.map(
          handle(
            context.authority.device,
            id.success,
            body.success,
            Wire.arrivedOverTailscale(context.request, context.authority),
          ),
          noStore,
        );
  };

export const addRoutes = Effect.fn("computerSignaling.addRoutes")(function* (state: AppState) {
  const host = yield* Router.HostRouter;
  // Refusals are written to the host's log too (computer-sessions `loggingRefusals`).
  const router = { add: (route: Router.Route) => host.add(loggingRefusals(route)) };
  const base = "/api/v1/computer/sessions/{id}/signaling";
  yield* router.add({
    method: "POST",
    path: base,
    handler: route(Wire.SignalingPollRequest, (device, id, body, tailscale) => signalPoll(state, device, id, body, tailscale)),
  });
  yield* router.add({
    method: "POST",
    path: `${base}/answer`,
    handler: route(Wire.SignalingAnswerRequest, (device, id, body) => signalAnswer(state, device, id, body)),
  });
  yield* router.add({
    method: "POST",
    path: `${base}/candidate`,
    handler: route(Wire.SignalingCandidateRequest, (device, id, body, tailscale) =>
      signalCandidate(state, device, id, body, tailscale),
    ),
  });
  yield* router.add({
    method: "POST",
    path: `${base}/close`,
    handler: route(Wire.SignalingCloseRequest, (device, id, body) => signalClose(state, device, id, body)),
  });
});

export const layer = Layer.effectDiscard(Effect.flatMap(ComputerState.ComputerState, addRoutes)).pipe(
  Layer.provide(layerStateLive),
);
