// @effect-diagnostics nodeBuiltinImport:off -- finds the `true` program the alert test runs (/bin or /usr/bin).
// @effect-diagnostics globalDate:off -- the code's expiry is compared with the wall clock the host uses.
// @effect-diagnostics globalTimers:off -- waits for the stand-in alert's answer between session tries.
/**
 * Connecting a browser on this computer with `cupola allow <code>` (localCode.ts): the request's
 * life with the clock passed in (expiry, tries, reuse, replacement), and the routes end to end on
 * a test host (`POST /api/v1/pairing/local`, `POST /api/v1/pairing/local/allow`).
 */
import * as NodeFs from "node:fs";

import { State } from "@cupola/module-rpc-core";
import { type TestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";

import { type Challenge } from "@cupola/api/protocol";
import {
  jwkThumbprint,
  keyFingerprint,
  LOCAL_CODE_LIFETIME_MS,
  LOCAL_CODE_MAX_TRIES,
  LocalCodes,
  type LocalRequest,
  newLocalCode,
  normalizeLocalCode,
} from "../src/localCode.ts";
import { publicJwk } from "../../../api/test/helpers.ts";
import { at, fixture, key, local, send, signedChallenge, storedDevices, text } from "./routeHelpers.ts";

const LOOPBACK = "127.0.0.1:3777";
const EXTENSION = `chrome-extension://${State.CUPOLA_EXTENSION_ID}`;
const OTHER_ID = "abcdefghijklmnopabcdefghijklmnop";

const request = (seed: number): LocalRequest => ({
  publicKey: publicJwk(key(seed).scalar),
  label: `Chrome ${seed}`,
  model: "Chrome",
  sessionExpiration: "never",
  origin: `http://${LOOPBACK}`,
});

const CHALLENGE: Challenge = {
  challengeId: "c1",
  deviceId: "d1",
  nonce: "n",
  origin: `http://${LOOPBACK}`,
  hostInstallationId: "h",
  offerId: "o",
  issuedAtMs: 0n,
  expiresAtMs: 5n * 60_000n,
};

describe("localCode: one request, its code and its tries", () => {
  it("codes_are_eight_unambiguous_characters_and_read_in_any_case_or_spacing", () => {
    for (let index = 0; index < 200; index += 1) assert.match(newLocalCode(), /^[0-9]{3} [0-9]{3}$/);
    assert.strictEqual(normalizeLocalCode(" 123 456 "), "123 456");
    assert.strictEqual(normalizeLocalCode("123456"), "123 456");
    assert.strictEqual(normalizeLocalCode("123-456"), "123 456");
    assert.isUndefined(normalizeLocalCode("123 45A"), "digits only");
    assert.isUndefined(normalizeLocalCode("123 4567"));
    assert.isUndefined(normalizeLocalCode("12345"));
  });

  it("the_fingerprint_is_the_rfc7638_thumbprint_shortened", () => {
    // RFC 7638 section 3.1's method on an EC key: members crv, kty, x, y in that order, no spaces.
    const jwk = publicJwk(key(7).scalar);
    const fingerprint = keyFingerprint(jwk);
    assert.match(fingerprint, /^[0-9a-f]{4} [0-9a-f]{4}$/);
    assert.strictEqual(fingerprint.replace(" ", ""), Buffer.from(jwkThumbprint(jwk), "base64url").subarray(0, 4).toString("hex"));
    assert.notStrictEqual(keyFingerprint(publicJwk(key(8).scalar)), fingerprint);
    // The extension computes it from its own key (clients/chrome/link tests/cases.ts pins the same vector).
    const vector = { kty: "EC", crv: "P-256", x: "XtNpHo-YmviZbpl3viSdGSx2wmQMjFQKEZXFh_s0Vos", y: "P81PTHVzSPtaQBkjZqK65ZSm_0j5F33b12QV1jhNLhw" };
    assert.strictEqual(jwkThumbprint(vector), "QaoOy8UAM-YeD1gDqifIYHU5oFRYsSWSvAo4uhYxRyQ");
    assert.strictEqual(keyFingerprint(vector), "41aa 0ecb");
  });

  it("the_right_code_is_allowed_once", () => {
    const codes = new LocalCodes();
    const opened = codes.open(request(1), 0n, "123 456");
    const answer = codes.allow("123456", 1n);
    assert.isTrue(answer.ok);
    if (answer.ok) codes.allowed(answer.entry, "d1", CHALLENGE);
    assert.deepStrictEqual(codes.check(opened.request.publicKey, 2n), { state: "allowed", deviceId: "d1", challenge: CHALLENGE });
    // Reuse: the same code again is refused, and says why.
    assert.deepStrictEqual(codes.allow("123 456", 3n), { ok: false, refusal: "used" });
  });

  it("three_wrong_codes_end_the_request", () => {
    assert.strictEqual(LOCAL_CODE_MAX_TRIES, 3);
    const codes = new LocalCodes();
    codes.open(request(1), 0n, "123 456");
    for (let wrong = 1; wrong < LOCAL_CODE_MAX_TRIES; wrong += 1) {
      assert.deepStrictEqual(codes.allow("999 999", 1n), { ok: false, refusal: "mismatch", triesLeft: LOCAL_CODE_MAX_TRIES - wrong });
    }
    // Something that is not a code at all is a wrong try too.
    assert.deepStrictEqual(codes.allow("hello", 1n), { ok: false, refusal: "mismatch", triesLeft: 0 });
    assert.deepStrictEqual(codes.allow("123 456", 2n), { ok: false, refusal: "ended" });
    assert.deepStrictEqual(codes.check(request(1).publicKey, 2n), { state: "ended", reason: "tooManyTries" });
  });

  it("a_code_expires_after_ten_minutes", () => {
    const codes = new LocalCodes();
    codes.open(request(1), 1_000n, "123 456");
    assert.strictEqual(LOCAL_CODE_LIFETIME_MS, 600_000n);
    assert.deepStrictEqual(codes.check(request(1).publicKey, 1_000n + LOCAL_CODE_LIFETIME_MS - 1n), {
      state: "waiting",
      expiresAtMs: 1_000n + LOCAL_CODE_LIFETIME_MS,
    });
    assert.deepStrictEqual(codes.allow("123 456", 1_000n + LOCAL_CODE_LIFETIME_MS), { ok: false, refusal: "expired" });
    assert.deepStrictEqual(codes.check(request(1).publicKey, 1_000n + LOCAL_CODE_LIFETIME_MS), { state: "ended", reason: "expired" });
  });

  it("a_new_request_replaces_the_old_code", () => {
    const codes = new LocalCodes();
    codes.open(request(1), 0n, "123 456");
    codes.open(request(1), 1n, "234 567");
    // The old code is not a guess at the new one: no try is counted.
    assert.deepStrictEqual(codes.allow("123 456", 2n), { ok: false, refusal: "replaced" });
    assert.isTrue(codes.allow("234 567", 2n).ok);
    // Another browser's request replaces this one, which then says so.
    codes.open(request(2), 3n, "345 678");
    assert.deepStrictEqual(codes.check(request(1).publicKey, 4n), { state: "ended", reason: "replaced" });
    assert.deepStrictEqual(codes.allow("234 567", 4n), { ok: false, refusal: "replaced" });
  });

  it("a_check_answers_only_the_key_that_asked", () => {
    const codes = new LocalCodes();
    codes.open(request(1), 0n, "123 456");
    const answer = codes.allow("123 456", 1n);
    if (answer.ok) codes.allowed(answer.entry, "d1", CHALLENGE);
    assert.deepStrictEqual(codes.check(request(2).publicKey, 2n), { state: "ended", reason: "unknown" });
  });
});

/** The extension on loopback: its own origin, the host's loopback address. */
const fromExtension = (host: TestHost, body: unknown, origin = EXTENSION) =>
  send(host, "POST", "/api/v1/pairing/local", { origin, host: LOOPBACK }, body);

const openBody = (seed: number) => ({
  publicKey: publicJwk(key(seed).scalar),
  label: "Chrome on this computer",
  model: "Chrome",
  sessionExpiration: "never",
});

const checkBody = (seed: number) => ({ check: true, publicKey: publicJwk(key(seed).scalar) });

const allow = (host: TestHost, code: string) => send(host, "POST", "/api/v1/pairing/local/allow", local(host), { code });

describe("POST /api/v1/pairing/local without an alert: cupola allow", () => {
  it("the_right_code_connects_the_browser_without_further_input", async () => {
    const host = await fixture();
    try {
      const opened = await fromExtension(host, openBody(1));
      assert.strictEqual(opened.status, 202, opened.text);
      const code = text(at(opened.json, "code"));
      assert.match(code, /^[0-9]{3} [0-9]{3}$/);
      assert.strictEqual(at(opened.json, "command"), `cupola allow ${code}`);
      assert.strictEqual(at(opened.json, "approval"), "command");
      assert.strictEqual(at(opened.json, "fingerprint"), keyFingerprint(publicJwk(key(1).scalar)));
      assert.isString(at(opened.json, "hostKey"));
      const expiresAtMs = Number(at(opened.json, "expiresAtMs"));
      assert.approximately(expiresAtMs - Date.now(), 600_000, 10_000);

      const waiting = await fromExtension(host, checkBody(1));
      assert.strictEqual(waiting.status, 202);
      assert.strictEqual(at(waiting.json, "state"), "waiting");

      const allowed = await allow(host, code.replace(" ", ""));
      assert.strictEqual(allowed.status, 200, allowed.text);
      assert.strictEqual(at(allowed.json, "label"), "Chrome on this computer");
      assert.strictEqual(at(allowed.json, "model"), "Chrome");
      assert.strictEqual(at(allowed.json, "fingerprint"), at(opened.json, "fingerprint"));

      const checked = await fromExtension(host, checkBody(1));
      assert.strictEqual(checked.status, 200, checked.text);
      const deviceId = text(at(checked.json, "claim", "deviceId"));
      assert.strictEqual(at(allowed.json, "deviceId"), deviceId);
      assert.strictEqual(at(checked.json, "claim", "challenge", "origin"), `http://${LOOPBACK}`);
      // The browser signs the claim's challenge, as after any pairing; already confirmed, so at once.
      const session = await send(
        host,
        "POST",
        "/api/v1/pairing/session",
        { origin: EXTENSION, host: LOOPBACK },
        signedChallenge(key(1), deviceId, at(checked.json, "claim", "challenge")),
      );
      assert.strictEqual(session.status, 200, session.text);
      assert.strictEqual(at(session.json, "deviceId"), deviceId);
      assert.deepStrictEqual((await storedDevices(host)).map((device) => device.id), [deviceId]);

      // Reuse is refused.
      const again = await allow(host, code);
      assert.strictEqual(again.status, 410);
      assert.strictEqual(at(again.json, "error"), "local_code_used");
    } finally {
      await host.close();
    }
  });

  it("three_wrong_codes_end_the_request_and_the_right_one_then_fails", async () => {
    const host = await fixture();
    try {
      const opened = await fromExtension(host, openBody(1));
      const code = text(at(opened.json, "code"));
      const wrong = code === "000 000" ? "111 111" : "000 000";
      for (let left = 2; left >= 0; left -= 1) {
        const answer = await allow(host, wrong);
        assert.strictEqual(answer.status, 403);
        assert.deepStrictEqual(answer.json, { error: "local_code_mismatch", triesLeft: left });
      }
      const late = await allow(host, code);
      assert.strictEqual(late.status, 410);
      assert.strictEqual(at(late.json, "error"), "local_code_ended");
      const checked = await fromExtension(host, checkBody(1));
      assert.strictEqual(checked.status, 410);
      assert.deepStrictEqual(checked.json, { state: "ended", reason: "tooManyTries" });
      assert.deepStrictEqual(await storedDevices(host), []);
    } finally {
      await host.close();
    }
  });

  it("a_reload_replaces_the_code_and_the_old_one_stops_working", async () => {
    const host = await fixture();
    try {
      const first = text(at((await fromExtension(host, openBody(1))).json, "code"));
      const second = text(at((await fromExtension(host, openBody(1))).json, "code"));
      assert.notStrictEqual(first, second);
      const old = await allow(host, first);
      assert.strictEqual(old.status, 410);
      assert.strictEqual(at(old.json, "error"), "local_code_replaced");
      assert.strictEqual((await allow(host, second)).status, 200);
      // A reload after the owner allowed it gets the same claim back, not a new code.
      const reloaded = await fromExtension(host, openBody(1));
      assert.strictEqual(reloaded.status, 200, reloaded.text);
      assert.strictEqual(at(reloaded.json, "state"), "allowed");
      assert.isString(at(reloaded.json, "claim", "deviceId"));
    } finally {
      await host.close();
    }
  });

  it("only_an_allowed_extension_on_loopback_may_open_a_request", async () => {
    const host = await fixture({ config: { extensionIds: [OTHER_ID.replace("a", "b")] } });
    try {
      // Another extension, and a web page, are refused by the origin check.
      for (const origin of [`chrome-extension://${OTHER_ID}`, "https://evil.example", `http://${LOOPBACK}`]) {
        const refused = await fromExtension(host, openBody(1), origin);
        assert.strictEqual(refused.status, 403, `${origin}: ${refused.text}`);
      }
      // No Origin at all (curl) is refused the same way.
      const bare = await send(host, "POST", "/api/v1/pairing/local", { host: LOOPBACK }, openBody(1));
      assert.strictEqual(bare.status, 403);
      // The phone's origin is trusted, but not on loopback: not offered.
      const phone = await send(host, "POST", "/api/v1/pairing/local", { origin: host.config.publicOrigin }, openBody(1));
      assert.strictEqual(phone.status, 404);
      // An ID from config.json's extensionIds may.
      const configured = await fromExtension(host, openBody(1), `chrome-extension://${OTHER_ID.replace("a", "b")}`);
      assert.strictEqual(configured.status, 202, configured.text);
      // Nothing but the owner's terminal approves: not the extension, not a web page.
      const code = text(at(configured.json, "code"));
      for (const origin of [EXTENSION, "https://evil.example"]) {
        const approved = await send(host, "POST", "/api/v1/pairing/local/allow", { origin, host: LOOPBACK }, { code });
        assert.isAtLeast(approved.status, 401, approved.text);
        assert.isAtMost(approved.status, 403, approved.text);
      }
      assert.strictEqual(at((await fromExtension(host, checkBody(1))).json, "state"), "waiting");
      assert.strictEqual((await allow(host, code)).status, 200);
    } finally {
      await host.close();
    }
  });

  it("with_no_request_the_command_says_so", async () => {
    const host = await fixture();
    try {
      const none = await allow(host, "123 456");
      assert.strictEqual(none.status, 404);
      assert.strictEqual(at(none.json, "error"), "no_local_request");
      assert.strictEqual((await allow(host, "x")).status, 400);
    } finally {
      await host.close();
    }
  });
});

describe("POST /api/v1/pairing/local: the alert or the command", () => {
  /** A host started with `WONDER_LOCAL_APPROVAL_BIN` set to `program` (read when the routes are added). */
  async function withApproval(program: string, body: (host: TestHost) => Promise<void>): Promise<void> {
    const before = process.env["WONDER_LOCAL_APPROVAL_BIN"];
    process.env["WONDER_LOCAL_APPROVAL_BIN"] = program;
    let host: TestHost;
    try {
      host = await fixture();
    } finally {
      if (before === undefined) delete process.env["WONDER_LOCAL_APPROVAL_BIN"];
      else process.env["WONDER_LOCAL_APPROVAL_BIN"] = before;
    }
    try {
      await body(host);
    } finally {
      await host.close();
    }
  }

  it("cupola_app_s_alert_stays_the_way_when_its_helper_runs", { timeout: 20_000 }, async () => {
    // `true` stands in for the alert's Allow (/bin/true on Linux; macOS ships only /usr/bin/true).
    const allowProgram = ["/bin/true", "/usr/bin/true"].find((path) => NodeFs.existsSync(path));
    assert.isDefined(allowProgram, "no `true` program in /bin or /usr/bin");
    await withApproval(allowProgram!, async (host) => {
      const opened = await fromExtension(host, openBody(1));
      assert.strictEqual(opened.status, 200, opened.text);
      assert.strictEqual(at(opened.json, "approval"), "alert");
      assert.isUndefined(at(opened.json, "code"));
      const deviceId = text(at(opened.json, "claim", "deviceId"));
      const challenge = at(opened.json, "claim", "challenge");
      const signed = signedChallenge(key(1), deviceId, challenge);
      let status = 409;
      for (let tries = 0; status === 409 && tries < 100; tries += 1) {
        status = (await send(host, "POST", "/api/v1/pairing/session", { origin: EXTENSION, host: LOOPBACK }, signed)).status;
        if (status === 409) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.strictEqual(status, 200);
    });
  });

  it("a_missing_alert_helper_falls_back_to_the_command", async () => {
    await withApproval("/nonexistent/cupola-ask-allow", async (host) => {
      const opened = await fromExtension(host, openBody(1));
      assert.strictEqual(opened.status, 202, opened.text);
      assert.strictEqual(at(opened.json, "approval"), "command");
    });
  });
});
