/**
 * The wire of a computer view: what a phone sends and reads, what a helper reports, and the words
 * a refusal is given. Everything here is pure; the handlers are in sessions.ts and the helper's
 * supervision in supervisor.ts.
 *
 * Ported from crates/wonderd/src/computer_sessions.rs: the request and response structs, the
 * validators, the helper capability checks and the wording tables.
 */
import { Decode, Http, Origins, Protocol, Serde } from "@cupola/module-rpc-core";
import type { ComputerSessions } from "@cupola/store";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

type StoredComputerSession = ComputerSessions.StoredComputerSession;
type StoredComputerControlLease = ComputerSessions.StoredComputerControlLease;

/**
 * Host status feature: sessions may use the reserved host-view conversation ID before any
 * conversation exists. crates/wonderd/src/computer_sessions.rs HOST_VIEW_FEATURE
 */
export const HOST_VIEW_FEATURE = "computer-host-view-v1";
/** `cupola setup --computer` saves the setting and restarts a running host itself. */
export const UNAVAILABLE_REASON =
  "Computer viewing is off on this computer. To turn it on, run cupola setup --computer on the computer.";
export const UNAVAILABLE_ACTION = "update-host";
export const CONTROL_UNAVAILABLE_REASON =
  "This computer’s input helper is unavailable. Update or restart Cupola on the computer, then reopen this view.";
export const CONTROL_AVAILABLE_REASON = "Take control asks for approval on your computer.";
/**
 * The Mac's Take control preference (<data>/Service/control-preferences.json) is off; the phone shows
 * it after "View only." No command of today's CLI turns it on, so the words name none.
 */
export const CONTROL_DISABLED_REASON = "Control is turned off on this computer, so it can only be viewed.";
/** Windows' Python screen sharing cannot ask on the computer or show Stop. */
export const LOCAL_APPROVAL_UNAVAILABLE_REASON =
  "This computer can be viewed but not controlled: its Python screen sharing can’t ask you on the computer first. Switch it to Cupola’s built-in screen sharing to take control.";
export const WINDOW_VIEW_ONLY_REASON = "This window is view only. Show the whole screen to control the Mac.";
/** Simulator input stays inside the simulator, so there is no approval step. */
export const SIMULATOR_CONTROL_AVAILABLE_REASON = "Take control to use this simulator from here.";
export const SIMULATOR_VIEW_ONLY_REASON =
  "This simulator can be viewed but not controlled with this version of Xcode.";
export const SIMULATOR_STOPPED_REASON = "This simulator has stopped. Start it again, then reopen this view.";
export const SIMULATOR_CONTROL_PENDING_REASON =
  "Checking whether this simulator can be controlled. Try again in a moment.";
export const SIMULATOR_TEXT_REASON =
  "The simulator can only type letters, numbers and symbols from a US keyboard. Paste other text instead.";
export const CONTROL_HEARTBEAT_SECONDS = 3;
export const CONTROL_EXPIRY_SECONDS = 10;
export const CONTROL_CONSENT_TIMEOUT_SECONDS = 120;
export const CONTROL_CONSENT_RESERVATION_SECONDS = CONTROL_CONSENT_TIMEOUT_SECONDS + CONTROL_EXPIRY_SECONDS;
export const CAPTURE_AVAILABLE_REASON = "Live computer viewing is available on this computer.";
export const MAX_INPUT_ACTIONS = 32;
export const MAX_INPUT_TEXT = 4_096;
export const MAX_CLIPBOARD_TEXT = 8_192;
// Clipboard limit informed by Saffsanity/sill (Apache-2.0), github.com/Saffsanity/sill.
export const MAX_SHARED_CLIPBOARD_BYTES = 256 * 1024;
export const MAX_INPUT_BATCH_BYTES = 16 * 1024;
export const MAX_SIGNALING_SDP_BYTES = 64 * 1024;
export const MAX_SIGNALING_CANDIDATE_BYTES = 4 * 1024;
export const MAX_SIGNALING_CANDIDATES = 128;
export const MAX_SIGNALING_CANDIDATE_BATCH = 32;
export const MIN_VIDEO_FPS = 15;
export const MAX_VIDEO_FPS = 120;
export const MAX_TOUCH_DELAY_MS = 1_000;

// ----- Rust text measures -----

const utf8Length = (text: string): number => Buffer.byteLength(text, "utf8");
/** `str::chars().count()` */
const charCount = (text: string): number => {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
};
/** `char::is_control`: the Unicode category Cc. */
const isControl = (char: string): boolean => /^\p{Cc}$/u.test(char);
const hasControl = (text: string): boolean => /\p{Cc}/u.test(text);
/** Every control character of `text` is one of `allowed`. */
const controlsWithin = (text: string, allowed: string): boolean => {
  for (const char of text) if (isControl(char) && !allowed.includes(char)) return false;
  return true;
};

/** A request's `u64` as the number the store compares with; a value no row can hold stays unequal to all. */
export const storedU64 = (value: bigint): number =>
  value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);

/** `u64 == u64` between a request's value and a stored one. */
export const sameU64 = (requested: bigint, stored: number): boolean => requested === BigInt(stored);

type JsonObject = { readonly [key: string]: Serde.Value };

const isObject = (value: Serde.Value | undefined): value is JsonObject =>
  value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) && !(value instanceof Serde.Float);

const f64 = Decode.F64;
const str = Schema.String;
const optionalString = Decode.option(Schema.String);
const u64 = Decode.U64;

// ----- Requests -----

/** crates/wonderd/src/computer_sessions.rs CropRequest */
export const CropRequest = Schema.Struct({
  x: f64,
  y: f64,
  width: f64,
  height: f64,
});
export interface CropRequest {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** `serde_json::to_string(&CropRequest)` (and of the helper's `HelperRect`, the same four fields). */
export const rectJson = (rect: CropRequest): string =>
  Serde.toStringOrdered({
    x: new Serde.Float(rect.x),
    y: new Serde.Float(rect.y),
    width: new Serde.Float(rect.width),
    height: new Serde.Float(rect.height),
  });

/** crates/wonderd/src/computer_sessions.rs SourceRequest */
export const SourceRequest = Schema.Struct({
  id: optionalString,
  name: optionalString,
  kind: optionalString,
  width: Decode.option(Decode.U32),
  height: Decode.option(Decode.U32),
  scale: Decode.option(f64),
  crop: Decode.option(CropRequest),
});
export interface SourceRequest {
  readonly id: string | undefined;
  readonly name: string | undefined;
  readonly kind: string | undefined;
  readonly width: number | undefined;
  readonly height: number | undefined;
  readonly scale: number | undefined;
  readonly crop: CropRequest | undefined;
}

/** crates/wonderd/src/computer_sessions.rs SourceRebindRequest */
export const SourceRebindRequest = Schema.Struct({
  generation: u64,
  geometryRevision: u64,
  sourceId: optionalString,
  leaseId: optionalString,
  source: Decode.option(SourceRequest),
});
export interface SourceRebindRequest {
  readonly generation: bigint;
  readonly geometryRevision: bigint;
  readonly sourceId: string | undefined;
  readonly leaseId: string | undefined;
  readonly source: SourceRequest | undefined;
}

/** crates/wonderd/src/computer_sessions.rs ViewerReplacement */
export const ViewerReplacement = Schema.Struct({ sessionId: str, generation: u64 });
export interface ViewerReplacement {
  readonly sessionId: string;
  readonly generation: bigint;
}

/** crates/wonderd/src/computer_sessions.rs StartRequest */
export const StartRequest = Schema.Struct({
  clientRequestId: str,
  conversationId: str,
  hostInstallationId: str,
  generation: Decode.option(Decode.U64),
  source: Decode.option(SourceRequest),
  videoQuality: Decode.option(Schema.String),
  videoMaxHeight: Decode.option(Decode.U16),
  videoMaxFramesPerSecond: Decode.option(Decode.U16),
  rebind: Decode.option(SourceRebindRequest),
  replaces: Decode.option(ViewerReplacement),
  takeOver: Decode.withDefault(Schema.Boolean, () => false),
});
export interface StartRequest {
  readonly clientRequestId: string;
  readonly conversationId: string;
  readonly hostInstallationId: string;
  readonly generation: bigint | undefined;
  readonly source: SourceRequest | undefined;
  readonly videoQuality: string | undefined;
  readonly videoMaxHeight: number | undefined;
  /** The highest frame rate the viewer will take, 15...120. Absent from older clients, which get 15. */
  readonly videoMaxFramesPerSecond: number | undefined;
  /** An explicit mutation of an existing request's session. */
  readonly rebind: SourceRebindRequest | undefined;
  /** The view this open replaces, as the person last saw it. */
  readonly replaces: ViewerReplacement | undefined;
  /** Ends another device's view of this computer. Requires `replaces`. */
  readonly takeOver: boolean;
}

/** crates/wonderd/src/computer_sessions.rs QualityRequest */
export const QualityRequest = Schema.Struct({
  generation: u64,
  videoQuality: str,
  videoMaxHeight: Decode.option(Decode.U16),
  videoMaxFramesPerSecond: Decode.option(Decode.U16),
});
export interface QualityRequest {
  readonly generation: bigint;
  readonly videoQuality: string;
  readonly videoMaxHeight: number | undefined;
  /** Absent keeps the session's current ceiling. */
  readonly videoMaxFramesPerSecond: number | undefined;
}

/** crates/wonderd/src/computer_sessions.rs GenerationQuery */
export interface GenerationQuery {
  readonly generation: bigint | undefined;
}

/**
 * axum `Query<GenerationQuery>` (serde_urlencoded): one optional `generation`; other fields are
 * ignored; a value that is not a `u64` is refused in serde's words.
 */
export function generationQuery(query: string | undefined): Http.Extracted<GenerationQuery> {
  const given = Http.queryPairs(query).filter(([name]) => name === "generation");
  if (given.length > 1) return Result.fail(Http.queryRejected("duplicate field `generation`"));
  const text = given[0]?.[1];
  if (text === undefined) return Result.succeed({ generation: undefined });
  // `u64::from_str`: digits, an optional leading `+`, within range.
  if (!/^\+?[0-9]+$/.test(text)) {
    return Result.fail(
      Http.queryRejected(text === "" ? "cannot parse integer from empty string" : "invalid digit found in string"),
    );
  }
  const value = BigInt(text.startsWith("+") ? text.slice(1) : text);
  if (value > (1n << 64n) - 1n) return Result.fail(Http.queryRejected("number too large to fit in target type"));
  return Result.succeed({ generation: value });
}

/** crates/wonderd/src/computer_sessions.rs AdmissionRequest */
export const AdmissionRequest = Schema.Struct({ generation: u64, role: str });
export interface AdmissionRequest {
  readonly generation: bigint;
  readonly role: string;
}

const signalingBindingFields = {
  generation: u64,
  conversationId: str,
  hostInstallationId: str,
  peerRevision: Decode.option(Schema.String),
};

/** crates/wonderd/src/computer_sessions.rs SignalingBinding */
export const SignalingBinding = Schema.Struct(signalingBindingFields);
export interface SignalingBinding {
  readonly generation: bigint;
  readonly conversationId: string;
  readonly hostInstallationId: string;
  readonly peerRevision: string | undefined;
}

/** A request whose signaling binding sits beside its own fields on the wire, read apart as `binding`. */
const withBinding = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Decode.map(Schema.Struct({ ...fields, ...signalingBindingFields }), (all) => {
    const { generation, conversationId, hostInstallationId, peerRevision, ...own } = all as SignalingBinding;
    const binding: SignalingBinding = { generation, conversationId, hostInstallationId, peerRevision };
    return { ...(own as Schema.Struct<Fields>["Type"]), binding };
  });

/** crates/wonderd/src/computer_sessions.rs SignalingPollRequest */
export const SignalingPollRequest = withBinding({
  cursor: Decode.withDefault(Decode.U64, () => 0n),
  clipboardSubscriptionId: Decode.option(Schema.String),
  clipboardCursor: Decode.withDefault(Decode.U64, () => 0n),
});
export interface SignalingPollRequest {
  readonly binding: SignalingBinding;
  readonly cursor: bigint;
  readonly clipboardSubscriptionId: string | undefined;
  readonly clipboardCursor: bigint;
}

/** crates/wonderd/src/computer_sessions.rs SignalingAnswerRequest (`kind` is `type` on the wire) */
export const SignalingAnswerRequest = withBinding({ type: str, sdp: str });
export interface SignalingAnswerRequest {
  readonly binding: SignalingBinding;
  readonly type: string;
  readonly sdp: string;
}

/** crates/wonderd/src/computer_sessions.rs SignalingCandidateRequest */
export const SignalingCandidateRequest = withBinding({
  sequence: u64,
  candidate: str,
  sdpMid: optionalString,
  sdpMLineIndex: Decode.U32,
  usernameFragment: optionalString,
});
export interface SignalingCandidateRequest {
  readonly binding: SignalingBinding;
  readonly sequence: bigint;
  readonly candidate: string;
  readonly sdpMid: string | undefined;
  readonly sdpMLineIndex: number;
  readonly usernameFragment: string | undefined;
}

/** crates/wonderd/src/computer_sessions.rs SignalingCloseRequest */
export const SignalingCloseRequest = withBinding({
  reason: Decode.option(Schema.String),
});
export interface SignalingCloseRequest {
  readonly binding: SignalingBinding;
  readonly reason: string | undefined;
}

/** crates/wonderd/src/computer_sessions.rs AcquireControlRequest */
export const AcquireControlRequest = Schema.Struct({
  clientRequestId: str,
  takeoverRequestId: Decode.option(Schema.String),
  generation: u64,
  geometryRevision: u64,
  sourceId: optionalString,
});
export interface AcquireControlRequest {
  readonly clientRequestId: string;
  /** The card the owner accepted. Ordinary computer control answers no card. */
  readonly takeoverRequestId: string | undefined;
  readonly generation: bigint;
  readonly geometryRevision: bigint;
  readonly sourceId: string | undefined;
}

export const leaseBindingFields = {
  leaseId: str,
  generation: u64,
  geometryRevision: u64,
  sourceId: optionalString,
};

/** crates/wonderd/src/computer_sessions.rs LeaseBindingRequest */
export const LeaseBindingRequest = Schema.Struct(leaseBindingFields);
export interface LeaseBindingRequest {
  readonly leaseId: string;
  readonly generation: bigint;
  readonly geometryRevision: bigint;
  readonly sourceId: string | undefined;
}

/** crates/wonderd/src/computer_sessions.rs OpenAppRequest (group `computer-dock` serves the route). */
export const OpenAppRequest: Decode.De<{ binding: LeaseBindingRequest; bundleId: string }> = Decode.map(
  Schema.Struct({ bundleId: str, ...leaseBindingFields }),
  ({ bundleId, ...binding }) => ({ bundleId, binding }),
);

/** crates/wonderd/src/computer_sessions.rs InputAction (`tag = "type"`, camelCase variants and fields) */
export type InputAction =
  | { readonly type: "pointer"; readonly x: number; readonly y: number; readonly phase: string; readonly button: string | undefined }
  | { readonly type: "scroll"; readonly deltaX: number; readonly deltaY: number }
  | { readonly type: "key"; readonly key: string; readonly phase: string; readonly modifiers: number }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "clipboard"; readonly operation: string; readonly text: string | undefined }
  /** Simulator views only: one finger at a normalized point. */
  | { readonly type: "touch"; readonly x: number; readonly y: number; readonly phase: string; readonly delayMs: number | undefined }
  /** Simulator views only: a hardware button. */
  | { readonly type: "button"; readonly button: string; readonly phase: string }
  | { readonly type: "releaseAll" };

const variant = <const Tag extends string, const Fields extends Schema.Struct.Fields>(type: Tag, fields: Fields) =>
  Schema.Struct({ type: Schema.Literal(type), ...fields });

/** One of the variants, chosen by its `type`. */
export const InputAction: Decode.De<InputAction> = Schema.Union([
  variant("pointer", { x: f64, y: f64, phase: str, button: optionalString }),
  variant("scroll", { deltaX: f64, deltaY: f64 }),
  variant("key", { key: str, phase: str, modifiers: Decode.U32 }),
  variant("text", { text: str }),
  variant("clipboard", { operation: str, text: optionalString }),
  variant("touch", { x: f64, y: f64, phase: str, delayMs: Decode.option(Decode.U32) }),
  variant("button", { button: str, phase: str }),
  variant("releaseAll", {}),
]);

/** crates/wonderd/src/computer_sessions.rs InputBatchRequest */
export const InputBatchRequest = Schema.Struct({
  leaseId: str,
  generation: u64,
  geometryRevision: u64,
  sourceId: optionalString,
  sequence: u64,
  actions: Schema.Array(InputAction),
});
export interface InputBatchRequest {
  readonly leaseId: string;
  readonly generation: bigint;
  readonly geometryRevision: bigint;
  readonly sourceId: string | undefined;
  readonly sequence: bigint;
  readonly actions: ReadonlyArray<InputAction>;
}

/** `Serialize for InputAction`: the tag first, then the variant's fields in declaration order. */
function inputActionWire(action: InputAction): Serde.Writable {
  switch (action.type) {
    case "pointer":
      return {
        type: "pointer",
        x: new Serde.Float(action.x),
        y: new Serde.Float(action.y),
        phase: action.phase,
        button: action.button ?? null,
      };
    case "scroll":
      return { type: "scroll", deltaX: new Serde.Float(action.deltaX), deltaY: new Serde.Float(action.deltaY) };
    case "key":
      return { type: "key", key: action.key, phase: action.phase, modifiers: action.modifiers };
    case "text":
      return { type: "text", text: action.text };
    case "clipboard":
      return { type: "clipboard", operation: action.operation, text: action.text ?? null };
    case "touch":
      return {
        type: "touch",
        x: new Serde.Float(action.x),
        y: new Serde.Float(action.y),
        phase: action.phase,
        delayMs: action.delayMs ?? null,
      };
    case "button":
      return { type: "button", button: action.button, phase: action.phase };
    case "releaseAll":
      return { type: "releaseAll" };
  }
}

/** `serde_json::to_value(&request.actions)`: what the helper receives as `actions`. */
export const inputActionsValue = (actions: ReadonlyArray<InputAction>): Serde.Value =>
  actions.map(inputActionWire) as Serde.Value;

/** `serde_json::to_string(&InputBatchRequest)` */
export const inputBatchJson = (request: InputBatchRequest): string =>
  Serde.toStringOrdered({
    leaseId: request.leaseId,
    generation: request.generation,
    geometryRevision: request.geometryRevision,
    sourceId: request.sourceId ?? null,
    sequence: request.sequence,
    actions: request.actions.map(inputActionWire),
  });

// ----- Responses -----

/** crates/wonderd/src/computer_sessions.rs Capability */
export type Capability = {
  readonly available: boolean;
  readonly action: string;
  readonly reason: string;
};

/** crates/wonderd/src/computer_sessions.rs ControlCapability */
export type ControlCapability = {
  available: boolean;
  action: string;
  reason: string;
  readonly heartbeatIntervalSeconds: number;
  readonly leaseExpirySeconds: number;
};

/** crates/wonderd/src/computer_sessions.rs LeaseResponse, in the struct's order. */
export type LeaseResponse = {
  readonly id: string;
  readonly sessionId: string;
  readonly ownerDeviceId: string;
  readonly hostInstallationId: string;
  readonly conversationId: string;
  readonly generation: number;
  readonly sourceId: string | null;
  readonly geometryRevision: number;
  readonly status: string;
  readonly lastSequence: number;
  readonly acquiredAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string;
  readonly releasedAt: string | null;
};

/** crates/wonderd/src/computer_sessions.rs lease_response */
export function leaseResponse(lease: StoredComputerControlLease): LeaseResponse {
  return {
    id: lease.id,
    sessionId: lease.sessionId,
    ownerDeviceId: lease.ownerDeviceId,
    hostInstallationId: lease.hostInstallationId,
    conversationId: lease.conversationId,
    generation: lease.sessionGeneration,
    sourceId: Option.getOrNull(lease.sourceId),
    geometryRevision: lease.geometryRevision,
    status: lease.status,
    lastSequence: lease.lastSequence,
    acquiredAt: lease.acquiredAt,
    updatedAt: lease.updatedAt,
    expiresAt: lease.expiresAt,
    releasedAt: Option.getOrNull(lease.releasedAt),
  };
}

/** crates/wonderd/src/computer_sessions.rs ControlActionResponse (`clipboardText` left out when none). */
export type ControlActionResponse = {
  readonly granted: boolean;
  readonly acknowledged: boolean;
  readonly status: string;
  readonly reason: string;
  readonly lease: LeaseResponse | null;
  control: ControlCapability;
  readonly clipboardText?: string;
};

/** crates/wonderd/src/computer_sessions.rs AcceptedInputRecovery */
export type AcceptedInputRecovery = {
  readonly acknowledged: boolean;
  readonly status: string;
  readonly reason: string;
};

/** crates/wonderd/src/computer_sessions.rs accepted_input_recovery */
export function acceptedInputRecovery(): AcceptedInputRecovery {
  return {
    acknowledged: true,
    status: "stale",
    reason:
      "The input reached the computer, but control ended because Cupola could not save its receipt. Do not retry this action.",
  };
}

/** crates/wonderd/src/computer_sessions.rs requested_video_fps */
export function requestedVideoFps(requested: number | undefined, absent: number): Result.Result<number, string> {
  if (requested === undefined) return Result.succeed(absent);
  return requested >= MIN_VIDEO_FPS && requested <= MAX_VIDEO_FPS
    ? Result.succeed(requested)
    : Result.fail("video frame rate is invalid");
}

/** crates/wonderd/src/computer_sessions.rs requested_video_quality */
export function requestedVideoQuality(
  quality: string | undefined,
  maxHeight: number | undefined,
): Result.Result<string, string> {
  const named = quality ?? "standard";
  if (named === "auto" && maxHeight === 1080) return Result.succeed("medium");
  if (maxHeight === undefined && ["standard", "medium", "auto", "high"].includes(named)) {
    return Result.succeed(named);
  }
  return Result.fail("video quality is invalid");
}

// ----- JSON values a helper sent -----

export const member = (value: Serde.Value | undefined, key: string): Serde.Value | undefined =>
  isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;

/** `Value::pointer("/a/b")` for object members. */
export const pointer = (value: Serde.Value | undefined, ...path: ReadonlyArray<string>): Serde.Value | undefined => {
  let current = value;
  for (const key of path) current = member(current, key);
  return current;
};

export const asStr = (value: Serde.Value | undefined): string | undefined =>
  typeof value === "string" ? value : undefined;

export const asBool = (value: Serde.Value | undefined): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

/** `Value::as_u64` */
export const asU64 = (value: Serde.Value | undefined): bigint | undefined => {
  if (typeof value === "bigint") return value >= 0n ? value : undefined;
  if (typeof value === "number") return value >= 0 ? BigInt(value) : undefined;
  return undefined;
};

/** `Value::as_u64` as a number, for values the store keeps (a larger one matches nothing). */
export const asStoredU64 = (value: Serde.Value | undefined): number | undefined => {
  const read = asU64(value);
  return read === undefined ? undefined : storedU64(read);
};

/** crates/wonderd/src/computer_sessions.rs ClipboardResponse (`text` left out when none). */
export type ClipboardResponse = {
  readonly subscriptionId: string | null;
  readonly sequence: bigint;
  readonly status: string;
  readonly text?: string;
};

/** crates/wonderd/src/computer_sessions.rs ClipboardResponse::unavailable */
export const clipboardUnavailable = (subscription: string | undefined, cursor: bigint): ClipboardResponse => ({
  subscriptionId: subscription ?? null,
  sequence: cursor,
  status: "unavailable",
});

/** crates/wonderd/src/computer_sessions.rs clipboard_response */
export function clipboardResponse(
  value: Serde.Value,
  subscription: string | undefined,
): ClipboardResponse | undefined {
  const status = asStr(member(value, "status"));
  if (status === undefined || !["off", "watching", "permissionRequired"].includes(status)) return undefined;
  const received = asStr(member(value, "subscriptionID"));
  const given = member(value, "text");
  if (
    (received !== subscription && !(status === "off" && received === undefined)) ||
    (status !== "watching" && given !== undefined)
  ) {
    return undefined;
  }
  let text: string | undefined;
  if (given === undefined || given === null) text = undefined;
  else if (
    typeof given === "string" &&
    subscription !== undefined &&
    given !== "" &&
    utf8Length(given) <= MAX_SHARED_CLIPBOARD_BYTES
  ) {
    text = given;
  } else return undefined;
  const sequence = asU64(member(value, "sequence"));
  if (sequence === undefined) return undefined;
  return { subscriptionId: received ?? null, sequence, status, ...(text === undefined ? {} : { text }) };
}

/** crates/wonderd/src/computer_sessions.rs control_capability_for */
export function controlCapabilityFor(available: boolean): ControlCapability {
  return {
    available,
    action: available ? "none" : UNAVAILABLE_ACTION,
    reason: available ? CONTROL_AVAILABLE_REASON : CONTROL_UNAVAILABLE_REASON,
    heartbeatIntervalSeconds: CONTROL_HEARTBEAT_SECONDS,
    leaseExpirySeconds: CONTROL_EXPIRY_SECONDS,
  };
}

/**
 * crates/wonderd/src/computer_sessions.rs helper_control_block. Why the helper's capabilities
 * said input is unavailable, as a `blockedControlCapability` code.
 */
export function helperControlBlock(value: Serde.Value): number {
  switch (asStr(pointer(value, "result", "control", "reason"))) {
    case "accessibility_permission_required":
      return 1;
    case "wayland_input_unavailable":
      return 2;
    case "xdotool_required":
      return 3;
    case "x11_display_required":
      return 4;
    case "control_disabled":
      return 5;
    case "local_approval_unavailable":
      return 6;
    default:
      return 0;
  }
}

/** crates/wonderd/src/computer_sessions.rs blocked_control_capability */
export function blockedControlCapability(available: boolean, block: number): ControlCapability {
  const capability = controlCapabilityFor(available);
  if (!capability.available) {
    capability.reason =
      block === 1
        ? "On your Mac, allow Cupola in System Settings → Privacy & Security → Accessibility, then reopen this view."
        : block === 2
          ? "Input is unavailable in this Wayland session. Sign in with an X11 desktop, then reopen this view."
          : block === 3
            ? "Install xdotool on this computer to enable input, then reopen this view."
            : block === 4
              ? "No input display is available. Start an X11 desktop session on this computer, then reopen this view."
              : block === 5
                ? CONTROL_DISABLED_REASON
                : block === 6
                  ? LOCAL_APPROVAL_UNAVAILABLE_REASON
                  : CONTROL_UNAVAILABLE_REASON;
    // The owner's choice, not something to update.
    if (block === 5 || block === 6) capability.action = "none";
  }
  return capability;
}

/** The helper's answer for one simulator (`simulator:<UDID>`). crates/wonderd/src/computer_sessions.rs SimulatorControl */
export type SimulatorControl = {
  readonly sourceId: string;
  readonly available: boolean;
  readonly reason: string | undefined;
};

/**
 * crates/wonderd/src/computer_sessions.rs simulator_control_capability. What the helper reported
 * for the session's exact simulator; undefined until its capabilities answer arrives.
 */
export function simulatorControlCapability(control: SimulatorControl | undefined, block: number): ControlCapability {
  const capability: ControlCapability = { ...controlCapabilityFor(false), action: "none" };
  if (control === undefined) capability.reason = SIMULATOR_CONTROL_PENDING_REASON;
  else if (control.available && block === 5) capability.reason = CONTROL_DISABLED_REASON;
  else if (control.available) {
    capability.available = true;
    capability.reason = SIMULATOR_CONTROL_AVAILABLE_REASON;
  } else if (control.reason === "simulator_not_booted") capability.reason = SIMULATOR_STOPPED_REASON;
  else capability.reason = SIMULATOR_VIEW_ONLY_REASON;
  return capability;
}

/** crates/wonderd/src/computer_sessions.rs validate_text */
export function validateText(value: string, max: number): boolean {
  return Protocol.rustTrim(value) !== "" && charCount(value) <= max && !hasControl(value);
}

const unit = (value: number): boolean => Number.isFinite(value) && value >= 0 && value <= 1;

/** crates/wonderd/src/computer_sessions.rs validate_input_action */
export function validateInputAction(action: InputAction): boolean {
  switch (action.type) {
    case "pointer":
      return (
        unit(action.x) &&
        unit(action.y) &&
        ["move", "down", "up"].includes(action.phase) &&
        (action.button === undefined || ["left", "right", "middle"].includes(action.button)) &&
        (action.phase === "move" || action.button !== undefined)
      );
    case "scroll":
      return (
        Number.isFinite(action.deltaX) &&
        Number.isFinite(action.deltaY) &&
        Math.abs(action.deltaX) <= 4_096 &&
        Math.abs(action.deltaY) <= 4_096
      );
    case "key":
      return (
        validateText(action.key, 32) &&
        ["down", "up", "press"].includes(action.phase) &&
        (action.modifiers & ~0b1_1111) === 0
      );
    case "text":
      return action.text !== "" && charCount(action.text) <= MAX_INPUT_TEXT && controlsWithin(action.text, "\n\t");
    case "clipboard":
      return (
        ["copyToPhone", "pasteFromPhone"].includes(action.operation) &&
        (action.text === undefined ||
          (charCount(action.text) <= MAX_CLIPBOARD_TEXT && controlsWithin(action.text, "\n\t"))) &&
        ((action.operation === "copyToPhone" && action.text === undefined) ||
          (action.operation === "pasteFromPhone" && action.text !== undefined))
      );
    case "touch":
      return (
        unit(action.x) &&
        unit(action.y) &&
        ["down", "move", "up"].includes(action.phase) &&
        (action.delayMs === undefined || action.delayMs <= MAX_TOUCH_DELAY_MS)
      );
    case "button":
      return (
        ["home", "lock", "volumeUp", "volumeDown"].includes(action.button) &&
        ["press", "down", "up"].includes(action.phase)
      );
    case "releaseAll":
      return true;
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs actions_fit_source. Simulators take touch, buttons, keys
 * and typed text; computers never take touch or simulator buttons.
 */
export function actionsFitSource(sourceKind: string | undefined, actions: ReadonlyArray<InputAction>): boolean {
  const simulator = sourceKind === "simulator";
  return actions.every((action) => {
    switch (action.type) {
      case "touch":
      case "button":
        return simulator;
      case "key":
      case "text":
      case "releaseAll":
        return true;
      case "pointer":
      case "scroll":
      case "clipboard":
        return !simulator;
    }
  });
}

/** crates/wonderd/src/computer_sessions.rs simulator_typeable: US keyboard keys only. */
export function simulatorTypeable(actions: ReadonlyArray<InputAction>): boolean {
  return actions.every((action) => action.type !== "text" || /^[ -~\n\t\r]*$/.test(action.text));
}

/** crates/wonderd/src/computer_sessions.rs validate_input_batch */
export function validateInputBatch(request: InputBatchRequest): Result.Result<void, string> {
  if (
    Protocol.rustTrim(request.leaseId) === "" ||
    charCount(request.leaseId) > 128 ||
    request.generation === 0n ||
    request.sequence === 0n ||
    (request.sourceId !== undefined && !validateText(request.sourceId, 160)) ||
    request.actions.length === 0 ||
    request.actions.length > MAX_INPUT_ACTIONS ||
    (request.actions.length !== 1 &&
      request.actions.some((action) => action.type === "clipboard" && action.operation === "pasteFromPhone")) ||
    request.actions.some((action) => !validateInputAction(action)) ||
    utf8Length(inputBatchJson(request)) > MAX_INPUT_BATCH_BYTES
  ) {
    return Result.fail("input batch is invalid");
  }
  return Result.succeed(undefined);
}

/** crates/wonderd/src/computer_sessions.rs validate_binding_request */
export function validateBindingRequest(request: LeaseBindingRequest): boolean {
  return (
    validateText(request.leaseId, 128) &&
    request.generation > 0n &&
    (request.sourceId === undefined || validateText(request.sourceId, 160))
  );
}

/** crates/wonderd/src/computer_sessions.rs session_binding_matches */
export function sessionBindingMatches(
  session: StoredComputerSession,
  generation: bigint,
  geometryRevision: bigint,
  sourceId: string | undefined,
): boolean {
  return (
    sameU64(generation, session.generation) &&
    sameU64(geometryRevision, session.geometryRevision) &&
    Option.getOrUndefined(session.sourceId) === sourceId
  );
}

/** crates/wonderd/src/computer_sessions.rs lease_binding_for_session */
export function leaseBindingForSession(lease: StoredComputerControlLease, session: StoredComputerSession): boolean {
  return (
    lease.ownerDeviceId === session.ownerDeviceId &&
    lease.hostInstallationId === session.hostInstallationId &&
    lease.sessionId === session.id &&
    lease.conversationId === session.conversationId &&
    lease.sessionGeneration === session.generation &&
    Option.getOrUndefined(lease.sourceId) === Option.getOrUndefined(session.sourceId) &&
    lease.geometryRevision === session.geometryRevision
  );
}

/** crates/wonderd/src/computer_sessions.rs control_identity_params (`json!`: written with sorted keys). */
export function controlIdentityParams(session: StoredComputerSession, lease: StoredComputerControlLease): JsonObject {
  return {
    sessionID: session.id,
    generation: lease.sessionGeneration,
    leaseID: lease.id,
    requestID: lease.clientRequestId,
    geometryRevision: lease.geometryRevision,
    sourceID: Option.getOrNull(lease.sourceId),
  };
}

/** What `source_fields` returns as a tuple in Rust. */
export interface SourceFields {
  readonly id: string | undefined;
  readonly name: string | undefined;
  readonly kind: string | undefined;
  readonly width: number | undefined;
  readonly height: number | undefined;
  readonly scale: number | undefined;
  readonly cropJson: string | undefined;
}

const NO_SOURCE: SourceFields = {
  id: undefined,
  name: undefined,
  kind: undefined,
  width: undefined,
  height: undefined,
  scale: undefined,
  cropJson: undefined,
};

/** crates/wonderd/src/computer_sessions.rs source_fields */
export function sourceFields(source: SourceRequest | undefined): Result.Result<SourceFields, string> {
  if (source === undefined) return Result.succeed(NO_SOURCE);
  for (const value of [source.id, source.name, source.kind]) {
    if (value !== undefined && !validateText(value, 160)) return Result.fail("source metadata is invalid");
  }
  const pixels = (value: number | undefined): boolean => value === undefined || (value >= 1 && value <= 16_384);
  if (
    !pixels(source.width) ||
    !pixels(source.height) ||
    (source.scale !== undefined && (!Number.isFinite(source.scale) || source.scale < 0.1 || source.scale > 8.0))
  ) {
    return Result.fail("source geometry is invalid");
  }
  let cropJson: string | undefined;
  const crop = source.crop;
  if (crop !== undefined) {
    if (
      [crop.x, crop.y, crop.width, crop.height].some(
        (coordinate) => !Number.isFinite(coordinate) || coordinate < 0 || coordinate > 16_384,
      ) ||
      crop.width <= 0 ||
      crop.height <= 0
    ) {
      return Result.fail("source crop is invalid");
    }
    cropJson = rectJson(crop);
  }
  if (cropJson !== undefined && utf8Length(cropJson) > 2048) return Result.fail("source crop is too large");
  return Result.succeed({
    id: source.id,
    name: source.name,
    kind: source.kind,
    width: source.width,
    height: source.height,
    scale: source.scale,
    cropJson,
  });
}

/** crates/wonderd/src/computer_sessions.rs valid_signaling_text */
export function validSignalingText(value: string, max: number): boolean {
  return value !== "" && utf8Length(value) <= max && !hasControl(value);
}

/** crates/wonderd/src/computer_sessions.rs valid_sdp */
export function validSdp(value: string): boolean {
  return (
    utf8Length(value) <= MAX_SIGNALING_SDP_BYTES &&
    value !== "" &&
    value.startsWith("v=0") &&
    value.includes("\na=") &&
    controlsWithin(value, "\r\n\t")
  );
}

/** crates/wonderd/src/computer_sessions.rs valid_ice_candidate */
export function validIceCandidate(request: SignalingCandidateRequest): boolean {
  return (
    request.sequence > 0n &&
    request.sequence <= BigInt(MAX_SIGNALING_CANDIDATES) &&
    request.sdpMLineIndex <= 0x7fff_ffff &&
    utf8Length(request.candidate) <= MAX_SIGNALING_CANDIDATE_BYTES &&
    request.candidate.startsWith("candidate:") &&
    !hasControl(request.candidate) &&
    (request.sdpMid === undefined || validSignalingText(request.sdpMid, 128)) &&
    (request.usernameFragment === undefined || validSignalingText(request.usernameFragment, 256))
  );
}

/** `Ipv4Addr::from_str`: four decimal parts up to 255, no leading zeros. */
function ipv4Octets(text: string): ReadonlyArray<number> | undefined {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (parts === null) return undefined;
  const octets = parts.slice(1).map(Number);
  const plain = parts.slice(1).every((part) => part === String(Number(part)));
  return plain && octets.every((octet) => octet <= 255) ? octets : undefined;
}

/** `Ipv6Addr::from_str`: eight 16-bit groups, `::` once, an IPv4 tail allowed. */
function ipv6Segments(text: string): ReadonlyArray<number> | undefined {
  if (!/^[0-9a-fA-F:.]+$/.test(text) || !text.includes(":")) return undefined;
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (half: string): number[] | undefined => {
    if (half === "") return [];
    const out: number[] = [];
    const parts = half.split(":");
    for (const [index, part] of parts.entries()) {
      if (part.includes(".")) {
        const octets = ipv4Octets(part);
        if (octets === undefined || index !== parts.length - 1) return undefined;
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) out.push(Number.parseInt(part, 16));
      else return undefined;
    }
    return out;
  };
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  if (head.length + tail.length > 7) return undefined;
  return [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
}

/** crates/wonderd/src/lan.rs tailscale_address, for an address as text; undefined when it is not one. */
export function tailscaleAddress(text: string): boolean | undefined {
  const v4 = ipv4Octets(text);
  if (v4 !== undefined) return v4[0] === 100 && v4[1]! >= 64 && v4[1]! < 128;
  const v6 = ipv6Segments(text);
  if (v6 !== undefined) return v6[0] === 0xfd7a && v6[1] === 0x115c && v6[2] === 0xa1e0;
  return undefined;
}

/**
 * Whether a signaling request arrived on the Tailscale route: not on a home network listener, and
 * the origin it matched is a tailnet name (rpc-core `primaryTrustedOrigin`). A phone that reached
 * the host this way has no working home network path, so its Tailscale candidates keep their rank
 * (`tailscaleLast` is skipped): ranked last, they were only tried after every home pair timed out.
 */
export function arrivedOverTailscale(request: Http.HostRequest, authority: Http.Authority): boolean {
  if (request.homeRoute !== undefined || authority.matchedOrigin === undefined) return false;
  return Origins.primaryTrustedOrigin(authority.matchedOrigin).kind === "tailscale";
}

/**
 * crates/wonderd/src/computer_sessions.rs tailscale_last. The relay drops a Tailscale candidate's
 * local preference to zero in both directions, so every home network candidate outranks it. Not
 * applied to a phone on the Tailscale route (`arrivedOverTailscale`).
 */
export function tailscaleLast(candidate: string): string {
  // candidate:<foundation> <component> <transport> <priority> <address> <port> typ ...
  const fields = candidate.split(" ");
  const priorityText = fields[3];
  const addressText = fields[4];
  if (priorityText === undefined || addressText === undefined) return candidate;
  // `u32::from_str`
  if (!/^\+?[0-9]+$/.test(priorityText)) return candidate;
  const wide = BigInt(priorityText.startsWith("+") ? priorityText.slice(1) : priorityText);
  if (wide > 0xffff_ffffn) return candidate;
  const tailscale = tailscaleAddress(addressText);
  if (tailscale === undefined) return candidate;
  const priority = Number(wide);
  const lowered = (priority & 0xff00_00ff) >>> 0;
  if (!tailscale || lowered === priority) return candidate;
  fields[3] = String(lowered);
  return fields.join(" ");
}

/**
 * crates/wonderd/src/computer_sessions.rs tailscale_last_in_sdp: `tailscaleLast` for the
 * candidates an offer carries in its SDP, keeping every other byte and line ending.
 */
export function tailscaleLastInSdp(sdp: string): string {
  // `split_inclusive('\n')`
  const lines = sdp.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let changed = false;
  const rewritten = lines.map((line) => {
    const body = line.replace(/[\r\n]+$/, "");
    if (!body.startsWith("a=candidate:")) return line;
    const candidate = body.slice(2);
    const lowered = tailscaleLast(candidate);
    if (lowered === candidate) return line;
    changed = true;
    return `a=${lowered}${line.slice(body.length)}`;
  });
  return changed ? rewritten.join("") : sdp;
}

/** crates/wonderd/src/computer_sessions.rs SignalingDescription (`kind` is `type` on the wire) */
export type SignalingDescription = {
  readonly type: string;
  readonly sdp: string;
};

/** crates/wonderd/src/computer_sessions.rs SignalingCandidate */
export type SignalingCandidate = {
  readonly sequence: number;
  readonly candidate: string;
  readonly sdpMid: string | undefined;
  readonly sdpMLineIndex: number;
  readonly usernameFragment: string | undefined;
};

export const sameCandidate = (left: SignalingCandidate, right: SignalingCandidate): boolean =>
  left.sequence === right.sequence &&
  left.candidate === right.candidate &&
  left.sdpMid === right.sdpMid &&
  left.sdpMLineIndex === right.sdpMLineIndex &&
  left.usernameFragment === right.usernameFragment;

/**
 * crates/wonderd/src/computer_sessions.rs forwarded_candidate. The candidate the helper receives
 * for a phone request (validated first, so its sequence is at most 128); as the phone sent it when
 * the phone is on the Tailscale route.
 */
export function forwardedCandidate(request: SignalingCandidateRequest, tailscaleRoute = false): SignalingCandidate {
  return {
    sequence: storedU64(request.sequence),
    candidate: tailscaleRoute ? request.candidate : tailscaleLast(request.candidate),
    sdpMid: request.sdpMid,
    sdpMLineIndex: request.sdpMLineIndex,
    usernameFragment: request.usernameFragment,
  };
}

/** crates/wonderd/src/computer_sessions.rs signal_binding_error */
export function signalBindingError(
  session: StoredComputerSession,
  binding: SignalingBinding,
): Http.HostResponse | undefined {
  if (
    binding.hostInstallationId !== session.hostInstallationId ||
    binding.conversationId !== session.conversationId
  ) {
    return Http.status(404);
  }
  if (!sameU64(binding.generation, session.generation)) {
    return Http.text(409, "computer session generation mismatch");
  }
  if (["ended", "failed", "unavailable"].includes(session.state)) return Http.status(404);
  return undefined;
}

/**
 * crates/wonderd/src/computer_sessions.rs clipboard_copy_reason. A copy from the computer that
 * returns no text is still delivered input, so control stays.
 */
export function clipboardCopyReason(reason: string | undefined): string {
  switch (reason) {
    case "clipboard_permission_denied":
      return "Your Mac blocked clipboard access. In System Settings → Privacy & Security → Paste from Other Apps, allow Cupola, then copy again.";
    case "clipboard_permission_prompt":
      return "Your Mac is asking whether Cupola may paste. Choose Allow Paste on the Mac, then tap Copy again.";
    case "clipboard_sensitive":
      return "That copy is marked private, such as a password, so it stays on the Mac.";
    case "clipboard_no_text":
      return "The clipboard on the computer has no text to copy.";
    case "clipboard_too_large":
      return "That copy is longer than 8,192 characters. Copy a shorter selection on the computer.";
    default:
      return "The computer did not return clipboard text. Try again.";
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs input_failure_reason. Why an input batch was refused,
 * in words the phone shows as it releases control.
 */
export function inputFailureReason(reason: string): string {
  switch (reason) {
    case "window_covered":
      return "Another window is covering this one. Bring the selected window forward on the computer, then take control again.";
    case "window_not_focused":
      return "This window could not be brought forward. Select it on the computer, then take control again.";
    case "source_not_found":
    case "window_not_found":
      return "That window has closed. Choose another window from the computer menu.";
    case "accessibility_permission_required":
    case "accessibility_required":
      return "On your Mac, allow Cupola in System Settings → Privacy & Security → Accessibility, then reopen this view.";
    case "input_blocked":
      return "Windows is showing a protected screen. Finish that step on the computer, then take control again.";
    case "input_desktop_unavailable":
      return "Windows is showing a protected screen, such as a sign-in or permission prompt. Finish that step on the computer, then take control again.";
    case "xdotool_required":
      return "This computer needs xdotool installed before it can be controlled. Install it on the computer, then take control again.";
    case "xclip_required":
      return "This computer needs xclip installed before it can copy or paste. Install it on the computer, then take control again.";
    case "display_unavailable":
      return "The computer’s desktop could not be reached. Check that its desktop session is running, then take control again.";
    case "clipboard_too_large":
      return "That copy is too long to send to the phone. Copy a shorter selection on the computer, then take control again.";
    case "control_disabled":
      return CONTROL_DISABLED_REASON;
    case "text_unsupported_characters":
      return SIMULATOR_TEXT_REASON;
    case "simulator_button_unsupported":
      return "This simulator doesn’t have that button.";
    case "simulator_action_unsupported":
      return "That input doesn’t work in a simulator. Tap, swipe or type instead.";
    case "simulator_not_booted":
      return "This simulator has stopped. Start it again, then take control.";
    case "local_stop":
      return "Control was stopped on the computer. Take control again to continue.";
    case "lease_expired":
      return "Control timed out after a pause in the connection. Take control again to continue.";
    case "lease_not_active":
    case "lease_released":
      return "Control ended on the computer. Take control again to continue.";
    case "sequence_payload_conflict":
    case "input_sequence_must_increase_by_one":
    case "input_out_of_order":
      return "Some input arrived out of order, so it was not sent. Check the computer, then take control again.";
    case "capture_not_live":
      return "This window is hidden or closed on the computer. Show it there or choose another window, then take control again.";
    case "view_changed":
    case "invalid_input":
    case "capture_replaced":
    case "source_replaced":
    case "source_geometry_changed":
      return "The computer view changed, so this input was not sent. Take control again.";
    case "input_unavailable":
      return "This view can’t be controlled. Choose a window or the whole screen, then take control again.";
    case "input_delivery_failed":
    case "input_failed":
      return "The computer did not accept this input. Check what reached it, then take control again.";
    case "helper_unavailable":
    case "input_timed_out":
    case "request_timed_out":
      return "The computer stopped responding, so control was released. Check what reached it, then take control again.";
    case "lease_unavailable":
      return "Control could not be checked on the computer. Take control again.";
    default:
      return "Input stopped. Check what reached the computer before taking control again.";
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs stream_error_words. The Mac helper reports
 * ScreenCaptureKit failures as `stream_error_<domain>_<code>` (SCError.h).
 */
export function streamErrorWords(reason: string): string {
  const prefix = "stream_error_com.apple.ScreenCaptureKit.SCStreamErrorDomain_";
  const text = reason.startsWith(prefix) ? reason.slice(prefix.length) : undefined;
  // `i64::from_str`
  const code =
    text !== undefined && /^[+-]?[0-9]+$/.test(text) && BigInt.asIntN(64, BigInt(text)) === BigInt(text)
      ? Number(BigInt(text))
      : undefined;
  // User declined, missing entitlements.
  if (code === -3801 || code === -3803) {
    return "On your computer, allow Cupola in System Settings → Privacy & Security → Screen & System Audio Recording, then try again.";
  }
  // No window list, no display list, no capture source.
  if (code !== undefined && code >= -3815 && code <= -3813) {
    return "The shared window or display is no longer available. Choose another window or the whole screen.";
  }
  if (code === -3817) return "Sharing was stopped on your computer. Try again to share it.";
  // Includes -3805: the Mac's screen capture service interrupted the stream.
  return "Your computer interrupted screen sharing. Try again.";
}

/**
 * crates/wonderd/src/computer_sessions.rs failure_words. Plain words for why a computer view
 * stopped; every reply to the phone goes through here, so a helper's code never reaches the screen.
 */
export function failureWords(reason: string, sourceKind: string | undefined): string {
  // Already a sentence written for the phone.
  if (reason.includes(" ")) return reason;
  switch (reason) {
    case "simulator_unavailable":
      return "This simulator is unavailable.";
    case "source_removed":
      if (sourceKind === "simulator") return "This simulator has stopped.";
      return "The shared window closed. Choose another window or the whole screen.";
    case "source_not_found":
    case "window_not_found":
    case "source_unavailable":
    case "source_inactive":
    case "capture_stream_stopped":
      return "The shared window closed. Choose another window or the whole screen.";
    case "screen_recording_permission_required":
    case "permission_denied":
      return "On your computer, allow Cupola in System Settings → Privacy & Security → Screen & System Audio Recording, then try again.";
    case "wayland_unsupported":
      return "Computer view needs an X11 session, and this computer is signed in to Wayland. Sign out on the computer, choose an X11 session (on Ubuntu, Ubuntu on Xorg), then reopen Computer view. Cupola picks up the new session automatically.";
    case "x11_display_required":
    case "display_unavailable":
      return "Computer view couldn’t reach this computer’s X11 desktop. Check that its desktop session is running, then try again.";
    case "system_picker_unavailable":
    case "shareable_content_unavailable":
    case "no_display":
    case "capture_unavailable":
      return "This computer has no screen available to share right now. Try again.";
    case "peer_connection_disconnected":
    case "peer_connection_failed":
    case "peer_connection_closed":
    case "peer_disconnected":
    case "peer_closed":
    case "disconnected":
    case "closed":
    case "failed":
      return "The connection to the computer dropped. Try again.";
    // The video connection was never set up.
    case "peer_setup_failed":
    case "peer_setup_timeout":
    case "offer_failed":
    case "vp8_unavailable":
    case "peer_creation_failed":
    case "remote_description_failed":
    case "local_description_failed":
    case "candidate_rejected":
    case "sdp_too_large":
      return "The video connection to the computer couldn’t be set up. Try again.";
    // The helper stopped answering, whether or not sharing had begun.
    case "helper_exited":
    case "helper_output_closed":
    case "helper_read_failed":
    case "helper_write_failed":
    case "helper_invalid_json":
    case "helper_line_too_large":
    case "helper_protocol_error":
    case "helper_state_update_failed":
    case "helper_stopped":
      return "Cupola’s screen sharing helper on the computer stopped. Try again.";
    // Sharing never started.
    case "helper_startup_timeout":
    case "computer_provider_failed_to_start":
    case "capture_not_prepared":
    case "invalid_capture_state":
    case "source_not_selected":
      return "The computer couldn’t start sharing its screen. Try again; if it keeps happening, restart Cupola on the computer.";
    case "first_frame_timeout":
      return sourceKind === "simulator"
        ? "This simulator didn’t show a picture in time. Try again."
        : "The computer didn’t show a picture in time. Try again.";
    case "viewer_timeout":
      return "The computer view closed while this device was away. Try again.";
    case "source_rebind_failed":
      return "The window could not be changed. Try again.";
    default:
      return reason.startsWith("stream_error_")
        ? streamErrorWords(reason)
        : "The computer stopped sharing its screen. Try again.";
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs diagnostic_code. A reason code as it may appear in the
 * daemon log: short, with no spaces, so no sentence, title or path can pass for one.
 */
export function diagnosticCode(reason: string): string {
  return /^[A-Za-z0-9_.-]{1,128}$/.test(reason) ? reason : "unlisted";
}

/** crates/wonderd/src/computer_sessions.rs helper_id: a response's `id` as text. */
export function helperId(value: Serde.Value | undefined): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (typeof value === "number" || typeof value === "bigint" || value instanceof Serde.Float) {
    // `serde_json::Number`'s Display.
    return Serde.toStringOrdered(value);
  }
  return undefined;
}

// ----- What a helper reports -----

/** What a helper reported, read with `schema`; a field may come under an alias. Undefined when it does not fit. */
function fromObject<const Fields extends Schema.Struct.Fields>(
  value: Serde.Value | undefined,
  schema: Schema.Struct<Fields>,
  aliases: Readonly<Record<string, string>> = {},
): Schema.Struct<Fields>["Type"] | undefined {
  if (!isObject(value)) return undefined;
  const named: Record<string, Serde.Value> = {};
  for (const [key, entry] of Object.entries(value)) {
    const name = aliases[key] ?? key;
    if (!Object.hasOwn(schema.fields, name)) continue;
    // A field given under both its name and its alias is refused.
    if (Object.hasOwn(named, name)) return undefined;
    Object.defineProperty(named, name, { value: entry, enumerable: true });
  }
  return Result.getOrUndefined(Decode.fromValue(schema as unknown as Decode.De<Schema.Struct<Fields>["Type"]>, named));
}

const optionalU64 = Decode.option(Decode.U64);

/** crates/wonderd/src/computer_sessions.rs HelperFrameMetadata */
export interface HelperFrameMetadata {
  readonly sessionId: string | undefined;
  readonly generation: number | undefined;
  readonly sourceWidth: number | undefined;
  readonly sourceHeight: number | undefined;
  readonly scale: number | undefined;
}

const HelperFrame = Schema.Struct({
  sessionID: optionalString,
  generation: optionalU64,
  sourceWidth: Decode.option(Decode.U32),
  sourceHeight: Decode.option(Decode.U32),
  scale: Decode.option(f64),
});

const stored = (value: bigint | undefined): number | undefined => (value === undefined ? undefined : storedU64(value));

/** `serde_json::from_value::<Option<HelperFrameMetadata>>`: null when absent, undefined when malformed. */
function helperFrameMetadata(value: Serde.Value | undefined): HelperFrameMetadata | null | undefined {
  if (value === undefined || value === null) return null;
  const read = fromObject(value, HelperFrame, { sessionId: "sessionID" });
  if (read === undefined) return undefined;
  return {
    sessionId: read.sessionID,
    generation: stored(read.generation),
    sourceWidth: read.sourceWidth,
    sourceHeight: read.sourceHeight,
    scale: read.scale,
  };
}

/** crates/wonderd/src/computer_sessions.rs HelperStatus */
export interface HelperStatus {
  readonly state: string;
  readonly sessionId: string | undefined;
  readonly generation: number | undefined;
  readonly sourceId: string | undefined;
  readonly geometryRevision: number | undefined;
  readonly reason: string | undefined;
  readonly message: string | undefined;
  readonly lastFrame: HelperFrameMetadata | undefined;
}

const HelperStatusWire = Schema.Struct({
  state: str,
  sessionID: optionalString,
  generation: optionalU64,
  sourceID: optionalString,
  geometryRevision: optionalU64,
  reason: optionalString,
  message: optionalString,
  lastFrame: Decode.option(Decode.Value),
});

/** The helper's status, or undefined when it does not fit. */
export function helperStatus(value: Serde.Value | undefined): HelperStatus | undefined {
  const read = fromObject(value, HelperStatusWire, {
    sessionId: "sessionID",
    sourceId: "sourceID",
    geometry_revision: "geometryRevision",
  });
  if (read === undefined) return undefined;
  const lastFrame = helperFrameMetadata(read.lastFrame);
  if (lastFrame === undefined) return undefined;
  return {
    state: read.state,
    sessionId: read.sessionID,
    generation: stored(read.generation),
    sourceId: read.sourceID,
    geometryRevision: stored(read.geometryRevision),
    reason: read.reason,
    message: read.message,
    lastFrame: lastFrame ?? undefined,
  };
}

/** crates/wonderd/src/computer_sessions.rs HelperSource (`contentRect` is a HelperRect) */
export interface HelperSource {
  readonly id: string | undefined;
  readonly title: string | undefined;
  readonly kind: string | undefined;
  readonly width: number | undefined;
  readonly height: number | undefined;
  readonly scale: number | undefined;
  readonly contentRect: CropRequest | undefined;
}

const HelperSourceWire = Schema.Struct({
  id: optionalString,
  title: optionalString,
  kind: optionalString,
  width: Decode.option(Decode.U32),
  height: Decode.option(Decode.U32),
  scale: Decode.option(f64),
  contentRect: Decode.option(CropRequest),
});

/** A source the helper listed, or undefined when it does not fit. */
export function helperSource(value: Serde.Value | undefined): HelperSource | undefined {
  return fromObject(value, HelperSourceWire);
}

/** crates/wonderd/src/computer_sessions.rs HelperCapabilities, with its HelperControlCapability */
interface HelperCapabilities {
  readonly protocolVersion: bigint;
  readonly control: {
    readonly available: boolean;
    readonly provider: string;
    readonly requiresAccessibility: boolean;
    readonly windowControlAvailable: boolean | undefined;
  };
}

const HelperCapabilitiesWire = Schema.Struct({
  protocolVersion: u64,
  control: Schema.Struct({
    available: Schema.Boolean,
    provider: str,
    requiresAccessibility: Schema.Boolean,
    windowControlAvailable: Decode.option(Schema.Boolean),
  }),
});

const helperCapabilities = (value: Serde.Value | undefined): HelperCapabilities | undefined =>
  fromObject(value, HelperCapabilitiesWire);

/** crates/wonderd/src/computer_sessions.rs verified_helper_control_capability */
export function verifiedHelperControlCapability(value: Serde.Value): boolean {
  const capability = helperCapabilities(member(value, "result") ?? null);
  if (capability === undefined || capability.protocolVersion !== 1n || !capability.control.available) return false;
  switch (capability.control.provider) {
    // macOS helper: input is posted through Core Graphics and needs the Accessibility grant.
    case "core-graphics-v1":
      return capability.control.requiresAccessibility;
    // Linux helper: input is injected into its own X11 display (XTEST), which has no permission prompt.
    case "xtest-x11-v1":
      return !capability.control.requiresAccessibility;
    // Windows uses SendInput in the signed-in desktop session, with per-session consent.
    case "sendinput-win32-v1":
      return !capability.control.requiresAccessibility;
    default:
      return false;
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs helper_simulator_control. A helper that answers
 * capabilities without it (an older Cupola) cannot control simulators.
 */
export function helperSimulatorControl(value: Serde.Value, sourceId: string): SimulatorControl {
  const control = pointer(value, "result", "simulatorControl");
  const verified =
    asU64(pointer(value, "result", "protocolVersion")) === 1n &&
    asStr(member(control, "sourceID")) === sourceId &&
    asStr(member(control, "provider")) === "simulator-hid-v1" &&
    asBool(member(control, "requiresAccessibility")) === false;
  const reason = asStr(member(control, "reason"));
  return {
    sourceId,
    available: verified && asBool(member(control, "available")) === true,
    reason:
      reason !== undefined && utf8Length(reason) <= 64
        ? reason
        : verified
          ? undefined
          : "simulator_input_unsupported",
  };
}

/** crates/wonderd/src/computer_sessions.rs verified_helper_quality_capability */
export function verifiedHelperQualityCapability(value: Serde.Value): boolean {
  const capture = pointer(value, "result", "capture");
  const available = asBool(member(capture, "available"));
  return (
    asU64(pointer(value, "result", "protocolVersion")) === 1n &&
    (available === true ||
      (available === false && asStr(member(capture, "reason")) === "screen_recording_permission_required")) &&
    asBool(member(capture, "liveQualityChange")) === true
  );
}

/** crates/wonderd/src/computer_sessions.rs verified_helper_window_control_capability */
export function verifiedHelperWindowControlCapability(value: Serde.Value): boolean {
  if (!verifiedHelperControlCapability(value)) return false;
  const capability = helperCapabilities(member(value, "result") ?? null);
  return (
    capability !== undefined &&
    (capability.control.windowControlAvailable ?? capability.control.provider !== "core-graphics-v1")
  );
}
