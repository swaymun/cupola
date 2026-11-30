// @effect-diagnostics nodeBuiltinImport:off -- SHA-256, OS randomness, UUIDs and the constant-time compare are node:crypto's.
/**
 * Pairing state and signature verification for the owner-only device protocol.
 * Ported from crates/wonder-api/src/pairing_protocol.rs (the non-test part), one function each.
 *
 * Every Rust `u64` (milliseconds) is a `bigint` here, with the Rust saturating arithmetic written
 * out. The callers own the range check: a value entering from the wire must be within 0..=U64_MAX.
 * Rust `HashMap`s are `Map`s; where Rust iterates one, this port iterates in insertion order.
 */
import * as NodeCrypto from "node:crypto";

import { p256 } from "@noble/curves/p256";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  type ActionTranscript,
  canonicalActionTranscript,
  canonicalChallengeTranscript,
  type ChallengeTranscript,
} from "./transcript.ts";

export const U64_MAX = 0xffff_ffff_ffff_ffffn;

/** crates/wonder-api/src/pairing_protocol.rs OFFER_LIFETIME_MS */
export const OFFER_LIFETIME_MS = 5n * 60n * 1000n;
/** crates/wonder-api/src/pairing_protocol.rs CHALLENGE_LIFETIME_MS */
export const CHALLENGE_LIFETIME_MS = 60n * 1000n;
/**
 * crates/wonder-api/src/pairing_protocol.rs PRUNE_AFTER_EXPIRY_MS: how long an expired offer,
 * challenge, enrollment or session is kept so a late retry still gets its specific answer.
 */
export const PRUNE_AFTER_EXPIRY_MS = 10n * 60n * 1000n;
/** crates/wonder-api/src/pairing_protocol.rs MAX_OPEN_CHALLENGES_PER_DEVICE */
export const MAX_OPEN_CHALLENGES_PER_DEVICE = 16;
/** crates/wonder-api/src/pairing_protocol.rs NEVER_EXPIRES_AT_MS: `i64::MAX as u64`. */
export const NEVER_EXPIRES_AT_MS = 0x7fff_ffff_ffff_ffffn;
const HUMAN_CODE_ATTEMPT_WINDOW_MS = 60n * 1000n;
const HUMAN_CODE_ATTEMPT_LIMIT = 20;
/** crates/wonder-api/src/pairing_protocol.rs HOST_PROOF_DOMAIN */
export const HOST_PROOF_DOMAIN = "wonder-host-proof-v1";
const HOST_PROOF_NONCE_MIN_LEN = 16;
const HOST_PROOF_NONCE_MAX_LEN = 128;
const HOST_PROOF_ORIGIN_MAX_LEN = 2048;
/** The session lifetime cap written inline in `verify_challenge` (`60 * 60 * 1000`). */
const SESSION_LIFETIME_CAP_MS = 60n * 60n * 1000n;
/**
 * crates/wonder-api/src/pairing_protocol.rs P256_SPKI_PREFIX: the DER header of a P-256
 * SubjectPublicKeyInfo; an uncompressed 65-byte point follows.
 */
const P256_SPKI_PREFIX = Uint8Array.of(
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
  0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
);

/** crates/wonder-api/src/pairing_protocol.rs DevicePublicKeyJwk */
export interface DevicePublicKeyJwk {
  readonly kty: string;
  readonly crv: string;
  readonly x: string;
  readonly y: string;
}

/** crates/wonder-api/src/pairing_protocol.rs PairingOffer */
export interface PairingOffer {
  readonly offerId: string;
  readonly url: string;
  readonly expiresAtMs: bigint;
  readonly humanCode: string;
  /** The link's `hostKey=`, also given here so callers need not parse it. */
  readonly hostKeyPin: Option.Option<string>;
}

/** crates/wonder-api/src/pairing_protocol.rs Challenge */
export interface Challenge {
  readonly challengeId: string;
  readonly deviceId: string;
  readonly nonce: string;
  readonly origin: string;
  readonly hostInstallationId: string;
  readonly offerId: string;
  readonly issuedAtMs: bigint;
  readonly expiresAtMs: bigint;
}

/** crates/wonder-api/src/pairing_protocol.rs ClaimedDevice */
export interface ClaimedDevice {
  readonly deviceId: string;
  readonly challenge: Challenge;
}

/** crates/wonder-api/src/pairing_protocol.rs VerifiedSession */
export interface VerifiedSession {
  readonly deviceId: string;
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly hostInstallationId: string;
  readonly expiresAtMs: bigint;
}

/** crates/wonder-api/src/pairing_protocol.rs PairingError: `reason` is the Rust variant's name. */
export const PairingErrorReason = Schema.Literals([
  "NotFound",
  "Expired",
  "AlreadyConsumed",
  "InvalidSecret",
  "InvalidPublicKey",
  "InvalidSignature",
  "InvalidSessionExpiration",
  "ChallengeNotFound",
  "ChallengeExpired",
  "ChallengeReplayed",
  "BindingMismatch",
  "ConfirmationRequired",
  "SessionNotFound",
  "SessionExpired",
  "CsrfMismatch",
]);
export type PairingErrorReason = typeof PairingErrorReason.Type;

export class PairingError extends Schema.TaggedError<PairingError>()("PairingError", {
  reason: PairingErrorReason,
}) {
  override get message(): string {
    return this.reason;
  }
}

const refuse = <A = never>(reason: PairingErrorReason): Result.Result<A, PairingError> =>
  Result.fail(new PairingError({ reason }));

/** crates/wonder-api/src/pairing_protocol.rs OfferRecord */
interface OfferRecord {
  readonly secretHash: Uint8Array;
  readonly humanCode: string;
  readonly origin: string;
  readonly hostInstallationId: string;
  readonly expiresAtMs: bigint;
  consumed: boolean;
}

/** crates/wonder-api/src/pairing_protocol.rs ChallengeRecord */
interface ChallengeRecord {
  readonly challenge: Challenge;
  consumed: boolean;
}

/** crates/wonder-api/src/pairing_protocol.rs PendingEnrollment */
export interface PendingEnrollment {
  readonly deviceId: string;
  readonly label: string;
  readonly publicKey: DevicePublicKeyJwk;
  readonly challenge: Challenge;
  readonly sessionExpiresAtMs: Option.Option<bigint>;
  /** The phone's hardware model ("iPhone17,2"), when it sends one. */
  readonly model: Option.Option<string>;
}

/** crates/wonder-api/src/pairing_protocol.rs DeviceRecord */
interface DeviceRecord {
  confirmed: boolean;
  readonly publicKey: DevicePublicKeyJwk;
  revoked: boolean;
  readonly sessionExpiresAtMs: Option.Option<bigint>;
}

/** crates/wonder-api/src/pairing_protocol.rs SessionRecord */
interface SessionRecord {
  readonly deviceId: string;
  readonly csrfHash: Uint8Array;
  readonly expiresAtMs: bigint;
}

/** `u64::saturating_add` */
const saturatingAdd = (left: bigint, right: bigint): bigint => {
  const sum = left + right;
  return sum > U64_MAX ? U64_MAX : sum;
};

/** `u64::saturating_sub` */
const saturatingSub = (left: bigint, right: bigint): bigint => (left > right ? left - right : 0n);

/** `HashMap::retain` */
const retain = <V>(map: Map<string, V>, keep: (key: string, value: V) => boolean): void => {
  for (const [key, value] of map) {
    if (!keep(key, value)) map.delete(key);
  }
};

const WHITE_SPACE = "\\t-\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const TRIM = new RegExp(`^[${WHITE_SPACE}]+|[${WHITE_SPACE}]+$`, "g");

/** `str::trim`: Unicode White_Space, which trims U+0085 and keeps U+FEFF, unlike `String.trim`. */
const trim = (text: string): string => text.replace(TRIM, "");

/** `str::to_ascii_uppercase`: only a-z change, unlike `String.toUpperCase`. */
const toAsciiUppercase = (text: string): string =>
  text.replace(/[a-z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) - 32));

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** `URL_SAFE_NO_PAD.encode` */
const encodeBase64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/**
 * `URL_SAFE_NO_PAD.decode`: the URL-safe alphabet only, no padding, no impossible length and no
 * stray trailing bits. Buffer's decoder is lenient, so the text must re-encode to itself.
 */
const decodeBase64Url = (text: string): Option.Option<Uint8Array> => {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return Option.none();
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) return Option.none();
  return Option.some(Uint8Array.from(bytes));
};

/** `subtle::ConstantTimeEq::ct_eq` on slices: unequal lengths differ, equal lengths compare in constant time. */
const ctEq = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && NodeCrypto.timingSafeEqual(left, right);

/** Rust moves or clones what it stores and returns; here that is a frozen copy no caller can change. */
const ownedPublicKey = (publicKey: DevicePublicKeyJwk): DevicePublicKeyJwk =>
  Object.freeze({
    kty: publicKey.kty,
    crv: publicKey.crv,
    x: publicKey.x,
    y: publicKey.y,
  });

/**
 * `p256::ecdsa::VerifyingKey::from_sec1_bytes` for the 65-byte inputs this module gives it: the
 * uncompressed tag, canonical coordinates, a point on the curve. Returns the validated point bytes.
 */
const verifyingKeyFromSec1Bytes = (bytes: Uint8Array): Option.Option<Uint8Array> => {
  if (bytes.length !== 65 || bytes[0] !== 4) return Option.none();
  try {
    const point = p256.ProjectivePoint.fromHex(bytes);
    point.assertValidity();
    const canonical = point.toRawBytes(false);
    return ctEq(canonical, bytes) ? Option.some(canonical) : Option.none();
  } catch {
    return Option.none();
  }
};

interface EcdsaSignature {
  readonly r: bigint;
  readonly s: bigint;
}

/** `p256::ecdsa::Signature::from_slice`: 64 bytes `r || s`, both in 1..n. A high `s` is accepted. */
const signatureFromSlice = (bytes: Uint8Array): Option.Option<EcdsaSignature> => {
  if (bytes.length !== 64) return Option.none();
  const r = BigInt(`0x${Buffer.from(bytes.subarray(0, 32)).toString("hex")}`);
  const s = BigInt(`0x${Buffer.from(bytes.subarray(32, 64)).toString("hex")}`);
  const n = p256.CURVE.n;
  if (r < 1n || r >= n || s < 1n || s >= n) return Option.none();
  return Option.some({ r, s });
};

/** `Verifier::verify`: ECDSA P-256 over SHA-256 of `message`, without a low-S rule. */
const verifyEcdsa = (point: Uint8Array, message: Uint8Array, signature: EcdsaSignature): boolean => {
  try {
    return p256.verify(signature, digest(message), point, { lowS: false, prehash: false });
  } catch {
    return false;
  }
};

/** `Signer::sign`: RFC 6979 deterministic ECDSA P-256 over SHA-256, raw `r || s`, `s` not normalized. */
const signEcdsa = (scalar: Uint8Array, message: Uint8Array): Uint8Array =>
  p256.sign(digest(message), scalar, { lowS: false, prehash: false }).toCompactRawBytes();

/** crates/wonder-api/src/pairing_protocol.rs PairingState */
export class PairingState {
  readonly #offers = new Map<string, OfferRecord>();
  readonly #challenges = new Map<string, ChallengeRecord>();
  readonly #devices = new Map<string, DeviceRecord>();
  readonly #sessions = new Map<string, SessionRecord>();
  #humanCodeAttempts: Array<bigint> = [];
  readonly #pending = new Map<string, PendingEnrollment>();

  /**
   * crates/wonder-api/src/pairing_protocol.rs PairingState::prune. Drops offers, challenges,
   * unconfirmed enrollments and sessions that expired more than `PRUNE_AFTER_EXPIRY_MS` ago.
   */
  #prune(nowMs: bigint): void {
    const live = (expiresAtMs: bigint): boolean =>
      nowMs < saturatingAdd(expiresAtMs, PRUNE_AFTER_EXPIRY_MS);
    retain(this.#offers, (_, offer) => live(offer.expiresAtMs));
    retain(this.#challenges, (_, record) => live(record.challenge.expiresAtMs));
    retain(this.#pending, (_, pending) => live(pending.challenge.expiresAtMs));
    // An unconfirmed device without a pending enrollment was rejected,
    // cancelled or expired and can never be confirmed.
    const pending = this.#pending;
    retain(this.#devices, (deviceId, device) => device.confirmed || pending.has(deviceId));
    retain(this.#sessions, (_, session) => live(session.expiresAtMs));
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::restore_device
  restoreDevice(
    deviceId: string,
    publicKey: DevicePublicKeyJwk,
    revoked: boolean,
    sessionExpiresAtMs: Option.Option<bigint>,
  ): void {
    this.#devices.set(deviceId, {
      confirmed: true,
      publicKey: ownedPublicKey(publicKey),
      revoked,
      sessionExpiresAtMs,
    });
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::restore_session
  restoreSession(
    tokenHash: string,
    deviceId: string,
    csrfHash: Uint8Array,
    expiresAtMs: bigint,
  ): void {
    this.#sessions.set(tokenHash, {
      deviceId,
      csrfHash: Uint8Array.from(csrfHash),
      expiresAtMs,
    });
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::create_offer
  createOffer(origin: string, hostInstallationId: string, nowMs: bigint): PairingOffer {
    return this.createOfferWithHostKey(origin, hostInstallationId, Option.none(), nowMs);
  }

  /**
   * crates/wonder-api/src/pairing_protocol.rs PairingState::create_offer_with_host_key. Creates an
   * offer whose link also carries the host key pin (`hostKey=`).
   */
  createOfferWithHostKey(
    origin: string,
    hostInstallationId: string,
    hostKeyPin: Option.Option<string>,
    nowMs: bigint,
  ): PairingOffer {
    const offerId = NodeCrypto.randomUUID();
    const secret = secretBytes();
    const secretEncoded = encodeBase64Url(secret);
    const expiresAtMs = saturatingAdd(nowMs, OFFER_LIFETIME_MS);
    this.#prune(nowMs);
    this.#offers.set(offerId, {
      secretHash: digest(secret),
      humanCode: toAsciiUppercase(secretEncoded.slice(0, 10)),
      origin,
      hostInstallationId,
      expiresAtMs,
      consumed: false,
    });
    const humanCode = secretEncoded.slice(0, 10);
    const hostKeyField = Option.match(hostKeyPin, {
      onNone: () => "",
      onSome: (pin) => `&hostKey=${pin}`,
    });
    return {
      url: `${origin}/pair#secret=${secretEncoded}&offerId=${offerId}&hostInstallationId=${hostInstallationId}${hostKeyField}`,
      offerId,
      expiresAtMs,
      humanCode,
      hostKeyPin,
    };
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::claim_offer_with_session_expiration
  claimOfferWithSessionExpiration(
    offerId: string,
    secretEncoded: string,
    publicKey: DevicePublicKeyJwk,
    label: string,
    sessionExpiresAtMs: Option.Option<bigint>,
    nowMs: bigint,
  ): Result.Result<ClaimedDevice, PairingError> {
    const secret = decodeBase64Url(secretEncoded);
    if (Option.isNone(secret)) return refuse("InvalidSecret");
    if (secret.value.length !== 32) return refuse("InvalidSecret");
    const offer = this.#offers.get(offerId);
    if (offer === undefined) return refuse("NotFound");
    if (!ctEq(digest(secret.value), offer.secretHash)) return refuse("InvalidSecret");
    return this.#claimOfferRecord(offerId, publicKey, label, sessionExpiresAtMs, nowMs);
  }

  /**
   * crates/wonder-api/src/pairing_protocol.rs PairingState::claim_offer_by_human_code. Rust takes
   * the first match in `HashMap` order (arbitrary); this takes the oldest matching offer.
   */
  claimOfferByHumanCode(
    humanCode: string,
    publicKey: DevicePublicKeyJwk,
    label: string,
    sessionExpiresAtMs: Option.Option<bigint>,
    nowMs: bigint,
  ): Result.Result<ClaimedDevice, PairingError> {
    const normalized = toAsciiUppercase(trim(humanCode));
    let offerId: string | undefined;
    for (const [candidateId, offer] of this.#offers) {
      if (offer.humanCode === normalized) {
        offerId = candidateId;
        break;
      }
    }
    if (offerId === undefined) return refuse("NotFound");
    return this.#claimOfferRecord(offerId, publicKey, label, sessionExpiresAtMs, nowMs);
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::allow_human_code_attempt
  allowHumanCodeAttempt(nowMs: bigint): boolean {
    this.#humanCodeAttempts = this.#humanCodeAttempts.filter(
      (attempt) => saturatingSub(nowMs, attempt) < HUMAN_CODE_ATTEMPT_WINDOW_MS,
    );
    if (this.#humanCodeAttempts.length >= HUMAN_CODE_ATTEMPT_LIMIT) {
      return false;
    }
    this.#humanCodeAttempts.push(nowMs);
    return true;
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::claim_offer_record
  #claimOfferRecord(
    offerId: string,
    publicKey: DevicePublicKeyJwk,
    label: string,
    sessionExpiresAtMs: Option.Option<bigint>,
    nowMs: bigint,
  ): Result.Result<ClaimedDevice, PairingError> {
    this.#prune(nowMs);
    const offer = this.#offers.get(offerId);
    if (offer === undefined) return refuse("NotFound");
    if (offer.consumed) return refuse("AlreadyConsumed");
    if (nowMs >= offer.expiresAtMs) return refuse("Expired");
    const valid = validatePublicKey(publicKey);
    if (Result.isFailure(valid)) return Result.fail(valid.failure);
    if (trim(label).length === 0) return refuse("BindingMismatch");
    offer.consumed = true;
    const deviceId = NodeCrypto.randomUUID();
    const owned = ownedPublicKey(publicKey);
    const challenge: Challenge = Object.freeze({
      challengeId: NodeCrypto.randomUUID(),
      deviceId,
      nonce: encodeBase64Url(secretBytes()),
      origin: offer.origin,
      hostInstallationId: offer.hostInstallationId,
      offerId,
      issuedAtMs: nowMs,
      expiresAtMs: saturatingAdd(nowMs, OFFER_LIFETIME_MS),
    });
    this.#devices.set(deviceId, {
      confirmed: false,
      publicKey: owned,
      revoked: false,
      sessionExpiresAtMs,
    });
    this.#pending.set(
      deviceId,
      Object.freeze({
        deviceId,
        label: trim(label),
        publicKey: owned,
        challenge,
        sessionExpiresAtMs,
        model: Option.none(),
      }),
    );
    this.#challenges.set(challenge.challengeId, { challenge, consumed: false });
    return Result.succeed({ deviceId, challenge });
  }

  /**
   * crates/wonder-api/src/pairing_protocol.rs PairingState::set_pending_model. Records the hardware
   * model a claiming device reported; it is stored with the device once the owner confirms it.
   */
  setPendingModel(deviceId: string, model: string): void {
    const pending = this.#pending.get(deviceId);
    if (pending !== undefined) {
      this.#pending.set(deviceId, Object.freeze({ ...pending, model: Option.some(model) }));
    }
  }

  /**
   * crates/wonder-api/src/pairing_protocol.rs PairingState::pending_enrollments. Rust returns them
   * in `HashMap` order (arbitrary); this returns them oldest claim first.
   */
  pendingEnrollments(nowMs: bigint): Array<PendingEnrollment> {
    return Array.from(this.#pending.values()).filter(
      (pending) => nowMs < pending.challenge.expiresAtMs,
    );
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::pending_enrollment
  pendingEnrollment(deviceId: string, nowMs: bigint): Result.Result<PendingEnrollment, PairingError> {
    const pending = this.#pending.get(deviceId);
    if (pending === undefined) return refuse("NotFound");
    if (nowMs >= pending.challenge.expiresAtMs) return refuse("ChallengeExpired");
    return Result.succeed(pending);
  }

  /**
   * crates/wonder-api/src/pairing_protocol.rs PairingState::confirm_enrollment. Call only after the
   * local owner confirms and durable device storage succeeds.
   */
  confirmEnrollment(deviceId: string, nowMs: bigint): Result.Result<void, PairingError> {
    const pending = this.pendingEnrollment(deviceId, nowMs);
    if (Result.isFailure(pending)) return Result.fail(pending.failure);
    const device = this.#devices.get(deviceId);
    if (device === undefined) return refuse("NotFound");
    device.confirmed = true;
    this.#pending.delete(deviceId);
    return Result.succeed(undefined);
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::cancel_offer
  cancelOffer(offerId: string): boolean {
    const removed = this.#offers.delete(offerId);
    const pending = Array.from(this.#pending.values())
      .filter((p) => p.challenge.offerId === offerId)
      .map((p) => p.deviceId);
    for (const deviceId of pending) {
      this.revokeDevice(deviceId);
    }
    return removed;
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::verify_challenge
  verifyChallenge(
    challengeId: string,
    signatureEncoded: string,
    nowMs: bigint,
  ): Result.Result<VerifiedSession, PairingError> {
    this.#prune(nowMs);
    const challenge = this.#challenges.get(challengeId);
    if (challenge === undefined) return refuse("ChallengeNotFound");
    if (challenge.consumed) return refuse("ChallengeReplayed");
    if (nowMs >= challenge.challenge.expiresAtMs) return refuse("ChallengeExpired");
    const device = this.#devices.get(challenge.challenge.deviceId);
    if (device === undefined) return refuse("NotFound");
    if (!device.confirmed) return refuse("ConfirmationRequired");
    if (device.revoked) return refuse("BindingMismatch");
    if (
      Option.isSome(device.sessionExpiresAtMs) &&
      nowMs >= device.sessionExpiresAtMs.value
    ) {
      return refuse("SessionExpired");
    }
    const deviceDeadline = Option.getOrElse(device.sessionExpiresAtMs, () => NEVER_EXPIRES_AT_MS);
    const capped = saturatingAdd(nowMs, SESSION_LIFETIME_CAP_MS);
    const sessionExpiresAtMs = deviceDeadline < capped ? deviceDeadline : capped;
    const transcript: ChallengeTranscript = {
      deviceId: challenge.challenge.deviceId,
      challengeId: challenge.challenge.challengeId,
      nonce: challenge.challenge.nonce,
      origin: challenge.challenge.origin,
      hostInstallationId: challenge.challenge.hostInstallationId,
      issuedAtMs: challenge.challenge.issuedAtMs,
      expiresAtMs: challenge.challenge.expiresAtMs,
    };
    const verified = verifySignature(
      device.publicKey,
      canonicalChallengeTranscript(transcript),
      signatureEncoded,
    );
    if (Result.isFailure(verified)) return Result.fail(verified.failure);
    challenge.consumed = true;
    const token = encodeBase64Url(secretBytes());
    const csrfToken = encodeBase64Url(secretBytes());
    this.#sessions.set(tokenHash(token), {
      deviceId: challenge.challenge.deviceId,
      csrfHash: digest(utf8(csrfToken)),
      expiresAtMs: sessionExpiresAtMs,
    });
    return Result.succeed({
      deviceId: challenge.challenge.deviceId,
      sessionToken: token,
      csrfToken,
      hostInstallationId: challenge.challenge.hostInstallationId,
      expiresAtMs: sessionExpiresAtMs,
    });
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::issue_fresh_challenge
  issueFreshChallenge(
    deviceId: string,
    origin: string,
    hostInstallationId: string,
    nowMs: bigint,
  ): Result.Result<Challenge, PairingError> {
    const device = this.#devices.get(deviceId);
    if (device === undefined) return refuse("NotFound");
    if (!device.confirmed) return refuse("ConfirmationRequired");
    if (device.revoked) return refuse("BindingMismatch");
    if (
      Option.isSome(device.sessionExpiresAtMs) &&
      nowMs >= device.sessionExpiresAtMs.value
    ) {
      return refuse("SessionExpired");
    }
    // Anyone who knows a device id can ask for a challenge, so drop the
    // expired ones and keep only this device's newest open ones.
    retain(this.#challenges, (_, record) => nowMs < record.challenge.expiresAtMs);
    const open: Array<readonly [issuedAtMs: bigint, id: string]> = [];
    for (const [id, record] of this.#challenges) {
      if (!record.consumed && record.challenge.deviceId === deviceId) {
        open.push([record.challenge.issuedAtMs, id]);
      }
    }
    if (open.length >= MAX_OPEN_CHALLENGES_PER_DEVICE) {
      // `sort_unstable` on `(u64, String)`: by time, then by the id's bytes.
      open.sort(([leftAt, leftId], [rightAt, rightId]) =>
        leftAt !== rightAt ? (leftAt < rightAt ? -1 : 1) : Buffer.compare(utf8(leftId), utf8(rightId)),
      );
      for (const [, id] of open.slice(0, open.length - MAX_OPEN_CHALLENGES_PER_DEVICE + 1)) {
        this.#challenges.delete(id);
      }
    }
    const challenge: Challenge = Object.freeze({
      challengeId: NodeCrypto.randomUUID(),
      deviceId,
      nonce: encodeBase64Url(secretBytes()),
      origin,
      hostInstallationId,
      offerId: "authenticated-session",
      issuedAtMs: nowMs,
      expiresAtMs: saturatingAdd(nowMs, CHALLENGE_LIFETIME_MS),
    });
    this.#prune(nowMs);
    this.#challenges.set(challenge.challengeId, { challenge, consumed: false });
    return Result.succeed(challenge);
  }

  /**
   * crates/wonder-api/src/pairing_protocol.rs PairingState::rollback_session. Returns a newly
   * created session to its pre-verification state when the durable session insert fails.
   */
  rollbackSession(challengeId: string, session: VerifiedSession): void {
    this.#sessions.delete(tokenHash(session.sessionToken));
    const challenge = this.#challenges.get(challengeId);
    if (challenge !== undefined) {
      challenge.consumed = false;
    }
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::verify_fresh_challenge
  verifyFreshChallenge(
    challengeId: string,
    expectedDeviceId: string,
    signatureEncoded: string,
    nowMs: bigint,
  ): Result.Result<void, PairingError> {
    const challenge = this.#challenges.get(challengeId);
    if (challenge === undefined) return refuse("ChallengeNotFound");
    if (challenge.consumed) return refuse("ChallengeReplayed");
    if (nowMs >= challenge.challenge.expiresAtMs) return refuse("ChallengeExpired");
    if (challenge.challenge.deviceId !== expectedDeviceId) return refuse("BindingMismatch");
    const device = this.#devices.get(expectedDeviceId);
    if (device === undefined) return refuse("NotFound");
    if (!device.confirmed) return refuse("ConfirmationRequired");
    if (device.revoked) return refuse("BindingMismatch");
    const transcript: ChallengeTranscript = {
      deviceId: challenge.challenge.deviceId,
      challengeId: challenge.challenge.challengeId,
      nonce: challenge.challenge.nonce,
      origin: challenge.challenge.origin,
      hostInstallationId: challenge.challenge.hostInstallationId,
      issuedAtMs: challenge.challenge.issuedAtMs,
      expiresAtMs: challenge.challenge.expiresAtMs,
    };
    const verified = verifySignature(
      device.publicKey,
      canonicalChallengeTranscript(transcript),
      signatureEncoded,
    );
    if (Result.isFailure(verified)) return Result.fail(verified.failure);
    challenge.consumed = true;
    return Result.succeed(undefined);
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::verify_action_signature
  verifyActionSignature(
    deviceId: string,
    transcript: ActionTranscript,
    signatureEncoded: string,
  ): Result.Result<void, PairingError> {
    if (transcript.deviceId !== deviceId) return refuse("BindingMismatch");
    const device = this.#devices.get(deviceId);
    if (device === undefined) return refuse("NotFound");
    if (!device.confirmed) return refuse("ConfirmationRequired");
    if (device.revoked) return refuse("BindingMismatch");
    return verifySignature(
      device.publicKey,
      canonicalActionTranscript(transcript),
      signatureEncoded,
    );
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::verify_session
  verifySession(
    sessionToken: string,
    csrfToken: Option.Option<string>,
    nowMs: bigint,
  ): Result.Result<string, PairingError> {
    const session = this.#sessions.get(tokenHash(sessionToken));
    if (session === undefined) return refuse("SessionNotFound");
    const device = this.#devices.get(session.deviceId);
    if (device === undefined) return refuse("SessionNotFound");
    if (device.revoked || !device.confirmed) return refuse("SessionNotFound");
    if (nowMs >= session.expiresAtMs) return refuse("SessionExpired");
    if (Option.isSome(csrfToken)) {
      if (!ctEq(digest(utf8(csrfToken.value)), session.csrfHash)) {
        return refuse("CsrfMismatch");
      }
    }
    return Result.succeed(session.deviceId);
  }

  /**
   * crates/wonder-api/src/pairing_protocol.rs PairingState::session_expires_at_ms. When the session
   * for `sessionToken` stops being accepted, for streams that outlive their authenticating request.
   */
  sessionExpiresAtMs(sessionToken: string): Option.Option<bigint> {
    const session = this.#sessions.get(tokenHash(sessionToken));
    return session === undefined ? Option.none() : Option.some(session.expiresAtMs);
  }

  /**
   * crates/wonder-api/src/pairing_protocol.rs PairingState::forget_device. Drops a revoked device's
   * record once the owner forgets it; an unrevoked device is kept. Returns whether one was removed.
   */
  forgetDevice(deviceId: string): boolean {
    if (this.#devices.get(deviceId)?.revoked !== true) {
      return false;
    }
    this.#devices.delete(deviceId);
    return true;
  }

  // crates/wonder-api/src/pairing_protocol.rs PairingState::revoke_device
  revokeDevice(deviceId: string): void {
    this.#pending.delete(deviceId);
    const device = this.#devices.get(deviceId);
    if (device !== undefined) {
      device.revoked = true;
    }
    retain(this.#challenges, (_, challenge) => challenge.challenge.deviceId !== deviceId);
    retain(this.#sessions, (_, session) => session.deviceId !== deviceId);
  }

  /** The Rust tests read the private maps' `len()`; this is that view, counts only. */
  sizes(): {
    readonly offers: number;
    readonly challenges: number;
    readonly devices: number;
    readonly sessions: number;
    readonly pending: number;
  } {
    return {
      offers: this.#offers.size,
      challenges: this.#challenges.size,
      devices: this.#devices.size,
      sessions: this.#sessions.size,
      pending: this.#pending.size,
    };
  }

  /** The Rust test's `state.challenges.get_mut(id).unwrap().consumed = true`. Tests only. */
  markChallengeConsumedForTest(challengeId: string): boolean {
    const challenge = this.#challenges.get(challengeId);
    if (challenge === undefined) return false;
    challenge.consumed = true;
    return true;
  }

  /** The Rust test's `state.devices.contains_key(id)`. Tests only. */
  hasDeviceForTest(deviceId: string): boolean {
    return this.#devices.has(deviceId);
  }
}

// crates/wonder-api/src/pairing_protocol.rs session_expiration_deadline
export const sessionExpirationDeadline = (
  option: string,
  nowMs: bigint,
): Result.Result<Option.Option<bigint>, PairingError> => {
  let lifetimeMs: Option.Option<bigint>;
  switch (option) {
    case "1h":
      lifetimeMs = Option.some(60n * 60n * 1000n);
      break;
    case "1d":
      lifetimeMs = Option.some(24n * 60n * 60n * 1000n);
      break;
    case "7d":
      lifetimeMs = Option.some(7n * 24n * 60n * 60n * 1000n);
      break;
    case "30d":
      lifetimeMs = Option.some(30n * 24n * 60n * 60n * 1000n);
      break;
    case "never":
      lifetimeMs = Option.none();
      break;
    default:
      return refuse("InvalidSessionExpiration");
  }
  return Result.succeed(Option.map(lifetimeMs, (lifetime) => saturatingAdd(nowMs, lifetime)));
};

/**
 * crates/wonder-api/src/pairing_protocol.rs HostProof: a host key signature over
 * `wonder-host-proof-v1\n<origin>\n<nonce>`, with the public key it was made with. Both fields are
 * base64url without padding: the key as SPKI DER, the signature as the 64-byte `r || s`.
 */
export interface HostProof {
  readonly hostKey: string;
  readonly signature: string;
}

/** crates/wonder-api/src/pairing_protocol.rs HostProofError: `reason` is the Rust variant's name. */
export const HostProofErrorReason = Schema.Literals([
  "InvalidHostKey",
  "InvalidOrigin",
  "InvalidNonce",
  "PinMismatch",
  "InvalidSignature",
]);
export type HostProofErrorReason = typeof HostProofErrorReason.Type;

export class HostProofError extends Schema.TaggedError<HostProofError>()("HostProofError", {
  reason: HostProofErrorReason,
}) {
  override get message(): string {
    return this.reason;
  }
}

const refuseProof = <A = never>(reason: HostProofErrorReason): Result.Result<A, HostProofError> =>
  Result.fail(new HostProofError({ reason }));

const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

/**
 * crates/wonder-api/src/pairing_protocol.rs HostKey: the host's long-lived P-256 identity. A phone
 * pins the SHA-256 of its SubjectPublicKeyInfo when it pairs and checks a `HostProof` on every route.
 */
export class HostKey {
  readonly #signingKey: Uint8Array;

  private constructor(signingKey: Uint8Array) {
    this.#signingKey = Uint8Array.from(signingKey);
  }

  // crates/wonder-api/src/pairing_protocol.rs HostKey::generate
  static generate(): HostKey {
    for (;;) {
      // A random 32-byte string is a valid scalar except with negligible probability.
      const key = HostKey.fromSecretBytes(secretBytes());
      if (Result.isSuccess(key)) return key.success;
    }
  }

  // crates/wonder-api/src/pairing_protocol.rs HostKey::from_secret_bytes
  static fromSecretBytes(bytes: Uint8Array): Result.Result<HostKey, HostProofError> {
    if (bytes.length !== 32) return refuseProof("InvalidHostKey");
    // `SigningKey::from_slice`: a scalar in 1..n.
    if (!p256.utils.isValidPrivateKey(bytes)) return refuseProof("InvalidHostKey");
    return Result.succeed(new HostKey(bytes));
  }

  /** crates/wonder-api/src/pairing_protocol.rs HostKey::to_secret_bytes: for the 0600 key file. */
  toSecretBytes(): Uint8Array {
    return Uint8Array.from(this.#signingKey);
  }

  // crates/wonder-api/src/pairing_protocol.rs HostKey::public_key_spki
  publicKeySpki(): Uint8Array {
    const point = p256.getPublicKey(this.#signingKey, false);
    const spki = new Uint8Array(P256_SPKI_PREFIX.length + point.length);
    spki.set(P256_SPKI_PREFIX, 0);
    spki.set(point, P256_SPKI_PREFIX.length);
    return spki;
  }

  /** crates/wonder-api/src/pairing_protocol.rs HostKey::pin: base64url SHA-256 of the SPKI DER. */
  pin(): string {
    return hostKeyPin(this.publicKeySpki());
  }

  // crates/wonder-api/src/pairing_protocol.rs HostKey::prove
  prove(origin: string, nonce: string): Result.Result<HostProof, HostProofError> {
    const transcript = hostProofTranscript(origin, nonce);
    if (Result.isFailure(transcript)) return Result.fail(transcript.failure);
    const signature = signEcdsa(this.#signingKey, utf8(transcript.success));
    return Result.succeed({
      hostKey: encodeBase64Url(this.publicKeySpki()),
      signature: encodeBase64Url(signature),
    });
  }

  /** crates/wonder-api/src/pairing_protocol.rs `impl Debug for HostKey`: the pin, never the secret. */
  toString(): string {
    return `HostKey { pin: ${JSON.stringify(this.pin())}, .. }`;
  }

  toJSON(): { readonly pin: string } {
    return { pin: this.pin() };
  }

  [inspectCustom](): string {
    return this.toString();
  }
}

// crates/wonder-api/src/pairing_protocol.rs host_key_pin
export const hostKeyPin = (spki: Uint8Array): string => encodeBase64Url(digest(spki));

/**
 * crates/wonder-api/src/pairing_protocol.rs host_proof_transcript: the signed text. The nonce is
 * base64url and the origin has no control characters, so neither can forge a line of the transcript.
 */
export const hostProofTranscript = (
  origin: string,
  nonce: string,
): Result.Result<string, HostProofError> => {
  // `char::is_control` is the Cc category: U+0000..=U+001F and U+007F..=U+009F.
  if (
    origin.length === 0 ||
    Buffer.byteLength(origin, "utf8") > HOST_PROOF_ORIGIN_MAX_LEN ||
    /[\u0000-\u001f\u007f-\u009f]/.test(origin)
  ) {
    return refuseProof("InvalidOrigin");
  }
  const nonceBytes = Buffer.byteLength(nonce, "utf8");
  if (
    nonceBytes < HOST_PROOF_NONCE_MIN_LEN ||
    nonceBytes > HOST_PROOF_NONCE_MAX_LEN ||
    !/^[A-Za-z0-9_-]*$/.test(nonce)
  ) {
    return refuseProof("InvalidNonce");
  }
  return Result.succeed(`${HOST_PROOF_DOMAIN}\n${origin}\n${nonce}`);
};

/**
 * crates/wonder-api/src/pairing_protocol.rs verify_host_proof: checks that `proof` was made by the
 * key the phone pinned at pairing, for this origin and nonce.
 */
export const verifyHostProof = (
  pin: string,
  origin: string,
  nonce: string,
  proof: HostProof,
): Result.Result<void, HostProofError> => {
  const transcript = hostProofTranscript(origin, nonce);
  if (Result.isFailure(transcript)) return Result.fail(transcript.failure);
  const spki = decodeBase64Url(proof.hostKey);
  if (Option.isNone(spki)) return refuseProof("InvalidHostKey");
  if (
    spki.value.length !== P256_SPKI_PREFIX.length + 65 ||
    Buffer.compare(spki.value.subarray(0, P256_SPKI_PREFIX.length), P256_SPKI_PREFIX) !== 0
  ) {
    return refuseProof("InvalidHostKey");
  }
  if (!ctEq(utf8(hostKeyPin(spki.value)), utf8(pin))) return refuseProof("PinMismatch");
  const verifyingKey = verifyingKeyFromSec1Bytes(spki.value.subarray(P256_SPKI_PREFIX.length));
  if (Option.isNone(verifyingKey)) return refuseProof("InvalidHostKey");
  const signatureBytes = decodeBase64Url(proof.signature);
  if (Option.isNone(signatureBytes)) return refuseProof("InvalidSignature");
  const signature = signatureFromSlice(signatureBytes.value);
  if (Option.isNone(signature)) return refuseProof("InvalidSignature");
  if (!verifyEcdsa(verifyingKey.value, utf8(transcript.success), signature.value)) {
    return refuseProof("InvalidSignature");
  }
  return Result.succeed(undefined);
};

// crates/wonder-api/src/pairing_protocol.rs validate_public_key
const validatePublicKey = (publicKey: DevicePublicKeyJwk): Result.Result<void, PairingError> => {
  if (publicKey.kty !== "EC" || publicKey.crv !== "P-256") return refuse("InvalidPublicKey");
  const key = verifyingKey(publicKey);
  if (Result.isFailure(key)) return Result.fail(key.failure);
  return Result.succeed(undefined);
};

/**
 * crates/wonder-api/src/pairing_protocol.rs verify_signature. Private in Rust; exported so the
 * crypto vectors can check a device signature over given transcript bytes.
 */
export const verifySignature = (
  publicKey: DevicePublicKeyJwk,
  message: Uint8Array,
  signatureEncoded: string,
): Result.Result<void, PairingError> => {
  const signatureBytes = decodeBase64Url(signatureEncoded);
  if (Option.isNone(signatureBytes)) return refuse("InvalidSignature");
  const signature = signatureFromSlice(signatureBytes.value);
  if (Option.isNone(signature)) return refuse("InvalidSignature");
  const key = verifyingKey(publicKey);
  if (Result.isFailure(key)) return Result.fail(key.failure);
  if (!verifyEcdsa(key.success, message, signature.value)) return refuse("InvalidSignature");
  return Result.succeed(undefined);
};

/**
 * crates/wonder-api/src/pairing_protocol.rs verifying_key: the validated uncompressed point
 * (`04 || x || y`) of a JWK. Private in Rust; exported for the crypto vectors.
 */
export const verifyingKey = (
  publicKey: DevicePublicKeyJwk,
): Result.Result<Uint8Array, PairingError> => {
  const x = decodeBase64Url(publicKey.x);
  if (Option.isNone(x)) return refuse("InvalidPublicKey");
  const y = decodeBase64Url(publicKey.y);
  if (Option.isNone(y)) return refuse("InvalidPublicKey");
  if (x.value.length !== 32 || y.value.length !== 32) return refuse("InvalidPublicKey");
  const point = new Uint8Array(65);
  point[0] = 4;
  point.set(x.value, 1);
  point.set(y.value, 33);
  const key = verifyingKeyFromSec1Bytes(point);
  if (Option.isNone(key)) return refuse("InvalidPublicKey");
  return Result.succeed(key.value);
};

/** crates/wonder-api/src/pairing_protocol.rs secret_bytes: 32 bytes of operating system randomness. */
export const secretBytes = (): Uint8Array => Uint8Array.from(NodeCrypto.randomBytes(32));

// crates/wonder-api/src/pairing_protocol.rs digest
const digest = (bytes: Uint8Array): Uint8Array =>
  Uint8Array.from(NodeCrypto.createHash("sha256").update(bytes).digest());

// crates/wonder-api/src/pairing_protocol.rs token_hash
const tokenHash = (token: string): string => Buffer.from(digest(utf8(token))).toString("hex");

// crates/wonder-api/src/pairing_protocol.rs session_token_hash
export const sessionTokenHash = (token: string): string => tokenHash(token);

// crates/wonder-api/src/pairing_protocol.rs csrf_token_hash
export const csrfTokenHash = (token: string): string =>
  Buffer.from(digest(utf8(token))).toString("hex");

/** How many digits the verification code has: `10 ** VERIFICATION_DIGITS` codes. */
export const VERIFICATION_DIGITS = 6;

/**
 * The code the phone and the owner compare: six decimal digits from SHA-256 over the challenge's
 * session transcript, its first 4 bytes as a big-endian unsigned integer mod 1 000 000, zero-padded
 * (`"042917"`). People see it as `"042 917"` (`verificationCodeDisplay`). Every field of the transcript
 * is the host's (ids, a 32-byte random nonce, its clock), so a claimant cannot choose the code.
 */
export const verificationCode = (challenge: Challenge): string => {
  const transcript = canonicalChallengeTranscript({
    deviceId: challenge.deviceId,
    challengeId: challenge.challengeId,
    nonce: challenge.nonce,
    origin: challenge.origin,
    hostInstallationId: challenge.hostInstallationId,
    issuedAtMs: challenge.issuedAtMs,
    expiresAtMs: challenge.expiresAtMs,
  });
  const value = Buffer.from(digest(transcript)).readUInt32BE(0) % 10 ** VERIFICATION_DIGITS;
  return value.toString().padStart(VERIFICATION_DIGITS, "0");
};

/** The code as a person reads it: two groups of three, `"042 917"`. */
export const verificationCodeDisplay = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;

/**
 * What serde writes for the module's `Serialize` types: keys in Rust declaration order, renamed as
 * the struct's attributes say, `skip_serializing_if` keys left out, and every `u64` a `bigint`.
 */
export type WireValue =
  | string
  | bigint
  | boolean
  | null
  | ReadonlyArray<WireValue>
  | { readonly [key: string]: WireValue };

/** crates/wonder-api/src/pairing_protocol.rs DevicePublicKeyJwk (Serialize): `kty, crv, x, y`. */
export type DevicePublicKeyJwkWire = {
  readonly kty: string;
  readonly crv: string;
  readonly x: string;
  readonly y: string;
};

export const devicePublicKeyJwkWire = (publicKey: DevicePublicKeyJwk): DevicePublicKeyJwkWire => ({
  kty: publicKey.kty,
  crv: publicKey.crv,
  x: publicKey.x,
  y: publicKey.y,
});

/** crates/wonder-api/src/pairing_protocol.rs Challenge (Serialize, camelCase) */
export type ChallengeWire = {
  readonly challengeId: string;
  readonly deviceId: string;
  readonly nonce: string;
  readonly origin: string;
  readonly hostInstallationId: string;
  readonly offerId: string;
  readonly issuedAtMs: bigint;
  readonly expiresAtMs: bigint;
};

export const challengeWire = (challenge: Challenge): ChallengeWire => ({
  challengeId: challenge.challengeId,
  deviceId: challenge.deviceId,
  nonce: challenge.nonce,
  origin: challenge.origin,
  hostInstallationId: challenge.hostInstallationId,
  offerId: challenge.offerId,
  issuedAtMs: challenge.issuedAtMs,
  expiresAtMs: challenge.expiresAtMs,
});

/** crates/wonder-api/src/pairing_protocol.rs ClaimedDevice (Serialize, camelCase) */
export type ClaimedDeviceWire = {
  readonly deviceId: string;
  readonly challenge: ChallengeWire;
};

export const claimedDeviceWire = (claimed: ClaimedDevice): ClaimedDeviceWire => ({
  deviceId: claimed.deviceId,
  challenge: challengeWire(claimed.challenge),
});

/** crates/wonder-api/src/pairing_protocol.rs PairingOffer (Serialize, camelCase); no `hostKeyPin` key when `None`. */
export type PairingOfferWire =
  | {
      readonly offerId: string;
      readonly url: string;
      readonly expiresAtMs: bigint;
      readonly humanCode: string;
    }
  | {
      readonly offerId: string;
      readonly url: string;
      readonly expiresAtMs: bigint;
      readonly humanCode: string;
      readonly hostKeyPin: string;
    };

export const pairingOfferWire = (offer: PairingOffer): PairingOfferWire => {
  const base = {
    offerId: offer.offerId,
    url: offer.url,
    expiresAtMs: offer.expiresAtMs,
    humanCode: offer.humanCode,
  };
  return Option.isSome(offer.hostKeyPin) ? { ...base, hostKeyPin: offer.hostKeyPin.value } : base;
};

/** crates/wonder-api/src/pairing_protocol.rs HostProof (Serialize, camelCase) */
export type HostProofWire = {
  readonly hostKey: string;
  readonly signature: string;
};

export const hostProofWire = (proof: HostProof): HostProofWire => ({
  hostKey: proof.hostKey,
  signature: proof.signature,
});

/**
 * crates/wonder-api/src/pairing_protocol.rs PendingEnrollment (Serialize, camelCase):
 * `sessionExpiresAtMs` is `null` when `None`; `model` is left out when `None`.
 */
export type PendingEnrollmentWire = {
  readonly deviceId: string;
  readonly label: string;
  readonly publicKey: DevicePublicKeyJwkWire;
  readonly challenge: ChallengeWire;
  readonly sessionExpiresAtMs: bigint | null;
} & ({} | { readonly model: string });

export const pendingEnrollmentWire = (pending: PendingEnrollment): PendingEnrollmentWire => {
  const base = {
    deviceId: pending.deviceId,
    label: pending.label,
    publicKey: devicePublicKeyJwkWire(pending.publicKey),
    challenge: challengeWire(pending.challenge),
    sessionExpiresAtMs: Option.getOrNull(pending.sessionExpiresAtMs),
  };
  return Option.isSome(pending.model) ? { ...base, model: pending.model.value } : base;
};

/** crates/wonder-api/src/pairing_protocol.rs VerifiedSession (Serialize with no rename: snake_case). */
export type VerifiedSessionWire = {
  readonly device_id: string;
  readonly session_token: string;
  readonly csrf_token: string;
  readonly host_installation_id: string;
  readonly expires_at_ms: bigint;
};

export const verifiedSessionWire = (session: VerifiedSession): VerifiedSessionWire => ({
  device_id: session.deviceId,
  session_token: session.sessionToken,
  csrf_token: session.csrfToken,
  host_installation_id: session.hostInstallationId,
  expires_at_ms: session.expiresAtMs,
});

/**
 * `serde_json::to_string` of a wire value: compact, keys in the object's order, a `bigint` as a
 * bare integer (exact above 2^53), strings escaped as serde_json does.
 */
export const wireToJson = (value: WireValue): string => {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return value.toString(10);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.map(wireToJson).join(",")}]`;
  const fields = Object.entries(value as { readonly [key: string]: WireValue }).map(
    ([key, field]) => `${JSON.stringify(key)}:${wireToJson(field)}`,
  );
  return `{${fields.join(",")}}`;
};

export const challengeToJson = (challenge: Challenge): string =>
  wireToJson(challengeWire(challenge));
export const claimedDeviceToJson = (claimed: ClaimedDevice): string =>
  wireToJson(claimedDeviceWire(claimed));
export const pairingOfferToJson = (offer: PairingOffer): string =>
  wireToJson(pairingOfferWire(offer));
export const hostProofToJson = (proof: HostProof): string => wireToJson(hostProofWire(proof));
