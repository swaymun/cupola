// @effect-diagnostics globalFetch:off -- the phone asks the host as any HTTP client does.
// @effect-diagnostics nodeBuiltinImport:off -- the real CLI and server, a stand-in tailscale command and a scripted helper.
// @effect-diagnostics globalTimers:off -- waits on real processes.
// @effect-diagnostics globalDate:off -- pairing deadlines are wall-clock.
/**
 * Owner 2026-11-17: the computer view still works over Tailscale once the route runs through T3's
 * @t3tools/tailscale. End to end, with nothing scripted but the edges:
 *   - the real `cupola start --foreground` supervises Cupola's real server and publishes the route
 *     through a stand-in `tailscale` (TAILSCALE_BIN) that answers from files, as tailscaled would;
 *   - a phone pairs and opens the sealed channel on the published Tailscale origin. Tailscale Serve
 *     forwards to the loopback listener with the phone's Origin and the MagicDNS Host, so the phone
 *     here sends exactly those to the loopback listener;
 *   - a scripted computer helper (no screen; WONDER_COMPUTER_USE_BIN) offers a home network and a
 *     Tailscale ICE candidate, and the phone answers with both kinds of its own.
 * Owner 2026-11-22 (W18-SCREEN-SHARE): a phone on the Tailscale route has no home network path, so
 * the Tailscale candidates must come out as sent, in both directions (wire.ts arrivedOverTailscale
 * skips tailscaleLast). The home network route's ranking is modules/computer-signaling relay.test.ts.
 * Not covered: real tailscaled, real Serve TLS and WebRTC media; the lead checks those live.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { claimBody, key, phoneCode, signedChallenge } from "../../modules/pairing/test/routeHelpers.ts";
import { connectSealed, type SealedClient } from "../../modules/t3-socket/test/sealedClient.ts";
import { freePort, waitFor } from "./fixture.ts";

const CLI = NodePath.resolve(import.meta.dirname, "../src/main.ts");
const NAME = "host.example.ts.net";
const ORIGIN = `https://${NAME}:8444`;
const HOST_VIEW = "wonder-host-view";

/** A stand-in `tailscale`: one signed-in node, and a Serve config the publish command writes. */
const TAILSCALE = (listen: string): string => `#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\\n' "$*" >> tailscale-calls
case "$*" in
  'serve status --json') cat serve.json ;;
  'status --json') printf '%s' '{"BackendState":"Running","Self":{"ID":"node-1","DNSName":"${NAME}.","CapMap":{"https":null}}}' ;;
  'serve --bg --https=8444 http://${listen}') printf '%s' '${JSON.stringify({
    TCP: { "8444": { HTTPS: true } },
    Web: { [`${NAME}:8444`]: { Handlers: { "/": { Proxy: `http://${listen}` } } } },
  })}' > serve.json ;;
  *) exit 99 ;;
esac
`;

/** The candidates on each side: a home network address and a Tailscale one at the same priority. */
const HELPER_HOME = "candidate:1 1 udp 2122260223 192.168.1.102 50290 typ host";
const HELPER_TAILSCALE = "candidate:2 1 udp 2122260223 100.102.158.89 52869 typ host";
const PHONE_TAILSCALE = "candidate:4 1 udp 2122194687 100.80.1.2 60001 typ host generation 0 network-cost 50";

/**
 * A scripted computer helper speaking the host's stdio protocol (tests/oracle/tools/scenarios/
 * fake-helper.py, in Node), whose offer carries both candidates. What the host forwards to it is
 * written beside it (its environment is filtered, so the folder comes from its own path).
 */
const HELPER = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const here = path.dirname(process.argv[1]);
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const args = process.argv.slice(2);
if (args[0] === "--discover-sources") {
  readline.createInterface({ input: process.stdin }).on("line", () => out({ available: true, sources: [], capture: { available: true, liveQualityChange: true } }));
  return;
}
if (args[0] === "--dock") { out({ available: true, pinned: [], recent: [] }); process.exit(0); }
if (args[0] === "--launch-app") process.exit(0);
let session = null;
let generation = 1;
const SOURCE = "display:1";
const status = (state, source = null, revision = 0, more = {}) => ({ state, sessionID: session, generation, sourceID: source, geometryRevision: revision, ...more });
const signal = (event, more = {}) => ({ event, sessionID: session, generation, peerRevision: "p1", ...more });
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const request = JSON.parse(line);
  const params = request.params || {};
  session = params.sessionID ?? session;
  generation = params.generation ?? generation;
  const id = request.id;
  fs.appendFileSync(path.join(here, "helper-requests"), JSON.stringify(request) + "\\n");
  switch (request.method) {
    case "capabilities":
      out({ id, result: { protocolVersion: 1, control: { available: false }, capture: { available: true, liveQualityChange: true } } });
      break;
    case "capture.prepare":
      out({ id, result: { status: status("awaitingSource") } });
      break;
    case "capture.pick":
      out({ id, result: { status: status("awaitingSource") } });
      out({ event: "capture.sourceSelected", status: status("ready", SOURCE, 1), source: { id: SOURCE, title: "Display", kind: "display", width: 1920, height: 1080, scale: 1 } });
      break;
    case "capture.start":
      out({ id, result: {} });
      out(signal("signal.peerReady"));
      out(signal("signal.offer", { type: "offer", sdp: "v=0\\r\\na=mid:0\\r\\na=${HELPER_HOME}\\r\\na=${HELPER_TAILSCALE}\\r\\n" }));
      for (const candidate of [${JSON.stringify(HELPER_HOME)}, ${JSON.stringify(HELPER_TAILSCALE)}]) out(signal("signal.candidate", { candidate, sdpMid: "0", sdpMLineIndex: 0 }));
      break;
    case "signal.answer":
      out({ id, result: {} });
      out({ event: "capture.frameMetadata", status: status("capturing", SOURCE, 1, { lastFrame: { sessionID: session, generation, sourceWidth: 1920, sourceHeight: 1080, scale: 1 } }) });
      out(signal("signal.peerState", { state: "connected" }));
      break;
    case "stop":
      out({ id, result: {} });
      process.exit(0);
    default:
      out({ id, result: {} });
  }
});
`;

/** The priority field of an ICE candidate line. */
const priority = (candidate: string): number => Number(candidate.split(" ")[3]);

interface Answer {
  readonly status: number;
  readonly json: Record<string, unknown>;
}

/** One HTTP request of a sealed client (`http.request`), its body JSON. */
async function http(client: SealedClient, method: string, path: string, body?: unknown): Promise<Answer> {
  const result = (await client.ok("http.request", { method, path, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })) as {
    status: number;
    body: string;
  };
  const text = Buffer.from(result.body, "base64").toString("utf8");
  return { status: result.status, json: (text === "" ? {} : JSON.parse(text)) as Record<string, unknown> };
}

describe("the computer view over the Tailscale route T3's package publishes", () => {
  it("a_phone_on_the_tailscale_origin_completes_a_computer_session_with_tailscale_candidates_as_sent", { timeout: 180_000 }, async () => {
    // A short name: the host's stop channel is a socket under the folder's real path (/private/var/… on macOS), which holds 103 bytes.
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-cts-"));
    const port = await freePort();
    const listen = `127.0.0.1:${port}`;
    const write = (file: string, contents: string, mode = 0o600) => NodeFS.writeFileSync(NodePath.join(root, file), contents, { mode });
    const read = (file: string) => (NodeFS.existsSync(NodePath.join(root, file)) ? NodeFS.readFileSync(NodePath.join(root, file), "utf8") : "");
    NodeFS.mkdirSync(NodePath.join(root, "headless"));
    NodeFS.mkdirSync(NodePath.join(root, "home"));
    NodeFS.mkdirSync(NodePath.join(root, "bin"));
    write("headless/config.json", JSON.stringify({ tunnel: "tailscale", httpsPort: 8444, listenAddr: listen, homeNetwork: { enabled: false, port: 3778 } }));
    write("headless/loopback-capability", "computer-ts-capability");
    write("serve.json", "{}");
    write("tailscale", TAILSCALE(listen), 0o700);
    write("bin/helper", HELPER, 0o700);
    const env = {
      PATH: `${NodePath.dirname(process.execPath)}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      HOME: NodePath.join(root, "home"),
      WONDER_DATA_DIR: root,
      TAILSCALE_BIN: NodePath.join(root, "tailscale"),
      WONDER_COMPUTER_USE_ENABLED: "1",
      WONDER_COMPUTER_USE_BIN: NodePath.join(root, "bin", "helper"),
      T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_OTEL_SDK_DISABLED: "true",
    };
    const log = NodeFS.openSync(NodePath.join(root, "cli.log"), "a");
    const host = NodeChild.spawn(process.execPath, [CLI, "start", "--foreground"], { env, stdio: ["ignore", log, log] });
    NodeFS.closeSync(log);
    let client: SealedClient | undefined;
    const why = () => `cli=${read("cli.log").slice(-4000)}\ntailscale=${read("tailscale-calls")}\norigin=${read("headless/origin-status.jsonl")}`;
    try {
      // The route: published with T3's arguments on the same port and target, and ready at the same origin.
      const ready = () => read("headless/origin-status.jsonl").split("\n").some((line) => line.includes('"state":"ready"'));
      await waitFor("the Tailscale route", ready, why, 90);
      const readyLine = read("headless/origin-status.jsonl").split("\n").find((line) => line.includes('"state":"ready"')) ?? "";
      assert.strictEqual((JSON.parse(readyLine) as Record<string, unknown>)["origin"], ORIGIN);
      assert.include(read("tailscale-calls").split("\n"), `serve --bg --https=8444 http://${listen}`);
      await waitFor("the server", () => fetch(`http://${listen}/healthz`).then((answer) => answer.ok, () => false), why, 90);

      // Pairing, with the Origin and Host Tailscale Serve forwards.
      const base = `http://${listen}`;
      const asPhone = { "content-type": "application/json", origin: ORIGIN, host: `${NAME}:8444` };
      const asOwner = { "content-type": "application/json", "x-wonder-loopback-capability": "computer-ts-capability" };
      const post = async (path: string, headers: Record<string, string>, body: unknown): Promise<Answer> => {
        const answer = await fetch(`${base}${path}`, { method: "POST", headers, ...(body === null ? {} : { body: JSON.stringify(body) }) });
        const text = await answer.text();
        return { status: answer.status, json: (text === "" ? {} : JSON.parse(text)) as Record<string, unknown> };
      };
      const offer = await post("/api/v1/pairing/offers", asOwner, null);
      assert.strictEqual(offer.status, 201, JSON.stringify(offer.json));
      const link = new URL(String(offer.json["url"]));
      assert.strictEqual(link.origin, ORIGIN, "the pairing link names the Tailscale origin");
      const pin = new URLSearchParams(link.hash.slice(1)).get("hostKey") ?? assert.fail("no host key in the link");
      const signingKey = key(41);
      const claim = await post("/api/v1/pairing/code", asPhone, claimBody(offer.json["humanCode"], signingKey, "Tailscale phone", "iPhone"));
      assert.strictEqual(claim.status, 200, JSON.stringify(claim.json));
      const deviceId = String(claim.json["deviceId"]);
      const challenge = claim.json["challenge"];
      const confirmed = await post(`/api/v1/pairing/pending/${deviceId}/confirm`, asOwner, { code: phoneCode(challenge) });
      assert.strictEqual(confirmed.status, 204, JSON.stringify(confirmed.json));
      const session = await post("/api/v1/pairing/session", asPhone, signedChallenge(signingKey, deviceId, challenge));
      assert.strictEqual(session.status, 200, JSON.stringify(session.json));

      // The sealed channel, bound to the Tailscale origin and the host key the link pinned.
      client = await connectSealed(`ws://${listen}/api/v1/rpc/sealed`, ORIGIN, pin, String(session.json["sessionToken"]));
      const authChallenge = await client.ok("auth.challenge");
      await client.ok("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "Cupola" },
        auth: { deviceId, csrfToken: String(session.json["csrfToken"]), ...signedChallenge(signingKey, deviceId, authChallenge) },
      });
      const hostInstallationId = String(claim.json["hostInstallationId"] ?? (challenge as Record<string, unknown>)["hostInstallationId"]);

      // computer.session: the helper's offer reaches the phone with its Tailscale candidate as sent.
      const created = await http(client, "POST", "/api/v1/computer/sessions", {
        clientRequestId: "computer-ts-1",
        conversationId: HOST_VIEW,
        hostInstallationId,
      });
      assert.strictEqual(created.status, 201, JSON.stringify(created.json));
      const sessionPath = `/api/v1/computer/sessions/${String(created.json["id"])}`;
      const binding = { generation: 1, conversationId: HOST_VIEW, hostInstallationId };
      let polled: Answer | undefined;
      await waitFor(
        "the helper's offer",
        async () => {
          polled = await http(client!, "POST", `${sessionPath}/signaling`, { ...binding, cursor: 0 });
          const candidates = polled.json["candidates"] as ReadonlyArray<unknown> | undefined;
          return polled.json["offer"] != null && (candidates?.length ?? 0) >= 2;
        },
        () => `${JSON.stringify(polled?.json)}\nhelper=${read("bin/helper-requests")}\n${why()}`,
        60,
      );
      const signaling = polled!.json;
      const offered = String((signaling["offer"] as Record<string, unknown>)["sdp"]);
      assert.include(offered, `a=${HELPER_HOME}\r\n`);
      assert.include(offered, `a=${HELPER_TAILSCALE}\r\n`);
      const relayed = (signaling["candidates"] as ReadonlyArray<Record<string, unknown>>).map((candidate) => String(candidate["candidate"]));
      assert.deepStrictEqual(relayed, [HELPER_HOME, HELPER_TAILSCALE]);
      assert.strictEqual(priority(relayed[1]!), priority(relayed[0]!), "on the Tailscale route its candidate keeps its rank");

      // The phone's answer and its Tailscale candidate reach the helper, as sent too.
      const peerRevision = String(signaling["peerRevision"]);
      const answered = await http(client, "POST", `${sessionPath}/signaling/answer`, { ...binding, peerRevision, type: "answer", sdp: "v=0\r\na=phone-answer\r\n" });
      assert.isBelow(answered.status, 300, JSON.stringify(answered.json));
      const sent = await http(client, "POST", `${sessionPath}/signaling/candidate`, {
        ...binding,
        peerRevision,
        sequence: 1,
        candidate: PHONE_TAILSCALE,
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment: "phon",
      });
      assert.isBelow(sent.status, 300, JSON.stringify(sent.json));
      let state: Answer | undefined;
      await waitFor(
        "the view to be live",
        async () => {
          state = await http(client!, "GET", sessionPath);
          return state.json["state"] === "live";
        },
        () => `${JSON.stringify(state?.json)}\nhelper=${read("bin/helper-requests")}`,
        60,
      );
      const forwarded = () =>
        read("bin/helper-requests")
          .split("\n")
          .filter((line) => line.includes('"signal.candidate"'))
          .map((line) => String(((JSON.parse(line) as { params: Record<string, unknown> }).params)["candidate"]));
      await waitFor("the phone's candidate at the helper", () => forwarded().length > 0, () => read("bin/helper-requests"), 30);
      assert.deepStrictEqual(forwarded(), [PHONE_TAILSCALE]);
    } finally {
      await client?.close();
      host.kill("SIGTERM");
      await new Promise((resolve) => (host.exitCode !== null || host.signalCode !== null ? resolve(undefined) : host.once("exit", resolve)));
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
