// @effect-diagnostics nodeBuiltinImport:off -- the host key file is swapped on disk.
/**
 * crates/wonderd/src/lan.rs `mod tests`, the tests that put a whole host behind the home network
 * listener: the pairing link's pin, a phone's sockets over the home route, and the origin a home
 * request may present. Each keeps its Rust name. The last one is this port's own: the listeners
 * the module starts from `WONDER_LAN_PORT` (crates/wonderd/src/main.rs).
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { layer as pairingLayer } from "@cupola/module-pairing";
import { HostKey, type HostProof, verifyHostProof } from "@cupola/api/protocol";
import * as RpcCore from "@cupola/module-rpc-core";
import { makeTestHost, TEST_CAPABILITY, TEST_ORIGIN, type TestHost } from "@cupola/module-rpc-core/testing";
import { handshakeNonce } from "@cupola/module-sealed/channel";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { layer as devicesLayer } from "../../devices/src/index.ts";
import { layer as hostStatusLayer } from "../../host-status/src/index.ts";
import { validateHttpContract } from "../../host-status/test/contract.ts";
import {
  at,
  connected,
  connectSealed,
  ok,
  pairedPhone,
  SESSION_COOKIE,
  signedChallenge,
  text,
  upsertDevice,
} from "../../rpc-core/test/hostHelpers.ts";
import * as HostKeyFile from "@cupola/module-rpc-core/hostKey";
import * as LanModule from "../src/index.ts";
import * as Lan from "../src/lan.ts";
import { got, LOOPBACK, served, until } from "./helpers.ts";

const TAILNET = TEST_ORIGIN;
const NONCE = "0123456789abcdef0123456789ABCDEF";

/** crates/wonderd/src/ingestion.rs tests::fixture, as far as these tests read it. */
async function fixture(): Promise<TestHost> {
  const host = await makeTestHost({ modules: [RpcCore.layer, pairingLayer, devicesLayer, hostStatusLayer] });
  await upsertDevice(host, "owner", "Owner");
  return host;
}

type Handle = (request: RpcCore.Http.HostRequest) => Effect.Effect<RpcCore.Http.HostResponse>;

/** `crate::router(state)` */
const routerOf = (host: TestHost): Promise<Handle> =>
  host.run(Effect.map(RpcCore.Router.HostRouter, (router) => router.handle));

const hostKeyOf = (host: TestHost): Promise<HostKey> => host.run(HostKeyFile.loadOrCreateHostKey(host.config.dataDir));

/** A request as the Rust tests build one: a path (and query), headers, and a body or none. */
const request = (
  pathAndQuery: string,
  headers: Readonly<Record<string, string>>,
  method = "GET",
  body = "",
): RpcCore.Http.HostRequest => {
  const question = pathAndQuery.indexOf("?");
  return {
    method,
    path: question < 0 ? pathAndQuery : pathAndQuery.slice(0, question),
    query: question < 0 ? undefined : pathAndQuery.slice(question + 1),
    headers,
    body: new TextEncoder().encode(body),
  };
};

const proofOf = (json: string): HostProof => {
  const parsed: unknown = JSON.parse(json);
  return { hostKey: text(at(parsed, "hostKey")), signature: text(at(parsed, "signature")) };
};

const reasonOf = (result: Result.Result<void, { readonly reason: string }>): string =>
  Result.isFailure(result) ? result.failure.reason : "Ok";

describe("a host behind the home network listener (crates/wonderd/src/lan.rs)", () => {
  /**
   * D1's contract with the phone: the pairing link pins the key the home listener's TLS and the
   * host proof both use, and a proof holds only for the route origin and nonce it was made for.
   */
  it("the_pairing_link_pin_verifies_the_host_proof_on_its_route_only", async () => {
    const host = await fixture();
    try {
      const router = await routerOf(host);
      const offer = await host.owner("POST", "/api/v1/pairing/offers");
      assert.strictEqual(offer.status, 201, offer.text);
      const url = text(at(offer.json, "url"));
      const fields = url.slice(url.indexOf("#") + 1).split("&");
      // The three fields older links had, then the pin.
      assert.isTrue(fields[0]!.startsWith("secret="), url);
      assert.isTrue(fields[1]!.startsWith("offerId="), url);
      assert.isTrue(fields[2]!.startsWith("hostInstallationId="), url);
      assert.isTrue(fields[3]!.startsWith("hostKey="), url);
      const pin = fields[3]!.slice("hostKey=".length);
      assert.strictEqual(fields.length, 4, url);
      assert.strictEqual(at(offer.json, "hostKeyPin"), pin);

      // The phone dials the home listener trusting only that pin.
      const listener = await served(await hostKeyOf(host), router);
      const home = listener.origin;
      const proofPath = `/api/v1/host/proof?nonce=${NONCE}`;
      try {
        const answer = await got(listener.port, pin, proofPath, home);
        assert.strictEqual(answer.status, 200, answer.reply);
        const proof = proofOf(answer.reply.slice(answer.reply.indexOf("\r\n\r\n") + 4));
        assert.strictEqual(reasonOf(verifyHostProof(pin, home, NONCE, proof)), "Ok");
        // Replayed for another route or another challenge.
        assert.strictEqual(reasonOf(verifyHostProof(pin, TAILNET, NONCE, proof)), "InvalidSignature");
        assert.strictEqual(reasonOf(verifyHostProof(pin, home, "fedcba9876543210fedcba9876543210", proof)), "InvalidSignature");
        // The home listener signs only for its own origin.
        assert.strictEqual((await got(listener.port, pin, proofPath, TAILNET)).status, 403);
        assert.strictEqual((await got(listener.port, pin, proofPath)).status, 403);
      } finally {
        await listener.abort();
      }

      // Over loopback (where Tailscale Serve delivers) it signs the tailnet origin, and never a home origin.
      const tailnet = await host.run(router(request(proofPath, { origin: TAILNET })));
      assert.strictEqual(tailnet.status, 200);
      const signed = proofOf(Buffer.from(tailnet.body).toString("utf8"));
      assert.strictEqual(reasonOf(verifyHostProof(pin, TAILNET, NONCE, signed)), "Ok");
      assert.strictEqual((await host.run(router(request(proofPath, { origin: home })))).status, 403);

      // Only 32 hex digits: in particular never a sealed handshake's nonce, which the same
      // transcript would otherwise let a relay obtain.
      const sealed = handshakeNonce(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
      for (const nonce of [sealed, "0123456789abcdef", `${NONCE}0`, "g".repeat(32)]) {
        const refused = await host.run(Lan.handle(router, home, request(`/api/v1/host/proof?nonce=${nonce}`, { origin: home })));
        assert.strictEqual(refused.status, 400, nonce);
      }
      assert.strictEqual((await host.run(Lan.handle(router, home, request("/api/v1/host/proof", { origin: home })))).status, 400);

      // A different key at this address cannot pass for the paired host.
      NodeFs.writeFileSync(NodePath.join(host.config.dataDir, HostKeyFile.HOST_KEY_FILE), HostKey.generate().toSecretBytes());
      const swapped = await host.run(Lan.handle(router, home, request(proofPath, { origin: home })));
      assert.strictEqual(
        reasonOf(verifyHostProof(pin, home, NONCE, proofOf(Buffer.from(swapped.body).toString("utf8")))),
        "PinMismatch",
      );
    } finally {
      await host.close();
    }
  });

  /**
   * A paired phone over a real home listener with the real router: the socket's challenge names
   * that listener, its routed calls pass the origin check, and stopping the listener closes the
   * established socket.
   */
  it("a_phone_signs_in_over_the_home_route_and_its_socket_ends_with_the_listener", async () => {
    const host = await fixture();
    try {
      const key = await pairedPhone(host);
      const hostKey = await hostKeyOf(host);
      const listener = await served(hostKey, await routerOf(host));
      const home = listener.origin;
      const wss = `wss://127.0.0.1:${listener.port}`;
      // The listener presents the pinned key (the sockets below are dialed without a CA).
      assert.strictEqual((await got(listener.port, hostKey.pin(), "/healthz")).status, 200);

      // A native client's upgrade: session cookie, no Origin header.
      const phone = await connected(`${wss}/api/v1/rpc`, { cookie: SESSION_COOKIE });
      let challenge = ok(await phone.call("auth.challenge"));
      assert.strictEqual(at(challenge, "origin"), home, JSON.stringify(challenge));
      const init = (auth: unknown): unknown => ({ protocolVersion: 1, clientInfo: { name: "phone" }, auth });
      let initialized = ok(await phone.call("initialize", init(signedChallenge(key, challenge))));
      assert.strictEqual(at(initialized, "authority"), "device", JSON.stringify(initialized));
      validateHttpContract("hostStatus", ok(await phone.call("host.status")));

      // The same over the sealed socket: its routed calls keep the listener's route too, so the
      // home origin still passes the origin check.
      const sealed = await connectSealed(`${wss}/api/v1/rpc/sealed`, home, hostKey.pin(), "session-token");
      if (typeof sealed === "number" || sealed === "handshake") return assert.fail(`no sealed socket: ${sealed}`);
      challenge = ok(await sealed.call("auth.challenge"));
      assert.strictEqual(at(challenge, "origin"), home, JSON.stringify(challenge));
      initialized = ok(await sealed.call("initialize", init(signedChallenge(key, challenge))));
      assert.strictEqual(at(initialized, "authority"), "device", JSON.stringify(initialized));
      validateHttpContract("hostStatus", ok(await sealed.call("host.status")));

      // The interface went away (or the route was turned off): the listener is stopped, and the
      // upgraded sockets must not outlive it.
      await listener.abort();
      await phone.closed;
      await sealed.closed;
    } finally {
      await host.close();
    }
  });

  /**
   * Through the real router: a home listener's request is checked against that listener's origin
   * only, and loopback authority cannot be claimed over it.
   */
  it("home_route_requests_trust_only_their_own_origin", async () => {
    const host = await fixture();
    try {
      const router = await routerOf(host);
      const home = "https://192.168.1.20:3778";
      const send = (path: string, origin: string, capability: boolean): RpcCore.Http.HostRequest =>
        request(path, { origin, ...(capability ? { "x-wonder-loopback-capability": TEST_CAPABILITY } : {}) });
      const atHome = async (sent: RpcCore.Http.HostRequest): Promise<number> => (await host.run(Lan.handle(router, home, sent))).status;

      // Origin accepted; the session check is what refuses it.
      assert.strictEqual(await atHome(send("/api/v1/host/status", home, false)), 401);
      // The same request on loopback, where the home origin is not trusted.
      assert.strictEqual((await host.run(router(send("/api/v1/host/status", home, false)))).status, 403);
      // The Tailscale origin presented to the home listener.
      assert.strictEqual(await atHome(send("/api/v1/host/status", TAILNET, false)), 403);
      // Pairing claims pass the origin check over the home route (and fail later only for the empty body).
      const claim = await atHome(
        request("/api/v1/pairing/claim", { origin: home, "content-type": "application/json" }, "POST", "{}"),
      );
      assert.notStrictEqual(claim, 403);
      assert.notStrictEqual(claim, 404);
      // Loopback authority, the pairing-link reply and MCP are refused.
      assert.strictEqual(await atHome(send("/api/v1/host/status", home, true)), 403);
      for (const path of ["/pair", "/", "/mcp", "/api/v1/mcp/clients", "/api/v1/pairing/offers"]) {
        assert.strictEqual(await atHome(send(path, home, true)), 404, path);
      }
    } finally {
      await host.close();
    }
  });

  it("the module serves `WONDER_LAN_PORT` on each home address and host status names the route", async () => {
    const host = await makeTestHost({
      modules: [RpcCore.layer, pairingLayer, devicesLayer, hostStatusLayer, LanModule.layerWith({ port: 0, addresses: () => [LOOPBACK] })],
      seams: Layer.mergeAll(LanModule.layerHomeRoutes, RpcCore.State.layerNoRelay),
    });
    try {
      const hostKey = await hostKeyOf(host);
      const routes = await until(async () => {
        const status = await host.owner("GET", "/api/v1/host/status");
        const home = (at(status.json, "routes") as ReadonlyArray<{ kind: string; origin: string }>).filter((route) => route.kind === "home");
        assert.strictEqual(home.length, 1, status.text);
        assert.strictEqual(at(status.json, "hostKeyPin"), hostKey.pin());
        return home;
      });
      const home = routes[0]!.origin;
      const port = Number(home.slice(home.lastIndexOf(":") + 1));
      assert.strictEqual(home, `https://127.0.0.1:${port}`);
      const health = await got(port, hostKey.pin(), "/healthz");
      assert.strictEqual(health.status, 200, health.reply);
      assert.strictEqual((await got(port, hostKey.pin(), "/pair")).status, 404);
      // A home offer names the home route.
      const offer = await host.owner("POST", "/api/v1/pairing/offers", { route: "home" });
      assert.strictEqual(offer.status, 201, offer.text);
      assert.isTrue(text(at(offer.json, "url")).startsWith(`${home}/pair#`), offer.text);
    } finally {
      await host.close();
    }
  });
});
