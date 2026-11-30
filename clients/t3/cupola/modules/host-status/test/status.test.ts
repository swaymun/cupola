// @effect-diagnostics nodeBuiltinImport:off -- the status log and the host key are files the tests write.
/**
 * The host-status tests of the Rust host, each under its Rust name, against this module's routes
 * on a test host: crates/wonderd/src/lib.rs `mod tests`, crates/wonderd/src/host_name.rs
 * `mod tests`, and the host-proof part of a crates/wonderd/src/lan.rs test that the proof route
 * serves without the home listener. crates/wonder-store/src/host_name.rs's test is in
 * `cupola/store/test/hostName.test.ts`.
 */
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as RpcCore from "@cupola/module-rpc-core";
import { HostKeyFile, type Http, PairingProtocol, State } from "@cupola/module-rpc-core";
import { makeTestHost, type TestAnswer, type TestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { layer as pairingLayer } from "../../pairing/src/index.ts";
import { handshakeNonce } from "../../sealed/src/channel.ts";
import { hostReadinessState, layer as hostStatusLayer, Readiness, Settings } from "../src/index.ts";
import { repositoryFile, validateHttpContract } from "./contract.ts";

/** `value["a"]["b"]` of serde_json: undefined where the path does not lead. */
function at(value: unknown, ...path: ReadonlyArray<string | number>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as { readonly [key: string]: unknown })[String(key)];
  }
  return current;
}

const text = (value: unknown): string =>
  typeof value === "string" ? value : assert.fail(`expected a string, got ${JSON.stringify(value)}`);

/** crates/wonderd/src/test_support.rs call: as the owner on this computer, the body as JSON text. */
const call = (host: TestHost, method: string, path: string, body: unknown): Promise<TestAnswer> =>
  host.request({
    method,
    path,
    headers: { "x-wonder-loopback-capability": host.config.loopbackCapability, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** `state.home_routes`, which a test replaces while the host runs. */
function homeRoutes(): {
  readonly layer: Layer.Layer<State.HomeRoutes>;
  readonly serving: (origins: ReadonlyArray<string>, pin: string | undefined) => void;
} {
  let held: { readonly origins: ReadonlyArray<string>; readonly pin: string | undefined } = {
    origins: [],
    pin: undefined,
  };
  return {
    layer: Layer.succeed(
      State.HomeRoutes,
      State.HomeRoutes.of({
        origins: Effect.sync(() => held.origins),
        hostKeyPin: Effect.sync(() => Option.fromUndefinedOr(held.pin)),
      }),
    ),
    serving: (origins, pin) => {
      held = { origins, pin };
    },
  };
}

const proofOf = (answer: TestAnswer): PairingProtocol.HostProof => ({
  hostKey: text(at(answer.json, "hostKey")),
  signature: text(at(answer.json, "signature")),
});

describe("crates/wonderd/src/lib.rs mod tests: host status", () => {
  it("host_readiness_is_degraded_until_public_tunnel_is_available", () => {
    assert.strictEqual(hostReadinessState(undefined), "degraded");
    assert.strictEqual(hostReadinessState("https://wonder.example.ts.net"), "ready");
  });

  // The host status a phone reads names every route the running host serves, in the kinds the
  // phone decodes. The saved fixture, which the Swift package decodes with the phone's route
  // type, has exactly this response's fields and routes.
  it("host_status_publishes_the_running_routes_a_phone_decodes", async () => {
    const fixture: unknown = JSON.parse(repositoryFile("tests/contracts/native/host-status.json"));
    const pin = text(at(fixture, "hostKeyPin"));
    const folder = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-origin-"));
    const statusFile = NodePath.join(folder, "origin-status.jsonl");
    NodeFs.writeFileSync(
      statusFile,
      '{"state":"ready","origin":"https://studio.example.ts.net","tunnel":"tailscale",' +
        '"routes":[{"kind":"relay","origin":"https://studio.relay.example"}]}',
    );
    const home = homeRoutes();
    const host = await makeTestHost({
      modules: [RpcCore.layer, hostStatusLayer.pipe(Layer.provide(home.layer))],
      config: { publicOriginFile: statusFile },
    });
    try {
      home.serving(["https://192.168.1.20:3778"], pin);
      let status = await call(host, "GET", "/api/v1/host/status", null);
      assert.strictEqual(status.status, 200, status.text);
      validateHttpContract("hostStatus", status.json);
      validateHttpContract("hostStatus", fixture);
      const keys = (value: unknown): Array<string> => Object.keys(value as object).toSorted();
      assert.deepStrictEqual(keys(status.json), keys(fixture));
      assert.deepStrictEqual(at(status.json, "routes"), at(fixture, "routes"));
      assert.strictEqual(at(status.json, "hostKeyPin"), pin);

      // Home network off, an owner's own address: no home route and no pin; the address is
      // offered as the phone saves it at pairing.
      NodeFs.writeFileSync(statusFile, '{"state":"ready","origin":"https://wonder.example","tunnel":"none"}');
      home.serving([], undefined);
      status = await call(host, "GET", "/api/v1/host/status", null);
      validateHttpContract("hostStatus", status.json);
      assert.deepStrictEqual(at(status.json, "routes"), [{ kind: "tailscale", origin: "https://wonder.example" }]);
      assert.isFalse(Object.hasOwn(status.json as object, "hostKeyPin"));

      // Host still starting: nothing to offer yet.
      NodeFs.writeFileSync(statusFile, '{"state":"starting"}');
      status = await call(host, "GET", "/api/v1/host/status", null);
      assert.deepStrictEqual(at(status.json, "routes"), []);
    } finally {
      await host.close();
      NodeFs.rmSync(folder, { recursive: true, force: true });
    }
  });

  // Not a Rust test of this module (the Rust ones drive the agent runtimes in ingestion.rs): the
  // health routes need no credentials, and readiness is the report host status carries.
  it("healthz answers ok and readyz reports why no work can run", async () => {
    const host = await makeTestHost({ modules: [RpcCore.layer, hostStatusLayer] });
    try {
      const health = await host.request({ method: "GET", path: "/healthz" });
      assert.strictEqual(health.status, 200);
      assert.deepStrictEqual(health.json, { status: "ok" });
      const ready = await host.request({ method: "GET", path: "/readyz" });
      assert.strictEqual(ready.status, 503);
      validateHttpContract("executionReadiness", ready.json);
      assert.strictEqual(at(ready.json, "reason"), "runtime_unavailable");
      const status = await call(host, "GET", "/api/v1/host/status", null);
      assert.deepStrictEqual(at(status.json, "execution"), ready.json);
      assert.strictEqual(at(status.json, "state"), "degraded");
    } finally {
      await host.close();
    }

    const refused = await makeTestHost({
      modules: [RpcCore.layer, hostStatusLayer],
      config: { codexBin: NodePath.join(NodeOs.tmpdir(), "cupola-no-such-codex") },
    });
    try {
      const ready = await refused.request({ method: "GET", path: "/readyz" });
      assert.strictEqual(ready.status, 503);
      validateHttpContract("executionReadiness", ready.json);
      assert.strictEqual(at(ready.json, "reason"), "runtime_incompatible");
      assert.deepStrictEqual(at(ready.json, "providers"), [
        {
          id: "codex",
          ready: false,
          detail: Readiness.CODEX_UNSUPPORTED_DETAIL,
          reason: "runtime_incompatible",
        },
      ]);
    } finally {
      await refused.close();
    }
  });
});

describe("crates/wonderd/src/host_name.rs mod tests", () => {
  // Contract: the name starts as the computer's own; a chosen name is what both the name route
  // and host status report; clearing it goes back; a name too long or over several lines is refused.
  it("chosen_name_is_the_one_host_status_reports", async () => {
    const host = await makeTestHost({ modules: [RpcCore.layer, hostStatusLayer] });
    try {
      const system = host.config.systemHostName;
      const read = await call(host, "GET", "/api/v1/host/name", null);
      assert.strictEqual(read.status, 200, read.text);
      validateHttpContract("hostNameSettings", read.json);
      assert.strictEqual(at(read.json, "name"), system);
      assert.strictEqual(at(read.json, "custom"), false);

      const set = await call(host, "PUT", "/api/v1/host/name", { name: "  Studio Mac\n" });
      assert.strictEqual(set.status, 200, set.text);
      validateHttpContract("hostNameSettings", set.json);
      assert.deepStrictEqual([at(set.json, "name"), at(set.json, "custom")], ["Studio Mac", true]);
      let status = await call(host, "GET", "/api/v1/host/status", null);
      assert.strictEqual(at(status.json, "hostName"), "Studio Mac");

      for (const refused of [{ name: "x".repeat(61) }, { name: "Two\nlines" }]) {
        const reply = await call(host, "PUT", "/api/v1/host/name", refused);
        assert.strictEqual(reply.status, 422, reply.text);
      }
      const cleared = await call(host, "PUT", "/api/v1/host/name", { name: null });
      assert.deepStrictEqual([at(cleared.json, "name"), at(cleared.json, "custom")], [system, false]);
      status = await call(host, "GET", "/api/v1/host/status", null);
      assert.strictEqual(at(status.json, "hostName"), system);
    } finally {
      await host.close();
    }
  });
});

describe("crates/wonderd/src/lan.rs mod tests: the host proof route", () => {
  // The pin in a pairing link is the key the host proof uses, and a proof holds only for the
  // route origin and nonce it was made for.
  it("the_pairing_link_pin_verifies_the_host_proof_on_its_route_only", async () => {
    // Suffix: the proof route only. The home listener's TLS (the pin as its certificate's key) is the `lan` group's.
    const tailnet = "https://wonder.example.ts.net";
    const host = await makeTestHost({
      modules: [RpcCore.layer, pairingLayer, hostStatusLayer],
      config: { publicOrigin: tailnet },
    });
    try {
      const offer = await call(host, "POST", "/api/v1/pairing/offers", null);
      assert.strictEqual(offer.status, 201, offer.text);
      const url = text(at(offer.json, "url"));
      const fields = url.slice(url.indexOf("#") + 1).split("&");
      // The three fields older links had, then the pin.
      assert.isTrue(fields[0]?.startsWith("secret="), url);
      assert.isTrue(fields[1]?.startsWith("offerId="), url);
      assert.isTrue(fields[2]?.startsWith("hostInstallationId="), url);
      assert.isTrue(fields[3]?.startsWith("hostKey="), "pin in link");
      const pin = (fields[3] ?? "").slice("hostKey=".length);
      assert.strictEqual(fields.length, 4, url);
      assert.strictEqual(at(offer.json, "hostKeyPin"), pin);

      // A request that arrived on a home listener carries that listener's origin.
      const home = "https://127.0.0.1:3778";
      const homeRoute: Http.HomeRoute = { origin: home };
      const get = (path: string, origin: string | undefined, route?: Http.HomeRoute) =>
        host.request({
          method: "GET",
          path,
          headers: origin === undefined ? {} : { origin },
          ...(route === undefined ? {} : { homeRoute: route }),
        });
      const nonce = "0123456789abcdef0123456789ABCDEF";
      const proofPath = `/api/v1/host/proof?nonce=${nonce}`;
      const reply = await get(proofPath, home, homeRoute);
      assert.strictEqual(reply.status, 200, reply.text);
      let proof = proofOf(reply);
      const reason = (result: Result.Result<void, PairingProtocol.HostProofError>): string =>
        Result.isSuccess(result) ? "Ok" : result.failure.reason;
      assert.strictEqual(reason(PairingProtocol.verifyHostProof(pin, home, nonce, proof)), "Ok");
      // Replayed for another route or another challenge.
      assert.strictEqual(reason(PairingProtocol.verifyHostProof(pin, tailnet, nonce, proof)), "InvalidSignature");
      assert.strictEqual(
        reason(PairingProtocol.verifyHostProof(pin, home, "fedcba9876543210fedcba9876543210", proof)),
        "InvalidSignature",
      );
      // The home listener signs only for its own origin.
      assert.strictEqual((await get(proofPath, tailnet, homeRoute)).status, 403);
      assert.strictEqual((await get(proofPath, undefined, homeRoute)).status, 403);

      // Over loopback (where Tailscale Serve delivers) it signs the tailnet origin, and never a home origin.
      const overLoopback = await get(proofPath, tailnet);
      assert.strictEqual(overLoopback.status, 200);
      proof = proofOf(overLoopback);
      assert.strictEqual(reason(PairingProtocol.verifyHostProof(pin, tailnet, nonce, proof)), "Ok");
      assert.strictEqual((await get(proofPath, home)).status, 403);

      // Only 32 hex digits: in particular never a sealed handshake's nonce, which the same
      // transcript would otherwise let a relay obtain.
      const sealed = handshakeNonce(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
      for (const refused of [sealed, "0123456789abcdef", `${nonce}0`, "g".repeat(32)]) {
        const response = await get(`/api/v1/host/proof?nonce=${refused}`, home, homeRoute);
        assert.strictEqual(response.status, 400, refused);
      }
      assert.strictEqual((await get("/api/v1/host/proof", home, homeRoute)).status, 400);

      // A different key at this address cannot pass for the paired host.
      NodeFs.writeFileSync(
        NodePath.join(host.config.dataDir, HostKeyFile.HOST_KEY_FILE),
        PairingProtocol.HostKey.generate().toSecretBytes(),
      );
      const swapped = proofOf(await get(proofPath, home, homeRoute));
      assert.strictEqual(reason(PairingProtocol.verifyHostProof(pin, home, nonce, swapped)), "PinMismatch");
    } finally {
      await host.close();
    }
  });
});

describe("the computer's name (FIX-HOST-LIVE)", () => {
  it("the name chosen in the settings (CUPOLA_HOST_NAME) wins on every system, macOS included", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      assert.strictEqual(State.systemHostName({ CUPOLA_HOST_NAME: " LiveCheck ", WONDER_HOST_NAME: "Other" }, platform), "LiveCheck", platform);
    }
  });

  it("without one, as the Rust host: WONDER_HOST_NAME off macOS, else the computer's own name", () => {
    assert.strictEqual(State.systemHostName({ WONDER_HOST_NAME: "Oracle Host" }, "linux"), "Oracle Host");
    assert.strictEqual(State.systemHostName({ WONDER_HOST_NAME: "  " }, "linux"), NodeOs.hostname().trim() || "Linux computer");
    if (process.platform === "darwin") {
      assert.notStrictEqual(State.systemHostName({ WONDER_HOST_NAME: "Oracle Host" }, "darwin"), "Oracle Host");
    }
  });
});

describe("Settings' routes (src/settings.ts): this computer's settings through Cupola's CLI", () => {
  /** A stand-in for `CUPOLA_CLI`: answers the read with its arguments and records what it was asked. */
  function standInCli(): { readonly env: Record<string, string>; readonly asked: () => ReadonlyArray<ReadonlyArray<string>>; readonly dir: string } {
    const dir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-settings-cli-"));
    const record = NodePath.join(dir, "asked.jsonl");
    const script = NodePath.join(dir, "cli.mjs");
    NodeFs.writeFileSync(
      script,
      `import * as FS from "node:fs";\nconst args = process.argv.slice(2);\nFS.appendFileSync(${JSON.stringify(record)}, JSON.stringify(args) + "\\n");\n` +
        `if (args[0] === "status") console.log(JSON.stringify({ ok: false, checks: [{ id: "service", status: "warning", summary: "The host does not start automatically", fix: "Run \`cupola setup --autostart\`.", fixCommand: "cupola setup --autostart" }] }));\n` +
        `else console.log(JSON.stringify({ args }));\n`,
    );
    const asked = () =>
      NodeFs.existsSync(record)
        ? NodeFs.readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Array<string>)
        : [];
    return { env: { ...process.env, CUPOLA_CLI: JSON.stringify([process.execPath, script]) } as Record<string, string>, asked, dir };
  }

  it("reads, refuses in plain words, starts a change with setup's flags, and offers a check's fix as a button", async () => {
    const cli = standInCli();
    const host = await makeTestHost({ modules: [RpcCore.layer, Settings.layerWith(cli.env)] });
    const bare = await makeTestHost({ modules: [RpcCore.layer, Settings.layerWith({})] });
    try {
      const read = await call(host, "GET", "/api/v1/host/settings", undefined);
      assert.strictEqual(read.status, 200, read.text);
      assert.deepStrictEqual(read.json, { args: ["__host-settings"] });
      // Without the owner's authority (no capability, no paired device on this computer): nothing.
      const stranger = await host.request({ method: "GET", path: "/api/v1/host/settings" });
      assert.notStrictEqual(stranger.status, 200);

      const refused = await call(host, "PUT", "/api/v1/host/settings", { lanPort: 3790 });
      assert.strictEqual(refused.status, 400);
      assert.strictEqual(refused.text, "Choose a port for same Wi-Fi connections when you turn them on.");
      assert.strictEqual((await call(host, "PUT", "/api/v1/host/settings", { lan: "maybe" })).status, 422);

      const started = await call(host, "PUT", "/api/v1/host/settings", { lan: "on", lanPort: 3790, autostart: false });
      assert.strictEqual(started.status, 202, started.text);
      const id = text(at(started.json, "id"));
      assert.strictEqual(at(started.json, "state"), "applying");
      // Detached: it outlives this answer, so the stand-in is asked a moment later.
      await vi.waitFor(
        () =>
          assert.deepStrictEqual(
            cli.asked().find((args) => args[1] === "apply"),
            ["__host-settings", "apply", id, "--lan", "on", "--lan-port", "3790", "--no-autostart"],
          ),
        { timeout: 10_000, interval: 50 },
      );

      const checks = await call(host, "GET", "/api/v1/host/checks", undefined);
      assert.strictEqual(checks.status, 200, checks.text);
      assert.deepStrictEqual(at(checks.json, "checks", 0, "action"), { kind: "autostart", label: "Start when I sign in" });
      assert.notInclude(text(at(checks.json, "checks", 0, "fix")), "cupola");

      // The relay through `cupola relay on|off`, whose settings route answers only the CLI.
      const relay = await call(host, "PUT", "/api/v1/host/relay", { allowed: true });
      assert.strictEqual(relay.status, 200, relay.text);
      assert.deepStrictEqual(relay.json, { args: ["relay", "on", "--json"] });

      const noCli = await call(bare, "GET", "/api/v1/host/settings", undefined);
      assert.strictEqual(noCli.status, 501);
      assert.strictEqual(noCli.text, Settings.NO_CLI);
    } finally {
      await host.close();
      await bare.close();
      NodeFs.rmSync(cli.dir, { recursive: true, force: true });
    }
  }, 30_000);
});
