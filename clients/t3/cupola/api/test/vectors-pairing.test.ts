/**
 * tests/oracle/crypto/pairing.json, every entry: device keys, `wonder-session-v1` transcripts with
 * their signatures and verification codes, the pairing link, the claim/code bodies, session
 * expiration options, and the `PairingState` scenarios run step by step against the port.
 */
import { assert, describe, it } from "@effect/vitest";
import { p256 } from "@noble/curves/p256";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import {
  CHALLENGE_LIFETIME_MS,
  type Challenge,
  challengeWire,
  claimedDeviceWire,
  type DevicePublicKeyJwk,
  MAX_OPEN_CHALLENGES_PER_DEVICE,
  NEVER_EXPIRES_AT_MS,
  OFFER_LIFETIME_MS,
  type PairingError,
  pairingOfferWire,
  PairingState,
  sessionExpirationDeadline,
  verificationCode,
  verifyingKey,
  verifySignature,
} from "../src/protocol.ts";
import { challengeTranscriptToBytes, PROTOCOL_DOMAIN } from "../src/transcript.ts";
import {
  base64Url,
  challengeTranscript,
  expectErr,
  expectOk,
  hex,
  sign,
  signBytes,
} from "./helpers.ts";
import {
  decimal,
  device,
  devices,
  entries,
  type Fields,
  flag,
  integer,
  jwk,
  list,
  loadVectors,
  onlyKeys,
  record,
  text,
} from "./vectors.ts";

const vectors = loadVectors("pairing.json");
const byLabel = devices(vectors["devices"], "devices");

const challengeOf = (value: unknown, entry: Fields, what: string): Challenge => {
  const fields = record(value, what);
  onlyKeys(
    fields,
    [
      "challengeId",
      "deviceId",
      "nonce",
      "origin",
      "hostInstallationId",
      "offerId",
      "issuedAtMs",
      "expiresAtMs",
    ],
    what,
  );
  // README: JSON.parse rounds the wire's large numbers, so the exact values are the `…Text` ones.
  const issuedAtMs = decimal(entry["issuedAtMsText"], `${what} issuedAtMsText`);
  const expiresAtMs = decimal(entry["expiresAtMsText"], `${what} expiresAtMsText`);
  for (const [name, exact] of [
    ["issuedAtMs", issuedAtMs],
    ["expiresAtMs", expiresAtMs],
  ] as const) {
    const rounded = fields[name];
    if (typeof rounded !== "number") return assert.fail(`${what}.${name}: not a number`);
    if (Number.isSafeInteger(rounded)) assert.strictEqual(BigInt(rounded), exact, `${what}.${name}`);
  }
  return {
    challengeId: text(fields["challengeId"], `${what}.challengeId`),
    deviceId: text(fields["deviceId"], `${what}.deviceId`),
    nonce: text(fields["nonce"], `${what}.nonce`),
    origin: text(fields["origin"], `${what}.origin`),
    hostInstallationId: text(fields["hostInstallationId"], `${what}.hostInstallationId`),
    offerId: text(fields["offerId"], `${what}.offerId`),
    issuedAtMs,
    expiresAtMs,
  };
};

const fragmentSecret = (url: string): string => {
  const secret = url.split("#secret=")[1]?.split("&")[0];
  return secret ?? assert.fail(`no secret in ${url}`);
};

const asciiUpper = (value: string): string =>
  value.replace(/[a-z]/g, (letter) => letter.toUpperCase());
const asciiLower = (value: string): string =>
  value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** One scenario: a production `PairingState`, the `$name`s its steps defined, the challenges issued. */
class Scenario {
  readonly state = new PairingState();
  readonly names = new Map<string, string>();
  readonly challenges = new Map<string, Challenge>();

  /** Defines `$name` (or checks it against its earlier value) and the names the README derives from it. */
  bind(name: string, actual: string, what: string): void {
    const known = this.names.get(name);
    if (known !== undefined) {
      assert.strictEqual(actual, known, `${what}: ${name} changed`);
      return;
    }
    this.names.set(name, actual);
    const link = /^\$link(\d+)$/.exec(name);
    if (link !== null) {
      const secret = fragmentSecret(actual);
      this.names.set(`$secret${link[1]}`, secret);
      this.names.set(`$secret${link[1]}First42`, secret.slice(0, 42));
      this.names.set(`$secret${link[1]}Padded`, `${secret}=`);
    }
    const humanCode = /^\$humanCode(\d+)$/.exec(name);
    if (humanCode !== null) {
      this.names.set(`$humanCode${humanCode[1]}LowerSpaced`, `  ${asciiLower(actual)}  `);
    }
  }

  resolve(value: unknown, what: string): string {
    const literal = text(value, what);
    if (!literal.startsWith("$")) return literal;
    return this.names.get(literal) ?? assert.fail(`${what}: ${literal} is not defined yet`);
  }

  /** Compares a recorded value with the port's, defining each `$name` it meets. */
  match(expected: unknown, actual: unknown, what: string): void {
    if (typeof expected === "string") {
      if (typeof actual !== "string") return assert.fail(`${what}: expected a string`);
      if (expected.startsWith("$")) return this.bind(expected, actual, what);
      return assert.strictEqual(actual, expected, what);
    }
    if (typeof expected === "number") {
      return assert.strictEqual(
        typeof actual === "number" ? BigInt(actual) : actual,
        integer(expected, what),
        what,
      );
    }
    if (expected === null || typeof expected === "boolean") {
      return assert.strictEqual(actual, expected, what);
    }
    if (Array.isArray(expected)) {
      const items = list(actual, what);
      assert.strictEqual(items.length, expected.length, `${what} length`);
      expected.forEach((item, index) => this.match(item, items[index], `${what}[${index}]`));
      return;
    }
    const wanted = record(expected, what);
    const got = record(actual, what);
    assert.deepStrictEqual(Object.keys(got).sort(), Object.keys(wanted).sort(), `${what} keys`);
    for (const [key, value] of Object.entries(wanted)) {
      this.match(value, got[key], `${what}.${key}`);
    }
  }

  /** `result`: `{"ok": …}` or `{"error": "<PairingError>"}`. */
  outcome<A>(
    step: Fields,
    result: Result.Result<A, PairingError>,
    wire: (success: A) => unknown,
    what: string,
  ): void {
    const expected = record(step["result"], `${what}.result`);
    onlyKeys(expected, ["ok", "error"], `${what}.result`);
    if ("error" in expected) {
      const reason = text(expected["error"], `${what}.result.error`);
      if (Result.isSuccess(result)) return assert.fail(`${what}: expected ${reason}, got Ok`);
      return assert.strictEqual(result.failure.reason, reason, what);
    }
    assert.isTrue("ok" in expected, `${what}.result has neither ok nor error`);
    this.match(expected["ok"], wire(expectOk(result, what)), `${what}.result.ok`);
  }

  remember(challenge: Challenge): Challenge {
    this.challenges.set(challenge.challengeId, challenge);
    return challenge;
  }

  publicKey(value: unknown, what: string): DevicePublicKeyJwk {
    return typeof value === "string" ? device(byLabel, value, what).publicJwk : jwk(value, what);
  }

  /** README: a signature argument says how to make the signature rather than giving bytes. */
  signature(value: unknown, what: string): string {
    const spec = record(value, what);
    if ("literal" in spec) {
      onlyKeys(spec, ["literal"], what);
      return text(spec["literal"], `${what}.literal`);
    }
    onlyKeys(
      spec,
      ["signWith", "over", "challenge", "override", "flipBit", "zeroS", "truncateTo"],
      what,
    );
    assert.strictEqual(spec["over"], "sessionTranscript", `${what}.over`);
    const signer = device(byLabel, text(spec["signWith"], `${what}.signWith`), what);
    const challengeId = this.resolve(spec["challenge"], `${what}.challenge`);
    let challenge =
      this.challenges.get(challengeId) ?? assert.fail(`${what}: no challenge ${challengeId}`);
    if ("override" in spec) {
      const override = record(spec["override"], `${what}.override`);
      onlyKeys(override, ["origin", "issuedAtMs"], `${what}.override`);
      if ("origin" in override) {
        challenge = { ...challenge, origin: text(override["origin"], `${what}.override.origin`) };
      }
      if ("issuedAtMs" in override) {
        assert.strictEqual(override["issuedAtMs"], "issuedAtMs + 1", `${what}.override.issuedAtMs`);
        challenge = { ...challenge, issuedAtMs: challenge.issuedAtMs + 1n };
      }
    }
    let bytes = signBytes(
      signer.scalar,
      challengeTranscriptToBytes(challengeTranscript(challenge)),
    );
    if ("flipBit" in spec) {
      const flip = /^byte (\d+), bit (\d+)$/.exec(text(spec["flipBit"], `${what}.flipBit`));
      if (flip === null) return assert.fail(`${what}.flipBit: unknown form`);
      const index = Number(flip[1]);
      bytes[index] = (bytes[index] ?? assert.fail(`${what}.flipBit`)) ^ (1 << Number(flip[2]));
    }
    if ("zeroS" in spec) {
      assert.isTrue(flag(spec["zeroS"], `${what}.zeroS`), `${what}.zeroS`);
      bytes.fill(0, 32);
    }
    if ("truncateTo" in spec) {
      bytes = bytes.slice(0, Number(integer(spec["truncateTo"], `${what}.truncateTo`)));
    }
    return base64Url(bytes);
  }

  /** `nowMs`: one time, or `"<T> + <range>, one call each"` for a step that repeats a call. */
  times(value: unknown, form: RegExp, what: string): ReadonlyArray<bigint> {
    if (typeof value === "number") return [integer(value, what)];
    const repeated = form.exec(text(value, what));
    if (repeated === null) return assert.fail(`${what}: unknown form ${String(value)}`);
    const start = BigInt(repeated[1] ?? assert.fail(what));
    const last = Number(repeated[2] ?? assert.fail(what));
    return Array.from({ length: last + 1 }, (_, index) => start + BigInt(index));
  }

  expiry(value: unknown, what: string): Option.Option<bigint> {
    return value === null ? Option.none() : Option.some(integer(value, what));
  }

  step(step: Fields, what: string): void {
    onlyKeys(step, ["op", "args", "result"], what);
    const op = text(step["op"], `${what}.op`);
    const args = record(step["args"], `${what}.args`);
    const arg = (name: string): unknown =>
      name in args ? args[name] : assert.fail(`${what}.args.${name} is missing`);
    const now = (): bigint => integer(arg("nowMs"), `${what}.args.nowMs`);
    const keys = (...allowed: ReadonlyArray<string>): void =>
      onlyKeys(args, [...allowed, "note"], `${what}.args`);
    const unit = (): null => null;
    switch (op) {
      case "createOffer": {
        keys("origin", "hostInstallationId", "hostKeyPin", "nowMs");
        const pin = arg("hostKeyPin");
        const offer = this.state.createOfferWithHostKey(
          text(arg("origin"), `${what}.args.origin`),
          text(arg("hostInstallationId"), `${what}.args.hostInstallationId`),
          pin === null ? Option.none() : Option.some(text(pin, `${what}.args.hostKeyPin`)),
          now(),
        );
        return this.outcome(step, Result.succeed(offer), pairingOfferWire, what);
      }
      case "claimOffer": {
        keys("offerId", "secret", "publicKey", "label", "sessionExpiresAtMs", "nowMs");
        const claimed = this.state.claimOfferWithSessionExpiration(
          this.resolve(arg("offerId"), `${what}.args.offerId`),
          this.resolve(arg("secret"), `${what}.args.secret`),
          this.publicKey(arg("publicKey"), `${what}.args.publicKey`),
          text(arg("label"), `${what}.args.label`),
          this.expiry(arg("sessionExpiresAtMs"), `${what}.args.sessionExpiresAtMs`),
          now(),
        );
        Result.map(claimed, (ok) => this.remember(ok.challenge));
        return this.outcome(step, claimed, claimedDeviceWire, what);
      }
      case "claimByHumanCode": {
        keys("humanCode", "publicKey", "label", "sessionExpiresAtMs", "nowMs");
        const claimed = this.state.claimOfferByHumanCode(
          this.resolve(arg("humanCode"), `${what}.args.humanCode`),
          this.publicKey(arg("publicKey"), `${what}.args.publicKey`),
          text(arg("label"), `${what}.args.label`),
          this.expiry(arg("sessionExpiresAtMs"), `${what}.args.sessionExpiresAtMs`),
          now(),
        );
        Result.map(claimed, (ok) => this.remember(ok.challenge));
        return this.outcome(step, claimed, claimedDeviceWire, what);
      }
      case "allowHumanCodeAttempt": {
        keys("nowMs");
        const allowed = this.times(
          arg("nowMs"),
          /^(\d+) \+ 0\.\.=(\d+), one call each$/,
          `${what}.args.nowMs`,
        ).map((nowMs) => this.state.allowHumanCodeAttempt(nowMs));
        const single = typeof arg("nowMs") === "number";
        return this.outcome(step, Result.succeed(single ? allowed[0] : allowed), (ok) => ok, what);
      }
      case "pendingEnrollments": {
        keys("nowMs");
        const pending = this.state.pendingEnrollments(now()).map((enrollment) => ({
          deviceId: enrollment.deviceId,
          label: enrollment.label,
          challengeId: enrollment.challenge.challengeId,
        }));
        return this.outcome(step, Result.succeed(pending), (ok) => ok, what);
      }
      case "confirmEnrollment": {
        keys("deviceId", "nowMs");
        const confirmed = this.state.confirmEnrollment(
          this.resolve(arg("deviceId"), `${what}.args.deviceId`),
          now(),
        );
        return this.outcome(step, confirmed, unit, what);
      }
      case "cancelOffer": {
        keys("offerId");
        const removed = this.state.cancelOffer(this.resolve(arg("offerId"), `${what}.args.offerId`));
        return this.outcome(step, Result.succeed(removed), (ok) => ok, what);
      }
      case "verifyChallenge": {
        keys("challengeId", "signature", "nowMs");
        const session = this.state.verifyChallenge(
          this.resolve(arg("challengeId"), `${what}.args.challengeId`),
          this.signature(arg("signature"), `${what}.args.signature`),
          now(),
        );
        return this.outcome(
          step,
          session,
          (ok) => ({
            deviceId: ok.deviceId,
            sessionToken: ok.sessionToken,
            csrfToken: ok.csrfToken,
            hostInstallationId: ok.hostInstallationId,
            expiresAtMs: ok.expiresAtMs,
          }),
          what,
        );
      }
      case "issueFreshChallenge": {
        keys("deviceId", "origin", "hostInstallationId", "nowMs", "names");
        const issue = (nowMs: bigint): Result.Result<Challenge, PairingError> =>
          Result.map(
            this.state.issueFreshChallenge(
              this.resolve(arg("deviceId"), `${what}.args.deviceId`),
              text(arg("origin"), `${what}.args.origin`),
              text(arg("hostInstallationId"), `${what}.args.hostInstallationId`),
              nowMs,
            ),
            (challenge) => this.remember(challenge),
          );
        if (!("names" in args)) return this.outcome(step, issue(now()), challengeWire, what);
        // A burst: one call per time, each id named `$<prefix><i>`; the result is the count.
        const names = /^\$([A-Za-z]+)0\.\.\$\1(\d+)$/.exec(text(args["names"], `${what}.args.names`));
        if (names === null) return assert.fail(`${what}.args.names: unknown form`);
        const times = this.times(
          arg("nowMs"),
          /^(\d+) \+ i for i in 0\.\.=(\d+), one call each$/,
          `${what}.args.nowMs`,
        );
        assert.strictEqual(times.length, Number(names[2]) + 1, `${what}.args.names count`);
        times.forEach((nowMs, index) => {
          const challenge = expectOk(issue(nowMs), `${what} call ${index}`);
          assert.strictEqual(challenge.issuedAtMs, nowMs, `${what} call ${index}`);
          this.bind(`$${names[1]}${index}`, challenge.challengeId, what);
          this.bind(`$${names[1]}Nonce${index}`, challenge.nonce, what);
        });
        return this.outcome(step, Result.succeed(times.length), (ok) => ok, what);
      }
      case "verifyFreshChallenge": {
        keys("challengeId", "expectedDeviceId", "signature", "nowMs");
        const verified = this.state.verifyFreshChallenge(
          this.resolve(arg("challengeId"), `${what}.args.challengeId`),
          this.resolve(arg("expectedDeviceId"), `${what}.args.expectedDeviceId`),
          this.signature(arg("signature"), `${what}.args.signature`),
          now(),
        );
        return this.outcome(step, verified, unit, what);
      }
      case "verifySession": {
        keys("sessionToken", "csrfToken", "nowMs");
        const csrf = arg("csrfToken");
        const deviceId = this.state.verifySession(
          this.resolve(arg("sessionToken"), `${what}.args.sessionToken`),
          csrf === null
            ? Option.none()
            : Option.some(this.resolve(csrf, `${what}.args.csrfToken`)),
          now(),
        );
        return this.outcome(step, deviceId, (ok) => ok, what);
      }
      case "restoreDevice": {
        keys("deviceId", "publicKey", "revoked", "sessionExpiresAtMs");
        this.state.restoreDevice(
          this.resolve(arg("deviceId"), `${what}.args.deviceId`),
          this.publicKey(arg("publicKey"), `${what}.args.publicKey`),
          flag(arg("revoked"), `${what}.args.revoked`),
          this.expiry(arg("sessionExpiresAtMs"), `${what}.args.sessionExpiresAtMs`),
        );
        return this.outcome(step, Result.succeed(null), unit, what);
      }
      case "revokeDevice": {
        keys("deviceId");
        this.state.revokeDevice(this.resolve(arg("deviceId"), `${what}.args.deviceId`));
        return this.outcome(step, Result.succeed(null), unit, what);
      }
      default:
        return assert.fail(`${what}: unknown op ${op}`);
    }
  }
}

describe("crypto oracle: pairing.json", () => {
  it("constants and the domain are the port's", () => {
    assert.strictEqual(vectors["domain"], PROTOCOL_DOMAIN);
    const constants = record(vectors["constants"], "constants");
    onlyKeys(
      constants,
      [
        "challengeLifetimeMs",
        "humanCodeAttemptsPerMinute",
        "maxOpenChallengesPerDevice",
        "neverExpiresAtMs",
        "offerLifetimeMs",
        "sessionLifetimeCapMs",
        "verificationCode",
      ],
      "constants",
    );
    assert.strictEqual(integer(constants["challengeLifetimeMs"], "c"), CHALLENGE_LIFETIME_MS);
    assert.strictEqual(integer(constants["offerLifetimeMs"], "c"), OFFER_LIFETIME_MS);
    assert.strictEqual(constants["maxOpenChallengesPerDevice"], MAX_OPEN_CHALLENGES_PER_DEVICE);
    assert.strictEqual(decimal(constants["neverExpiresAtMs"], "c"), NEVER_EXPIRES_AT_MS);

    // The two private ones, through the behavior they bound.
    const attempts = Number(integer(constants["humanCodeAttemptsPerMinute"], "c"));
    const state = new PairingState();
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      assert.isTrue(state.allowHumanCodeAttempt(1_000n), `attempt ${attempt}`);
    }
    assert.isFalse(state.allowHumanCodeAttempt(1_000n));
    const cap = integer(constants["sessionLifetimeCapMs"], "c");
    const signer = device(byLabel, "device/1", "constants");
    const offer = state.createOffer("https://a.example", "install-1", 1_000n);
    const claimed = expectOk(
      state.claimOfferByHumanCode(offer.humanCode, signer.publicJwk, "Phone", Option.none(), 1_000n),
    );
    expectOk(state.confirmEnrollment(claimed.deviceId, 1_000n));
    const session = expectOk(
      state.verifyChallenge(
        claimed.challenge.challengeId,
        sign(signer.scalar, challengeTranscriptToBytes(challengeTranscript(claimed.challenge))),
        2_000n,
      ),
    );
    assert.strictEqual(session.expiresAtMs, 2_000n + cap);
  });

  it("devices: each private key gives its public JWK and X9.63 point", () => {
    let checked = 0;
    for (const entry of entries(vectors["devices"], "devices")) {
      const what = text(entry["id"], "devices id");
      onlyKeys(
        entry,
        ["id", "label", "privateKeyHex", "publicJwk", "publicKeyX963Hex", "side"],
        what,
      );
      const known = device(byLabel, text(entry["label"], what), what);
      const point = expectOk(verifyingKey(known.publicJwk), what);
      assert.strictEqual(hex(point), text(entry["publicKeyX963Hex"], what), what);
      assert.strictEqual(hex(p256.getPublicKey(known.scalar, false)), hex(point), what);
      checked += 1;
    }
    assert.strictEqual(checked, byLabel.size);
  });

  it("sessionTranscripts: bytes, verification codes and RFC 6979 signatures", () => {
    let transcripts = 0;
    let signatures = 0;
    let highS = 0;
    for (const entry of entries(vectors["sessionTranscripts"], "sessionTranscripts")) {
      const what = text(entry["id"], "sessionTranscripts id");
      onlyKeys(
        entry,
        [
          "id",
          "side",
          "challenge",
          "issuedAtMsText",
          "expiresAtMsText",
          "transcriptHex",
          "verificationCode",
          "signatures",
        ],
        what,
      );
      const challenge = challengeOf(entry["challenge"], entry, what);
      const bytes = challengeTranscriptToBytes(challengeTranscript(challenge));
      assert.strictEqual(hex(bytes), text(entry["transcriptHex"], what), `${what} transcript`);
      // The vector records the first 12 hex digits of SHA-256(transcript) (the retired 12-character
      // text); the six-digit code is its first 4 bytes, big-endian, mod 10^6, zero-padded.
      const digestPrefix = text(entry["verificationCode"], what);
      assert.match(digestPrefix, /^[0-9A-F]{12}$/, `${what} digest prefix`);
      assert.strictEqual(
        verificationCode(challenge),
        (Number.parseInt(digestPrefix.slice(0, 8), 16) % 1_000_000).toString().padStart(6, "0"),
        `${what} verification code`,
      );
      transcripts += 1;
      for (const signed of entries(entry["signatures"], `${what}.signatures`)) {
        onlyKeys(signed, ["device", "signature"], `${what}.signatures`);
        const signer = device(byLabel, text(signed["device"], what), what);
        const signature = text(signed["signature"], what);
        const at = `${what} by ${signer.label}`;
        expectOk(verifySignature(signer.publicJwk, bytes, signature), `${at} verifies`);
        assert.strictEqual(sign(signer.scalar, bytes), signature, `${at} reproduces`);
        // The same signature is no other device's and covers no other bytes.
        for (const other of byLabel.values()) {
          if (other.label === signer.label) continue;
          expectErr(verifySignature(other.publicJwk, bytes, signature), "InvalidSignature", at);
        }
        expectErr(
          verifySignature(signer.publicJwk, Uint8Array.of(...bytes, 0x0a), signature),
          "InvalidSignature",
          at,
        );
        const s = BigInt(`0x${Buffer.from(signature, "base64url").subarray(32).toString("hex")}`);
        if (s > p256.CURVE.n / 2n) highS += 1;
        signatures += 1;
      }
    }
    assert.isAbove(transcripts, 0);
    assert.isAbove(signatures, 0);
    // Rust's p256 neither normalizes `s` when signing nor requires a low `s` when verifying; the
    // recorded signatures only show that if some of them have a high `s`.
    assert.isAbove(highS, 0, "no recorded signature has a high s");
  });

  it("links: the offer link is the template filled in, with the host key only when given", () => {
    const template = text(vectors["linkTemplate"], "linkTemplate");
    let checked = 0;
    for (const entry of entries(vectors["links"], "links")) {
      const what = text(entry["id"], "links id");
      onlyKeys(
        entry,
        ["id", "side", "link", "origin", "secret", "offerId", "hostInstallationId", "hostKey", "humanCode"],
        what,
      );
      const origin = text(entry["origin"], what);
      const secret = text(entry["secret"], what);
      const offerId = text(entry["offerId"], what);
      const hostInstallationId = text(entry["hostInstallationId"], what);
      const hostKey = entry["hostKey"] === null ? Option.none() : Option.some(text(entry["hostKey"], what));
      const link = text(entry["link"], what);

      // The port makes the secret and the offer id at random; with the vector's in their place,
      // its link must be the vector's.
      const state = new PairingState();
      const offer = state.createOfferWithHostKey(origin, hostInstallationId, hostKey, 1_000n);
      const ownSecret = fragmentSecret(offer.url);
      assert.strictEqual(
        offer.url.replace(ownSecret, secret).replace(offer.offerId, offerId),
        link,
        what,
      );
      assert.deepStrictEqual(offer.hostKeyPin, hostKey, what);
      assert.strictEqual(offer.humanCode, ownSecret.slice(0, 10), what);
      const filled = template
        .replace("{origin}", origin)
        .replace("{secret}", secret)
        .replace("{offerId}", offerId)
        .replace("{hostInstallationId}", hostInstallationId);
      assert.strictEqual(
        Option.match(hostKey, {
          onNone: () => filled.replace("&hostKey={hostKeyPin}", ""),
          onSome: (pin) => filled.replace("{hostKeyPin}", pin),
        }),
        link,
        `${what} template`,
      );
      assert.strictEqual(text(entry["humanCode"], what), asciiUpper(secret.slice(0, 10)), what);
      // The typed code claims the offer whatever its case; any other code does not.
      expectErr(
        state.claimOfferByHumanCode(
          text(entry["humanCode"], what),
          device(byLabel, "device/1", what).publicJwk,
          "Phone",
          Option.none(),
          1_001n,
        ),
        "NotFound",
        what,
      );
      expectOk(
        state.claimOfferByHumanCode(
          asciiUpper(offer.humanCode),
          device(byLabel, "device/1", what).publicJwk,
          "Phone",
          Option.none(),
          1_001n,
        ),
        what,
      );
      checked += 1;
    }
    assert.isAbove(checked, 0);
  });

  it("bodies: the claim and code requests carry what the port's claims accept", () => {
    const links = new Map(
      entries(vectors["links"], "links").map((link) => [text(link["id"], "links id"), link]),
    );
    let checked = 0;
    for (const entry of entries(vectors["bodies"], "bodies")) {
      const what = text(entry["id"], "bodies id");
      onlyKeys(
        entry,
        ["id", "side", "about", "body", "device", "label", "model", "link", "typed", "sessionExpiration"],
        what,
      );
      const body = record(entry["body"], `${what}.body`);
      const signer = device(byLabel, text(entry["device"], what), what);
      const publicKey = jwk(body["publicKey"], `${what}.body.publicKey`);
      assert.deepStrictEqual(publicKey, signer.publicJwk, what);
      assert.strictEqual(body["label"], text(entry["label"], what), what);
      assert.strictEqual(body["model"], text(entry["model"], what), what);
      const expiration = text(body["sessionExpiration"], `${what}.body.sessionExpiration`);
      const deadline = expectOk(sessionExpirationDeadline(expiration, 1_000n), what);

      // These are client-side bodies for a recorded (random) offer the port cannot be given, so the
      // body's key, label and expiration are claimed against an offer of the port's own.
      const state = new PairingState();
      const offer = state.createOffer("https://studio.tail1234.ts.net", "install-oracle-1", 1_000n);
      if (what === "body.claim") {
        onlyKeys(
          body,
          ["offerId", "secret", "publicKey", "label", "model", "sessionExpiration"],
          `${what}.body`,
        );
        const link = links.get(text(entry["link"], what)) ?? assert.fail(`${what}: unknown link`);
        assert.strictEqual(body["offerId"], link["offerId"], what);
        assert.strictEqual(body["secret"], link["secret"], what);
        const claimed = expectOk(
          state.claimOfferWithSessionExpiration(
            offer.offerId,
            fragmentSecret(offer.url),
            publicKey,
            text(body["label"], what),
            deadline,
            1_001n,
          ),
          what,
        );
        assert.strictEqual(state.pendingEnrollments(1_002n)[0]?.label, body["label"], what);
        // The recorded offer itself is unknown to a fresh host.
        expectErr(
          state.claimOfferWithSessionExpiration(
            text(body["offerId"], what),
            text(body["secret"], what),
            publicKey,
            text(body["label"], what),
            deadline,
            1_001n,
          ),
          "NotFound",
          what,
        );
        assert.strictEqual(claimed.challenge.offerId, offer.offerId, what);
      } else if (what === "body.code") {
        onlyKeys(body, ["humanCode", "publicKey", "label", "model", "sessionExpiration"], `${what}.body`);
        const typed = text(entry["typed"], what);
        const sent = text(body["humanCode"], what);
        assert.strictEqual(sent, typed.trim(), what);
        assert.strictEqual(expiration, text(entry["sessionExpiration"], what), what);
        // The typed code is lower-case with spaces around it; the port's own code typed that way claims.
        assert.strictEqual(sent, asciiLower(sent), what);
        const typedOwn = typed.replace(sent, asciiLower(offer.humanCode));
        expectOk(
          state.claimOfferByHumanCode(typedOwn, publicKey, text(body["label"], what), deadline, 1_001n),
          what,
        );
      } else {
        return assert.fail(`${what}: unknown body`);
      }
      checked += 1;
    }
    assert.isAbove(checked, 0);
  });

  it("sessionExpirations: every option's deadline or refusal", () => {
    let checked = 0;
    for (const entry of entries(vectors["sessionExpirations"], "sessionExpirations")) {
      const what = text(entry["id"], "sessionExpirations id");
      onlyKeys(entry, ["id", "side", "option", "nowMs", "deadlineMs", "error"], what);
      const result = sessionExpirationDeadline(
        text(entry["option"], what),
        integer(entry["nowMs"], what),
      );
      if ("error" in entry) {
        assert.strictEqual(entry["error"], "InvalidSessionExpiration", what);
        expectErr(result, "InvalidSessionExpiration", what);
      } else {
        assert.isTrue("deadlineMs" in entry, `${what}: neither deadlineMs nor error`);
        assert.deepStrictEqual(
          expectOk(result, what),
          entry["deadlineMs"] === null
            ? Option.none()
            : Option.some(integer(entry["deadlineMs"], what)),
          what,
        );
      }
      checked += 1;
    }
    assert.isAbove(checked, 0);
  });

  describe("scenarios: each step against a production PairingState", () => {
    const scenarios = entries(vectors["scenarios"], "scenarios");
    it("the file has scenarios with steps", () => {
      for (const scenario of scenarios) {
        onlyKeys(scenario, ["id", "side", "about", "steps"], text(scenario["id"], "scenario id"));
        entries(scenario["steps"], `${text(scenario["id"], "scenario id")}.steps`);
      }
    });
    for (const scenario of scenarios) {
      const id = text(scenario["id"], "scenario id");
      it(id, () => {
        const run = new Scenario();
        let ran = 0;
        for (const [index, step] of entries(scenario["steps"], `${id}.steps`).entries()) {
          run.step(step, `${id} step ${index} (${String(step["op"])})`);
          ran += 1;
        }
        assert.isAbove(ran, 0);
        assert.isAbove(run.names.size + run.state.sizes().devices, 0, `${id} touched no state`);
      });
    }
  });
});
