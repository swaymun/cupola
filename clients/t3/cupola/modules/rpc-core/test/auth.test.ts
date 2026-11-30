/**
 * The origin and authentication tests of crates/wonderd/src/lib.rs `mod tests`, and the tests of
 * crates/wonderd/src/lan.rs `mod tests` that check the same middleware on the loopback listener.
 * Each carries its Rust name. Rows that need the relay tunnel on (`relay::refuses` reads the
 * `relay` group's status) are left out where the comment says so.
 */
import { verifyHostProof } from "@cupola/api/protocol";
import { assert, describe, it } from "@effect/vitest";

import { HostKeyFile, type Http, Origins, Router, State } from "../src/index.ts";
import { type TestHost } from "../src/testing.ts";
import { at, fixture, statusLog, text } from "./hostHelpers.ts";

const TAILNET = "https://wonder.example.ts.net";
const HOME = "https://192.168.1.20:3778";
const RELAY = "https://r-k7x2q.getcupola.app";
const ROUTES = `{"state":"ready","origin":"${TAILNET}","routes":[{"kind":"home","origin":"${HOME}"},{"kind":"relay","origin":"${RELAY}"}]}`;

const bare = (method: string, headers: Readonly<Record<string, string>>): Http.HostRequest => ({
  method,
  path: "/",
  query: undefined,
  headers,
  body: new Uint8Array(),
});

describe("crates/wonderd/src/lib.rs mod tests: origins and authentication", () => {
  it("same_host_get_without_origin_is_allowed_for_native_api", () => {
    assert.isTrue(Origins.matchesPublicOrigin(bare("GET", { host: "wonder.example" }), "https://wonder.example"));
    assert.isFalse(Origins.matchesPublicOrigin(bare("GET", { host: "127.0.0.1:3777" }), "https://wonder.example"));
    assert.isFalse(Origins.matchesPublicOrigin(bare("POST", { host: "wonder.example" }), "https://wonder.example"));
  });

  it("browser_pairing_link_gets_one_line_and_native_api_stays_authenticated", async () => {
    const host = await fixture();
    try {
      for (const [path, expected] of [
        ["/pair", 200],
        ["/", 404],
        ["/pair/style.css", 404],
        ["/sw.js", 404],
        ["/manifest.webmanifest", 404],
        ["/precache-manifest.json", 404],
        ["/assets/index.js", 404],
        ["/index.html", 404],
        ["/projects", 404],
      ] as const) {
        const response = await host.request({ method: "GET", path });
        assert.strictEqual(response.status, expected, path);
        assert.strictEqual(response.headers["cache-control"], "no-store");
        assert.isString(response.headers["content-security-policy"]);
        if (path === "/pair") {
          assert.isTrue(response.headers["content-type"]?.startsWith("text/plain"));
          assert.include(response.text, "Open Cupola on your iPhone or iPad");
          assert.notInclude(response.text, "<");
        }
      }
      const response = await host.request({ method: "GET", path: "/api/v1/projects" });
      assert.isFalse(response.status >= 200 && response.status <= 299);
      // Not applicable: `/api/v1/projects` answering the owner 200 is chat's route, T3's in the fork.
    } finally {
      await host.close();
    }
  });

  it("api_route_auth_policy_keeps_pairing_public_and_everything_else_protected", () => {
    assert.strictEqual(Router.routeAuth("/healthz"), "Public");
    assert.strictEqual(Router.routeAuth("/pair"), "Public");
    assert.strictEqual(Router.routeAuth("/"), "NotFound");
    assert.strictEqual(Router.routeAuth("/pair/style.css"), "NotFound");
    assert.strictEqual(Router.routeAuth("/assets/index.js"), "NotFound");
    assert.strictEqual(Router.routeAuth("/manifest.webmanifest"), "NotFound");
    assert.strictEqual(Router.routeAuth("/api/v1/pairing/claim"), "PublicPairing");
    assert.strictEqual(Router.routeAuth("/api/v1/pairing/code"), "PublicPairing");
    assert.strictEqual(Router.routeAuth("/api/v1/pairing/session"), "PublicPairing");
    assert.strictEqual(Router.routeAuth("/api/v1/pairing/session/refresh-challenge"), "PublicPairing");
    assert.strictEqual(Router.routeAuth("/api/v1/conversations/default/messages"), "ProtectedApi");
    assert.strictEqual(Router.routeAuth("/api/v1/conversations/default/turns/turn-1/steer"), "ProtectedApi");
    assert.strictEqual(Router.routeAuth("/api/v1/search?q=launch"), "ProtectedApi");
    assert.strictEqual(Router.routeAuth("/api/v1/devices"), "ProtectedApi");
    assert.strictEqual(Router.routeAuth("/api/v1/devices/device-1"), "ProtectedApi");
  });

  it("public_origin_must_be_https_and_non_loopback", () => {
    assert.isTrue(Origins.isValidPublicOrigin("https://wonder.example.ts.net"));
    assert.isFalse(Origins.isValidPublicOrigin("http://wonder.example.ts.net"));
    assert.isFalse(Origins.isValidPublicOrigin("https://127.0.0.1:3777"));
    assert.isFalse(Origins.isValidPublicOrigin("https://wonder.invalid"));
    assert.isFalse(Origins.isValidPublicOrigin("https://wonder.example/path"));
  });

  it("public_origin_status_log_requires_the_newest_status_to_be_ready", () => {
    const origins = (log: string): ReadonlyArray<string> =>
      Origins.trustedOriginsFromStatusLog(log).map((trusted) => trusted.origin);
    assert.deepStrictEqual(
      origins('{"state":"ready","origin":"https://wonder.example.ts.net"}\n{"state":"stopped"}'),
      [],
    );
    assert.deepStrictEqual(
      origins(
        '{"state":"ready","origin":"https://wonder.example.ts.net"}\n' +
          '{"state":"error","error":"funnel unavailable"}\n' +
          '{"state":"ready","origin":"https://wonder.example.ts.net"}',
      ),
      ["https://wonder.example.ts.net"],
    );
  });

  it("status_log_routes_add_trusted_origins_after_the_primary", () => {
    const trusted = Origins.trustedOriginsFromStatusLog(
      '{"state":"ready","origin":"https://wonder.example.ts.net","routes":[' +
        '                {"kind":"home","origin":"https://192.168.1.20:3778"},' +
        '                {"kind":"tailscale","origin":"https://wonder.example.ts.net"},' +
        '                {"kind":"relay","origin":"https://a1b2.relay.example"},' +
        '                {"kind":"carrier-pigeon","origin":"https://unknown.example"},' +
        '                {"kind":"home","origin":"http://192.168.1.21:3778"},' +
        '                {"kind":"home","origin":"https://127.0.0.1:3778"},' +
        '                {"origin":"https://kindless.example"}' +
        "            ]}",
    );
    assert.deepStrictEqual(
      trusted.map((entry) => [entry.kind, entry.origin]),
      [
        ["tailscale", "https://wonder.example.ts.net"],
        ["home", "https://192.168.1.20:3778"],
        ["relay", "https://a1b2.relay.example"],
      ],
    );
    assert.strictEqual(
      Origins.trustedOriginsFromStatusLog('{"state":"ready","origin":"https://wonder.example"}')[0]?.kind,
      "custom",
    );
  });

  // Axum must refuse every incomplete caller context in user language.
  it("event_challenge_refuses_each_missing_caller_extension", async () => {
    const host = await fixture();
    try {
      // Neither a device nor an origin: the owner on this computer, the one such caller the middleware lets through.
      const response = await host.owner("GET", "/api/v1/events/challenge");
      assert.strictEqual(response.status, 403, "device=false, origin=false");
      assert.strictEqual(response.text, "Only a paired device signs in with a challenge.");
      // Not applicable: a device without its origin, or an origin without a device. The Rust test
      // mounts the handler alone; here it is reached only through the middleware, which sets both or neither.
    } finally {
      await host.close();
    }
  });
});

describe("crates/wonderd/src/lan.rs mod tests: the loopback listener's origin check", () => {
  // The loopback listener is where Tailscale Serve and the relay tunnel deliver requests, so it
  // must not accept a home network origin. 403 is the origin check refusing; 401 is the origin
  // passing and the missing session refusing.
  it("loopback_requests_present_only_their_own_routes_origin", async () => {
    const log = statusLog(ROUTES);
    const host = await fixture({ config: { publicOriginFile: log.path } });
    try {
      const send = async (path: string, hostHeader: string, origin: string | undefined): Promise<number> =>
        (
          await host.request({
            method: "GET",
            path,
            headers: { host: hostHeader, ...(origin === undefined ? {} : { origin }) },
          })
        ).status;
      // Not applicable: the seven rows that answer 404 (the relay address serving only sealed RPC,
      // and the relay origin off its address) need the relay tunnel on.
      for (const [hostHeader, origin, expected] of [
        // Each route with its own origin passes the origin check.
        ["wonder.example.ts.net", TAILNET, 401],
        ["wonder.example.ts.net", undefined, 401],
        // A home origin on loopback, by Origin or by Host.
        ["wonder.example.ts.net", HOME, 403],
        ["192.168.1.20:3778", HOME, 403],
        ["192.168.1.20:3778", undefined, 403],
      ] as const) {
        assert.strictEqual(
          await send("/api/v1/host/status", hostHeader, origin),
          expected,
          `Host ${hostHeader}, Origin ${origin}`,
        );
      }
      // The origin-only routes (pairing, sealed RPC) follow the same rule.
      for (const path of ["/api/v1/rpc/sealed", "/api/v1/pairing/session"]) {
        assert.strictEqual(await send(path, "wonder.example.ts.net", HOME), 403, path);
      }
      for (const [origin, expected] of [
        [TAILNET, true],
        [HOME, true],
        [RELAY, false],
      ] as const) {
        assert.strictEqual(
          (await send("/api/v1/rpc/sealed", "r-k7x2q.getcupola.app", origin)) === 403,
          expected,
          origin,
        );
      }
      // Not applicable: `/api/v1/pairing/session` on the relay address (404) needs the relay tunnel on.
    } finally {
      await host.close();
      log.remove();
    }
  });

  // The Cupola extension's origin, `chrome-extension://<id>`, on every route. Only allow-listed
  // IDs, only on the origin-checked routes (pairing, host proof, sealed RPC), and only on loopback,
  // Tailscale or the relay; the route string a proof is bound to is the address it arrived on.
  it("the_cupola_extension_origin_is_trusted_only_where_it_is_needed", async () => {
    const CUPOLA = "chrome-extension://opdmahlgoaegonlapbkioboiecjngegb";
    const ADDED_ID = "abcdefghijklmnopabcdefghijklmnop";
    const ADDED = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    const OTHER = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";
    const NONCE = "0123456789abcdef0123456789abcdef";
    const proofUri = `/api/v1/host/proof?nonce=${NONCE}`;
    const log = statusLog(ROUTES);
    const request = (
      host: TestHost,
      method: string,
      uri: string,
      hostHeader: string,
      origin: string | undefined,
      homeRoute?: Http.HomeRoute,
    ) =>
      host.request({
        method,
        path: uri,
        headers: {
          host: hostHeader,
          ...(origin === undefined ? {} : { origin }),
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: "{}" } : {}),
        ...(homeRoute === undefined ? {} : { homeRoute }),
      });
    try {
      // Without the owner's added ID, then with it.
      for (const added of [false, true]) {
        const host = await fixture({
          config: { publicOriginFile: log.path, extensionIds: added ? State.extensionIdsFrom(ADDED_ID) : [] },
        });
        try {
          const claim = "/api/v1/pairing/claim";
          const sealed = "/api/v1/rpc/sealed";
          const loopback = "127.0.0.1:3777";
          const relayHost = "r-k7x2q.getcupola.app";
          for (const [method, uri, hostHeader, origin, refused] of [
            // The pairing routes on loopback: the origin passes and only the empty body is refused after it.
            ["POST", claim, loopback, CUPOLA, false],
            ["POST", "/api/v1/pairing/code", loopback, CUPOLA, false],
            ["POST", "/api/v1/pairing/session", "localhost:3777", CUPOLA, false],
            ["POST", "/api/v1/pairing/session/refresh-challenge", "[::1]:3777", CUPOLA, false],
            ["GET", sealed, loopback, CUPOLA, false],
            // The same over the Tailscale address, and sealed RPC on the relay.
            ["POST", claim, "wonder.example.ts.net", CUPOLA, false],
            ["GET", sealed, "wonder.example.ts.net:443", CUPOLA, false],
            ["GET", sealed, relayHost, CUPOLA, false],
            // The owner's added ID only once it is added.
            ["POST", claim, loopback, ADDED, !added],
            ["GET", sealed, relayHost, ADDED, !added],
            // Any other extension, a web page, an opaque or near-miss origin.
            ["POST", claim, loopback, OTHER, true],
            ["GET", sealed, relayHost, OTHER, true],
            ["POST", claim, loopback, "https://evil.example", true],
            ["POST", claim, loopback, "null", true],
            ["POST", claim, loopback, undefined, true],
            ["POST", claim, loopback, "chrome-extension://OPDMAHLGOAEGONLAPBKIOBOIECJNGEGB", true],
            ["POST", claim, loopback, "chrome-extension://opdmahlgoaegonlapbkioboiecjngegb/", true],
            ["POST", claim, loopback, "moz-extension://opdmahlgoaegonlapbkioboiecjngegb", true],
            // An address that is none of this host's routes.
            ["POST", claim, "evil.example", CUPOLA, true],
            ["POST", claim, "127.0.0.1.evil.example:3777", CUPOLA, true],
            ["POST", claim, "192.168.1.20:3778", CUPOLA, true],
            // Cookie routes, the plain RPC, events and terminal sockets: the extension never uses
            // them, so its origin is refused.
            ["GET", "/api/v1/host/status", loopback, CUPOLA, true],
            ["GET", "/api/v1/host/status", "wonder.example.ts.net", CUPOLA, true],
            ["POST", "/api/v1/devices/phone/revoke", loopback, CUPOLA, true],
            ["GET", "/api/v1/rpc", loopback, CUPOLA, true],
            ["GET", "/api/v1/events", loopback, CUPOLA, true],
            ["GET", "/api/v1/events/challenge", "wonder.example.ts.net", CUPOLA, true],
            ["GET", "/api/v1/terminal/sessions", loopback, CUPOLA, true],
          ] as const) {
            const got = (await request(host, method, uri, hostHeader, origin)).status;
            const what = `${method} ${uri} Host ${hostHeader} Origin ${origin}: ${got}`;
            assert.strictEqual(got === 403, refused, what);
            if (!refused) {
              assert.notStrictEqual(got, 404, what);
              assert.notStrictEqual(got, 503, what);
            }
          }
          // Not applicable: the claim and the host proof answering 404 on the relay address need the relay tunnel on.
          // Unchanged on the home network listener: refused there.
          for (const path of [claim, sealed]) {
            const method = path.endsWith("claim") ? "POST" : "GET";
            const response = await request(host, method, path, "192.168.1.20:3778", CUPOLA, { origin: HOME });
            assert.strictEqual(response.status, 403, path);
          }
        } finally {
          await host.close();
        }
      }

      // The host proof is bound to the route string the request arrived on, never to the
      // extension's own origin.
      const host = await fixture({
        config: { publicOriginFile: log.path, extensionIds: State.extensionIdsFrom(ADDED_ID) },
      });
      try {
        const pin = (await host.run(HostKeyFile.hostKey(host.config.dataDir))).pin();
        for (const [hostHeader, route] of [
          ["127.0.0.1:3777", "http://127.0.0.1:3777"],
          ["LOCALHOST:3777", "http://localhost:3777"],
          ["[::1]:3777", "http://[::1]:3777"],
          ["wonder.example.ts.net", TAILNET],
        ] as const) {
          const response = await request(host, "GET", proofUri, hostHeader, CUPOLA);
          assert.strictEqual(response.status, 200, hostHeader);
          const proof = {
            hostKey: text(at(response.json, "hostKey")),
            signature: text(at(response.json, "signature")),
          };
          for (const other of ["http://127.0.0.1:3777", "http://localhost:3777", TAILNET, RELAY, CUPOLA]) {
            assert.strictEqual(
              verifyHostProof(pin, other, NONCE, proof)._tag === "Success",
              other === route,
              `Host ${hostHeader}: proof for ${other}`,
            );
          }
        }

        // Loopback needs no public route; Tailscale waits for one.
        log.write('{"state":"starting"}');
        for (const [hostHeader, expected] of [
          ["127.0.0.1:3777", 200],
          ["wonder.example.ts.net", 503],
        ] as const) {
          assert.strictEqual((await request(host, "GET", proofUri, hostHeader, CUPOLA)).status, expected, hostHeader);
        }
      } finally {
        await host.close();
      }
    } finally {
      log.remove();
    }
  });

  it("extension_route_strings_and_configured_ids_are_exact", () => {
    for (const [authority, route] of [
      ["127.0.0.1:3777", "http://127.0.0.1:3777"],
      ["127.0.0.1", "http://127.0.0.1"],
      ["Localhost:3777", "http://localhost:3777"],
      ["[::1]:3777", "http://[::1]:3777"],
      ["127.0.0.1:0", undefined],
      ["127.0.0.1:99999", undefined],
      ["127.0.0.1:", undefined],
      ["localhost.:3777", undefined],
      ["127.0.0.2:3777", undefined],
      ["user@127.0.0.1:3777", undefined],
      ["127.0.0.1:3777/x", undefined],
      ["wonder.example.ts.net", undefined],
    ] as const) {
      assert.strictEqual(Origins.loopbackRouteOrigin(authority), route, authority);
    }
    assert.isTrue(Origins.isLoopbackRouteOrigin("http://127.0.0.1:3777"));
    assert.isFalse(Origins.isLoopbackRouteOrigin("http://LOCALHOST:3777"));
    assert.isFalse(Origins.isLoopbackRouteOrigin("https://127.0.0.1:3777"));
    assert.isFalse(Origins.isLoopbackRouteOrigin("https://wonder.example.ts.net"));
    assert.deepStrictEqual(
      State.extensionIdsFrom(
        "abcdefghijklmnopabcdefghijklmnop, nope ,ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP\nabcdefghijklmnopabcdefghijklmnop",
      ),
      ["abcdefghijklmnopabcdefghijklmnop"],
    );
    assert.deepStrictEqual(State.extensionIdsFrom(undefined), []);
  });

  it("store_extension_id_empty_changes_nothing", () => {
    const dev = `chrome-extension://${State.CUPOLA_EXTENSION_ID}`;
    const store = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    const added = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";
    // As shipped: the Store's ID is not known yet, and the built-in list is Cupola for Chrome's ID alone.
    assert.strictEqual(State.STORE_EXTENSION_ID, "");
    assert.deepStrictEqual(State.builtInExtensionIds(), [State.CUPOLA_EXTENSION_ID]);
    assert.deepStrictEqual(State.builtInExtensionIds(""), [State.CUPOLA_EXTENSION_ID]);
    // Empty or malformed: exactly the Rust host's trust (dev ID plus the owner's extensionIds).
    for (const storeId of ["", "not-an-id", "ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP"]) {
      const builtIn = State.builtInExtensionIds(storeId);
      assert.isTrue(Origins.isTrustedExtensionOrigin([], dev, builtIn), storeId);
      assert.isFalse(Origins.isTrustedExtensionOrigin([], store, builtIn), storeId);
      assert.isFalse(Origins.isTrustedExtensionOrigin([], added, builtIn), storeId);
      assert.isTrue(Origins.isTrustedExtensionOrigin(State.extensionIdsFrom(added.slice(19)), added, builtIn), storeId);
      assert.isFalse(Origins.isTrustedExtensionOrigin([], `chrome-extension://${storeId}`, builtIn), storeId);
    }
    // Set: the Store item is trusted with no configuration, and nothing else changes.
    const builtIn = State.builtInExtensionIds(store.slice(19));
    assert.deepStrictEqual(builtIn, [State.CUPOLA_EXTENSION_ID, store.slice(19)]);
    assert.isTrue(Origins.isTrustedExtensionOrigin([], store, builtIn));
    assert.isTrue(Origins.isTrustedExtensionOrigin([], dev, builtIn));
    assert.isFalse(Origins.isTrustedExtensionOrigin([], added, builtIn));
    assert.deepStrictEqual(State.builtInExtensionIds(State.CUPOLA_EXTENSION_ID), [State.CUPOLA_EXTENSION_ID]);
  });
});
