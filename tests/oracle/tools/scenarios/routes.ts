// What a client sees on the host's other routes: the relay address, the home network listener and
// the supervisor's recovery listener, and the limits of the sealed handshake. Each scenario here
// replaces a recording that only one of the Rust host's own tests could repeat
// (tests/oracle/COVERAGE.md, "Rust tests replaced by driver scenarios").
//
// How a throwaway host gets these routes (host.ts): `relay` gives it a stand-in relay service and
// `cloudflared` on this box, and `relayOn` turns the relay on as a phone would; `home` turns on
// the TLS listener on the box's private address; `supervised` starts the host under its
// supervisor, which serves the recovery route. The relay's tunnel ends at loopback, so a request
// "over the relay" is one sent to loopback with the relay address as `Host`.
import {
  actionTranscript,
  DeviceIdentity,
  parsePairingLink,
  signChallenge,
  type Challenge,
} from "../../../../clients/chrome/link/src/index.ts";
import {
  Connection,
  oversizedFrame,
  over,
  pair,
  phone,
  pinOf,
  PUBLIC_ORIGIN,
  relayOn,
  RenewalRefused,
  signedAction,
  silentSocket,
  type Paired,
} from "../device.ts";
import { EXTENSION_ORIGIN, eventually, type Host, type Route } from "../host.ts";
import { BARRIER_HEADER } from "../normalize.ts";
import { scenario } from "../scenario.ts";

const INIT = { protocolVersion: 1, clientInfo: { name: "cupola-oracle", version: "1" } };
const NOBODY = "00000000-0000-4000-8000-000000000000";
const UPGRADE = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "b3JhY2xlLW9yYWNsZS1vcmFjbA==",
};
const NONCE = "0123456789abcdef0123456789ABCDEF";
/** The main route of a throwaway host (`WONDER_PUBLIC_ORIGIN`), as a request's `Host`. */
const MAIN_HOST = PUBLIC_ORIGIN.slice("https://".length);
/** The limits of crates/wonderd/src/rpc/server.rs (`MAX_OPEN_HANDSHAKES`, `MAX_HANDSHAKES_PER_SOURCE`). */
const OPEN_HANDSHAKES = 32;
const HANDSHAKES_PER_SOURCE = 4;

const capabilityOf = (host: Host) => Object.entries(host.literals).find(([, name]) => name === "capability")![0];
const cookie = (paired: Paired) => ({ cookie: `__Host-wonder_session=${paired.sessionToken}` });
const homeOf = (host: Host): Route => {
  if (host.home === undefined) throw new Error("This host has no home network listener");
  return host.home;
};

// ---------------------------------------------------------------- sealed handshake limits

scenario(
  "sealed",
  "handshake-places",
  async ({ host }) => {
    const relay = await relayOn(host, await pair(host));
    const sealed = "/api/v1/rpc/sealed";
    // Sockets that upgrade and never say hello take every place; the next is refused.
    const held = [];
    for (let index = 0; index < OPEN_HANDSHAKES; index += 1) held.push(await silentSocket(host, sealed, over(host, relay)));
    if (held.some((socket) => !socket.open)) throw new Error("A sealed handshake was refused while there was room");
    const refused = await silentSocket(host, sealed, over(host, relay));
    if (refused.open) throw new Error("The host took more sealed handshakes than it has places");
    // A place comes back when a socket ends.
    await held.shift()!.close();
    held.push(await silentSocket(host, sealed, over(host, relay)));
    for (const socket of held) await socket.close();
  },
  { relay: true },
);

scenario(
  "sealed",
  "one-source-share",
  async ({ host }) => {
    const relay = await relayOn(host, await pair(host));
    const sealed = "/api/v1/rpc/sealed";
    // Over the relay a request names its real client in `CF-Connecting-IP`; one client (an IPv6
    // /64) holds at most its share of the places.
    const from = (source?: string) =>
      silentSocket(host, sealed, { ...over(host, relay), ...(source === undefined ? {} : { "cf-connecting-ip": source }) });
    const held = [];
    for (const source of ["203.0.113.9", "2001:db8:1:2::1"]) {
      for (let index = 0; index < HANDSHAKES_PER_SOURCE; index += 1) held.push(await from(source));
    }
    await from("203.0.113.9");
    // The same /64 is the same source.
    await from("2001:db8:1:2:ffff::7");
    // Other sources, and a request that names none, still have room.
    for (const source of ["198.51.100.7", "2001:db8:1:3::1", undefined]) held.push(await from(source));
    await held.shift()!.close();
    held.push(await from("203.0.113.9"));
    // Off the relay address the header is not believed: these share the pool, past one source's share.
    for (let index = 0; index <= HANDSHAKES_PER_SOURCE; index += 1) {
      held.push(await silentSocket(host, sealed, { origin: EXTENSION_ORIGIN, "cf-connecting-ip": "203.0.113.50" }));
    }
    for (const socket of held) await socket.close();
  },
  { relay: true },
);

scenario(
  "sealed",
  "tampered-frame",
  async ({ host }) => {
    const paired = await pair(host);
    const relay = await relayOn(host, paired);
    // A frame altered on the way (the relay's edge can do that) ends the socket; so does an
    // altered session frame, which never reaches a session.
    const sealed = await Connection.sealed(host, paired, { route: relay, initialize: false });
    await sealed.call("auth.challenge");
    await sealed.tampered();
    const never = await Connection.sealed(host, paired, { route: relay, initialize: false, tamper: "session" });
    await never.call("auth.challenge");
    // The same on loopback, signed in.
    const local = await Connection.sealed(host, paired);
    await local.call("host.name");
    await local.tampered();
  },
  { relay: true },
);

scenario(
  "rpc-core",
  "oversized-frame",
  async ({ host }) => {
    const relay = await relayOn(host, await pair(host));
    // A frame header that promises more than a connection may ever carry ends it at the header:
    // on a sealed socket before its handshake, and on the owner's.
    await oversizedFrame(host, "/api/v1/rpc/sealed", over(host, relay), 8 * 1024 * 1024);
    await oversizedFrame(host, "/api/v1/rpc", { "x-wonder-loopback-capability": capabilityOf(host) }, 8 * 1024 * 1024, "owner");
  },
  { relay: true },
);

// ---------------------------------------------------------------- the relay address

scenario(
  "rpc-core",
  "relay-address",
  async ({ host }) => {
    const paired = await pair(host);
    const relay = await relayOn(host, paired);
    const rpc = "/api/v1/rpc";
    // The plain socket is not served on the relay address, whatever spelling names it, nor to a
    // request that presents the relay's origin on another address.
    await host.plain("GET", rpc, undefined, { ...UPGRADE, ...cookie(paired), ...over(host, relay) });
    await host.plain("GET", rpc, undefined, { ...UPGRADE, ...cookie(paired), host: `${relay.host.toUpperCase()}.:443`, origin: relay.origin });
    await host.plain("GET", rpc, undefined, { ...UPGRADE, ...cookie(paired), origin: relay.origin });
    await (await Connection.phone(host, paired)).close();
    // The sealed socket is: for the relay's own origin only, and a cookie changes nothing.
    const sealed = "/api/v1/rpc/sealed";
    await host.plain("GET", sealed, undefined, { ...UPGRADE, host: "evil.example", origin: "https://evil.example" });
    await host.plain("GET", sealed, undefined, { ...UPGRADE, host: relay.host, origin: "https://evil.example" });
    await (await silentSocket(host, sealed, over(host, relay))).close();
    await (await silentSocket(host, sealed, { ...over(host, relay), ...cookie(paired) })).close();
    const session = await Connection.sealed(host, paired, { route: relay });
    await session.call("host.name");
    await session.close();
  },
  { relay: true },
);

scenario(
  "http-bridge",
  "relay-phone",
  async ({ host, track }) => {
    const paired = await pair(host);
    const relay = await relayOn(host, paired);
    // A phone over the relay makes its HTTP calls inside the sealed channel.
    const sealed = track(await Connection.sealed(host, paired, { route: relay, initialize: false }));
    await sealed.http("GET", "/api/v1/host/status");
    await sealed.signIn(paired, { name: "phone" });
    await sealed.http("GET", "/api/v1/host/status");
    await sealed.http("POST", "/api/v1/relay/enable", { grant: "g", label: relay.label });
    await sealed.http("GET", `/api/v1/conversations/${NOBODY}/nope`);
    for (const path of [
      "/api/v1/events",
      "/api/v1/rpc",
      "/api/v1/rpc/sealed",
      "/api/v1/pairing/claim",
      "/api/v1/pairing/code",
      "/api/v1/pairing/offers",
      "/api/v1/pairing/session/other",
      "/api/v1/mcp",
      "/api/v1/terminals/term_1/socket",
      "/api/v1/../readyz",
      "/api/v1//host/status",
      "/readyz",
      "/pair",
      "/api/v1/host/status#x",
    ]) {
      await sealed.http("GET", path);
    }
    // The session renews through the bridge: the relay serves no other path to renew on.
    const refresh = await sealed.http("POST", "/api/v1/pairing/session/refresh-challenge", { deviceId: paired.deviceId });
    await sealed.http("POST", "/api/v1/pairing/session", await signChallenge(refresh.json as Challenge, paired.identity));
    await sealed.call("http.request", { method: "TRACE", path: "/api/v1/host/status" });
    await sealed.close();
    // Only a sealed connection has the bridge: not a phone's plain socket, not the owner's.
    const plain = track(await Connection.phone(host, paired));
    await plain.signIn(paired, { name: "phone" });
    await plain.call("http.request", { method: "GET", path: "/api/v1/host/status" });
    await plain.close();
    const owner = track(await Connection.owner(host));
    await owner.call("initialize", INIT);
    await owner.call("http.request", { method: "GET", path: "/api/v1/host/status" });
  },
  { relay: true },
);

scenario(
  "host-status",
  "extension-over-relay",
  async ({ host, track }) => {
    const paired = await pair(host);
    const relay = await relayOn(host, paired);
    // The Cupola extension's origin on the relay address: the handshake is bound to the address.
    const sealed = track(await Connection.sealed(host, paired, { route: relay, origin: EXTENSION_ORIGIN, initialize: false }));
    await sealed.signIn(paired, { name: "cupola-chrome", version: "1" });
    await sealed.http("GET", "/api/v1/host/status");
    await sealed.call("host.status");
  },
  { relay: true },
);

scenario(
  "host-status",
  "session-renewal",
  async ({ host, track }) => {
    const paired = await pair(host);
    const relay = await relayOn(host, paired);
    const renew = async (answer: (challenge: Challenge) => Promise<unknown> | unknown) => {
      try {
        return await Connection.sealed(host, paired, { route: relay, initialize: false, renew: answer });
      } catch (error) {
        if (error instanceof RenewalRefused) return undefined;
        throw error;
      }
    };
    const refused = async (what: string, answer: (challenge: Challenge) => Promise<unknown> | unknown) => {
      if ((await renew(answer)) !== undefined) throw new Error(`The host renewed a session for ${what}`);
    };
    // A session the host does not know gets no calls.
    const stranger = await Connection.sealed(host, { ...paired, sessionToken: "not-a-session" }, { route: relay, initialize: false });
    await stranger.call("auth.challenge");
    // Renewal inside the channel: another key, a challenge issued for another route, a call in
    // place of the answer and an answer that is no signature are all refused.
    const impostor = await DeviceIdentity.generate();
    await refused("another key", (challenge) => signChallenge(challenge, impostor));
    const elsewhere = (
      await host.plain("POST", "/api/v1/pairing/session/refresh-challenge", { deviceId: paired.deviceId }, { origin: EXTENSION_ORIGIN })
    ).json as Challenge;
    await refused("a challenge of another route", () => signChallenge(elsewhere, paired.identity));
    await refused("a call", () => ({ jsonrpc: "2.0", id: 1, method: "auth.challenge" }));
    await refused("no signature", (challenge) => ({ challengeId: challenge.challengeId, signature: "not-a-signature" }));
    // The paired key renews, and the new session is a session like any other.
    const renewed = await renew((challenge) => signChallenge(challenge, paired.identity));
    if (renewed === undefined || Connection.renewed === undefined) throw new Error("The paired key did not renew its session");
    track(renewed);
    const fresh: Paired = { ...paired, ...Connection.renewed };
    await renewed.signIn(fresh, { name: "phone" });
    await renewed.call("host.status");
    await renewed.close();
    const again = track(await Connection.sealed(host, fresh, { route: relay, initialize: false }));
    await again.call("auth.challenge");
    await again.close();
    // Once the owner disconnects the device, its key no longer renews.
    await host.owner("POST", `/api/v1/devices/${paired.deviceId}/revoke`, {});
    await refused("a revoked device", (challenge) => signChallenge(challenge, paired.identity));
  },
  { relay: true },
);

scenario(
  "relay",
  "owner-allows-first",
  async ({ host, device, track, settle }) => {
    const { paired, sealed } = await device();
    const owner = track(await Connection.owner(host));
    await owner.call("initialize", { ...INIT, clientInfo: { name: "relay-test", version: "0.1.0" } });
    const relay = host.relay!;
    const body = { grant: relay.grant, label: relay.label };
    const signed = async () => ({ ...body, signed: await signedAction(paired, "relay.enable", "/api/v1/relay/enable", body, "allowed") });
    await owner.call("relay.status");
    await owner.call("relay.enable", body);
    await sealed.call("relay.enable", await signed());
    await owner.call("relay.set", { allowed: true });
    await settle();
    await owner.call("relay.enable", { grant: "short", label: relay.label });
    // Allowed, a phone's signed grant starts the tunnel: this host's relay service and
    // `cloudflared` are stand-ins on this box, so it becomes ready at its own address.
    await sealed.call("relay.enable", await signed());
    await eventually("the relay to be ready", async () => ((await host.setup("GET", "/api/v1/relay")).json as { state?: string } | null)?.state === "ready");
    await settle();
    await owner.call("relay.status");
    await sealed.call("relay.status");
    await host.owner("GET", "/api/v1/host/status");
    // Off again: the address is released and the grant is spent.
    await owner.call("relay.set", { allowed: false });
    await settle();
    await owner.call("relay.status");
    await sealed.call("relay.enable", await signed());
  },
  { relay: true },
);

scenario("relay", "device-limits", async ({ host, device, track }) => {
  const { paired } = await device();
  const other = await device({ label: "Other phone", model: "iPhone17,1" });
  const rpc = "/api/v1/rpc";
  // A phone's plain socket: a session and the route's origin, then a signed challenge.
  await host.plain("GET", rpc, undefined, { ...UPGRADE, origin: PUBLIC_ORIGIN });
  await host.plain("GET", rpc, undefined, { ...UPGRADE, ...cookie(paired), origin: "https://evil.example" });
  const plain = track(await Connection.phone(host, paired));
  await plain.call("initialize", { protocolVersion: 1, clientInfo: { name: "phone" } });
  const challenge = (await plain.call("auth.challenge")).result as Challenge;
  await plain.call("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "phone" },
    auth: { deviceId: paired.deviceId, csrfToken: "wrong", ...(await signChallenge(challenge, paired.identity)) },
  });
  await plain.signIn(paired, { name: "phone" });
  await plain.call("host.status");
  // Signed in, it keeps the limits of a device.
  await plain.call("pairing.offer");
  await plain.call("devices.revoke", { deviceId: other.paired.deviceId });
  await plain.call("relay.set", { allowed: true });
  await plain.call("relay.enable", { grant: "A".repeat(43), label: "k7xq2abcdefghijklmnopqrstu" });
});

// ---------------------------------------------------------------- the owner's socket

scenario("devices", "owner-negotiation", async ({ host, track }) => {
  const rpc = "/api/v1/rpc";
  // The owner's socket wants the loopback capability: none, a wrong one, or a session's origin
  // with no session is refused.
  await host.plain("GET", rpc, undefined, UPGRADE);
  await host.plain("GET", rpc, undefined, { ...UPGRADE, "x-wonder-loopback-capability": "0".repeat(48) });
  await host.plain("GET", rpc, undefined, { ...UPGRADE, origin: PUBLIC_ORIGIN });
  const owner = track(await Connection.owner(host));
  await owner.call("host.status");
  await owner.call("initialize", { protocolVersion: 99, clientInfo: { name: "test" } });
  await owner.call("initialize", { protocolVersion: 1, clientInfo: { name: "test", version: "0.1.0" } });
  await owner.call("initialize", { protocolVersion: 1, clientInfo: { name: "again", version: "0.1.0" } });
  await owner.call("auth.challenge");
  await owner.call("host.status");
  await owner.call("devices.list", {});
  await owner.call("devices.forget", { deviceId: "nobody" });
  await owner.call("devices.rename", { deviceId: "nobody", label: "Work" });
  await owner.call("devices.revoke", { deviceId: "nobody" });
  await owner.call("devices.list", { unknown: true });
});

scenario("host-status", "malformed-frames", async ({ host, track }) => {
  // Before `initialize`: frames that are no request get a JSON-RPC error and the connection survives.
  const owner = track(await Connection.owner(host));
  await owner.raw("{not json");
  await owner.raw(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "host.status" }]));
  await owner.raw(JSON.stringify({ jsonrpc: "1.0", id: 2, method: "host.status" }));
  await owner.call("initialize", { protocolVersion: 1, clientInfo: { name: "t" } }, { id: "a" });
  await owner.call("host.status");
});

// ---------------------------------------------------------------- which origin each route trusts

scenario("host-status", "secondary-route", async ({ host, device, track }) => {
  const { paired } = await device();
  const rpc = "/api/v1/rpc";
  // A native client sends no Origin: the address it dialed (`Host`) says which route it used,
  // and the challenge names that route.
  await host.plain("GET", rpc, undefined, { ...UPGRADE, ...cookie(paired), host: "wonder.example.org" });
  const named = track(await Connection.phone(host, paired, { origin: null, headers: { host: MAIN_HOST } }));
  await named.signIn(paired, { name: "phone" });
  await named.call("host.status");
  await named.close();
  const presented = track(await Connection.phone(host, paired));
  await presented.signIn(paired, { name: "phone" });
  await presented.call("host.status");
});

scenario(
  "host-status",
  "home-route",
  async ({ host, device, track }) => {
    const { paired } = await device();
    const home = homeOf(host);
    // The listener presents the key the pairing link pinned.
    if ((await pinOf(home)) !== paired.pin) throw new Error("The home network listener's key is not the pairing link's pin");
    // A native client's upgrade over the home network: session cookie, no Origin. Its challenge
    // names that listener.
    const plain = track(await Connection.phone(host, paired, { route: home, origin: null }));
    const challenge = (await plain.call("auth.challenge")).result as Challenge & { origin?: string };
    if (challenge.origin !== home.origin) throw new Error(`The challenge names ${challenge.origin}, not the home route`);
    await plain.signIn(paired, { name: "phone" });
    await plain.call("host.status");
    await plain.close();
    // The same over the sealed socket: its routed calls keep the listener's route.
    const sealed = track(await Connection.sealed(host, paired, { route: home, initialize: false }));
    await sealed.signIn(paired, { name: "phone" });
    await sealed.call("host.status");
    await sealed.http("GET", "/api/v1/host/status");
    await sealed.close();
    // The phone's HTTP API on the home route, and the same session presented with another origin.
    const call = phone(host, paired, home);
    await call("GET", "/api/v1/host/status");
    await call("GET", "/api/v1/host/status", undefined, { origin: PUBLIC_ORIGIN });
    await call("GET", "/api/v1/devices");
  },
  { home: true },
);

scenario(
  "host-status",
  "home-route-origins",
  async ({ host }) => {
    const home = homeOf(host);
    const status = "/api/v1/host/status";
    const capability = { "x-wonder-loopback-capability": capabilityOf(host) };
    const atHome = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      host.plain(method, `${home.base}${path}`, body, headers);
    // Origin accepted; the session check is what refuses it.
    await atHome("GET", status, undefined, { origin: home.origin });
    // The same request on loopback, where the home origin is not trusted.
    await host.plain("GET", status, undefined, { origin: home.origin });
    // The main origin presented to the home listener.
    await atHome("GET", status, undefined, { origin: PUBLIC_ORIGIN });
    await atHome("GET", status);
    // Pairing claims pass the origin check over the home route (and fail only for the empty body).
    await atHome("POST", "/api/v1/pairing/claim", {}, { origin: home.origin });
    // Loopback authority, the pairing page and MCP are refused there.
    await atHome("GET", status, undefined, { origin: home.origin, ...capability });
    for (const path of ["/pair", "/", "/mcp", "/api/v1/mcp/clients", "/api/v1/pairing/offers"]) {
      await atHome("GET", path, undefined, { origin: home.origin, ...capability });
    }
    await atHome("GET", "/healthz");
  },
  // The listener refuses these before the router, where the host's recorder sits.
  { home: true, clientRecorded: true },
);

scenario(
  "host-status",
  "loopback-origins",
  async ({ host }) => {
    const relay = await relayOn(host, await pair(host));
    const home = homeOf(host);
    const status = "/api/v1/host/status";
    const send = (path: string, hostHeader: string, origin?: string) =>
      host.plain("GET", path, undefined, { host: hostHeader, ...(origin === undefined ? {} : { origin }) });
    // Loopback is where Tailscale Serve and the relay tunnel deliver. 403 is the origin check
    // refusing; 401 is the origin passing and the missing session refusing.
    for (const [hostHeader, origin] of [
      // Each route with its own origin passes the origin check.
      [MAIN_HOST, PUBLIC_ORIGIN],
      [MAIN_HOST, undefined],
      // The relay address serves only sealed RPC, whatever the origin.
      [relay.host, relay.origin],
      [relay.host, undefined],
      // A home origin on loopback, by Origin or by Host.
      [MAIN_HOST, home.origin],
      [home.host, home.origin],
      [home.host, undefined],
      [relay.host, PUBLIC_ORIGIN],
      [relay.host, home.origin],
      [`${relay.host.toUpperCase()}.:443`, PUBLIC_ORIGIN],
      // The relay origin off the relay address: refused by its path before its origin is checked.
      [MAIN_HOST, relay.origin],
    ] as const) {
      await send(status, hostHeader, origin);
    }
    // The origin-only routes (pairing, sealed RPC) follow the same rule; on the relay address
    // only sealed RPC is served at all.
    for (const path of ["/api/v1/rpc/sealed", "/api/v1/pairing/session"]) await send(path, MAIN_HOST, home.origin);
    for (const origin of [PUBLIC_ORIGIN, home.origin, relay.origin]) await send("/api/v1/rpc/sealed", relay.host, origin);
    await send("/api/v1/pairing/session", relay.host, relay.origin);
  },
  { home: true, relay: true },
);

const ADDED_ID = "abcdefghijklmnopabcdefghijklmnop";

/** The extension origin table of crates/wonderd/src/lan.rs, as requests. */
async function extensionOrigins(host: Host): Promise<void> {
  const relay = await relayOn(host, await pair(host));
  const home = homeOf(host);
  const local = `127.0.0.1:${host.port}`;
  const added = `chrome-extension://${ADDED_ID}`;
  const other = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";
  const post = (path: string, hostHeader: string, origin?: string) =>
    host.plain("POST", path, {}, { host: hostHeader, ...(origin === undefined ? {} : { origin }) });
  const get = (path: string, hostHeader: string, origin: string) => host.plain("GET", path, undefined, { host: hostHeader, origin });
  // Where the extension's origin passes the origin check (the empty body is what then fails).
  await post("/api/v1/pairing/claim", local, EXTENSION_ORIGIN);
  await post("/api/v1/pairing/code", local, EXTENSION_ORIGIN);
  await post("/api/v1/pairing/session", `localhost:${host.port}`, EXTENSION_ORIGIN);
  await post("/api/v1/pairing/session/refresh-challenge", `[::1]:${host.port}`, EXTENSION_ORIGIN);
  await get("/api/v1/rpc/sealed", local, EXTENSION_ORIGIN);
  await post("/api/v1/pairing/claim", MAIN_HOST, EXTENSION_ORIGIN);
  await get("/api/v1/rpc/sealed", `${MAIN_HOST}:443`, EXTENSION_ORIGIN);
  await get("/api/v1/rpc/sealed", relay.host, EXTENSION_ORIGIN);
  // An ID the owner added is trusted the same way; any other is not.
  await post("/api/v1/pairing/claim", local, added);
  await get("/api/v1/rpc/sealed", relay.host, added);
  await post("/api/v1/pairing/claim", local, other);
  await get("/api/v1/rpc/sealed", relay.host, other);
  // Not an extension origin, or not exactly this one.
  for (const origin of [
    "https://evil.example",
    "null",
    undefined,
    EXTENSION_ORIGIN.toUpperCase().replace("CHROME-EXTENSION", "chrome-extension"),
    `${EXTENSION_ORIGIN}/`,
    EXTENSION_ORIGIN.replace("chrome-extension", "moz-extension"),
  ]) {
    await post("/api/v1/pairing/claim", local, origin);
  }
  // Only on an address of this computer: not another host, and not the home network's.
  await post("/api/v1/pairing/claim", "evil.example", EXTENSION_ORIGIN);
  await post("/api/v1/pairing/claim", "127.0.0.1.evil.example:3777", EXTENSION_ORIGIN);
  await post("/api/v1/pairing/claim", home.host, EXTENSION_ORIGIN);
  // Only on the origin-checked routes: everything else wants a session's own origin.
  await get("/api/v1/host/status", local, EXTENSION_ORIGIN);
  await get("/api/v1/host/status", MAIN_HOST, EXTENSION_ORIGIN);
  await post(`/api/v1/devices/${NOBODY}/revoke`, local, EXTENSION_ORIGIN);
  await get("/api/v1/rpc", local, EXTENSION_ORIGIN);
  await get("/api/v1/events", local, EXTENSION_ORIGIN);
  await get("/api/v1/events/challenge", MAIN_HOST, EXTENSION_ORIGIN);
  await get("/api/v1/terminal/sessions", local, EXTENSION_ORIGIN);
  // The relay address serves sealed RPC only.
  await post("/api/v1/pairing/claim", relay.host, EXTENSION_ORIGIN);
  await get(`/api/v1/host/proof?nonce=${NONCE}`, relay.host, EXTENSION_ORIGIN);
  // On the home network listener itself the extension's origin is not trusted.
  await host.plain("POST", `${home.base}/api/v1/pairing/claim`, {}, { origin: EXTENSION_ORIGIN });
  await host.plain("GET", `${home.base}/api/v1/rpc/sealed`, undefined, { origin: EXTENSION_ORIGIN });
  // A host proof is bound to the address the request arrived on.
  const proof = `/api/v1/host/proof?nonce=${NONCE}`;
  await get(proof, local, EXTENSION_ORIGIN);
  await get(proof, "LOCALHOST:3777", EXTENSION_ORIGIN);
  await get(proof, `[::1]:${host.port}`, EXTENSION_ORIGIN);
  await get(proof, MAIN_HOST, EXTENSION_ORIGIN);
  await get(proof, local, EXTENSION_ORIGIN);
}

scenario("lan", "extension-origin", ({ host }) => extensionOrigins(host), { home: true, relay: true });
scenario("lan", "extension-origin-added-id", ({ host }) => extensionOrigins(host), {
  home: true,
  relay: true,
  env: { WONDER_EXTENSION_IDS: ADDED_ID },
});

scenario(
  "lan",
  "pairing-link-pin",
  async ({ host }) => {
    const home = homeOf(host);
    const offer = (await host.owner("POST", "/api/v1/pairing/offers")).json as { url: string; hostKeyPin: string };
    const link = parsePairingLink(offer.url);
    // The phone dials the home listener trusting only the link's pin.
    if (link.hostKey === null || link.hostKey !== offer.hostKeyPin) throw new Error("The pairing link carries no host key pin");
    if ((await pinOf(home)) !== link.hostKey) throw new Error("The home network listener's key is not the pairing link's pin");
    const proof = `/api/v1/host/proof?nonce=${NONCE}`;
    const atHome = (path: string, origin?: string) =>
      host.plain("GET", `${home.base}${path}`, undefined, origin === undefined ? {} : { origin });
    await atHome(proof, home.origin);
    // The home listener signs only for its own origin.
    await atHome(proof, PUBLIC_ORIGIN);
    await atHome(proof);
    // Over loopback (where Tailscale Serve delivers) the host signs the main origin, never a home one.
    await host.plain("GET", proof, undefined, { origin: PUBLIC_ORIGIN });
    await host.plain("GET", proof, undefined, { origin: home.origin });
    // Only 32 hex digits: never the 64 of a sealed handshake's nonce.
    for (const nonce of ["ab".repeat(32), "0123456789abcdef", `${NONCE}0`, "g".repeat(32)]) {
      await atHome(`/api/v1/host/proof?nonce=${nonce}`, home.origin);
    }
    await atHome("/api/v1/host/proof", home.origin);
    // A home offer names the home route and the same pin.
    await host.owner("POST", "/api/v1/pairing/offers", { route: "home" });
    await host.owner("GET", "/api/v1/host/status");
  },
  { home: true },
);

// ---------------------------------------------------------------- the recovery route

const RESCUE_BODY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
type RescueCommand = "status" | "restart" | "diagnostics";
interface RescueBody {
  deviceId: string;
  actionNonce: string;
  issuedAtMs: number;
  signature: string;
}

/** A recovery request as a paired phone signs it (`wonder-action-v1`, crates/wonder-api/src/rescue.rs). */
async function rescueBody(
  paired: Paired,
  command: RescueCommand,
  change: { signer?: DeviceIdentity; issuedAtMs?: number; actionNonce?: string; deviceId?: string; signedFor?: RescueCommand } = {},
): Promise<RescueBody> {
  const actionNonce = change.actionNonce ?? crypto.randomUUID();
  const issuedAtMs = change.issuedAtMs ?? Date.now();
  const deviceId = change.deviceId ?? paired.deviceId;
  const signed = change.signedFor ?? command;
  const signature = await (change.signer ?? paired.identity).sign(
    actionTranscript({
      action: `rescue.${signed}`,
      target: `/api/v1/rescue/${signed}`,
      bodySha256: RESCUE_BODY_SHA256,
      actionNonce,
      sessionBinding: "rescue-v1",
      deviceId,
      hostInstallationId: paired.hostInstallationId,
      issuedAtMs,
      expectedState: "",
    }),
  );
  return { deviceId, actionNonce, issuedAtMs, signature };
}

function rescueOf(host: Host) {
  if (host.rescue === undefined) throw new Error("This host has no recovery listener: start it with `supervised: true`");
  const base = host.rescue.base;
  return {
    /** One recorded request to the recovery listener. */
    send: (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      host.plain(method, `${base}${path}`, body, headers),
    /**
     * Waits (not recorded) until the supervisor says the daemon runs and the daemon answers. Reads
     * of the recovery route are limited to 60 a minute for all devices together, so this asks at
     * most every 1.5 s: the wait must not use up what the scenario's own requests need.
     */
    running: async (paired: Paired) => {
      const deadline = Date.now() + 90_000;
      for (;;) {
        const answer = await host.plain("POST", `${base}/api/v1/rescue/status`, await rescueBody(paired, "status"), { [BARRIER_HEADER]: "1" });
        if ((answer.json as { state?: string } | null)?.state === "running") break;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for the supervisor to say the daemon runs: ${answer.status} ${answer.text}`);
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      await eventually("the daemon to answer", () => host.setup("GET", "/healthz").then((answer) => answer.status === 200, () => false), 60);
    },
  };
}

/** A supervised host with one paired phone, once the supervisor says the daemon runs. */
async function rescued(host: Host, about?: { label: string; model: string }) {
  const paired = await pair(host, about, host.home);
  const rescue = rescueOf(host);
  await rescue.running(paired);
  return { paired, rescue };
}
const STATUS = "/api/v1/rescue/status";
const RESTART = "/api/v1/rescue/restart";

scenario(
  "rescue",
  "status",
  async ({ host }) => {
    const { paired, rescue } = await rescued(host);
    // What the supervisor knows of the daemon, for a paired phone that signs the request.
    await rescue.send("POST", STATUS, await rescueBody(paired, "status"));
    await rescue.send("POST", STATUS, await rescueBody(paired, "status"));
    await rescue.send("POST", STATUS, { deviceId: "x" });
    await rescue.send("POST", STATUS, "not json");
  },
  { supervised: true },
);

scenario(
  "rescue",
  "diagnostics",
  async ({ host }) => {
    const { paired, rescue } = await rescued(host, { label: "Oracle phone", model: "iPhone17,1" });
    const diagnostics = await rescue.send("POST", "/api/v1/rescue/diagnostics", await rescueBody(paired, "diagnostics"));
    // The log tail is the daemon's own and differs from run to run (the normalizer keeps a
    // marker); what must hold of it is checked here: lines, and none that names the session,
    // the phone or the home folder.
    const lines = (diagnostics.json as { logLines?: ReadonlyArray<string> } | null)?.logLines ?? [];
    if (lines.length === 0) throw new Error("Diagnostics returned no log lines");
    for (const secret of [paired.sessionToken, paired.csrfToken, "Oracle phone", host.env.HOME!]) {
      if (lines.some((line) => line.includes(secret))) throw new Error("A diagnostics log line was not redacted");
    }
    // A signature for status does not read diagnostics.
    await rescue.send("POST", "/api/v1/rescue/diagnostics", await rescueBody(paired, "diagnostics", { signedFor: "status" }));
  },
  { supervised: true },
);

scenario(
  "rescue",
  "unpaired-device",
  async ({ host }) => {
    const { paired, rescue } = await rescued(host);
    // A device the host never paired, by a name and by an id shaped like a real one.
    const stranger = await DeviceIdentity.generate();
    await rescue.send("POST", RESTART, await rescueBody(paired, "restart", { signer: stranger, deviceId: "stranger" }));
    await rescue.send("POST", RESTART, await rescueBody(paired, "restart", { signer: stranger, deviceId: NOBODY }));
    await rescue.send("POST", STATUS, await rescueBody(paired, "status", { signer: stranger, deviceId: NOBODY }));
  },
  { supervised: true },
);

scenario(
  "rescue",
  "bad-signature",
  async ({ host }) => {
    const { paired, rescue } = await rescued(host);
    // Another key signing as the paired device, a signature for another command, and one that
    // is no signature.
    const stranger = await DeviceIdentity.generate();
    await rescue.send("POST", RESTART, await rescueBody(paired, "restart", { signer: stranger }));
    await rescue.send("POST", RESTART, await rescueBody(paired, "restart", { signedFor: "status" }));
    await rescue.send("POST", RESTART, { ...(await rescueBody(paired, "restart")), signature: "not-a-signature" });
    // None of them restarted anything: the daemon still runs.
    await rescue.send("POST", STATUS, await rescueBody(paired, "status"));
  },
  { supervised: true },
);

scenario(
  "rescue",
  "replayed-and-stale",
  async ({ host }) => {
    const { paired, rescue } = await rescued(host);
    // A request is good once: replayed, it is refused.
    const once = await rescueBody(paired, "status");
    await rescue.send("POST", STATUS, once);
    await rescue.send("POST", STATUS, once);
    // Too old, or from a clock that runs ahead.
    await rescue.send("POST", STATUS, await rescueBody(paired, "status", { issuedAtMs: Date.now() - 2 * 60 * 1000 }));
    await rescue.send("POST", STATUS, await rescueBody(paired, "status", { issuedAtMs: Date.now() + 2 * 60 * 1000 }));
  },
  { supervised: true },
);

scenario(
  "rescue",
  "nonce-after-forgery",
  async ({ host }) => {
    const { paired, rescue } = await rescued(host);
    // A nonce is remembered only once its request verified: a forged request does not burn it.
    const stranger = await DeviceIdentity.generate();
    const actionNonce = crypto.randomUUID();
    await rescue.send("POST", STATUS, await rescueBody(paired, "status", { actionNonce, signer: stranger }));
    const genuine = await rescueBody(paired, "status", { actionNonce });
    await rescue.send("POST", STATUS, genuine);
    await rescue.send("POST", STATUS, genuine);
  },
  { supervised: true },
);

scenario(
  "rescue",
  "revoked-device",
  async ({ host }) => {
    const { paired, rescue } = await rescued(host);
    await rescue.send("POST", STATUS, await rescueBody(paired, "status"));
    // The daemon revokes the device; the recovery route reads the store for each request.
    await host.owner("POST", `/api/v1/devices/${paired.deviceId}/revoke`, {});
    await rescue.send("POST", RESTART, await rescueBody(paired, "restart"));
    await rescue.send("POST", STATUS, await rescueBody(paired, "status"));
  },
  { supervised: true },
);

scenario(
  "rescue",
  "only-three-commands",
  async ({ host }) => {
    const { paired, rescue } = await rescued(host);
    const body = await rescueBody(paired, "status");
    // Nothing but the three commands is served, and nothing a request names is a path or a program.
    await rescue.send("POST", "/api/v1/rescue/shell", body);
    await rescue.send("POST", "/api/v1/rescue", body);
    await rescue.send("POST", "/api/v1/rescue/status/extra", body);
    await rescue.send("POST", "/readyz", body);
    await rescue.send("GET", "/healthz");
    await rescue.send("GET", "/api/v1/host/status");
    await rescue.send("GET", STATUS);
    await rescue.send("POST", STATUS, { ...(await rescueBody(paired, "status")), path: "/etc/passwd" });
    await rescue.send("POST", STATUS, { ...(await rescueBody(paired, "status")), signature: "A".repeat(4096) });
    await rescue.send("POST", STATUS, { ...(await rescueBody(paired, "status")), actionNonce: "short" });
    await rescue.send("POST", STATUS, { ...(await rescueBody(paired, "status")), actionNonce: "has spaces in it, sixteen" });
    await rescue.send("POST", STATUS);
    await rescue.send("POST", STATUS, await rescueBody(paired, "status"));
  },
  { supervised: true },
);

scenario(
  "rescue",
  "restart-rate-limit",
  async ({ host }) => {
    const { paired, rescue } = await rescued(host);
    // Three restarts in ten minutes, all devices together; the fourth is told how long to wait.
    // Each restart is answered at once and the daemon is back before the next request.
    for (let count = 0; count < 4; count += 1) {
      await rescue.send("POST", RESTART, await rescueBody(paired, "restart"));
      await rescue.running(paired);
    }
    // Reads have their own limit: status and diagnostics still answer.
    await rescue.send("POST", STATUS, await rescueBody(paired, "status"));
    // The restarted daemon is the same host: the device is still paired and its session still opens.
    await host.owner("GET", "/api/v1/devices");
    const sealed = await Connection.sealed(host, paired);
    await sealed.call("host.name");
  },
  { supervised: true },
);
