// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 for the test device's signatures.
/**
 * What the Rust tests build with the `p256` crate directly: a device key from a fixed scalar, its
 * JWK, and its RFC 6979 signature over a transcript. This is the device's half, so it uses the
 * curve library itself and not the module under test.
 */
import * as NodeCrypto from "node:crypto";

import { assert } from "@effect/vitest";
import { p256 } from "@noble/curves/p256";
import * as Result from "effect/Result";

import {
  type Challenge,
  type DevicePublicKeyJwk,
  type HostProofError,
  type PairingError,
} from "../src/protocol.ts";
import { type ChallengeTranscript, challengeTranscriptToBytes } from "../src/transcript.ts";

export type PairingReason = PairingError["reason"];
export type HostProofReason = HostProofError["reason"];

export const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export const unhex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));

export const filled = (byte: number, length: number): Uint8Array =>
  new Uint8Array(length).fill(byte);

/** `result.expect(..)`: the success, or a test failure naming the refusal. */
export const expectOk = <A, E>(result: Result.Result<A, E>, what = "result"): A => {
  if (Result.isFailure(result)) {
    return assert.fail(`${what}: expected Ok, got ${String(result.failure)}`);
  }
  return result.success;
};

/** `assert_eq!(result, Err(E::Reason))` for both error types. */
export const expectErr = <A, E extends { readonly reason: string }>(
  result: Result.Result<A, E>,
  reason: E["reason"],
  what = "result",
): void => {
  if (Result.isSuccess(result)) {
    return assert.fail(`${what}: expected Err(${reason}), got Ok`);
  }
  assert.strictEqual(result.failure.reason, reason, what);
};

/** A device signing key, as the Rust tests' `SigningKey`. */
export interface SigningKey {
  readonly scalar: Uint8Array;
}

/** The JWK of the public point of `scalar`. */
export const publicJwk = (scalar: Uint8Array): DevicePublicKeyJwk => {
  const point = p256.getPublicKey(scalar, false);
  return {
    kty: "EC",
    crv: "P-256",
    x: base64Url(point.subarray(1, 33)),
    y: base64Url(point.subarray(33, 65)),
  };
};

/** `signing_key.sign(bytes)`: ECDSA P-256/SHA-256, RFC 6979, raw `r || s`, not low-S normalized. */
export const signBytes = (scalar: Uint8Array, bytes: Uint8Array): Uint8Array =>
  p256
    .sign(NodeCrypto.createHash("sha256").update(bytes).digest(), scalar, { lowS: false })
    .toCompactRawBytes();

export const sign = (scalar: Uint8Array, bytes: Uint8Array): string =>
  base64Url(signBytes(scalar, bytes));

export const challengeTranscript = (challenge: Challenge): ChallengeTranscript => ({
  deviceId: challenge.deviceId,
  challengeId: challenge.challengeId,
  nonce: challenge.nonce,
  origin: challenge.origin,
  hostInstallationId: challenge.hostInstallationId,
  issuedAtMs: challenge.issuedAtMs,
  expiresAtMs: challenge.expiresAtMs,
});

// crates/wonder-api/src/pairing_protocol.rs tests::sign_challenge
export const signChallenge = (signingKey: SigningKey, challenge: Challenge): string =>
  sign(signingKey.scalar, challengeTranscriptToBytes(challengeTranscript(challenge)));

// crates/wonder-api/src/pairing_protocol.rs tests::signing_fixture
export const signingFixture = (
  seed: number,
): readonly [signingKey: SigningKey, publicKey: DevicePublicKeyJwk] => {
  const scalar = filled(seed, 32);
  return [{ scalar }, publicJwk(scalar)];
};
