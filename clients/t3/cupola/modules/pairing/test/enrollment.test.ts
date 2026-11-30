/**
 * crates/wonderd/src/enrollment_tests.rs, each test under its Rust name. The routes that rename,
 * revoke and forget a device are the `devices` group's and are not ported yet, so the steps that
 * call them are left out where the comment says so.
 */
import { Origins, Router } from "@cupola/module-rpc-core";
import { idPrefix, pairingRefusalReason } from "@cupola/module-rpc-core/refusals";
import { type TestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import { verificationCode, verificationCodeDisplay } from "@cupola/api/protocol";
import {
  MAX_VERIFICATION_ATTEMPTS,
  normalizedEnrollmentCode,
  nowMs,
  PAIRING_CODE_MISMATCH,
  PAIRING_CODE_WITHDRAWN,
} from "@cupola/module-rpc-core/pairingState";
import {
  at,
  call,
  claimBody,
  fixture,
  key,
  local,
  pairPhone,
  phoneCode,
  send,
  signedChallenge,
  statusLog,
  storedDevices,
  text,
} from "./routeHelpers.ts";
import { type SigningKey } from "../../../api/test/helpers.ts";

const deviceIds = async (host: TestHost): Promise<Array<string>> =>
  (await storedDevices(host)).map((device) => device.id);

const isRevoked = async (host: TestHost, id: string): Promise<boolean> => {
  const device = (await storedDevices(host)).find((stored) => stored.id === id);
  return device === undefined ? assert.fail(`no device ${id}`) : Option.isSome(device.revokedAt);
};

/**
 * crates/wonderd/src/enrollment_tests.rs pair_and_confirm. Pairs `signingKey` through the
 * human-code flow and confirms it on the computer, returning the new device id.
 */
async function pairAndConfirm(host: TestHost, signingKey: SigningKey, label: string): Promise<string> {
  const offer = await call(host, "/api/v1/pairing/offers", null, true);
  assert.strictEqual(offer.status, 201);
  const claim = await call(
    host,
    "/api/v1/pairing/code",
    claimBody(at(offer.json, "humanCode"), signingKey, label),
    false,
  );
  assert.strictEqual(claim.status, 200);
  const id = text(at(claim.json, "deviceId"));
  const confirmation = { code: phoneCode(at(claim.json, "challenge")) };
  assert.strictEqual((await call(host, `/api/v1/pairing/pending/${id}/confirm`, confirmation, true)).status, 204);
  return id;
}

describe("crates/wonderd/src/enrollment_tests.rs", () => {
  it("enrollment_requires_local_confirmation_and_revoke_blocks_renewal", async () => {
    const host = await fixture();
    try {
      const signingKey = key(7);
      const offer = await call(host, "/api/v1/pairing/offers", null, true);
      assert.strictEqual(offer.status, 201);
      const body = claimBody(at(offer.json, "humanCode"), signingKey, "Test iPhone");
      const claim = await call(host, "/api/v1/pairing/code", body, false);
      assert.strictEqual(claim.status, 200);
      const id = text(at(claim.json, "deviceId"));
      assert.notInclude(await deviceIds(host), id);
      assert.strictEqual((await call(host, "/api/v1/pairing/code", body, false)).status, 410);
      const challenge = at(claim.json, "challenge");
      const signed = signedChallenge(signingKey, id, challenge);
      assert.strictEqual((await call(host, "/api/v1/pairing/session", signed, false)).status, 409);
      assert.strictEqual(
        (await call(host, "/api/v1/pairing/session/refresh-challenge", { deviceId: id }, false)).status,
        409,
      );
      const confirmation = { code: phoneCode(challenge) };
      const confirm = `/api/v1/pairing/pending/${id}/confirm`;
      assert.strictEqual((await call(host, confirm, null, false)).status, 403);
      const sql = (statement: string): Promise<void> =>
        host.run(
          Effect.gen(function* () {
            const client = yield* SqlClient.SqlClient;
            yield* Effect.orDie(client.unsafe(statement));
          }),
        );
      await sql(
        "CREATE TRIGGER fail_confirmation BEFORE INSERT ON cupola_devices BEGIN SELECT RAISE(ABORT, 'test storage failure'); END",
      );
      assert.strictEqual((await call(host, confirm, confirmation, true)).status, 500);
      assert.strictEqual((await call(host, "/api/v1/pairing/session", signed, false)).status, 409);
      await sql("DROP TRIGGER fail_confirmation");
      assert.strictEqual((await call(host, confirm, confirmation, true)).status, 204);
      assert.include(await deviceIds(host), id);
      const credential = await call(host, "/api/v1/pairing/session", signed, false);
      assert.strictEqual(credential.status, 200);
      const token = text(at(credential.json, "sessionToken"));
      const now = await host.run(nowMs);
      const verified = await host.run(
        host.pairing.use((state) => state.protocol.verifySession(token, Option.none(), now)),
      );
      assert.deepStrictEqual(verified, Result.succeed(id));
      // Not applicable: the owner's `POST /api/v1/devices/{id}/revoke` and what follows it (the
      // session and its stored row gone, renewal refused) need the `devices` revoke route, not ported yet.
    } finally {
      await host.close();
    }
  });

  // The verification code: six digits from the session transcript's SHA-256 (first 4 bytes,
  // big-endian, mod 10^6, zero-padded), shown `272 098`, typed with or without the space.
  it("verification_code_is_six_digits_of_the_transcript_digest", () => {
    // tests/oracle/crypto/pairing.json sessionTranscripts[0]: SHA-256 starts B36D1B62 = 3010272098.
    const challenge = {
      challengeId: "challenge-01",
      deviceId: "device-01",
      nonce: "nonce-01",
      origin: "https://wonder.example.ts.net",
      hostInstallationId: "install-1",
      offerId: "offer-ignored",
      issuedAtMs: 1000n,
      expiresAtMs: 61000n,
    };
    assert.strictEqual(verificationCode(challenge), "272098");
    assert.strictEqual(verificationCodeDisplay("272098"), "272 098");
    // Leading zeros are kept: a code is always six digits.
    assert.strictEqual(verificationCodeDisplay("004217"), "004 217");
    assert.strictEqual(normalizedEnrollmentCode("272 098"), "272098");
    assert.strictEqual(normalizedEnrollmentCode("272098"), "272098");
    assert.strictEqual(normalizedEnrollmentCode("272-098"), "272098");
    for (const never of ["", "27209", "2720981", "B36D1B62BB5F", "27a098", "２７２０９８", "272\t098"]) {
      assert.strictEqual(normalizedEnrollmentCode(never), undefined, never);
    }
  });

  // Six digits are safe only while guesses are few: the offer takes one claim, and the third
  // wrong code withdraws the offer and the phone's claim with it.
  it("three_wrong_codes_withdraw_the_offer_and_the_waiting_phone", async () => {
    const host = await fixture();
    try {
      assert.strictEqual(MAX_VERIFICATION_ATTEMPTS, 3);
      const signingKey = key(41);
      const offer = await call(host, "/api/v1/pairing/offers", null, true);
      assert.strictEqual(offer.status, 201);
      const body = claimBody(at(offer.json, "humanCode"), signingKey, "Guessing phone");
      const claim = await call(host, "/api/v1/pairing/code", body, false);
      assert.strictEqual(claim.status, 200);
      // One claim per offer: a second claimant cannot get a fresh challenge (and code) from it.
      assert.strictEqual((await call(host, "/api/v1/pairing/code", claimBody(at(offer.json, "humanCode"), key(42), "Second"), false)).status, 410);
      const id = text(at(claim.json, "deviceId"));
      const challenge = at(claim.json, "challenge");
      const code = phoneCode(challenge);
      const wrong = (n: number): string => ((Number(code) + n) % 1_000_000).toString().padStart(6, "0");
      const confirm = `/api/v1/pairing/pending/${id}/confirm`;
      // Two wrong codes (one not even a code) leave the phone pending.
      const first = await call(host, confirm, { code: wrong(1) }, true);
      assert.strictEqual(first.status, 403);
      assert.strictEqual(at(first.json, "error"), PAIRING_CODE_MISMATCH);
      const second = await call(host, confirm, { code: "12345" }, true);
      assert.strictEqual(second.status, 403);
      assert.strictEqual(at(second.json, "error"), PAIRING_CODE_MISMATCH);
      const pending = await send(host, "GET", "/api/v1/pairing/pending", local(host), null);
      assert.include(JSON.stringify(pending.json), id);
      // The third withdraws the request.
      const third = await call(host, confirm, { code: wrong(2) }, true);
      assert.strictEqual(third.status, 403);
      assert.strictEqual(at(third.json, "error"), PAIRING_CODE_WITHDRAWN);
      // The right code no longer connects it, the phone gets no session, and the offer is gone.
      const late = await call(host, confirm, { code }, true);
      assert.strictEqual(late.status, 404);
      assert.notInclude(await deviceIds(host), id);
      const after = await send(host, "GET", "/api/v1/pairing/pending", local(host), null);
      assert.notInclude(JSON.stringify(after.json), id);
      assert.notStrictEqual((await call(host, "/api/v1/pairing/session", signedChallenge(signingKey, id, challenge), false)).status, 200);
      assert.strictEqual((await call(host, "/api/v1/pairing/code", claimBody(at(offer.json, "humanCode"), key(43), "Third"), false)).status, 404);
    } finally {
      await host.close();
    }
  });

  // A phone paired over Tailscale keeps working over a second trusted route, and every challenge
  // names the origin the phone actually used.
  it("sessions_work_over_every_trusted_origin_and_challenges_echo_the_route", async () => {
    const TAILNET = "https://wonder.example.ts.net";
    const HOME = "https://wonder.example.com";
    const log = statusLog(
      `{"state":"ready","origin":"${TAILNET}","routes":[{"kind":"custom","origin":"${HOME}"}]}`,
    );
    const host = await fixture({ config: { publicOriginFile: log.path } });
    try {
      // Pair over the primary (Tailscale) origin, as the QR code says.
      const signingKey = key(9);
      const offer = await send(host, "POST", "/api/v1/pairing/offers", local(host), null);
      assert.strictEqual(offer.status, 201);
      const claim = await send(
        host,
        "POST",
        "/api/v1/pairing/code",
        { origin: TAILNET },
        claimBody(at(offer.json, "humanCode"), signingKey, "Test iPhone"),
      );
      assert.strictEqual(claim.status, 200);
      assert.strictEqual(at(claim.json, "challenge", "origin"), TAILNET);
      const id = text(at(claim.json, "deviceId"));
      const confirm = `/api/v1/pairing/pending/${id}/confirm`;
      // A mistyped code is refused as a mismatch and leaves the phone pending.
      const code = phoneCode(at(claim.json, "challenge"));
      const wrong = code === "000000" ? "000001" : "000000";
      const mistyped = await send(host, "POST", confirm, local(host), { code: wrong });
      assert.strictEqual(mistyped.status, 403);
      assert.strictEqual(at(mistyped.json, "error"), PAIRING_CODE_MISMATCH);
      // People type the phone's code as it shows it, `123 456`, or without the space.
      const typed = `${code.slice(0, 3)} ${code.slice(3)}`;
      assert.strictEqual((await send(host, "POST", confirm, local(host), { code: typed })).status, 204);
      const tailnetSession = await send(
        host,
        "POST",
        "/api/v1/pairing/session",
        { origin: TAILNET },
        signedChallenge(signingKey, id, at(claim.json, "challenge")),
      );
      assert.strictEqual(tailnetSession.status, 200);

      // Refresh the session over the home route: the challenge names that route, and a signature
      // over it yields a working session.
      const refresh = await send(
        host,
        "POST",
        "/api/v1/pairing/session/refresh-challenge",
        { origin: HOME },
        { deviceId: id },
      );
      assert.strictEqual(refresh.status, 200);
      assert.strictEqual(at(refresh.json, "origin"), HOME);
      const homeSession = await send(
        host,
        "POST",
        "/api/v1/pairing/session",
        { origin: HOME },
        signedChallenge(signingKey, id, refresh.json),
      );
      assert.strictEqual(homeSession.status, 200);

      // Both sessions work over both origins; each challenge echoes its origin.
      for (const session of [tailnetSession, homeSession]) {
        const cookie = `__Host-wonder_session=${text(at(session.json, "sessionToken"))}`;
        for (const origin of [TAILNET, HOME]) {
          const challenge = await send(host, "GET", "/api/v1/events/challenge", { origin, cookie }, null);
          assert.strictEqual(challenge.status, 200, origin);
          assert.strictEqual(at(challenge.json, "origin"), origin);
        }
      }

      // A GET without Origin is accepted only when Host names a member's host; the challenge
      // then names that member.
      const cookie = `__Host-wonder_session=${text(at(homeSession.json, "sessionToken"))}`;
      const byHost = await send(host, "GET", "/api/v1/events/challenge", { host: "wonder.example.com", cookie }, null);
      assert.strictEqual(byHost.status, 200);
      assert.strictEqual(at(byHost.json, "origin"), HOME);
      for (const named of ["evil.example", "wonder.example.com:443", "wonder.example.org"]) {
        const refused = await send(host, "GET", "/api/v1/events/challenge", { host: named, cookie }, null);
        assert.strictEqual(refused.status, 403, named);
      }

      // An unknown origin gets 403 on authenticated and pairing routes alike, and a non-GET
      // without Origin is refused even with a member's Host.
      for (const origin of ["https://evil.example", "http://wonder.example.com", "https://wonder.example.com:443"]) {
        const challenge = await send(host, "GET", "/api/v1/events/challenge", { origin, cookie }, null);
        assert.strictEqual(challenge.status, 403, origin);
        const renewal = await send(
          host,
          "POST",
          "/api/v1/pairing/session/refresh-challenge",
          { origin },
          { deviceId: id },
        );
        assert.strictEqual(renewal.status, 403, origin);
      }
      const withoutOrigin = await send(
        host,
        "POST",
        "/api/v1/pairing/session/refresh-challenge",
        { host: "wonder.example.com" },
        { deviceId: id },
      );
      assert.strictEqual(withoutOrigin.status, 403);

      // Pairing offers and MCP keep using the primary (Tailscale) origin only.
      const trusted = await host.run(
        Effect.gen(function* () {
          const router = yield* Router.HostRouter;
          return yield* router.trustedOrigins;
        }),
      );
      assert.strictEqual(Origins.primaryOrigin(trusted), TAILNET);
    } finally {
      await host.close();
      log.remove();
    }
  });

  // A paired phone can disconnect itself but not another paired device; the owner on this
  // computer can still disconnect any device.
  it("paired_device_revokes_only_itself_and_owner_revokes_any", async () => {
    const host = await fixture();
    try {
      const phoneA = await pairPhone(host, 11, "Phone A");
      const phoneB = await pairPhone(host, 12, "Phone B");
      const phoneC = await pairPhone(host, 13, "Phone C");
      // Not applicable: every revoke in this test (a phone's signed one for another device, for
      // an unknown one and for itself; the owner's) needs the `devices` revoke route, not ported yet.
      for (const phone of [phoneA, phoneB, phoneC]) assert.isFalse(await isRevoked(host, phone.id));
    } finally {
      await host.close();
    }
  });

  // Phones are all named "iPhone", so the device list carries the hardware model each one
  // reported. A malformed model is dropped, never refused.
  it("device_list_names_the_model_each_phone_reported", async () => {
    const host = await fixture();
    try {
      const reported = await pairPhone(host, 21, "iPhone", "iPhone17,2");
      const malformed = await pairPhone(host, 22, "iPhone", "iPhone<script>");
      const older = await pairPhone(host, 23, "iPhone");
      const devices = await send(host, "GET", "/api/v1/devices", local(host), null);
      assert.strictEqual(devices.status, 200);
      const list = Array.isArray(devices.json) ? devices.json : assert.fail("the list is an array");
      const model = (id: string): unknown => {
        const device: unknown = list.find((entry: unknown) => at(entry, "id") === id);
        return device === undefined ? assert.fail(`no device ${id}`) : at(device, "model");
      };
      assert.strictEqual(model(reported.id), "iPhone17,2");
      assert.isNull(model(malformed.id));
      assert.isNull(model(older.id));
    } finally {
      await host.close();
    }
  });

  // Cupola for Chrome claims with model "Chrome"; each device has a kind derived from the model
  // its claim sent, and a phone, including one too old to send a model, is still a phone.
  it("device_list_and_pending_claims_say_whether_each_device_is_a_phone_tablet_or_browser", async () => {
    const host = await fixture();
    try {
      const phone = await pairPhone(host, 31, "iPhone", "iPhone17,2");
      const tablet = await pairPhone(host, 32, "iPad", "iPad16,3");
      const browser = await pairPhone(host, 33, "Chrome on Linux", "Chrome");
      const older = await pairPhone(host, 34, "iPhone");
      const devices = await send(host, "GET", "/api/v1/devices", local(host), null);
      assert.strictEqual(devices.status, 200);
      const list = Array.isArray(devices.json) ? devices.json : assert.fail("the list is an array");
      const kind = (id: string): unknown => {
        const device: unknown = list.find((entry: unknown) => at(entry, "id") === id);
        return device === undefined ? assert.fail(`no device ${id}`) : at(device, "kind");
      };
      assert.strictEqual(kind(phone.id), "phone");
      assert.strictEqual(kind(tablet.id), "tablet");
      assert.strictEqual(kind(browser.id), "browser");
      assert.strictEqual(kind(older.id), "phone");

      // `cupola pair` reads the waiting device's kind to say "device" to a browser user before it connects.
      const offer = await send(host, "POST", "/api/v1/pairing/offers", local(host), null);
      assert.strictEqual(offer.status, 201);
      const claim = await send(
        host,
        "POST",
        "/api/v1/pairing/code",
        { origin: host.config.publicOrigin },
        claimBody(at(offer.json, "humanCode"), key(35), "Chrome on Linux", "Chrome"),
      );
      assert.strictEqual(claim.status, 200);
      const pending = await send(host, "GET", "/api/v1/pairing/pending", local(host), null);
      assert.strictEqual(pending.status, 200);
      assert.strictEqual(at(pending.json, 0, "kind"), "browser", pending.text);
    } finally {
      await host.close();
    }
  });

  it("refusal_log_names_an_id_prefix_without_untrusted_characters", () => {
    assert.strictEqual(idPrefix("0123456789abcdef"), "01234567…");
    assert.strictEqual(idPrefix("ab\ncd"), "abcd…");
    assert.strictEqual(idPrefix(""), "(none)");
    assert.strictEqual(pairingRefusalReason("BindingMismatch"), "device was revoked");
    assert.strictEqual(pairingRefusalReason("ConfirmationRequired"), undefined);
  });

  // Pairing the same phone again (same device key) replaces its row; a phone with a different
  // key is a different device. The replaced identity stops working.
  it("pairing_the_same_device_key_again_replaces_its_row", async () => {
    const host = await fixture();
    try {
      const phone = key(7);
      const baseline = await deviceIds(host);
      const first = await pairAndConfirm(host, phone, "iPhone");
      const second = await pairAndConfirm(host, phone, "iPhone");
      assert.notStrictEqual(first, second);
      assert.deepStrictEqual(
        (await deviceIds(host)).toSorted(),
        [...baseline, second].toSorted(),
        "re-pairing must leave one device row",
      );
      assert.notStrictEqual(
        (await call(host, "/api/v1/pairing/session/refresh-challenge", { deviceId: first }, false)).status,
        200,
        "the replaced identity must stop working",
      );

      const third = await pairAndConfirm(host, key(8), "iPad");
      assert.deepStrictEqual(
        (await deviceIds(host)).toSorted(),
        [...baseline, second, third].toSorted(),
        "a different key is a different device",
      );
    } finally {
      await host.close();
    }
  });
});
