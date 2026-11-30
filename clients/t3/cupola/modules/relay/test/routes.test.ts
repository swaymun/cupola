// @effect-diagnostics nodeBuiltinImport:off -- the relay's files and a stand-in cloudflared are on disk.
/**
 * The relay through a whole host: the tests of crates/wonderd/src/relay.rs `mod tests` that use
 * the daemon's router, and the relay tests of crates/wonderd/src/rpc/tests.rs. Each keeps its Rust
 * name.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { layer as pairingLayer } from "@cupola/module-pairing";
import { actionTranscriptToBytes } from "@cupola/api/transcript";
import * as RpcCore from "@cupola/module-rpc-core";
import { makeTestHost, TEST_CAPABILITY, TEST_ORIGIN, type TestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { layer as devicesLayer } from "../../devices/src/index.ts";
import { layer as hostStatusLayer } from "../../host-status/src/index.ts";
import { sign } from "../../../api/test/helpers.ts";
import {
  at,
  type Client,
  code,
  connected,
  connectSealed,
  ok,
  pairedPhone,
  rpcError,
  SESSION_COOKIE,
  signedChallenge,
  upsertDevice,
} from "../../rpc-core/test/hostHelpers.ts";
import * as RelayModule from "../src/index.ts";
import * as Relay from "../src/relay.ts";
import { actionBodySha256 } from "../src/signedAction.ts";
import { HostKeyFile } from "@cupola/module-rpc-core";
import * as Managed from "../src/cloudflared.ts";
import {
  downloadServer,
  fakeCloudflared,
  fast,
  generatedKey,
  GRANT,
  LABEL,
  lines,
  ORIGIN,
  run,
  sha256,
  stubWorker,
  supervisor,
  tempDir,
  token,
  until,
  untilReady,
  versionedCloudflared,
} from "./helpers.ts";

const { codes } = RpcCore.Protocol;
const OWNER = { "x-wonder-loopback-capability": TEST_CAPABILITY };
const RELAY_HOST = "r-k7xq2abcdefghijklmnopqrstu.getcupola.app";

/** crates/wonderd/src/ingestion.rs tests::fixture with `state.relay` as the test gives it. */
async function fixture(environment: Relay.Environment = Relay.environmentDisabled()): Promise<TestHost> {
  const host = await makeTestHost({
    modules: [RpcCore.layer, pairingLayer, devicesLayer, hostStatusLayer, RelayModule.layerWith(environment)],
    seams: Layer.mergeAll(RelayModule.layerRelayRoute, RpcCore.State.layerNoHomeRoutes),
  });
  await upsertDevice(host, "owner", "Owner");
  return host;
}

const remove = (dir: string): void => NodeFs.rmSync(dir, { recursive: true, force: true });

describe("the relay's routes (crates/wonderd/src/relay.rs)", () => {
  /**
   * A paired phone hands over the Worker's grant with its device signature: unsigned, tampered or
   * replayed requests start nothing; the signed one starts the tunnel with that grant.
   */
  it("a_paired_phones_signed_grant_starts_the_tunnel", async () => {
    const bin = tempDir();
    const stub = await stubWorker([token("token-one")]);
    const { binary, record } = fakeCloudflared(bin, undefined);
    const host = await fixture({ cloudflared: Relay.Cloudflared.at(binary), worker: stub.base, timing: fast() });
    try {
      assert.strictEqual((await host.owner("PUT", "/api/v1/relay/settings", { allowed: true })).status, 200);
      const key = await pairedPhone(host);
      const path = "/api/v1/relay/enable";
      const issued = await host.run(Clock.currentTimeMillis);
      const signature = sign(
        key.scalar,
        actionTranscriptToBytes({
          action: "relay.enable",
          target: path,
          bodySha256: actionBodySha256({ grant: GRANT, label: LABEL }),
          actionNonce: "relay-proof",
          sessionBinding: "csrf-token",
          deviceId: "phone",
          hostInstallationId: host.state.hostInstallationId,
          issuedAtMs: BigInt(issued),
          expectedState: "allowed",
        }),
      );
      const signed = { grant: GRANT, label: LABEL, actionNonce: "relay-proof", issuedAtMs: issued, signature };
      const tampered = { ...signed, label: "abcdefghijklmnopqrstuvwxyz" };
      for (const [body, expected] of [
        [{ grant: GRANT, label: LABEL }, 401],
        [tampered, 401],
        [signed, 200],
        [signed, 401],
      ] as const) {
        const answer = await host.request({
          method: "POST",
          path,
          headers: { origin: TEST_ORIGIN, cookie: SESSION_COOKIE, "x-wonder-csrf": "csrf-token" },
          body,
        });
        assert.strictEqual(answer.status, expected, JSON.stringify(body));
      }
      await untilReady(host.config.dataDir);
      assert.strictEqual(stub.requests.length, 1, "only the signed grant reached the Worker");
      assert.strictEqual(stub.requests[0]![0], `connect ${LABEL}`);
      assert.strictEqual(stub.requests[0]![1]["grant"], GRANT);
      assert.strictEqual(lines(record).length, 1);
    } finally {
      await host.close();
      await stub.close();
      remove(bin);
    }
  });

  /** `/pair` through the host's router, as `cloudflared` would deliver it with `named` as its `Host` header (or as an absolute URI with undefined). */
  const pairStatus = async (host: TestHost, named: string | undefined): Promise<number> =>
    (
      await host.request(
        named === undefined
          ? { method: "GET", path: "/pair", authority: RELAY_HOST }
          : { method: "GET", path: "/pair", headers: { host: named } },
      )
    ).status;

  /**
   * The auth middleware compares the relay address as DNS does: a port, case or trailing dot in
   * `Host`, or an absolute request URI, still names it.
   */
  it("router_refuses_the_pairing_page_for_every_spelling_of_the_relay_address", async () => {
    const host = await fixture();
    try {
      await host.run(
        Relay.writeStatus(host.config.dataDir, {
          enabled: true,
          state: "ready",
          label: LABEL,
          origin: `https://${RELAY_HOST}`,
          detail: undefined,
        }),
      );
      for (const named of [
        RELAY_HOST,
        `${RELAY_HOST}:443`,
        RELAY_HOST.toUpperCase(),
        `${RELAY_HOST}.`,
        `${RELAY_HOST.toUpperCase()}.:443`,
        undefined,
      ]) {
        assert.strictEqual(await pairStatus(host, named), 404, String(named));
      }
      for (const named of ["127.0.0.1:3777", "wonder.example.ts.net", "getcupola.app"]) {
        assert.strictEqual(await pairStatus(host, named), 200, named);
      }
    } finally {
      await host.close();
    }
  });

  /**
   * The first request a new tunnel can carry already meets the gate: the address is recorded
   * before `cloudflared` starts, not when it registers.
   */
  it("router_refuses_the_pairing_page_before_the_tunnel_registers", async () => {
    const host = await fixture();
    const relayDir = tempDir();
    const stub = await stubWorker([token("token-one")]);
    try {
      const started = NodePath.join(relayDir, "started");
      const go = NodePath.join(relayDir, "go");
      const binary = NodePath.join(relayDir, "cloudflared");
      NodeFs.writeFileSync(
        binary,
        `#!/bin/sh\ntouch '${started}'\nwhile [ ! -e '${go}' ]; do sleep 0.01; done\n` +
          "echo 'INF Registered tunnel connection connIndex=0' >&2\nexec sleep 600\n",
        { mode: 0o755 },
      );
      const running = run(supervisor(host.config.dataDir, binary, stub.base, generatedKey()), "grant-secret");

      await until(() => assert.isTrue(NodeFs.existsSync(started), "cloudflared never started"));
      assert.notStrictEqual(Relay.readStatus(host.config.dataDir).state, "ready");
      assert.strictEqual(await pairStatus(host, `${RELAY_HOST}:443`), 404, "refused before the first registration line");

      NodeFs.writeFileSync(go, "");
      await untilReady(host.config.dataDir);
      await running.stop();
      await running.finished;
    } finally {
      await host.close();
      await stub.close();
      remove(relayDir);
    }
  });
});

describe("the relay over RPC (crates/wonderd/src/rpc/tests.rs)", () => {
  const serve = async (host: TestHost): Promise<string> => `${(await host.listen()).base.replace("http://", "ws://")}/api/v1/rpc`;

  it("the_owner_allows_the_relay_before_a_grant_can_start_it", async () => {
    const host = await fixture();
    try {
      const owner = await connected(await serve(host), OWNER);
      ok(await owner.call("initialize", { protocolVersion: 1, clientInfo: { name: "relay-test", version: "0.1.0" } }));
      const status = ok(await owner.call("relay.status"));
      // `validate_result("relay.status", ..)`: the fields of the checked-in schema's RelayView.
      assert.deepStrictEqual(Object.keys(status as object).toSorted(), ["allowed", "detail", "enabled", "origin", "state"]);
      assert.strictEqual(at(status, "allowed"), false);
      assert.strictEqual(at(status, "state"), "off");
      assert.strictEqual(code(await owner.call("relay.enable", { grant: GRANT, label: LABEL })), codes.forHttpStatus(403));
      const allowed = ok(await owner.call("relay.set", { allowed: true }));
      assert.deepStrictEqual(Object.keys(allowed as object).toSorted(), ["allowed", "detail", "enabled", "origin", "state"]);
      assert.strictEqual(at(allowed, "allowed"), true);
      assert.strictEqual(at(allowed, "enabled"), false);
      assert.strictEqual(at(allowed, "detail"), Relay.WAITING_MESSAGE);
      // A malformed grant is refused before anything starts.
      assert.strictEqual(
        code(await owner.call("relay.enable", { grant: "short", label: "k7xq2abcdefghijklmnopqrstu" })),
        codes.forHttpStatus(400),
      );
      const off = ok(await owner.call("relay.set", { allowed: false }));
      assert.strictEqual(at(off, "allowed"), false);
      assert.isFalse(Relay.readSettings(host.config.dataDir).allowed);
      owner.socket.terminate();
    } finally {
      await host.close();
    }
  });

  /**
   * The relay half of rpc/tests.rs `device_contract`, which `../../rpc-core/test/host.test.ts`
   * left out while the relay was not ported: a signed-in phone cannot allow the relay, and its
   * unsigned grant is refused.
   */
  it("a_paired_device_proves_its_session_and_keeps_todays_limits (the relay's limits)", async () => {
    const host = await fixture();
    try {
      const key = await pairedPhone(host);
      const phone = await connected(await serve(host), { cookie: SESSION_COOKIE, origin: TEST_ORIGIN });
      const challenge = ok(await phone.call("auth.challenge"));
      ok(await phone.call("initialize", { protocolVersion: 1, clientInfo: { name: "phone" }, auth: signedChallenge(key, challenge) }));
      // Only the owner, on the computer, allows the relay.
      const refused = rpcError(await phone.call("relay.set", { allowed: true }));
      assert.strictEqual(refused.code, codes.forHttpStatus(403));
      assert.strictEqual(refused.message, "turn the relay on or off on the computer");
      assert.strictEqual(
        code(await phone.call("relay.enable", { grant: "A".repeat(43), label: "k7xq2abcdefghijklmnopqrstu" })),
        codes.forHttpStatus(401),
      );
      assert.isFalse(Relay.readSettings(host.config.dataDir).allowed);
      phone.socket.terminate();
    } finally {
      await host.close();
    }
  });
});

describe("the relay's cloudflared question (Cupola's own route)", () => {
  /**
   * The owner allowed the relay on the computer and the phone handed over its grant, but there is
   * no cloudflared: the phone reads the question and answers it inside its sealed channel
   * (`http.request`), and the host downloads the pinned release and starts the tunnel.
   */
  it("a paired phone answers the question over its sealed channel and the tunnel starts", async () => {
    const scratch = tempDir();
    const record = NodePath.join(scratch, "runs.log");
    const release = Buffer.from(versionedCloudflared(Managed.PINNED_VERSION, record));
    const downloads = await downloadServer(release);
    const stub = await stubWorker([token("token-one"), token("token-two")]);
    const host = await fixture({
      cloudflared: Relay.Cloudflared.search([NodePath.join(scratch, "empty")]),
      worker: stub.base,
      timing: fast(),
      install: { platform: process.platform, arch: process.arch, asset: { url: downloads.url, sha256: sha256(release), archive: "binary" } },
    });
    try {
      assert.strictEqual((await host.owner("PUT", "/api/v1/relay/settings", { allowed: true })).status, 200);
      assert.strictEqual((await host.owner("POST", "/api/v1/relay/enable", { grant: GRANT, label: LABEL })).status, 200);
      await until(() => assert.strictEqual(Relay.readStatus(host.config.dataDir).detail, Relay.CLOUDFLARED_QUESTION));

      const key = await pairedPhone(host);
      const { base } = await host.listen();
      const pin = (await host.run(HostKeyFile.hostKey(host.config.dataDir))).pin();
      const sealed = await connectSealed(`${base.replace("http://", "ws://")}/api/v1/rpc/sealed`, TEST_ORIGIN, pin, "session-token");
      const phone: Client = typeof sealed === "object" ? sealed : assert.fail(`no sealed socket: ${sealed}`);
      const challenge = ok(await phone.call("auth.challenge"));
      ok(await phone.call("initialize", { protocolVersion: 1, clientInfo: { name: "phone" }, auth: signedChallenge(key, challenge) }));
      const http = async (method: string, path: string, body?: unknown) => {
        const answer = ok(
          await phone.call("http.request", { method, path, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
        );
        const text = Buffer.from(String(at(answer, "body")), "base64").toString("utf8");
        return { status: at(answer, "status"), text, json: at(answer, "contentType") === "application/json" ? (JSON.parse(text) as unknown) : undefined };
      };

      const relay = await http("GET", "/api/v1/relay");
      assert.strictEqual(at(relay.json, "detail"), Relay.CLOUDFLARED_QUESTION, "relay.status carries the question as its detail");
      const asked = await http("GET", "/api/v1/relay/cloudflared");
      assert.strictEqual(asked.status, 200);
      assert.deepStrictEqual(asked.json, {
        state: "needed",
        source: null,
        version: Managed.PINNED_VERSION,
        question: Relay.CLOUDFLARED_QUESTION,
        detail: null,
      });
      assert.deepStrictEqual(downloads.requests, []);
      const malformed = await http("POST", "/api/v1/relay/cloudflared", { install: "yes" });
      assert.strictEqual(malformed.status, 422, `a malformed answer is refused: ${malformed.text}`);
      assert.strictEqual(Relay.readStatus(host.config.dataDir).detail, Relay.CLOUDFLARED_QUESTION, "and changes nothing");

      const answered = await http("POST", "/api/v1/relay/cloudflared", { install: true });
      assert.strictEqual(answered.status, 200);
      await untilReady(host.config.dataDir);
      assert.deepStrictEqual(downloads.requests, ["GET /cloudflared"]);
      assert.strictEqual(lines(record).filter((line) => line.startsWith("start ")).length, 1, "one connector");
      assert.strictEqual(at((await http("GET", "/api/v1/relay/cloudflared")).json, "source"), "managed");
      phone.socket.terminate();
    } finally {
      await host.close();
      await stub.close();
      await downloads.close();
      remove(scratch);
    }
  });

  it("only an owner reads or answers it", async () => {
    const host = await fixture();
    try {
      // No session: an untrusted origin is refused before anything else, a trusted one without a session too.
      assert.strictEqual((await host.request({ method: "GET", path: "/api/v1/relay/cloudflared", headers: { origin: "https://elsewhere.example" } })).status, 403);
      assert.strictEqual((await host.request({ method: "GET", path: "/api/v1/relay/cloudflared", headers: { origin: TEST_ORIGIN } })).status, 401);
      assert.strictEqual(
        (await host.request({ method: "POST", path: "/api/v1/relay/cloudflared", headers: { origin: TEST_ORIGIN }, body: { install: true } })).status,
        401,
      );
      // No download is offered on a host without one (Rust's behavior): the owner installs it.
      const shown = await host.owner("GET", "/api/v1/relay/cloudflared");
      assert.strictEqual(shown.status, 200);
      assert.strictEqual(at(shown.json, "state"), "manual");
      assert.strictEqual(at(shown.json, "detail"), Relay.NO_CLOUDFLARED_MESSAGE);
    } finally {
      await host.close();
    }
  });
});

describe("signed actions (crates/wonderd/src/lib.rs action_body_sha256)", () => {
  it("hashes the JSON text serde_json writes for the body, keys in byte order", () => {
    const text = `{"grant":"${GRANT}","label":"${LABEL}"}`;
    const expected = NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
    assert.strictEqual(actionBodySha256({ label: LABEL, grant: GRANT }), expected);
    assert.strictEqual(actionBodySha256([]), NodeCrypto.createHash("sha256").update("[]").digest("hex"));
    assert.strictEqual(ORIGIN, `https://${RELAY_HOST}`);
  });
});
