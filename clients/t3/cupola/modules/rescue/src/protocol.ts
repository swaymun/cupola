/**
 * The recovery endpoint's request and response types.
 *
 * Ported from crates/wonder-api/src/rescue.rs. The host supervisor serves these while the host
 * daemon is stopped, gave up restarting or hangs, so a paired phone can read its state, ask for a
 * restart and fetch redacted diagnostics. The command set is fixed: nothing names a command, a
 * path or a file. Every request is a POST to `/api/v1/rescue/{status,restart,diagnostics}` whose
 * body is a `RescueRequest`, signed as the `wonder-action-v1` transcript `transcriptBytes` builds.
 */
import { Decode, Serde } from "@cupola/module-rpc-core";
import { type ActionTranscript, canonicalActionTranscript } from "@cupola/api/transcript";
import * as Schema from "effect/Schema";

/**
 * crates/wonder-api/src/rescue.rs RESCUE_SESSION_BINDING. A rescue request has no session (the
 * daemon that issues sessions may be down); this fixed value keeps its signature from standing in
 * for any session-bound action.
 */
export const RESCUE_SESSION_BINDING = "rescue-v1";

/** crates/wonder-api/src/rescue.rs RESCUE_BODY_SHA256: SHA-256 of the empty string. */
export const RESCUE_BODY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** crates/wonder-api/src/rescue.rs RESCUE_WINDOW_MS: a signed request is accepted this long around `issuedAtMs`. */
export const RESCUE_WINDOW_MS = 60_000;

/** crates/wonder-api/src/rescue.rs RescueCommand, by its name. */
export type RescueCommand = "status" | "restart" | "diagnostics";

/** `RescueCommand::ALL` */
export const RESCUE_COMMANDS: ReadonlyArray<RescueCommand> = ["status", "restart", "diagnostics"];

/** `RescueCommand::from_name` */
export const rescueCommandFromName = (name: string): RescueCommand | undefined =>
  RESCUE_COMMANDS.find((command) => command === name);

/** `RescueCommand::action`: the signed `action`. */
export const rescueAction = (command: RescueCommand): string => `rescue.${command}`;

/** `RescueCommand::path`: the signed `target`, which is also the request path. */
export const rescuePath = (command: RescueCommand): string => `/api/v1/rescue/${command}`;

/** `RescueCommand::transcript`: what a device signs for this command. */
export const transcript = (
  command: RescueCommand,
  target: string,
  deviceId: string,
  hostInstallationId: string,
  actionNonce: string,
  issuedAtMs: bigint,
): ActionTranscript => ({
  action: rescueAction(command),
  target,
  bodySha256: RESCUE_BODY_SHA256,
  actionNonce,
  sessionBinding: RESCUE_SESSION_BINDING,
  deviceId,
  hostInstallationId,
  issuedAtMs,
  expectedState: "",
});

/** `RescueCommand::transcript_bytes`: the bytes a device signs for this command. */
export const transcriptBytes = (
  command: RescueCommand,
  deviceId: string,
  hostInstallationId: string,
  actionNonce: string,
  issuedAtMs: bigint,
): Uint8Array =>
  canonicalActionTranscript(
    transcript(command, rescuePath(command), deviceId, hostInstallationId, actionNonce, issuedAtMs),
  );

/** crates/wonder-api/src/rescue.rs RescueRequest (`deny_unknown_fields`). */
export const RescueRequest = Decode.strict({
  deviceId: Schema.String,
  /** 16 to 128 characters of `A-Za-z0-9_-`; never reused. */
  actionNonce: Schema.String,
  issuedAtMs: Decode.U64,
  /** Unpadded base64url of the raw 64-byte P-256 `r || s` signature. */
  signature: Schema.String,
});
export type RescueRequest = Decode.Type<typeof RescueRequest>;

/** crates/wonder-api/src/rescue.rs RescueState (`rename_all = "camelCase"`). */
export type RescueState = "running" | "starting" | "stopped" | "gaveUp";

/** crates/wonder-api/src/rescue.rs RescueStatus */
export interface RescueStatus {
  readonly state: RescueState;
  /** Why the daemon last stopped, in plain words; null before it did. */
  readonly lastExit: string | null;
  /** Crashes within the supervisor's current restart window (`u32`). */
  readonly crashCount: number;
  readonly version: string;
}

/** crates/wonder-api/src/rescue.rs RescueErrorCode (`rename_all = "snake_case"`). */
export type RescueErrorCode = "unauthorized" | "stale" | "bad_request" | "rate_limited" | "unavailable";

/** crates/wonder-api/src/rescue.rs RescueError */
export interface RescueError {
  readonly error: RescueErrorCode;
  readonly detail: string;
  /** Left out when absent (`skip_serializing_if = "Option::is_none"`). */
  readonly retryAfterSeconds?: bigint;
}

/** `Json(status)`: fields in the struct's order. */
export const statusWire = (status: RescueStatus): Serde.Writable => ({
  state: status.state,
  lastExit: status.lastExit,
  crashCount: status.crashCount,
  version: status.version,
});

/** `Json(error)` */
export const errorWire = (error: RescueError): Serde.Writable => ({
  error: error.error,
  detail: error.detail,
  retryAfterSeconds: error.retryAfterSeconds,
});
