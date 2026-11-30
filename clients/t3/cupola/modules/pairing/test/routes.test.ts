// @effect-diagnostics nodeBuiltinImport:off -- rewrites the tunnel's status log while the host runs.
/**
 * The pairing tests of crates/wonderd/src/lib.rs `mod tests`, each under its Rust name, against the
 * routes of this module on a test host.
 */
import * as FS from "node:fs";

import * as RpcCore from "@cupola/module-rpc-core";
import { HostKeyFile, State } from "@cupola/module-rpc-core";
import { makeTestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { layer as devicesLayer } from "../../devices/src/index.ts";
import { layer as pairingLayer, MAX_PUBLIC_PAIRING_BODY_BYTES, validDeviceLabel } from "../src/index.ts";
import { HOST_PROOF_LIMIT, HOST_PROOF_WINDOW_MS, HostPairingState, nowMs } from "@cupola/module-rpc-core/pairingState";
import {
  asDevice,
  at,
  claimBody,
  fixture,
  key,
  local,
  pairPhone,
  phoneCode,
  send,
  signedChallenge,
  signedFields,
  statusLog,
  storedDevices,
  text,
} from "./routeHelpers.ts";

describe("crates/wonderd/src/lib.rs mod tests: pairing", () => {
  // `pair --route home` gets a link on a home address that answers now, or the reason it cannot.
  it("pairing_offer_on_the_home_network_uses_a_serving_home_address", async () => {
    // `state.home_routes`, which the test replaces while the host runs.
    const home: { origins: ReadonlyArray<string>; pin: string | undefined } = { origins: [], pin: undefined };
    const homeRoutes = Layer.succeed(
      State.HomeRoutes,
      State.HomeRoutes.of({
        origins: Effect.sync(() => home.origins),
        hostKeyPin: Effect.sync(() => Option.fromUndefinedOr(home.pin)),
      }),
    );
    const host = await makeTestHost({
      modules: [RpcCore.layer, pairingLayer.pipe(Layer.provide(homeRoutes))],
      config: { publicOrigin: "https://studio.example.ts.net" },
    });
    try {
      const offers = (body: unknown) => send(host, "POST", "/api/v1/pairing/offers", local(host), body);
      const unavailable = await offers({ route: "home" });
      assert.strictEqual(unavailable.status, 503, unavailable.text);
      const pin = (await host.run(HostKeyFile.hostKey(host.config.dataDir))).pin();
      home.origins = ["https://192.168.1.20:3778"];
      home.pin = pin;
      const offer = await offers({ route: "home" });
      assert.strictEqual(offer.status, 201, offer.text);
      const url = text(at(offer.json, "url"));
      assert.isTrue(url.startsWith("https://192.168.1.20:3778/pair#"), url);
      assert.include(url, `hostKey=${pin}`);
      assert.strictEqual((await offers({ route: "relay" })).status, 400);
    } finally {
      await host.close();
    }
  });

  // The pairing routes take requests from anyone who can reach the host, so they read small
  // bodies only; their real payloads are a few hundred bytes.
  it("unauthenticated_pairing_routes_refuse_large_bodies", async () => {
    const host = await fixture();
    try {
      for (const path of [
        "/api/v1/pairing/claim",
        "/api/v1/pairing/code",
        "/api/v1/pairing/session",
        "/api/v1/pairing/session/refresh-challenge",
      ]) {
        const padding = "x".repeat(MAX_PUBLIC_PAIRING_BODY_BYTES);
        const response = await host.request({
          method: "POST",
          path,
          headers: { origin: host.config.publicOrigin, "content-type": "application/json" },
          body: `{"padding":"${padding}"}`,
        });
        assert.strictEqual(response.status, 413, path);
      }
    } finally {
      await host.close();
    }
  });

  // The Rust test calls `pairing_offer_response` with and without an origin; here the route does.
  it("pairing_offer_response_requires_a_ready_public_origin", async () => {
    const starting = await fixture({ config: { publicOrigin: "https://wonder.invalid" } });
    try {
      const response = await send(starting, "POST", "/api/v1/pairing/offers", local(starting), null);
      assert.strictEqual(response.status, 503);
      assert.strictEqual(
        response.text,
        "This computer's connection address isn't ready yet. Check `cupola status`.",
      );
    } finally {
      await starting.close();
    }

    const ready = await fixture({ config: { publicOrigin: "https://wonder.example.ts.net" } });
    try {
      const response = await send(ready, "POST", "/api/v1/pairing/offers", local(ready), null);
      assert.strictEqual(response.status, 201);
      assert.strictEqual(response.headers["cache-control"], "no-store");
      assert.isTrue(text(at(response.json, "url")).startsWith("https://wonder.example.ts.net/pair#"));
    } finally {
      await ready.close();
    }
  });

  it("host_proofs_are_bounded_per_route_origin", () => {
    const pairing = new HostPairingState();
    const home = "https://192.168.1.20:3778";
    const tailnet = "https://wonder.example.ts.net";
    for (let proof = 0; proof < HOST_PROOF_LIMIT; proof += 1) {
      assert.isTrue(pairing.allowHostProof(home, 1_000n));
    }
    assert.isFalse(pairing.allowHostProof(home, 1_000n));
    // A flood on the home network leaves the other route alone.
    assert.isTrue(pairing.allowHostProof(tailnet, 1_000n));
    assert.isTrue(pairing.allowHostProof(home, 1_000n + HOST_PROOF_WINDOW_MS));
  });

  // `default_session_expiration()` is "1d": a claim that names no expiration gets a session of one day.
  it("pairing_defaults_to_a_bounded_session", async () => {
    const host = await fixture();
    try {
      const offer = await send(host, "POST", "/api/v1/pairing/offers", local(host), null);
      assert.strictEqual(offer.status, 201);
      const { sessionExpiration: _unnamed, ...body } = claimBody(at(offer.json, "humanCode"), key(41), "Phone");
      const before = await host.run(nowMs);
      const claim = await send(host, "POST", "/api/v1/pairing/code", { origin: host.config.publicOrigin }, body);
      const after = await host.run(nowMs);
      assert.strictEqual(claim.status, 200, claim.text);
      const pending = await host.run(host.pairing.use((state) => state.protocol.pendingEnrollments(after)));
      const expires = Option.getOrUndefined(pending[0]?.sessionExpiresAtMs ?? Option.none());
      const day = 24n * 60n * 60n * 1000n;
      assert.isTrue(
        expires !== undefined && expires >= before + day && expires <= after + day,
        `the session ends at ${expires}`,
      );
    } finally {
      await host.close();
    }
  });

  it("device_labels_are_bounded_and_human_readable", () => {
    assert.isTrue(validDeviceLabel("Phone"));
    assert.isTrue(validDeviceLabel("  My iPhone  "));
    assert.isFalse(validDeviceLabel(""));
    assert.isFalse(validDeviceLabel("\n"));
    assert.isFalse(validDeviceLabel("x".repeat(161)));
  });
  // Not a Rust test (Cupola-only): Settings → Connections → Phones and browsers in Cupola for
  // Chrome pairs, approves and removes devices through the devices module's routes for a paired
  // device, which hand the request to the routes above as the owner. Only a paired device may use
  // them; approving and removing are signed with its key.
  it("only a paired device pairs, approves and removes through the device routes", async () => {
    const host = await fixture({ config: { publicOrigin: "https://wonder.example.ts.net" } });
    try {
      const origin = host.config.publicOrigin;
      const unpaired = { origin };
      // Nobody without a paired device's session reaches any of them.
      for (const [method, path] of [
        ["POST", "/api/v1/devices/pairing/offers"],
        ["GET", "/api/v1/devices/pairing/pending"],
        ["POST", "/api/v1/devices/pairing/offers/offer/cancel"],
        ["POST", "/api/v1/devices/pairing/pending/device/confirm"],
        ["POST", "/api/v1/devices/pairing/pending/device/reject"],
        ["POST", "/api/v1/devices/pairing/allow"],
        ["POST", "/api/v1/devices/device/remove"],
      ] as const) {
        const refused = await send(host, method, path, unpaired, method === "GET" ? null : { code: "123456" });
        assert.strictEqual(refused.status, 401, `${method} ${path}: ${refused.text}`);
      }
      // A forged session is no better.
      const forged = await send(host, "POST", "/api/v1/devices/pairing/offers", { ...unpaired, cookie: "__Host-wonder_session=x", "x-wonder-csrf": "y" }, null);
      assert.strictEqual(forged.status, 401, forged.text);

      const browser = await pairPhone(host, 51, "Chrome on Mac", "Chrome");
      const offer = await send(host, "POST", "/api/v1/devices/pairing/offers", asDevice(host, browser), null);
      assert.strictEqual(offer.status, 201, offer.text);
      assert.strictEqual(offer.headers["cache-control"], "no-store");
      assert.strictEqual(at(offer.json, "network"), "main");
      assert.isTrue(text(at(offer.json, "url")).startsWith(`${origin}/pair#`));
      const claim = await send(host, "POST", "/api/v1/pairing/code", { origin }, claimBody(at(offer.json, "humanCode"), key(52), "Sam's iPhone", "iPhone"));
      assert.strictEqual(claim.status, 200, claim.text);
      const phoneId = text(at(claim.json, "deviceId"));
      const pending = await send(host, "GET", "/api/v1/devices/pairing/pending", asDevice(host, browser), null);
      assert.strictEqual(pending.status, 200, pending.text);
      const waiting = (pending.json as ReadonlyArray<unknown>).find((entry) => at(entry, "deviceId") === phoneId);
      assert.strictEqual(at(waiting, "label"), "Sam's iPhone", pending.text);

      const confirmPath = `/api/v1/devices/pairing/pending/${phoneId}/confirm`;
      const code = phoneCode(at(claim.json, "challenge"));
      // Unsigned, or signed over another code, is refused before the pairing route sees it.
      const unsigned = await send(host, "POST", confirmPath, asDevice(host, browser), { code });
      assert.strictEqual(unsigned.status, 401, unsigned.text);
      const wrongCode = code === "000000" ? "111111" : "000000";
      const mismatch = await send(host, "POST", confirmPath, asDevice(host, browser), {
        code: wrongCode,
        ...(await signedFields(host, browser, "pairing.confirm", confirmPath, [wrongCode], "confirm-wrong")),
      });
      assert.strictEqual(mismatch.status, 403, mismatch.text);
      assert.strictEqual(at(mismatch.json, "error"), "verification_mismatch");
      const resigned = await send(host, "POST", confirmPath, asDevice(host, browser), {
        code,
        ...(await signedFields(host, browser, "pairing.confirm", confirmPath, [wrongCode], "confirm-other")),
      });
      assert.strictEqual(resigned.status, 401, resigned.text);
      const confirmed = await send(host, "POST", confirmPath, asDevice(host, browser), {
        code,
        ...(await signedFields(host, browser, "pairing.confirm", confirmPath, [code], "confirm-right")),
      });
      assert.strictEqual(confirmed.status, 204, confirmed.text);
      assert.isTrue((await storedDevices(host)).some((device) => device.id === phoneId && Option.isNone(device.revokedAt)));

      // Remove: signed by the paired device, once.
      const removePath = `/api/v1/devices/${phoneId}/remove`;
      const removeFields = await signedFields(host, browser, "device.remove", removePath, [], "remove-phone");
      assert.strictEqual((await send(host, "POST", removePath, asDevice(host, browser), {})).status, 401);
      const removed = await send(host, "POST", removePath, asDevice(host, browser), removeFields);
      assert.strictEqual(removed.status, 204, removed.text);
      assert.isTrue((await storedDevices(host)).some((device) => device.id === phoneId && Option.isSome(device.revokedAt)));
      const replayed = await send(host, "POST", removePath, asDevice(host, browser), removeFields);
      assert.strictEqual(replayed.status, 401, replayed.text);

      // Allow (`cupola allow CODE`) with no browser waiting: the pairing route's own answer, once signed.
      const allowPath = "/api/v1/devices/pairing/allow";
      assert.strictEqual((await send(host, "POST", allowPath, asDevice(host, browser), { code: "123456" })).status, 401);
      const allow = await send(host, "POST", allowPath, asDevice(host, browser), {
        code: "123456",
        ...(await signedFields(host, browser, "pairing.allow", allowPath, ["123456"], "allow-none")),
      });
      assert.strictEqual(allow.status, 404, allow.text);
      assert.strictEqual(at(allow.json, "error"), "no_local_request");
    } finally {
      await host.close();
    }
  });
  // Not a Rust test (Cupola-only): a paired device's offer is `cupola pair` with no `--route`: the
  // main route's link, or same Wi-Fi while the main route has no address, or why neither works.
  it("a paired device's offer falls back to the home network as cupola pair does", async () => {
    const TAILNET = "https://wonder.example.ts.net";
    const log = statusLog(`{"state":"ready","origin":"${TAILNET}"}`);
    const home: { origins: ReadonlyArray<string> } = { origins: [] };
    const homeRoutes = Layer.succeed(
      State.HomeRoutes,
      State.HomeRoutes.of({ origins: Effect.sync(() => home.origins), hostKeyPin: Effect.succeedNone }),
    );
    const host = await makeTestHost({
      modules: [RpcCore.layer, pairingLayer.pipe(Layer.provide(homeRoutes)), devicesLayer],
      config: { publicOriginFile: log.path },
    });
    try {
      const offer = await send(host, "POST", "/api/v1/pairing/offers", local(host), null);
      assert.strictEqual(offer.status, 201, offer.text);
      const claim = await send(host, "POST", "/api/v1/pairing/code", { origin: TAILNET }, claimBody(at(offer.json, "humanCode"), key(61), "Chrome on Mac", "Chrome"));
      assert.strictEqual(claim.status, 200, claim.text);
      const id = text(at(claim.json, "deviceId"));
      const challenge = at(claim.json, "challenge");
      assert.strictEqual((await send(host, "POST", `/api/v1/pairing/pending/${id}/confirm`, local(host), { code: phoneCode(challenge) })).status, 204);
      const session = await send(host, "POST", "/api/v1/pairing/session", { origin: TAILNET }, signedChallenge(key(61), id, challenge));
      assert.strictEqual(session.status, 200, session.text);
      const cookie = `__Host-wonder_session=${text(at(session.json, "sessionToken"))}`;
      const csrf = text(at(session.json, "csrfToken"));
      // The tunnel goes away: the main route has no address now. The browser still asks from
      // inside its sealed channel on loopback, as Cupola for Chrome does.
      FS.writeFileSync(log.path, `{"state":"starting"}`);
      const offerFromBrowser = () =>
        host.request({
          method: "POST",
          path: "/api/v1/devices/pairing/offers",
          headers: { origin: "http://127.0.0.1:3777", cookie, "x-wonder-csrf": csrf },
          sealedCall: true,
        });
      const neither = await offerFromBrowser();
      assert.strictEqual(neither.status, 503, neither.text);
      assert.include(neither.text, "same Wi-Fi");
      home.origins = ["https://192.168.1.20:3778"];
      const onWifi = await offerFromBrowser();
      assert.strictEqual(onWifi.status, 201, onWifi.text);
      assert.strictEqual(at(onWifi.json, "network"), "home");
      assert.isTrue(text(at(onWifi.json, "url")).startsWith("https://192.168.1.20:3778/pair#"));
    } finally {
      await host.close();
      log.remove();
    }
  });
});
