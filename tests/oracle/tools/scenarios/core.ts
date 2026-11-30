// rpc-core, sealed, events, http-bridge, pairing, devices, host-status.
import { signChallenge, type Challenge } from "../../../../clients/chrome/link/src/index.ts";
import { Connection, ownerSocket, pair, signedAction } from "../device.ts";
import { EXTENSION_ORIGIN, eventually } from "../host.ts";
import { scenario } from "../scenario.ts";

const INIT = { protocolVersion: 1, clientInfo: { name: "cupola-oracle", version: "1" } };

scenario("rpc-core", "owner-session", async ({ host, track }) => {
  const owner = track(await Connection.owner(host));
  // Before initialize only initialize and auth.challenge are served.
  await owner.call("host.status");
  await owner.call("auth.challenge");
  await owner.call("initialize", { ...INIT, protocolVersion: 2 });
  await owner.call("initialize", { ...INIT, unknownField: true });
  await owner.call("initialize", INIT);
  await owner.call("initialize", INIT);
  await owner.call("no.such.method");
  await owner.call("host.status", { unknown: 1 });
  await owner.call("host.status");
  await owner.call("auth.challenge");
  await owner.call("http.request", { method: "GET", path: "/api/v1/host/status" });
  // Frames a client should not send.
  await owner.raw("not json");
  await owner.raw(JSON.stringify([{ jsonrpc: "2.0", id: 90, method: "host.status" }]));
  await owner.raw(JSON.stringify({ jsonrpc: "1.0", id: 91, method: "host.status" }));
  await owner.raw(JSON.stringify({ jsonrpc: "2.0", method: "host.status" }));
  await owner.call("host.name", undefined, { id: "text-id" });
  await owner.call("host.name");
});

scenario("rpc-core", "refused-upgrades", async ({ host }) => {
  const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "b3JhY2xlLW9yYWNsZS1vcmFjbA==" };
  await host.plain("GET", "/api/v1/rpc", undefined, upgrade);
  await host.plain("GET", "/api/v1/rpc", undefined, { ...upgrade, "x-wonder-loopback-capability": "wrong" });
  await host.plain("GET", "/api/v1/rpc", undefined, { ...upgrade, origin: EXTENSION_ORIGIN });
  await host.plain("GET", "/api/v1/rpc/sealed", undefined, upgrade);
  await host.plain("GET", "/api/v1/rpc/sealed", undefined, { ...upgrade, origin: "https://example.invalid" });
  await host.plain("GET", "/api/v1/rpc/sealed", undefined, { ...upgrade, origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" });
  await host.plain("GET", "/api/v1/events", undefined, upgrade);
  await host.plain("GET", "/api/v1/rpc");
});

scenario("sealed", "device-session", async ({ host, track }) => {
  const paired = await pair(host);
  const sealed = track(await Connection.sealed(host, paired, { initialize: false }));
  await sealed.call("host.status");
  await sealed.call("initialize", INIT);
  const challenge = (await sealed.call("auth.challenge")).result as Challenge;
  const signed = await signChallenge(challenge, paired.identity);
  await sealed.call("initialize", { ...INIT, auth: { deviceId: paired.deviceId, csrfToken: "wrong", ...signed } });
  const again = (await sealed.call("auth.challenge")).result as Challenge;
  await sealed.call("initialize", {
    ...INIT,
    capabilities: { compactView: true },
    auth: { deviceId: paired.deviceId, csrfToken: paired.csrfToken, ...(await signChallenge(again, paired.identity)) },
  });
  await sealed.call("host.status");
  await sealed.call("devices.list");
  // Owner-only methods refuse a device.
  await sealed.call("pairing.pending");
  await sealed.call("pairing.offer");
  await sealed.call("voice.dictionary");
  await sealed.call("update.work");
  await sealed.call("relay.set", { allowed: true });
  await sealed.close();
  // A second connection on the same session; then one with a session the host never issued.
  const second = track(await Connection.sealed(host, paired));
  await second.call("host.name");
  const stranger = await Connection.sealed(host, { ...paired, sessionToken: "not-a-session" }, { initialize: false });
  await stranger.call("auth.challenge");
});

scenario("events", "subscribe", async ({ host, device, track, settle }) => {
  const { sealed } = await device();
  const owner = track(await Connection.owner(host));
  await owner.call("initialize", INIT);
  await owner.call("events.checkpoint");
  await sealed.call("events.checkpoint");
  await sealed.http("GET", "/api/v1/sync/checkpoint");
  await sealed.http("GET", "/api/v1/events/challenge");
  const single = (await sealed.call("events.subscribe")).result as { subscriptionId: string };
  const batched = (await owner.call("events.subscribe", { batch: true })).result as { subscriptionId: string };
  await settle();
  // Each of these commits an event both subscriptions receive.
  await owner.call("host.rename", { name: "Renamed Host" });
  await settle();
  await owner.call("host.rename", { name: null });
  await settle();
  await sealed.call("events.subscribe", { after: { hostEpoch: "not-this-epoch", sequence: 0 } });
  await settle();
  await sealed.call("events.subscribe", { unknown: true });
  await sealed.call("events.unsubscribe", { subscriptionId: single.subscriptionId });
  await sealed.call("events.unsubscribe", { subscriptionId: single.subscriptionId });
  await owner.call("events.unsubscribe", { subscriptionId: batched.subscriptionId });
  // The older event socket, as the owner: the upgrade is recorded, its frames are not.
  const now = (await owner.call("events.checkpoint")).result as { hostEpoch: string; lastSequence: number };
  await ownerSocket(host, "/api/v1/events", { deviceId: "local", hostEpoch: now.hostEpoch, lastSequence: now.lastSequence, batch: false });
  // A replay from the start of this epoch.
  const start = (await owner.call("events.checkpoint")).result as { hostEpoch: string };
  await owner.call("events.subscribe", { after: { hostEpoch: start.hostEpoch, sequence: 0 }, batch: true });
  await settle();
});

scenario("http-bridge", "requests", async ({ device }) => {
  const { sealed } = await device();
  await sealed.http("GET", "/api/v1/host/status");
  await sealed.http("GET", "/api/v1/host/name");
  await sealed.http("PUT", "/api/v1/host/name", { name: "Bridge Host" });
  await sealed.http("GET", "/api/v1/devices");
  await sealed.http("GET", "/api/v1/no/such/route");
  await sealed.http("GET", "/healthz");
  await sealed.http("GET", "/api/v1/projects");
  // Not reachable through the bridge: sockets, pairing claims and offers, MCP.
  await sealed.http("GET", "/api/v1/rpc");
  await sealed.http("GET", "/api/v1/events");
  await sealed.http("POST", "/api/v1/pairing/offers");
  await sealed.http("POST", "/api/v1/pairing/claim", {});
  await sealed.http("POST", "/mcp", {});
  await sealed.http("GET", "/api/v1/pairing/pending");
  await sealed.call("http.request", { method: "TRACE", path: "/api/v1/host/status" });
  await sealed.call("http.request", { method: "GET" });
  await sealed.call("http.request", { method: "GET", path: "/api/v1/host/status", responseCompression: "gzip" });
  await sealed.call("http.request", { method: "GET", path: "/api/v1/host/status", responseCompression: "deflate-raw" });
  await sealed.call("http.request", { method: "GET", path: "/api/v1/host/status", compact: true, openFamilies: true });
  await sealed.call("http.request", { method: "PUT", path: "/api/v1/host/name", body: "not json" });
  await sealed.http("PUT", "/api/v1/host/name", { name: null });
});

scenario("pairing", "offer-claim-confirm", async ({ host, track }) => {
  const paired = await pair(host);
  const owner = track(await Connection.owner(host));
  await owner.call("initialize", INIT);
  // Offers over RPC: made, listed as nothing pending, cancelled twice.
  const offer = (await owner.call("pairing.offer")).result as { offerId: string };
  await owner.call("pairing.offer", { route: "home" });
  await owner.call("pairing.pending");
  await owner.call("pairing.cancel", { offerId: offer.offerId });
  await owner.call("pairing.cancel", { offerId: offer.offerId });
  await owner.call("pairing.confirm", { deviceId: "00000000-0000-4000-8000-000000000000", code: "ABCDEF123456" });
  await owner.call("pairing.reject", { deviceId: "00000000-0000-4000-8000-000000000000" });
  // The whole of a pairing decided over RPC: one device confirmed, one refused.
  const { DeviceIdentity, parsePairingLink, pairingClaimBody, verificationCode } = await import(
    "../../../../clients/chrome/link/src/index.ts"
  );
  const claimWith = async (label: string) => {
    const identity = await DeviceIdentity.generate();
    const made = (await owner.call("pairing.offer")).result as { url: string };
    const claim = await host.plain("POST", "/api/v1/pairing/claim", pairingClaimBody(parsePairingLink(made.url), identity, { label, model: "Chrome" }), { origin: EXTENSION_ORIGIN });
    return { identity, ...(claim.json as { deviceId: string; challenge: Challenge }) };
  };
  const welcome = await claimWith("Confirmed over RPC");
  await owner.call("pairing.pending");
  await owner.call("pairing.confirm", { deviceId: welcome.deviceId, code: "000000000000" });
  await owner.call("pairing.confirm", { deviceId: welcome.deviceId, code: await verificationCode(welcome.challenge) });
  await host.plain("POST", "/api/v1/pairing/session", await signChallenge(welcome.challenge, welcome.identity), { origin: EXTENSION_ORIGIN });
  const unwelcome = await claimWith("Refused over RPC");
  await owner.call("pairing.reject", { deviceId: unwelcome.deviceId });
  await owner.call("pairing.pending");
  await owner.call("devices.list");
  // The session renews with a refresh challenge.
  const headers = { origin: EXTENSION_ORIGIN };
  const refresh = await host.plain("POST", "/api/v1/pairing/session/refresh-challenge", { deviceId: paired.deviceId }, headers);
  await host.plain("POST", "/api/v1/pairing/session", await signChallenge(refresh.json as Challenge, paired.identity), headers);
  await host.plain("POST", "/api/v1/pairing/session/refresh-challenge", { deviceId: "00000000-0000-4000-8000-000000000000" }, headers);
  // Refusals: no origin, a web origin, a bad body, a used secret, a wrong code.
  await host.plain("POST", "/api/v1/pairing/claim", {});
  await host.plain("POST", "/api/v1/pairing/claim", {}, { origin: "https://example.invalid" });
  await host.plain("POST", "/api/v1/pairing/claim", {}, headers);
  await host.plain("POST", "/api/v1/pairing/code", { humanCode: "AAAAAAAAAA", publicKey: paired.identity.publicJwk, label: "x", model: "Chrome", sessionExpiration: "never" }, headers);
  await host.plain("POST", "/api/v1/pairing/session", { challengeId: "nope", signature: "nope" }, headers);
  await host.plain("POST", "/api/v1/pairing/offers");
  await host.plain("GET", "/api/v1/pairing/pending");
  await host.plain("GET", "/pair");
});

scenario("pairing", "reject-and-code", async ({ host }) => {
  const { DeviceIdentity, parsePairingLink, pairingClaimBody, pairingCodeBody, humanCode, verificationCode } = await import(
    "../../../../clients/chrome/link/src/index.ts"
  );
  const headers = { origin: EXTENSION_ORIGIN };
  // A device the owner refuses.
  const refusedDevice = await DeviceIdentity.generate();
  const first = parsePairingLink(((await host.owner("POST", "/api/v1/pairing/offers")).json as { url: string }).url);
  const claim = await host.plain("POST", "/api/v1/pairing/claim", pairingClaimBody(first, refusedDevice, { label: "Refused phone", model: "iPhone17,1" }), headers);
  const claimed = claim.json as { deviceId: string; challenge: Challenge };
  await host.owner("GET", "/api/v1/pairing/pending");
  await host.owner("POST", `/api/v1/pairing/pending/${claimed.deviceId}/confirm`, { code: "000000000000" });
  await host.owner("POST", `/api/v1/pairing/pending/${claimed.deviceId}/confirm`, {});
  await host.owner("POST", `/api/v1/pairing/pending/${claimed.deviceId}/reject`);
  await host.plain("POST", "/api/v1/pairing/session", await signChallenge(claimed.challenge, refusedDevice), headers);
  await host.owner("GET", "/api/v1/pairing/pending");
  // A tablet that types the code instead of scanning the link, with a one-day session.
  const tablet = await DeviceIdentity.generate();
  const second = parsePairingLink(((await host.owner("POST", "/api/v1/pairing/offers")).json as { url: string }).url);
  const typed = await host.plain("POST", "/api/v1/pairing/code", pairingCodeBody(humanCode(second.secret), tablet, { label: "Oracle tablet", model: "iPad16,3", sessionExpiration: "1d" }), headers);
  const typedClaim = typed.json as { deviceId: string; challenge: Challenge };
  await host.owner("POST", `/api/v1/pairing/pending/${typedClaim.deviceId}/confirm`, { code: await verificationCode(typedClaim.challenge) });
  await host.plain("POST", "/api/v1/pairing/session", await signChallenge(typedClaim.challenge, tablet), headers);
  // The same link again, and an offer cancelled before its claim.
  await host.plain("POST", "/api/v1/pairing/claim", pairingClaimBody(second, tablet, { label: "Again", model: "iPad16,3" }), headers);
  const third = (await host.owner("POST", "/api/v1/pairing/offers")).json as { offerId: string; url: string };
  await host.owner("POST", `/api/v1/pairing/offers/${third.offerId}/cancel`);
  await host.plain("POST", "/api/v1/pairing/claim", pairingClaimBody(parsePairingLink(third.url), tablet, { label: "Late", model: "iPad16,3" }), headers);
  await host.owner("GET", "/api/v1/devices");
});

scenario("devices", "list-rename-revoke-forget", async ({ host, device, track, settle }) => {
  const first = await device({ label: "First browser", model: "Chrome" });
  const second = await device({ label: "Second phone", model: "iPhone17,1" });
  const owner = track(await Connection.owner(host));
  await owner.call("initialize", INIT);
  await first.sealed.call("events.subscribe");
  await owner.call("devices.list");
  await first.sealed.call("devices.list");
  await first.sealed.http("GET", "/api/v1/devices");
  await owner.call("devices.rename", { deviceId: second.paired.deviceId, label: "Renamed phone" });
  await settle();
  await owner.call("devices.rename", { deviceId: second.paired.deviceId, label: "" });
  await first.sealed.call("devices.rename", { deviceId: first.paired.deviceId, label: "Mine" });
  // A device renames itself over HTTP with a signed action.
  const renameTarget = `/api/v1/devices/${first.paired.deviceId}`;
  await first.sealed.http("PATCH", renameTarget, {
    label: "Signed rename",
    ...(await signedAction(first.paired, "device.rename", renameTarget, ["Signed rename"])),
  });
  await settle();
  await first.sealed.http("PATCH", renameTarget, { label: "Unsigned rename" });
  // A device may disconnect only itself; a still-connected device cannot be forgotten.
  const otherTarget = `/api/v1/devices/${second.paired.deviceId}/revoke`;
  await first.sealed.call("devices.revoke", { deviceId: second.paired.deviceId, signed: await signedAction(first.paired, "device.revoke", otherTarget, []) });
  // Over RPC the signature travels in `signed`; beside the other params it is an unknown field.
  await first.sealed.call("devices.revoke", { deviceId: second.paired.deviceId, ...(await signedAction(first.paired, "device.revoke", otherTarget, [])) });
  await first.sealed.call("devices.revoke", { deviceId: first.paired.deviceId });
  await owner.call("devices.forget", { deviceId: second.paired.deviceId });
  // The second device disconnects itself; its socket ends.
  const ownTarget = `/api/v1/devices/${second.paired.deviceId}/revoke`;
  await second.sealed.call("devices.revoke", { deviceId: second.paired.deviceId, signed: await signedAction(second.paired, "device.revoke", ownTarget, []) });
  await eventually("the revoked device's socket to end", () => second.sealed.closed);
  await settle();
  await owner.call("devices.list");
  await owner.call("devices.forget", { deviceId: second.paired.deviceId });
  await settle();
  // The owner disconnects the first; forgetting twice is a 404.
  await owner.call("devices.revoke", { deviceId: first.paired.deviceId });
  await owner.call("devices.revoke", { deviceId: "00000000-0000-4000-8000-000000000000" });
  await owner.call("devices.forget", { deviceId: first.paired.deviceId });
  await owner.call("devices.forget", { deviceId: first.paired.deviceId });
  await owner.call("devices.list");
  // A revoked session opens no sealed connection.
  const revoked = await Connection.sealed(host, first.paired, { initialize: false });
  await revoked.call("auth.challenge");
  await host.plain("POST", "/api/v1/pairing/session/refresh-challenge", { deviceId: first.paired.deviceId }, { origin: EXTENSION_ORIGIN });
});

scenario("host-status", "status-and-name", async ({ host, device, track, settle }) => {
  const { sealed } = await device();
  const owner = track(await Connection.owner(host));
  await owner.call("initialize", INIT);
  await host.plain("GET", "/healthz");
  await host.plain("GET", "/readyz");
  await host.owner("GET", "/readyz");
  await host.plain("GET", "/api/v1/host/status");
  await host.owner("GET", "/api/v1/host/status");
  await host.owner("GET", "/api/v1/runtime/capabilities");
  await owner.call("host.status");
  await sealed.call("host.status");
  await sealed.http("GET", "/api/v1/runtime/capabilities");
  await owner.call("host.name");
  await sealed.call("host.rename", { name: "  Studio  " });
  await settle();
  await owner.call("host.name");
  await host.owner("PUT", "/api/v1/host/name", { name: "x".repeat(200) });
  await host.owner("PUT", "/api/v1/host/name", { name: "bad\u0007name" });
  await host.owner("PUT", "/api/v1/host/name", {});
  await owner.call("host.rename", { name: null });
  await settle();
  await host.owner("GET", "/api/v1/host/name");
  await owner.call("host.status");
});

scenario(
  "host-status",
  "ready-host",
  async ({ host, device, track }) => {
    // A host whose agent runtime answers (the synthetic replay runtime): ready, not degraded.
    await host.chat();
    const { sealed } = await device();
    const owner = track(await Connection.owner(host));
    await owner.call("initialize", INIT);
    await host.plain("GET", "/healthz");
    await host.plain("GET", "/readyz");
    await host.owner("GET", "/readyz");
    await host.owner("GET", "/api/v1/host/status");
    await owner.call("host.status");
    await sealed.call("host.status");
    await host.owner("GET", "/api/v1/runtime/capabilities");
    await sealed.http("GET", "/api/v1/runtime/capabilities");
    await host.plain("GET", "/api/v1/runtime/capabilities");
  },
  { replay: true },
);
