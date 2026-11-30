// @effect-diagnostics nodeBuiltinImport:off -- util.inspect, the closest thing to Rust's `{:?}`.
/**
 * crates/wonder-api/src/pairing_protocol.rs `mod tests` (27 tests). Each test carries its Rust name.
 */
import * as NodeUtil from "node:util";

import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import {
  CHALLENGE_LIFETIME_MS,
  type Challenge,
  type ClaimedDevice,
  csrfTokenHash,
  type DevicePublicKeyJwk,
  HostKey,
  type HostProof,
  hostKeyPin,
  hostProofTranscript,
  MAX_OPEN_CHALLENGES_PER_DEVICE,
  OFFER_LIFETIME_MS,
  PairingState,
  PRUNE_AFTER_EXPIRY_MS,
  secretBytes,
  sessionExpirationDeadline,
  sessionTokenHash,
  verifyHostProof,
} from "../src/protocol.ts";
import { type ActionTranscript, actionTranscriptToBytes } from "../src/transcript.ts";
import {
  base64Url,
  expectErr,
  expectOk,
  filled,
  hex,
  sign,
  signChallenge,
  type SigningKey,
  signingFixture,
  unhex,
} from "./helpers.ts";

const ORIGIN = "https://wonder.example.ts.net";
const none = Option.none();

// crates/wonder-api/src/pairing_protocol.rs tests::public_key_fixture
const publicKeyFixture = (): DevicePublicKeyJwk => ({
  kty: "EC",
  crv: "P-256",
  x: base64Url(unhex("6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296")),
  y: base64Url(unhex("4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5")),
});

/** `offer.url.split("secret=").nth(1).and_then(|value| value.split('&').next())` */
const secretInFragment = (url: string): string => {
  const secret = url.split("secret=")[1]?.split("&")[0];
  if (secret === undefined) return assert.fail("secret in fragment");
  return secret;
};

// crates/wonder-api/src/pairing_protocol.rs tests::fragment_field
const fragmentField = (url: string, name: string): string | undefined => {
  const at = url.indexOf("#");
  if (at < 0) return undefined;
  for (const field of url.slice(at + 1).split("&")) {
    if (field.startsWith(`${name}=`)) return field.slice(name.length + 1);
  }
  return undefined;
};

// crates/wonder-api/src/pairing_protocol.rs tests::confirmed_device
const confirmedDevice = (
  state: PairingState,
  seed: number,
  sessionExpiresAtMs: Option.Option<bigint>,
): readonly [SigningKey, ClaimedDevice] => {
  const [signingKey, publicKey] = signingFixture(seed);
  const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
  const claimed = expectOk(
    state.claimOfferByHumanCode(offer.humanCode, publicKey, "Phone", sessionExpiresAtMs, 1_001n),
    "claim",
  );
  expectOk(state.confirmEnrollment(claimed.deviceId, 1_001n), "owner confirmation");
  return [signingKey, claimed];
};

// crates/wonder-api/src/pairing_protocol.rs tests::fresh_challenge
const freshChallenge = (state: PairingState, deviceId: string, nowMs: bigint): Challenge =>
  expectOk(state.issueFreshChallenge(deviceId, ORIGIN, "install-1", nowMs), "fresh challenge");

describe("pairing protocol (crates/wonder-api/src/pairing_protocol.rs)", () => {
  it("offer_is_fragment_only_and_single_use", () => {
    const state = new PairingState();
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    assert.isTrue(offer.url.includes("#secret="));
    assert.isFalse(offer.url.includes("?secret="));
    expectErr(
      state.claimOfferWithSessionExpiration(
        offer.offerId,
        "not-the-secret",
        publicKeyFixture(),
        "Chrome",
        none,
        1_001n,
      ),
      "InvalidSecret",
    );
    const secret = secretInFragment(offer.url);
    const claimed = expectOk(
      state.claimOfferWithSessionExpiration(
        offer.offerId,
        secret,
        publicKeyFixture(),
        "Chrome",
        none,
        1_001n,
      ),
      "valid offer claim",
    );
    assert.strictEqual(claimed.challenge.deviceId, claimed.deviceId);
    expectErr(
      state.claimOfferWithSessionExpiration(
        offer.offerId,
        secret,
        publicKeyFixture(),
        "Chrome",
        none,
        1_002n,
      ),
      "AlreadyConsumed",
    );
  });

  it("host_proof_verifies_against_the_pairing_link_pin", () => {
    const hostKey = expectOk(HostKey.fromSecretBytes(filled(7, 32)), "host fixture");
    const state = new PairingState();
    const offer = state.createOfferWithHostKey(
      ORIGIN,
      "install-1",
      Option.some(hostKey.pin()),
      1_000n,
    );
    const pin = fragmentField(offer.url, "hostKey");
    if (pin === undefined) return assert.fail("pin in fragment");
    const origin = "https://192.168.1.20:3778";
    const nonce = base64Url(filled(9, 32));
    const proved = expectOk(hostKey.prove(origin, nonce), "proof");
    // Rust checks the serde field names and a JSON round trip; the wire names are the type's own.
    const wire: unknown = JSON.parse(JSON.stringify(proved));
    assert.deepStrictEqual(Object.keys(wire as object), ["hostKey", "signature"]);
    const proof = wire as HostProof;
    assert.isTrue(Result.isSuccess(verifyHostProof(pin, origin, nonce, proof)));

    // A different host answering at the same address, with its own key or
    // presenting the pinned key it cannot sign for.
    const impostor = expectOk(HostKey.fromSecretBytes(filled(8, 32)), "impostor fixture");
    const swapped = expectOk(impostor.prove(origin, nonce), "impostor proof");
    expectErr(verifyHostProof(pin, origin, nonce, swapped), "PinMismatch");
    const borrowed: HostProof = { hostKey: proof.hostKey, signature: swapped.signature };
    expectErr(verifyHostProof(pin, origin, nonce, borrowed), "InvalidSignature");
    // A proof replayed for another route or another challenge.
    expectErr(verifyHostProof(pin, "https://relay.example", nonce, proof), "InvalidSignature");
    const otherNonce = base64Url(filled(8, 32));
    expectErr(verifyHostProof(pin, origin, otherNonce, proof), "InvalidSignature");
  });

  it("host_key_pin_matches_an_independent_spki_hash_and_refuses_invalid_secrets", () => {
    // Pin computed by OpenSSL 3.0.13 from the same private scalar.
    const hostKey = expectOk(HostKey.fromSecretBytes(filled(7, 32)), "valid scalar");
    assert.strictEqual(hostKey.pin(), "zpfsINQ2YaGbIVyy43ammNC0qiqltMeFTpFr0FCC_O4");
    expectErr(
      Result.map(HostKey.fromSecretBytes(filled(0, 32)), (key) => key.pin()),
      "InvalidHostKey",
    );
    expectErr(
      Result.map(HostKey.fromSecretBytes(filled(7, 31)), (key) => key.pin()),
      "InvalidHostKey",
    );
  });

  // Contract: independently generated credentials must not share a secret,
  // and persisting a generated host key must preserve its identity. Check
  // freshness first: a constant zero source otherwise stalls scalar retry.
  it("generated_host_keys_use_fresh_secrets_and_survive_storage", () => {
    assert.notStrictEqual(
      hex(secretBytes()),
      hex(secretBytes()),
      "fresh credentials need fresh secrets",
    );
    const generated = HostKey.generate();
    const restored = expectOk(HostKey.fromSecretBytes(generated.toSecretBytes()), "stored key");
    assert.strictEqual(restored.pin(), generated.pin());
  });

  // Contract: key diagnostics identify the public pin needed to investigate
  // a trust failure, while never exposing the stored signing secret.
  it("host_key_debug_identifies_the_pin_without_disclosing_the_secret", () => {
    const key = expectOk(HostKey.fromSecretBytes(filled(7, 32)), "host fixture");
    const secret = key.toSecretBytes();
    // Rust has one Debug format; JavaScript has several ways to print a value. None may disclose
    // the scalar in hex, base64 or as a byte list.
    const disclosures = [
      hex(secret),
      base64Url(secret),
      Buffer.from(secret).toString("base64"),
      "7, 7, 7",
      "7,7,7",
    ];
    const diagnostics = [
      NodeUtil.inspect(key),
      NodeUtil.inspect(key, { showHidden: true, depth: null }),
      NodeUtil.inspect({ nested: [key] }, { depth: null }),
      String(key),
      `${key}`,
      key.toString(),
      JSON.stringify(key) ?? "",
      JSON.stringify(Object.entries(key)),
    ];
    for (const diagnostic of diagnostics) {
      for (const disclosure of disclosures) {
        assert.isFalse(diagnostic.includes(disclosure), diagnostic);
      }
    }
    for (const diagnostic of [NodeUtil.inspect(key), String(key), JSON.stringify(key) ?? ""]) {
      assert.isTrue(diagnostic.includes(key.pin()), diagnostic);
    }
    // The Rust text itself: `debug_struct("HostKey").field("pin", ..).finish_non_exhaustive()`.
    assert.strictEqual(String(key), `HostKey { pin: "${key.pin()}", .. }`);
    assert.strictEqual(NodeUtil.inspect(key), `HostKey { pin: "${key.pin()}", .. }`);
  });

  // Contract: signed fields are bounded UTF-8 bytes, not characters. A
  // nonce accepts every base64url character but cannot inject another line.
  it("host_proof_transcript_enforces_origin_and_nonce_boundaries", () => {
    for (const origin of ["https://a.example", "a".repeat(2048), "é".repeat(1024)]) {
      for (const nonce of ["A".repeat(16), "A".repeat(128), "Az09_-".repeat(3)]) {
        assert.strictEqual(
          expectOk(hostProofTranscript(origin, nonce)),
          `wonder-host-proof-v1\n${origin}\n${nonce}`,
        );
      }
    }
    const nonce = "A".repeat(16);
    for (const origin of [
      "",
      "a".repeat(2049),
      `${"é".repeat(1024)}a`,
      "https://a.example\nhttps://b.example",
      "https://a.example\0",
    ]) {
      expectErr(hostProofTranscript(origin, nonce), "InvalidOrigin", JSON.stringify(origin));
    }
    for (const nonce of [
      "A".repeat(15),
      "A".repeat(129),
      "AAAAAAAAAAAAAAA!",
      "AAAAAAAAAAAAAAA\n",
      "AAAAAAAAAAAAAAAé",
    ]) {
      expectErr(hostProofTranscript("https://a.example", nonce), "InvalidNonce", nonce);
    }
  });

  // Contract: even an otherwise valid key/signature with a matching pin is
  // refused when its SPKI envelope is malformed or names another key type.
  it("host_proofs_refuse_malformed_public_key_envelopes", () => {
    const key = expectOk(HostKey.fromSecretBytes(filled(7, 32)), "host fixture");
    const origin = "https://a.example";
    const nonce = "A".repeat(16);
    const proof = expectOk(key.prove(origin, nonce), "valid proof");
    const spki = key.publicKeySpki();
    const wrongHeader = Uint8Array.from(spki);
    wrongHeader[0] = spki[0]! ^ 1;
    for (const malformed of [
      new Uint8Array(0),
      spki.slice(0, 25),
      spki.slice(0, 90),
      wrongHeader,
    ]) {
      const pin = hostKeyPin(malformed);
      const malformedProof: HostProof = { ...proof, hostKey: base64Url(malformed) };
      expectErr(verifyHostProof(pin, origin, nonce, malformedProof), "InvalidHostKey");
    }
  });

  it("offer_link_names_the_host_key_only_when_given", () => {
    // Current phones accept exactly three fragment fields.
    const state = new PairingState();
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    const at = offer.url.indexOf("#");
    assert.isTrue(at >= 0, "fragment");
    const fragment = offer.url.slice(at + 1);
    assert.strictEqual(fragment.split("&").length, 3);
    assert.strictEqual(fragmentField(offer.url, "hostKey"), undefined);
    // Rust's `host_key_pin: None`.
    assert.isTrue(Option.isNone(offer.hostKeyPin));
  });

  it("expired_offer_cannot_be_claimed", () => {
    const state = new PairingState();
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    const secret = secretInFragment(offer.url);
    expectErr(
      state.claimOfferWithSessionExpiration(
        offer.offerId,
        secret,
        publicKeyFixture(),
        "Chrome",
        none,
        offer.expiresAtMs,
      ),
      "Expired",
    );
  });

  it("offer_cannot_be_claimed_after_daemon_restart", () => {
    const stateBeforeRestart = new PairingState();
    const offer = stateBeforeRestart.createOffer(ORIGIN, "install-1", 1_000n);
    const secret = secretInFragment(offer.url);

    // Pairing offers are intentionally held in memory, so a fresh state
    // created during daemon startup must not accept an old offer.
    const stateAfterRestart = new PairingState();
    expectErr(
      stateAfterRestart.claimOfferWithSessionExpiration(
        offer.offerId,
        secret,
        publicKeyFixture(),
        "Chrome",
        none,
        1_001n,
      ),
      "NotFound",
    );
  });

  it("human_code_claim_is_case_insensitive_and_single_use", () => {
    const state = new PairingState();
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    const claimed = expectOk(
      state.claimOfferByHumanCode(
        offer.humanCode.replace(/[A-Z]/g, (letter) => letter.toLowerCase()),
        publicKeyFixture(),
        "Native iPhone",
        none,
        1_001n,
      ),
      "valid human code claim",
    );
    assert.strictEqual(claimed.challenge.offerId, offer.offerId);
    expectErr(
      state.claimOfferByHumanCode(
        offer.humanCode,
        publicKeyFixture(),
        "Native iPhone",
        none,
        1_002n,
      ),
      "AlreadyConsumed",
    );
  });

  it("signed_challenge_is_verified_and_session_replay_is_rejected", () => {
    const state = new PairingState();
    const [signingKey, publicKey] = signingFixture(1);
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    const secret = secretInFragment(offer.url);
    const claimed = expectOk(
      state.claimOfferWithSessionExpiration(
        offer.offerId,
        secret,
        publicKey,
        "Chrome",
        none,
        1_001n,
      ),
      "claim",
    );
    expectErr(
      state.verifyChallenge(claimed.challenge.challengeId, "invalid", 1_001n),
      "ConfirmationRequired",
    );
    expectErr(
      state.issueFreshChallenge(claimed.deviceId, ORIGIN, "install-1", 1_001n),
      "ConfirmationRequired",
    );
    expectOk(state.confirmEnrollment(claimed.deviceId, 1_001n), "owner confirmation");
    const signature = signChallenge(signingKey, claimed.challenge);
    expectErr(
      state.verifyChallenge(claimed.challenge.challengeId, "invalid", 1_002n),
      "InvalidSignature",
    );
    const session = expectOk(
      state.verifyChallenge(claimed.challenge.challengeId, signature, 1_002n),
      "session",
    );
    assert.strictEqual(
      expectOk(
        state.verifySession(session.sessionToken, Option.some(session.csrfToken), 1_003n),
      ),
      claimed.deviceId,
    );
    expectErr(
      state.verifyChallenge(claimed.challenge.challengeId, signature, 1_004n),
      "ChallengeReplayed",
    );
  });

  it("an_existing_device_can_establish_a_fresh_session", () => {
    const state = new PairingState();
    const [signingKey, publicKey] = signingFixture(2);
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    const secret = secretInFragment(offer.url);
    const claimed = expectOk(
      state.claimOfferWithSessionExpiration(
        offer.offerId,
        secret,
        publicKey,
        "Chrome",
        none,
        1_001n,
      ),
      "claim",
    );
    expectOk(state.confirmEnrollment(claimed.deviceId, 1_001n), "owner confirmation");
    const session = expectOk(
      state.verifyChallenge(
        claimed.challenge.challengeId,
        signChallenge(signingKey, claimed.challenge),
        1_002n,
      ),
      "initial session",
    );
    const renewedAt = session.expiresAtMs + 1n;
    expectErr(state.verifySession(session.sessionToken, none, renewedAt), "SessionExpired");
    const fresh = expectOk(
      state.issueFreshChallenge(claimed.deviceId, ORIGIN, "install-1", renewedAt),
      "fresh challenge",
    );
    const refreshed = expectOk(
      state.verifyChallenge(fresh.challengeId, signChallenge(signingKey, fresh), renewedAt + 1n),
      "refreshed session",
    );
    assert.notStrictEqual(session.sessionToken, refreshed.sessionToken);
    assert.strictEqual(refreshed.deviceId, claimed.deviceId);
    assert.strictEqual(
      expectOk(
        state.verifySession(
          refreshed.sessionToken,
          Option.some(refreshed.csrfToken),
          renewedAt + 2n,
        ),
      ),
      claimed.deviceId,
    );
    state.revokeDevice(claimed.deviceId);
    expectErr(
      state.verifySession(session.sessionToken, none, renewedAt + 3n),
      "SessionNotFound",
    );
    expectErr(
      state.verifySession(refreshed.sessionToken, none, renewedAt + 3n),
      "SessionNotFound",
    );
    expectErr(
      state.issueFreshChallenge(claimed.deviceId, ORIGIN, "install-1", renewedAt + 3n),
      "BindingMismatch",
    );
  });

  // `refresh-challenge` is unauthenticated (it takes only a device id), so
  // the challenges it leaves behind must not grow without bound: expired
  // ones go, and each device keeps only its newest open ones.
  it("unanswered_fresh_challenges_stay_bounded", () => {
    const state = new PairingState();
    const [signingKey, publicKey] = signingFixture(3);
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    const claimed = expectOk(
      state.claimOfferByHumanCode(offer.humanCode, publicKey, "Phone", none, 1_001n),
    );
    expectOk(state.confirmEnrollment(claimed.deviceId, 1_002n));
    const issue = (nowMs: bigint): Challenge =>
      expectOk(state.issueFreshChallenge(claimed.deviceId, ORIGIN, "install-1", nowMs));
    const first = issue(2_000n);
    for (let i = 0; i < 10_000; i += 1) {
      issue(2_000n);
    }
    assert.isTrue(
      state.sizes().challenges <= MAX_OPEN_CHALLENGES_PER_DEVICE + 1,
      `${state.sizes().challenges} challenges held`,
    );
    // The newest still verifies; the oldest was dropped.
    const newest = issue(2_001n);
    assert.isTrue(
      Result.isSuccess(
        state.verifyChallenge(newest.challengeId, signChallenge(signingKey, newest), 2_002n),
      ),
    );
    assert.isTrue(
      Result.isFailure(
        state.verifyChallenge(first.challengeId, signChallenge(signingKey, first), 2_002n),
      ),
    );
    // Once they expire, a later request clears them.
    issue(2_001n + CHALLENGE_LIFETIME_MS);
    assert.isTrue(state.sizes().challenges <= 2, `${state.sizes().challenges}`);
  });

  it("reconnects_and_pairing_churn_do_not_accumulate_pairing_state", () => {
    const state = new PairingState();
    state.restoreDevice("phone", publicKeyFixture(), false, none);
    let now = 1_000n;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      // An event-socket or RPC reconnect issues a fresh challenge each time.
      expectOk(state.issueFreshChallenge("phone", ORIGIN, "install-1", now), "fresh challenge");
      // Offers expire unclaimed, or are claimed and then rejected or
      // never confirmed.
      const offer = state.createOffer(ORIGIN, "install-1", now);
      if (attempt % 2 === 0) {
        const claimed = expectOk(
          state.claimOfferByHumanCode(offer.humanCode, publicKeyFixture(), "Phone", none, now),
          "claim",
        );
        if (attempt % 4 === 0) {
          state.revokeDevice(claimed.deviceId);
        }
      }
      state.restoreSession(`session-${now}`, "phone", filled(0, 32), now + 60n * 60n * 1000n);
      now += 30_000n;
    }
    // Only records created within their lifetime plus the grace remain.
    const createdWithin = (lifetimeMs: bigint): number =>
      Number((lifetimeMs + PRUNE_AFTER_EXPIRY_MS) / 30_000n + 1n);
    const offerWindow = createdWithin(OFFER_LIFETIME_MS);
    const sizes = state.sizes();
    assert.isTrue(sizes.challenges <= createdWithin(CHALLENGE_LIFETIME_MS) + offerWindow);
    assert.isTrue(sizes.offers <= offerWindow);
    assert.isTrue(sizes.pending <= offerWindow);
    assert.isTrue(sizes.devices <= offerWindow + 1);
    assert.isTrue(sizes.sessions <= createdWithin(60n * 60n * 1000n));

    // A just-used challenge still reports a replay rather than vanishing.
    const challenge = expectOk(
      state.issueFreshChallenge("phone", ORIGIN, "install-1", now),
      "fresh challenge",
    );
    assert.isTrue(state.markChallengeConsumedForTest(challenge.challengeId));
    expectErr(
      state.verifyFreshChallenge(challenge.challengeId, "phone", "sig", now + 1n),
      "ChallengeReplayed",
    );

    // Forgetting a revoked device drops its record; an active one stays.
    assert.isFalse(state.forgetDevice("phone"));
    state.revokeDevice("phone");
    assert.isTrue(state.forgetDevice("phone"));
    assert.isFalse(state.hasDeviceForTest("phone"));
  });

  it("rejected_expired_and_cancelled_enrollments_cannot_be_confirmed", () => {
    for (const mode of ["reject", "expire", "cancel"]) {
      const state = new PairingState();
      const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
      const claimed = expectOk(
        state.claimOfferByHumanCode(offer.humanCode, publicKeyFixture(), "Phone", none, 1_001n),
      );
      assert.strictEqual(state.pendingEnrollments(1_002n).length, 1);
      if (mode === "reject") {
        state.revokeDevice(claimed.deviceId);
      } else if (mode === "cancel") {
        assert.isTrue(state.cancelOffer(offer.offerId));
      }
      const now = mode === "expire" ? claimed.challenge.expiresAtMs : 1_003n;
      assert.isTrue(Result.isFailure(state.confirmEnrollment(claimed.deviceId, now)), mode);
      assert.strictEqual(state.pendingEnrollments(now).length, 0, mode);
      assert.isTrue(
        Result.isFailure(state.issueFreshChallenge(claimed.deviceId, ORIGIN, "install-1", now)),
        mode,
      );
    }
  });

  it("offers_and_challenges_last_their_documented_lifetimes", () => {
    const state = new PairingState();
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    assert.strictEqual(offer.expiresAtMs, 1_000n + 5n * 60n * 1000n);
    const [, publicKey] = signingFixture(3);
    const claimed = expectOk(
      state.claimOfferByHumanCode(
        offer.humanCode,
        publicKey,
        "Phone",
        none,
        offer.expiresAtMs - 1n,
      ),
      "an offer is claimable until its last millisecond",
    );
    expectOk(state.confirmEnrollment(claimed.deviceId, offer.expiresAtMs), "owner confirmation");
    const challenge = freshChallenge(state, claimed.deviceId, 10_000n);
    assert.strictEqual(challenge.expiresAtMs, 10_000n + 60n * 1000n);
  });

  it("human_code_attempt_window_is_one_minute_to_the_millisecond", () => {
    const state = new PairingState();
    for (let i = 0; i < 20; i += 1) {
      assert.isTrue(state.allowHumanCodeAttempt(1_000n));
    }
    assert.isFalse(state.allowHumanCodeAttempt(60_999n));
    assert.isTrue(state.allowHumanCodeAttempt(61_000n));
  });

  it("every_session_expiration_option_maps_to_its_lifetime", () => {
    const hour = 60n * 60n * 1000n;
    const cases: ReadonlyArray<readonly [string, Option.Option<bigint>]> = [
      ["1h", Option.some(hour)],
      ["1d", Option.some(24n * hour)],
      ["7d", Option.some(7n * 24n * hour)],
      ["30d", Option.some(30n * 24n * hour)],
      ["never", Option.none()],
    ];
    for (const [option, lifetime] of cases) {
      assert.deepStrictEqual(
        expectOk(sessionExpirationDeadline(option, 1_000n), option),
        Option.map(lifetime, (lifetime) => 1_000n + lifetime),
        option,
      );
    }
    expectErr(sessionExpirationDeadline("90d", 1_000n), "InvalidSessionExpiration");
  });

  it("claims_refuse_keys_that_are_not_p256_points", () => {
    const [, valid] = signingFixture(4);
    const short = base64Url(filled(7, 31));
    const keys: ReadonlyArray<DevicePublicKeyJwk> = [
      { ...valid, kty: "RSA" },
      { ...valid, crv: "P-384" },
      { ...valid, x: short },
      { ...valid, y: short },
      { ...valid, y: valid.x },
    ];
    for (const key of keys) {
      const state = new PairingState();
      const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
      expectErr(
        state.claimOfferByHumanCode(offer.humanCode, key, "Phone", none, 1_001n),
        "InvalidPublicKey",
        JSON.stringify(key),
      );
    }
  });

  it("a_wrong_secret_of_the_right_length_is_refused", () => {
    const state = new PairingState();
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    expectErr(
      state.claimOfferWithSessionExpiration(
        offer.offerId,
        base64Url(filled(0, 32)),
        publicKeyFixture(),
        "Chrome",
        none,
        1_001n,
      ),
      "InvalidSecret",
    );
  });

  it("a_device_session_expiry_ends_challenges_and_caps_sessions_at_an_hour", () => {
    const hour = 60n * 60n * 1000n;
    const state = new PairingState();
    const [neverKey, never] = confirmedDevice(state, 5, none);
    const session = expectOk(
      state.verifyChallenge(
        never.challenge.challengeId,
        signChallenge(neverKey, never.challenge),
        2_000n,
      ),
      "session",
    );
    assert.strictEqual(session.expiresAtMs, 2_000n + hour);
    assert.deepStrictEqual(
      state.sessionExpiresAtMs(session.sessionToken),
      Option.some(2_000n + hour),
    );
    assert.deepStrictEqual(state.sessionExpiresAtMs("unknown-token"), Option.none());
    expectErr(state.verifySession("unknown-token", none, 2_001n), "SessionNotFound");
    expectErr(
      state.verifySession(session.sessionToken, Option.some("wrong-csrf"), 2_001n),
      "CsrfMismatch",
    );

    const deadline = 10_000n;
    const [key, limited] = confirmedDevice(state, 6, Option.some(deadline));
    const fresh = freshChallenge(state, limited.deviceId, deadline - 1n);
    const limitedSession = expectOk(
      state.verifyChallenge(fresh.challengeId, signChallenge(key, fresh), deadline - 1n),
      "session before the device's deadline",
    );
    assert.strictEqual(limitedSession.expiresAtMs, deadline);
    expectErr(
      state.issueFreshChallenge(limited.deviceId, ORIGIN, "install-1", deadline),
      "SessionExpired",
    );
    expectErr(
      state.verifyChallenge(
        limited.challenge.challengeId,
        signChallenge(key, limited.challenge),
        deadline,
      ),
      "SessionExpired",
    );
  });

  it("a_rolled_back_session_is_refused_and_its_challenge_can_be_answered_again", () => {
    const state = new PairingState();
    const [key, claimed] = confirmedDevice(state, 7, none);
    const signature = signChallenge(key, claimed.challenge);
    const session = expectOk(
      state.verifyChallenge(claimed.challenge.challengeId, signature, 2_000n),
      "session",
    );
    state.rollbackSession(claimed.challenge.challengeId, session);
    expectErr(state.verifySession(session.sessionToken, none, 2_001n), "SessionNotFound");
    expectOk(
      state.verifyChallenge(claimed.challenge.challengeId, signature, 2_001n),
      "the challenge is unconsumed again",
    );
  });

  it("a_fresh_challenge_proves_its_own_device_once_before_it_expires", () => {
    const state = new PairingState();
    const [key, claimed] = confirmedDevice(state, 8, none);
    const [, other] = confirmedDevice(state, 9, none);
    const fresh = freshChallenge(state, claimed.deviceId, 2_000n);
    const signature = signChallenge(key, fresh);
    expectErr(
      state.verifyFreshChallenge("unknown", claimed.deviceId, signature, 2_001n),
      "ChallengeNotFound",
    );
    expectErr(
      state.verifyFreshChallenge(fresh.challengeId, other.deviceId, signature, 2_001n),
      "BindingMismatch",
    );
    expectErr(
      state.verifyFreshChallenge(fresh.challengeId, claimed.deviceId, signature, fresh.expiresAtMs),
      "ChallengeExpired",
    );
    expectErr(
      state.verifyFreshChallenge(fresh.challengeId, claimed.deviceId, "invalid", 2_001n),
      "InvalidSignature",
    );
    expectOk(state.verifyFreshChallenge(fresh.challengeId, claimed.deviceId, signature, 2_001n));
    expectErr(
      state.verifyFreshChallenge(fresh.challengeId, claimed.deviceId, signature, 2_002n),
      "ChallengeReplayed",
    );

    const second = new PairingState();
    const [unconfirmedKey, publicKey] = signingFixture(10);
    const offer = second.createOffer(ORIGIN, "install-1", 1_000n);
    const unconfirmed = expectOk(
      second.claimOfferByHumanCode(offer.humanCode, publicKey, "Phone", none, 1_001n),
      "claim",
    );
    expectErr(
      second.verifyFreshChallenge(
        unconfirmed.challenge.challengeId,
        unconfirmed.deviceId,
        signChallenge(unconfirmedKey, unconfirmed.challenge),
        1_002n,
      ),
      "ConfirmationRequired",
    );
  });

  it("action_signatures_bind_the_confirmed_unrevoked_signing_device", () => {
    const state = new PairingState();
    const [key, claimed] = confirmedDevice(state, 11, none);
    const [, other] = confirmedDevice(state, 12, none);
    const transcript: ActionTranscript = {
      action: "approval.resolve",
      target: "/api/v1/approvals/approval-1/resolve",
      bodySha256: "body-hash",
      actionNonce: "nonce-1",
      sessionBinding: "session-1",
      deviceId: claimed.deviceId,
      hostInstallationId: "install-1",
      issuedAtMs: 1_000n,
      expectedState: "pending",
    };
    const signature = sign(key.scalar, actionTranscriptToBytes(transcript));
    expectOk(state.verifyActionSignature(claimed.deviceId, transcript, signature));
    expectErr(
      state.verifyActionSignature(other.deviceId, transcript, signature),
      "BindingMismatch",
    );
    const tampered: ActionTranscript = { ...transcript, expectedState: "resolved" };
    expectErr(
      state.verifyActionSignature(claimed.deviceId, tampered, signature),
      "InvalidSignature",
    );

    const [unconfirmedKey, publicKey] = signingFixture(13);
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    const unconfirmed = expectOk(
      state.claimOfferByHumanCode(offer.humanCode, publicKey, "Phone", none, 1_001n),
      "claim",
    );
    const unconfirmedTranscript: ActionTranscript = {
      ...transcript,
      deviceId: unconfirmed.deviceId,
    };
    expectErr(
      state.verifyActionSignature(
        unconfirmed.deviceId,
        unconfirmedTranscript,
        sign(unconfirmedKey.scalar, actionTranscriptToBytes(unconfirmedTranscript)),
      ),
      "ConfirmationRequired",
    );
  });

  it("revoking_a_device_ends_only_its_own_sessions_and_challenges", () => {
    const state = new PairingState();
    const [revokedKey, revoked] = confirmedDevice(state, 14, none);
    const [keptKey, kept] = confirmedDevice(state, 15, none);
    const keptSession = expectOk(
      state.verifyChallenge(
        kept.challenge.challengeId,
        signChallenge(keptKey, kept.challenge),
        2_000n,
      ),
      "session",
    );
    const keptFresh = freshChallenge(state, kept.deviceId, 2_000n);
    const revokedFresh = freshChallenge(state, revoked.deviceId, 2_000n);
    state.revokeDevice(revoked.deviceId);
    assert.strictEqual(
      expectOk(state.verifySession(keptSession.sessionToken, none, 2_001n)),
      kept.deviceId,
    );
    expectOk(
      state.verifyFreshChallenge(
        keptFresh.challengeId,
        kept.deviceId,
        signChallenge(keptKey, keptFresh),
        2_001n,
      ),
    );
    expectErr(
      state.verifyFreshChallenge(
        revokedFresh.challengeId,
        revoked.deviceId,
        signChallenge(revokedKey, revokedFresh),
        2_001n,
      ),
      "ChallengeNotFound",
    );
  });

  it("a_stored_session_survives_restart_until_its_device_is_revoked", () => {
    // The daemon stores session_token_hash and csrf_token_hash (hex) and
    // restores both at startup (wonderd main.rs).
    const restored = (revoked: boolean): PairingState => {
      const state = new PairingState();
      state.restoreDevice("phone", publicKeyFixture(), revoked, none);
      const csrfHash = unhex(csrfTokenHash("csrf-token"));
      assert.strictEqual(csrfHash.length, 32, "32-byte CSRF hash");
      state.restoreSession(sessionTokenHash("session-token"), "phone", csrfHash, 5_000n);
      return state;
    };
    const state = restored(false);
    assert.strictEqual(
      expectOk(state.verifySession("session-token", Option.some("csrf-token"), 4_999n)),
      "phone",
    );
    expectErr(state.verifySession("session-token", none, 5_000n), "SessionExpired");
    expectErr(
      restored(true).verifySession("session-token", Option.some("csrf-token"), 4_999n),
      "SessionNotFound",
    );
    // Stored hashes must stay readable across upgrades: plain SHA-256 hex.
    assert.strictEqual(
      sessionTokenHash("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    assert.strictEqual(csrfTokenHash("abc"), sessionTokenHash("abc"));
  });
});
