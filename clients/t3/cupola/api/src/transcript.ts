/**
 * Canonical bytes for the signed pairing/session challenge transcript and the signed action
 * transcript. Ported from crates/wonder-api/src/pairing.rs.
 *
 * This module stops at transcript construction. Hashing, signing, challenge lifetime and replay
 * protection belong to the surrounding pairing protocol (protocol.ts).
 *
 * The Rust `u64` fields are `bigint`: `expiresAtMs` may be `i64::MAX` or `u64::MAX`, and the signed
 * text is the exact decimal number.
 */

/** crates/wonder-api/src/pairing.rs PROTOCOL_DOMAIN: starts every session transcript. */
export const PROTOCOL_DOMAIN = "wonder-session-v1";
/** crates/wonder-api/src/pairing.rs ACTION_PROTOCOL_DOMAIN */
export const ACTION_PROTOCOL_DOMAIN = "wonder-action-v1";

const encoder = new TextEncoder();

/**
 * crates/wonder-api/src/pairing.rs ChallengeTranscript: the values covered by a signed session
 * request, serialized in declaration order as UTF-8 strings separated by a single LF byte.
 */
export interface ChallengeTranscript {
  readonly deviceId: string;
  readonly challengeId: string;
  readonly nonce: string;
  readonly origin: string;
  readonly hostInstallationId: string;
  readonly issuedAtMs: bigint;
  readonly expiresAtMs: bigint;
}

/**
 * crates/wonder-api/src/pairing.rs ChallengeTranscript::to_bytes: the exact bytes covered by the
 * device signature. UTF-8, no trailing newline, no normalization.
 */
export const challengeTranscriptToBytes = (transcript: ChallengeTranscript): Uint8Array => {
  const issuedAtMs = transcript.issuedAtMs.toString(10);
  const expiresAtMs = transcript.expiresAtMs.toString(10);
  const fields = [
    PROTOCOL_DOMAIN,
    transcript.deviceId,
    transcript.challengeId,
    transcript.nonce,
    transcript.origin,
    transcript.hostInstallationId,
    issuedAtMs,
    expiresAtMs,
  ];
  return encoder.encode(fields.join("\n"));
};

/** crates/wonder-api/src/pairing.rs canonical_challenge_transcript */
export const canonicalChallengeTranscript = (transcript: ChallengeTranscript): Uint8Array =>
  challengeTranscriptToBytes(transcript);

/**
 * crates/wonder-api/src/pairing.rs ActionTranscript: the values covered by a detached signature for
 * a consequential action.
 */
export interface ActionTranscript {
  readonly action: string;
  readonly target: string;
  readonly bodySha256: string;
  readonly actionNonce: string;
  readonly sessionBinding: string;
  readonly deviceId: string;
  readonly hostInstallationId: string;
  readonly issuedAtMs: bigint;
  readonly expectedState: string;
}

/** crates/wonder-api/src/pairing.rs ActionTranscript::to_bytes */
export const actionTranscriptToBytes = (transcript: ActionTranscript): Uint8Array =>
  encoder.encode(
    [
      ACTION_PROTOCOL_DOMAIN,
      transcript.action,
      transcript.target,
      transcript.bodySha256,
      transcript.actionNonce,
      transcript.sessionBinding,
      transcript.deviceId,
      transcript.hostInstallationId,
      transcript.issuedAtMs.toString(10),
      transcript.expectedState,
    ].join("\n"),
  );

/** crates/wonder-api/src/pairing.rs canonical_action_transcript */
export const canonicalActionTranscript = (transcript: ActionTranscript): Uint8Array =>
  actionTranscriptToBytes(transcript);
