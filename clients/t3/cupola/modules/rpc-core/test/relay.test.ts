/**
 * The relay address serves only the sealed socket (crates/wonderd/src/relay.rs `refuses`, applied
 * first in lib.rs require_loopback_capability). The relay itself is not ported, so the test host
 * provides `RelayRoute` as the `relay` unit will. These are the halves of the Rust tests that
 * test/host.test.ts and test/auth.test.ts had to leave out with the relay off:
 * rpc/tests.rs rpc_over_the_relay_address_is_sealed_or_refused (the plaintext refusals) and
 * lan.rs loopback_requests_present_only_their_own_routes_origin (the relay-address 404s).
 */
import { assert, describe, it } from "@effect/vitest";

import * as RpcCore from "../src/index.ts";
import { makeTestHost, TEST_CAPABILITY, TEST_ORIGIN } from "../src/testing.ts";

const RELAY = "https://r-k7x2q.getcupola.app";
const UPGRADE = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==",
};
const cookie = { cookie: "__Host-wonder_session=session-token" };

describe("the relay address (crates/wonderd/src/relay.rs)", () => {
  it("rpc_over_the_relay_address_is_sealed_or_refused (plaintext on the relay address)", async () => {
    const host = await makeTestHost({ modules: [RpcCore.layer], relayOrigin: RELAY });
    try {
      // Plaintext RPC is refused on the relay address however it is named.
      for (const named of ["r-k7x2q.getcupola.app", "R-K7X2Q.getcupola.app.:443"]) {
        const refused = await host.request({
          method: "GET",
          path: "/api/v1/rpc",
          headers: { ...UPGRADE, ...cookie, origin: RELAY, host: named },
        });
        assert.strictEqual(refused.status, 404, named);
        assert.strictEqual(refused.text, "");
        assert.strictEqual(refused.headers["cache-control"], "no-store");
      }
      // An Origin naming the relay is enough, whatever Host the edge sent.
      const byOrigin = await host.request({
        method: "GET",
        path: "/api/v1/rpc",
        headers: { ...UPGRADE, ...cookie, origin: RELAY },
      });
      assert.strictEqual(byOrigin.status, 404);
      // Every other route is refused there too, the owner's capability included.
      for (const path of ["/api/v1/host/status", "/healthz", "/api/v1/pairing/claim", "/pair"]) {
        const refused = await host.request({
          method: "GET",
          path,
          headers: { host: "r-k7x2q.getcupola.app", "x-wonder-loopback-capability": TEST_CAPABILITY },
        });
        assert.strictEqual(refused.status, 404, path);
      }
      // The same paths are still served on the other routes.
      const elsewhere = await host.request({ method: "GET", path: "/api/v1/sync/checkpoint", headers: { host: "wonder.example.ts.net" } });
      assert.strictEqual(elsewhere.status, 401);
      assert.strictEqual(elsewhere.text, "Cupola session required");
    } finally {
      await host.close();
    }
  });

  it("the sealed socket is the one path the relay address serves, for the relay's own origin", async () => {
    const host = await makeTestHost({ modules: [RpcCore.layer], relayOrigin: RELAY });
    try {
      const sealed = (headers: Record<string, string>) =>
        host.request({ method: "GET", path: "/api/v1/rpc/sealed", headers: { ...UPGRADE, ...headers } });
      // Past the middleware: only the in-process request's missing upgrade state stops it.
      assert.strictEqual((await sealed({ origin: RELAY, host: "r-k7x2q.getcupola.app" })).status, 426);
      // The relay origin is trusted only on the relay address, and the other origins only off it.
      const offRelay = await sealed({ origin: RELAY, host: "wonder.example.ts.net" });
      assert.strictEqual(offRelay.status, 403);
      assert.strictEqual(offRelay.text, "origin rejected");
      const onRelay = await sealed({ origin: TEST_ORIGIN, host: "r-k7x2q.getcupola.app" });
      assert.strictEqual(onRelay.status, 403);
      assert.strictEqual((await sealed({ origin: TEST_ORIGIN, host: "wonder.example.ts.net" })).status, 426);
      assert.strictEqual((await sealed({ origin: "https://evil.example", host: "r-k7x2q.getcupola.app" })).status, 403);
    } finally {
      await host.close();
    }
  });

  it("a call from inside a sealed channel is not refused for naming the relay address", async () => {
    const host = await makeTestHost({ modules: [RpcCore.layer], relayOrigin: RELAY });
    try {
      const request = {
        method: "GET",
        path: "/api/v1/sync/checkpoint",
        headers: { host: "r-k7x2q.getcupola.app", origin: RELAY, ...cookie },
      };
      assert.strictEqual((await host.request(request)).status, 404);
      // Decrypted here, so the relay's path rule does not apply; the session is still checked.
      const inside = await host.request({ ...request, sealedCall: true });
      assert.strictEqual(inside.status, 401);
      assert.strictEqual(inside.text, "Cupola session required");
    } finally {
      await host.close();
    }
  });
});
