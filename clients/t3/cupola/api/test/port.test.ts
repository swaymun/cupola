/**
 * Where JavaScript would silently differ from the Rust code in crates/wonder-api/src/pairing_protocol.rs:
 * base64 strictness, `str::trim`, ASCII-only case folding, point and signature encodings, `u64` JSON.
 * Each expectation is what the Rust crates (base64, p256, serde_json, std) do.
 */
import { assert, describe, it } from "@effect/vitest";
import { p256 } from "@noble/curves/p256";
import * as Option from "effect/Option";

import {
  type Challenge,
  challengeToJson,
  challengeWire,
  claimedDeviceToJson,
  HostKey,
  hostKeyPin,
  hostProofToJson,
  NEVER_EXPIRES_AT_MS,
  pairingOfferToJson,
  pairingOfferWire,
  PairingState,
  pendingEnrollmentWire,
  U64_MAX,
  verifiedSessionWire,
  verifyHostProof,
  verifyingKey,
  verifySignature,
  wireToJson,
} from "../src/protocol.ts";
import { challengeTranscriptToBytes } from "../src/transcript.ts";
import {
  base64Url,
  challengeTranscript,
  expectErr,
  expectOk,
  filled,
  signBytes,
  signingFixture,
} from "./helpers.ts";

const ORIGIN = "https://wonder.example.ts.net";
const none = Option.none();

const fragmentSecret = (url: string): string =>
  url.split("#secret=")[1]?.split("&")[0] ?? assert.fail("secret in fragment");

const bigEndian = (value: bigint): Uint8Array =>
  Uint8Array.from(Buffer.from(value.toString(16).padStart(64, "0"), "hex"));

describe("port traps (crates/wonder-api/src/pairing_protocol.rs)", () => {
  it("base64url is decoded as URL_SAFE_NO_PAD does: no padding, other alphabet or stray bits", () => {
    const [, publicKey] = signingFixture(21);
    // 32 bytes are 43 characters; the last carries two unused bits, which must be zero.
    const variants = (secret: string): ReadonlyArray<string> => [
      `${secret}=`,
      ` ${secret}`,
      `${secret}\n`,
      `${secret.slice(0, 42)}${String.fromCharCode(secret.charCodeAt(42) + 1)}`,
      ...(/[-_]/.test(secret) ? [secret.replaceAll("-", "+").replaceAll("_", "/")] : []),
    ];
    const state = new PairingState();
    const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
    const secret = fragmentSecret(offer.url);
    assert.strictEqual(secret.length, 43);
    for (const variant of variants(secret)) {
      // Buffer.from(.., "base64url") decodes each of these to the right 32 bytes or close to them.
      expectErr(
        state.claimOfferWithSessionExpiration(offer.offerId, variant, publicKey, "P", none, 1_001n),
        "InvalidSecret",
        JSON.stringify(variant),
      );
    }
    expectOk(
      state.claimOfferWithSessionExpiration(offer.offerId, secret, publicKey, "P", none, 1_001n),
    );
  });

  it("labels and human codes are trimmed as str::trim does and upper-cased in ASCII only", () => {
    const [, publicKey] = signingFixture(22);
    const claim = (label: string, code: (humanCode: string) => string) => {
      const state = new PairingState();
      const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
      const claimed = state.claimOfferByHumanCode(code(offer.humanCode), publicKey, label, none, 1_001n);
      return [state, claimed] as const;
    };
    const same = (humanCode: string): string => humanCode;
    // U+0085 is White_Space (JavaScript's trim keeps it); U+FEFF is not (JavaScript's trim drops it).
    expectErr(claim("\u0085\u2003 \t", same)[1], "BindingMismatch");
    const [state, kept] = claim("\u0085 \uFEFFPhone\uFEFF \u0085", same);
    expectOk(kept);
    assert.strictEqual(state.pendingEnrollments(1_002n)[0]?.label, "\uFEFFPhone\uFEFF");
    expectOk(claim("Phone", (humanCode) => `\u0085 ${humanCode}\u3000`)[1]);
    expectErr(claim("Phone", (humanCode) => `\uFEFF${humanCode}`)[1], "NotFound");
    // `to_ascii_uppercase` leaves U+017F and U+0131 alone; `toUpperCase` makes them "S" and "I".
    let folded = 0;
    for (let attempt = 0; attempt < 400 && folded === 0; attempt += 1) {
      const state = new PairingState();
      const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
      if (!/[sSiI]/.test(offer.humanCode)) continue;
      const typed = offer.humanCode.replace(/[sS]/g, "\u017F").replace(/[iI]/g, "\u0131");
      expectErr(state.claimOfferByHumanCode(typed, publicKey, "Phone", none, 1_001n), "NotFound");
      expectOk(state.claimOfferByHumanCode(offer.humanCode, publicKey, "Phone", none, 1_001n));
      folded += 1;
    }
    assert.strictEqual(folded, 1, "no human code with a letter that folds outside ASCII");
  });

  it("a public key must be a canonical point on the curve", () => {
    const Fp = p256.CURVE.Fp;
    // P-256 has a point with x = 0: y^2 = b.
    const y = Fp.sqrt(p256.CURVE.b);
    assert.strictEqual(Fp.sqr(y), p256.CURVE.b);
    const key = (x: bigint, yValue: bigint) => ({
      kty: "EC",
      crv: "P-256",
      x: base64Url(bigEndian(x)),
      y: base64Url(bigEndian(yValue)),
    });
    expectOk(verifyingKey(key(0n, y)), "x = 0 is on the curve");
    // The same point with x written as p, or y as y + p where that fits: not a field element.
    expectErr(verifyingKey(key(Fp.ORDER, y)), "InvalidPublicKey", "x = p");
    if (y + Fp.ORDER < 1n << 256n) {
      expectErr(verifyingKey(key(0n, y + Fp.ORDER)), "InvalidPublicKey", "y + p");
    }
    expectErr(verifyingKey(key(0n, y + 1n)), "InvalidPublicKey", "off the curve");
    expectErr(verifyingKey(key(0n, 0n)), "InvalidPublicKey", "(0, 0)");
    const [, valid] = signingFixture(23);
    expectErr(verifyingKey({ ...valid, x: `${valid.x}=` }), "InvalidPublicKey", "padded x");
  });

  it("signatures are 64 bytes with r and s in 1..n, and a high s is accepted as p256 accepts it", () => {
    const [signingKey, publicKey] = signingFixture(24);
    const message = new TextEncoder().encode("wonder-session-v1\nmessage");
    const n = p256.CURVE.n;
    const raw = signBytes(signingKey.scalar, message);
    const r = BigInt(`0x${Buffer.from(raw.subarray(0, 32)).toString("hex")}`);
    const s = BigInt(`0x${Buffer.from(raw.subarray(32)).toString("hex")}`);
    const encoded = (rValue: bigint, sValue: bigint): string =>
      base64Url(Uint8Array.of(...bigEndian(rValue), ...bigEndian(sValue)));
    expectOk(verifySignature(publicKey, message, encoded(r, s)));
    // (r, n - s) is the same signature's other form; the Rust p256 verifier has no low-S rule.
    expectOk(verifySignature(publicKey, message, encoded(r, n - s)), "malleated");
    for (const [what, signature] of [
      ["r = 0", encoded(0n, s)],
      ["s = 0", encoded(r, 0n)],
      ["r = n", encoded(n, s)],
      ["s = n", encoded(r, n)],
      ["s + n", s + n < 1n << 256n ? encoded(r, s + n) : encoded(r, n)],
      ["65 bytes", base64Url(Uint8Array.of(...raw, 0))],
      ["DER", Buffer.from(p256.Signature.fromCompact(raw).toDERRawBytes()).toString("base64url")],
      ["padded", `${encoded(r, s)}==`],
      ["empty", ""],
    ] as const) {
      expectErr(verifySignature(publicKey, message, signature), "InvalidSignature", what);
    }
  });

  it("a host proof names an uncompressed point only", () => {
    const key = expectOk(HostKey.fromSecretBytes(filled(7, 32)));
    const origin = "https://a.example";
    const nonce = "A".repeat(16);
    const proof = expectOk(key.prove(origin, nonce));
    const spki = key.publicKeySpki();
    // A 91-byte SPKI whose point starts with a compressed or hybrid tag: from_sec1_bytes refuses.
    for (const tag of [0, 2, 3, 5, 6, 7]) {
      const other = Uint8Array.from(spki);
      other[26] = tag;
      const swapped = { ...proof, hostKey: base64Url(other) };
      expectErr(verifyHostProof(key.pin(), origin, nonce, swapped), "PinMismatch", `tag ${tag}`);
      expectErr(
        verifyHostProof(hostKeyPin(other), origin, nonce, swapped),
        "InvalidHostKey",
        `tag ${tag}`,
      );
    }
    // The scalar must be in 1..n.
    expectErr(HostKey.fromSecretBytes(bigEndian(p256.CURVE.n)), "InvalidHostKey");
    expectErr(HostKey.fromSecretBytes(filled(0xff, 32)), "InvalidHostKey");
    expectOk(HostKey.fromSecretBytes(bigEndian(p256.CURVE.n - 1n)));
    expectErr(HostKey.fromSecretBytes(filled(7, 33)), "InvalidHostKey");
  });

  it("the stored key and hashes are the state's own copies", () => {
    const [signingKey, publicKey] = signingFixture(25);
    const mutable = { ...publicKey };
    const csrfHash = filled(1, 32);
    const state = new PairingState();
    state.restoreDevice("phone", mutable, false, none);
    state.restoreSession("token-hash", "phone", csrfHash, 5_000n);
    const [, other] = signingFixture(26);
    mutable.x = other.x;
    mutable.y = other.y;
    csrfHash.fill(2);
    const fresh = expectOk(state.issueFreshChallenge("phone", ORIGIN, "install-1", 1_000n));
    const signature = base64Url(
      signBytes(signingKey.scalar, challengeTranscriptToBytes(challengeTranscript(fresh))),
    );
    expectOk(state.verifyFreshChallenge(fresh.challengeId, "phone", signature, 1_001n));
  });

  it("times saturate at u64::MAX as the Rust arithmetic does", () => {
    const [signingKey, publicKey] = signingFixture(27);
    const state = new PairingState();
    const offer = state.createOffer(ORIGIN, "install-1", U64_MAX - 5n);
    assert.strictEqual(offer.expiresAtMs, U64_MAX);
    const claimed = expectOk(
      state.claimOfferByHumanCode(offer.humanCode, publicKey, "Phone", none, U64_MAX - 4n),
    );
    assert.strictEqual(claimed.challenge.expiresAtMs, U64_MAX);
    expectOk(state.confirmEnrollment(claimed.deviceId, U64_MAX - 3n));
    const session = expectOk(
      state.verifyChallenge(
        claimed.challenge.challengeId,
        base64Url(
          signBytes(
            signingKey.scalar,
            challengeTranscriptToBytes(challengeTranscript(claimed.challenge)),
          ),
        ),
        U64_MAX - 2n,
      ),
    );
    // min(NEVER_EXPIRES_AT_MS, saturating now + 1 h): the device's "never" is the smaller.
    assert.strictEqual(session.expiresAtMs, NEVER_EXPIRES_AT_MS);
    expectErr(state.verifySession(session.sessionToken, none, U64_MAX - 1n), "SessionExpired");
  });

  it("wire objects have serde's key order and write u64 exactly", () => {
    const challenge: Challenge = {
      challengeId: "c",
      deviceId: "d",
      nonce: "n",
      origin: "o",
      hostInstallationId: "h",
      offerId: "f",
      issuedAtMs: 0n,
      expiresAtMs: U64_MAX,
    };
    assert.strictEqual(
      challengeToJson(challenge),
      '{"challengeId":"c","deviceId":"d","nonce":"n","origin":"o","hostInstallationId":"h","offerId":"f","issuedAtMs":0,"expiresAtMs":18446744073709551615}',
    );
    assert.strictEqual(typeof challengeWire(challenge).expiresAtMs, "bigint");
    assert.strictEqual(
      claimedDeviceToJson({ deviceId: "d", challenge: { ...challenge, expiresAtMs: NEVER_EXPIRES_AT_MS } }),
      '{"deviceId":"d","challenge":{"challengeId":"c","deviceId":"d","nonce":"n","origin":"o","hostInstallationId":"h","offerId":"f","issuedAtMs":0,"expiresAtMs":9223372036854775807}}',
    );
    const offer = { offerId: "f", url: "u", expiresAtMs: 301_000n, humanCode: "AbC" };
    assert.strictEqual(
      pairingOfferToJson({ ...offer, hostKeyPin: Option.none() }),
      '{"offerId":"f","url":"u","expiresAtMs":301000,"humanCode":"AbC"}',
    );
    assert.strictEqual(
      pairingOfferToJson({ ...offer, hostKeyPin: Option.some("pin") }),
      '{"offerId":"f","url":"u","expiresAtMs":301000,"humanCode":"AbC","hostKeyPin":"pin"}',
    );
    assert.isFalse("hostKeyPin" in pairingOfferWire({ ...offer, hostKeyPin: Option.none() }));
    assert.strictEqual(
      hostProofToJson({ signature: "s", hostKey: "k" }),
      '{"hostKey":"k","signature":"s"}',
    );
    const publicKey = { y: "y", x: "x", crv: "P-256", kty: "EC" };
    const pending = {
      deviceId: "d",
      label: 'a "label"\n\u0001\u007f\u2028é',
      publicKey,
      challenge,
      sessionExpiresAtMs: Option.none(),
      model: Option.none(),
    };
    // serde_json escapes `"`, `\` and controls below U+0020 (\n short, others \u00XX), nothing else.
    assert.strictEqual(
      wireToJson(pendingEnrollmentWire(pending)),
      `{"deviceId":"d","label":"a \\"label\\"\\n\\u0001\u007f\u2028é","publicKey":{"kty":"EC","crv":"P-256","x":"x","y":"y"},"challenge":${challengeToJson(challenge)},"sessionExpiresAtMs":null}`,
    );
    assert.strictEqual(
      wireToJson(
        pendingEnrollmentWire({
          ...pending,
          label: "l",
          sessionExpiresAtMs: Option.some(NEVER_EXPIRES_AT_MS),
          model: Option.some("iPhone17,2"),
        }),
      ),
      `{"deviceId":"d","label":"l","publicKey":{"kty":"EC","crv":"P-256","x":"x","y":"y"},"challenge":${challengeToJson(challenge)},"sessionExpiresAtMs":9223372036854775807,"model":"iPhone17,2"}`,
    );
    // VerifiedSession derives Serialize without rename_all.
    assert.strictEqual(
      wireToJson(
        verifiedSessionWire({
          deviceId: "d",
          sessionToken: "t",
          csrfToken: "c",
          hostInstallationId: "h",
          expiresAtMs: 3_601_000n,
        }),
      ),
      '{"device_id":"d","session_token":"t","csrf_token":"c","host_installation_id":"h","expires_at_ms":3601000}',
    );
  });

  it("a pending enrollment keeps its place and gains the model the device reported", () => {
    const [, publicKey] = signingFixture(28);
    const state = new PairingState();
    const claim = (label: string): string => {
      const offer = state.createOffer(ORIGIN, "install-1", 1_000n);
      return expectOk(state.claimOfferByHumanCode(offer.humanCode, publicKey, label, none, 1_001n))
        .deviceId;
    };
    const first = claim("first");
    claim("second");
    state.setPendingModel(first, "iPhone17,2");
    state.setPendingModel("unknown", "ignored");
    const pending = state.pendingEnrollments(1_002n);
    assert.deepStrictEqual(
      pending.map((enrollment) => [enrollment.label, enrollment.model]),
      [
        ["first", Option.some("iPhone17,2")],
        ["second", Option.none()],
      ],
    );
    assert.deepStrictEqual(expectOk(state.pendingEnrollment(first, 1_002n)), pending[0]);
    expectErr(state.pendingEnrollment("unknown", 1_002n), "NotFound");
    expectErr(state.pendingEnrollment(first, 1_001n + 5n * 60n * 1000n), "ChallengeExpired");
  });
});
