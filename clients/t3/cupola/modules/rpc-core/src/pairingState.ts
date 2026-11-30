// @effect-diagnostics nodeBuiltinImport:off -- HMAC-SHA256 and a constant-time compare from Node's crypto.
/**
 * The host's pairing state: the protocol state (`@cupola/api/protocol`) with what only the host keeps, the
 * comparison MAC of each pending enrollment and the host-proof rate limit, behind the one lock the
 * Rust host holds it under (`AppState::pairing`, a `tokio::sync::Mutex<HostPairingState>`).
 *
 * Ported from crates/wonderd/src/lib.rs (HostPairingState, enrollment_code and its helpers) and
 * crates/wonderd/src/main.rs (the restore of devices and sessions at start).
 */
import * as NodeCrypto from "node:crypto";

import { Devices } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  type DevicePublicKeyJwk,
  PairingState,
  type PendingEnrollment,
  verificationCode,
} from "@cupola/api/protocol";

/** crates/wonderd/src/lib.rs HOST_PROOF_WINDOW_MS */
export const HOST_PROOF_WINDOW_MS = 60n * 1000n;
/** crates/wonderd/src/lib.rs HOST_PROOF_LIMIT */
export const HOST_PROOF_LIMIT = 60;
/** crates/wonderd/src/lib.rs PAIRING_CODE_MISMATCH */
export const PAIRING_CODE_MISMATCH = "verification_mismatch";
/** The wrong code that used up the last attempt: the phone's request (its offer) was withdrawn. */
export const PAIRING_CODE_WITHDRAWN = "verification_withdrawn";
/**
 * Wrong codes a pending enrollment survives: the third withdraws its offer. With six digits a
 * claimant that cannot choose its code wins with at most 3 in 10^6 per claim, and an offer takes one.
 */
export const MAX_VERIFICATION_ATTEMPTS = 3;

/** crates/wonderd/src/lib.rs enrollment_mac_key */
const ENROLLMENT_MAC_KEY = "Cupola pairing verification";

const enrollmentMac = (code: string): Buffer =>
  NodeCrypto.createHmac("sha256", ENROLLMENT_MAC_KEY).update(code, "utf8").digest();

/** crates/wonderd/src/lib.rs EnrollmentVerification */
export interface EnrollmentVerification {
  readonly expected: Buffer;
  attempts: number;
}

/**
 * The typed verification code in its canonical form, six ASCII digits, or undefined when it cannot
 * be one. The phone shows `123 456`; people type it with or without the space (or a hyphen).
 */
export function normalizedEnrollmentCode(typed: string): string | undefined {
  const code = typed.replace(/[ -]/g, "");
  return /^[0-9]{6}$/.test(code) ? code : undefined;
}

/** crates/wonderd/src/lib.rs HostPairingState */
export class HostPairingState {
  readonly verifications = new Map<string, EnrollmentVerification>();
  /** Recent host proofs per route origin. */
  readonly hostProofs = new Map<string, Array<bigint>>();

  readonly protocol: PairingState;

  constructor(protocol: PairingState = new PairingState()) {
    this.protocol = protocol;
  }

  /**
   * crates/wonderd/src/lib.rs HostPairingState::allow_host_proof. Bounds unauthenticated host
   * proofs, counted per route origin so a flood on one network cannot stop phones on another.
   */
  allowHostProof(origin: string, nowMs: bigint): boolean {
    for (const [known, proofs] of this.hostProofs) {
      const kept = proofs.filter((at) => (nowMs > at ? nowMs - at : 0n) < HOST_PROOF_WINDOW_MS);
      if (kept.length === 0) this.hostProofs.delete(known);
      else this.hostProofs.set(known, kept);
    }
    const proofs = this.hostProofs.get(origin) ?? [];
    this.hostProofs.set(origin, proofs);
    if (proofs.length >= HOST_PROOF_LIMIT) return false;
    proofs.push(nowMs);
    return true;
  }

  /** crates/wonderd/src/lib.rs HostPairingState::verification */
  verification(pending: PendingEnrollment): EnrollmentVerification {
    const known = this.verifications.get(pending.deviceId);
    if (known !== undefined) return known;
    const made: EnrollmentVerification = {
      expected: enrollmentMac(verificationCode(pending.challenge)),
      attempts: 0,
    };
    this.verifications.set(pending.deviceId, made);
    return made;
  }

  /** `ring::hmac::verify` of the typed code against the pending enrollment's MAC, in constant time. */
  codeMatches(verification: EnrollmentVerification, typed: string): boolean {
    const code = normalizedEnrollmentCode(typed);
    if (code === undefined) return false;
    return NodeCrypto.timingSafeEqual(enrollmentMac(code), verification.expected);
  }

  /** crates/wonderd/src/lib.rs HostPairingState::prune_verifications */
  pruneVerifications(nowMs: bigint): void {
    const pending = new Set(this.protocol.pendingEnrollments(nowMs).map((entry) => entry.deviceId));
    for (const deviceId of this.verifications.keys()) {
      if (!pending.has(deviceId)) this.verifications.delete(deviceId);
    }
  }
}

export class Pairing extends Context.Service<
  Pairing,
  {
    /** `state.pairing.lock().await` held across `body`, store calls included. */
    readonly withLock: <A, E, R>(
      body: (state: HostPairingState) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** The lock held for one synchronous step. */
    readonly use: <A>(body: (state: HostPairingState) => A) => Effect.Effect<A>;
  }
>()("@cupola/module-rpc-core/pairingState/Pairing") {}

/** `now_ms()` as the protocol takes it. */
export const nowMs: Effect.Effect<bigint> = Effect.map(Clock.currentTimeMillis, (ms) => BigInt(ms));

export const make = (state: HostPairingState): Effect.Effect<Pairing["Service"]> =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const withLock: Pairing["Service"]["withLock"] = (body) =>
      Semaphore.withPermit(lock)(Effect.suspend(() => body(state)));
    const use: Pairing["Service"]["use"] = (body) => withLock((held) => Effect.sync(() => body(held)));
    return Pairing.of({ withLock, use });
  });

/** An empty state: nothing paired. */
export const layerEmpty = Layer.effect(Pairing, make(new HostPairingState()));

/** A stored device key that is not a JWK: the Rust host refuses to start on one, and so does this. */
export class StoredDeviceKeyError extends Schema.TaggedError<StoredDeviceKeyError>()("StoredDeviceKeyError", {
  deviceId: Schema.String,
}) {
  override get message(): string {
    return `The stored key of device ${this.deviceId} is not a P-256 JWK`;
  }
}

const StoredJwk = Schema.fromJsonString(
  Schema.Struct({ kty: Schema.String, crv: Schema.String, x: Schema.String, y: Schema.String }),
);
const decodeStoredJwk = Schema.decodeUnknownEffect(StoredJwk);

/** `serde_json::from_str::<DevicePublicKeyJwk>`: the four fields as strings; anything else is ignored. */
const storedJwk = (deviceId: string, text: string): Effect.Effect<DevicePublicKeyJwk, StoredDeviceKeyError> =>
  decodeStoredJwk(text).pipe(
    Effect.map(({ kty, crv, x, y }) => ({ kty, crv, x, y })),
    Effect.mapError(() => new StoredDeviceKeyError({ deviceId })),
  );

/**
 * crates/wonderd/src/main.rs: every stored device and active session is restored before the host
 * serves anything, so a phone paired before a restart is still paired after it.
 */
export const restore = Effect.fn("Pairing.restore")(function* (state: HostPairingState) {
  const store = yield* Devices.DeviceStore;
  for (const device of yield* store.listOwnerDevices) {
    const publicKey = yield* storedJwk(device.id, device.publicKeyJwk);
    state.protocol.restoreDevice(
      device.id,
      publicKey,
      Option.isSome(device.revokedAt),
      Option.map(device.sessionExpiresAtMs, (ms) => BigInt(ms)),
    );
  }
  const now = yield* Clock.currentTimeMillis;
  for (const session of yield* store.listActiveSessions(now)) {
    const csrfHash = Buffer.from(session.csrfHash, "hex");
    if (csrfHash.length !== 32 || csrfHash.toString("hex") !== session.csrfHash.toLowerCase()) {
      return yield* Effect.die(new Error("stored CSRF hash is not 32 bytes of hexadecimal"));
    }
    state.protocol.restoreSession(
      session.tokenHash,
      session.deviceId,
      new Uint8Array(csrfHash),
      BigInt(session.expiresAtMs),
    );
  }
  return state;
});

/** The state restored from the store, as the host starts with. */
export const layer = Layer.effect(
  Pairing,
  restore(new HostPairingState()).pipe(Effect.orDie, Effect.flatMap(make)),
);
