// @effect-diagnostics nodeBuiltinImport:off
import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  callRpc,
  desktopBootstrapToken,
  desktopSignIn,
  type Exchange,
  HERMETIC_PATH,
  type StartedServer,
  startServer,
  upgradeStatus,
  webSocketUrl,
  writeTranscript,
} from "./harness.ts";

let server: StartedServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

/** Every TCP socket the process listens on, as `address:port`. */
function listeningSockets(pid: number): Array<string> {
  if (process.platform !== "linux") return [];
  return ChildProcess.execFileSync("ss", ["-H", "-ltnp"], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(`pid=${pid},`))
    .map((line) => line.trim().split(/\s+/)[3]!);
}

describe("Cupola's server entry", () => {
  it("starts T3's server in a throwaway home and answers server.getConfig to a desktop sign-in", async () => {
    // A caller's environment that asks for everything Cupola keeps off.
    server = await startServer({
      env: {
        T3CODE_RELAY_URL: "https://relay.example.test",
        T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y3Vwb2xhLmV4YW1wbGUudGVzdCQ",
        T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client",
        T3CODE_TELEMETRY_ENABLED: "true",
        T3CODE_OTEL_SDK_DISABLED: "false",
        T3CODE_HOST: "0.0.0.0",
        T3CODE_LAN: "true",
        T3CODE_MODE: "web",
      },
    });
    const { ready, readyFile } = server;

    expect(ready).toMatchObject({
      version: 1,
      pid: server.child.pid,
      host: "127.0.0.1",
      baseDir: server.baseDir,
      mode: "desktop",
      bootstrapFromParent: false,
      cloud: false,
      telemetry: false,
    });
    expect(ready.origin).toBe(`http://127.0.0.1:${ready.port}`);
    expect(ready).not.toHaveProperty("bootstrapSecret");
    expect(server.output()).not.toContain(readyFile.bootstrapSecret!);
    // The file with the secret is the owner's alone, in a directory that is the owner's alone.
    expect(readyFile).toEqual({ ...ready, bootstrapSecret: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(FS.statSync(server.readyFilePath).mode & 0o777).toBe(0o600);
    if (process.platform === "linux") {
      expect(listeningSockets(ready.pid)).toEqual([`127.0.0.1:${ready.port}`]);
    }
    // T3's data is under the directory we passed, not at its default (~/.t3) or Cupola's (~/.cupola).
    expect(FS.existsSync(`${server.baseDir}/userdata/statev2.sqlite`)).toBe(true);
    expect(FS.existsSync(`${server.home}/.t3`)).toBe(false);
    expect(FS.existsSync(`${server.home}/.cupola`)).toBe(false);

    const transcript: Array<Exchange> = [];
    const signIn = await desktopSignIn(
      ready.origin,
      await desktopBootstrapToken(readyFile.bootstrapSecret!),
      transcript,
    );
    expect(signIn.tokenStatus).toBe(200);
    expect(signIn.ticket).toEqual(expect.any(String));

    const answer = await callRpc(
      webSocketUrl(ready.origin, { orchestrationProtocol: "2", wsTicket: signIn.ticket! }),
      "server.getConfig",
      {},
      transcript,
    );
    writeTranscript("server-getConfig", transcript);
    expect(answer.exit._tag).toBe("Success");
    const config = answer.exit.value;
    expect(config.environment.orchestrationProtocolVersion).toBe(2);
    expect(config.environment.platform.os).toBe(process.platform);
    expect(config.cwd).toEqual(expect.any(String));
    expect(Array.isArray(config.providers)).toBe(true);
    // Telemetry is off in what the server tells its clients, whatever the caller's environment said.
    expect(config.observability.otlpTracesEnabled).toBe(false);
    expect(config.observability.otlpMetricsEnabled).toBe(false);

    // SIGTERM runs T3's shutdown: its runtime record and our ready file are gone afterwards.
    // 130 is the exit code of T3's runtime (Effect's runMain) for a stop by signal.
    expect(FS.existsSync(`${server.baseDir}/userdata/server-runtime.json`)).toBe(true);
    expect(await server.terminate()).toBe(130);
    expect(FS.existsSync(server.readyFilePath)).toBe(false);
    expect(FS.existsSync(`${server.baseDir}/userdata/server-runtime.json`)).toBe(false);
    expect(server.output()).toContain("shutdown reconciliation completed");
  });

  it("refuses a wrong bootstrap token, a socket with no ticket, and an old protocol", async () => {
    server = await startServer();
    const { ready } = server;

    const wrong = await desktopSignIn(ready.origin, await desktopBootstrapToken("0".repeat(64)));
    expect(wrong.tokenStatus).toBeGreaterThanOrEqual(400);
    expect(wrong.tokenStatus).toBeLessThan(500);
    expect(wrong.accessToken).toBeUndefined();

    expect(await upgradeStatus(webSocketUrl(ready.origin, { orchestrationProtocol: "2" }))).toBe(401);
    expect(
      await upgradeStatus(webSocketUrl(ready.origin, { orchestrationProtocol: "2", wsTicket: "nope" })),
    ).toBe(401);
    expect(await upgradeStatus(webSocketUrl(ready.origin, { orchestrationProtocol: "1" }))).toBe(426);
  });

  it("takes T3's desktop bootstrap envelope from a parent and keeps the parent's secret off disk", async () => {
    const secret = "c".repeat(64);
    server = await startServer({
      bootstrapEnvelope: {
        mode: "desktop",
        noBrowser: true,
        // Ours wins: the port and host come from Cupola's flags, not from the envelope.
        port: 1,
        host: "0.0.0.0",
        desktopBootstrapToken: await desktopBootstrapToken(secret),
        desktopBootstrapSecret: secret,
        tailscaleServeEnabled: true,
        tailscaleServePort: 443,
      },
    });
    const { ready, readyFile } = server;
    expect(ready.bootstrapFromParent).toBe(true);
    expect(ready.host).toBe("127.0.0.1");
    expect(ready.port).not.toBe(1);
    expect(readyFile).toEqual(ready);
    expect(FS.readFileSync(server.readyFilePath, "utf8")).not.toContain(secret);

    const signIn = await desktopSignIn(ready.origin, await desktopBootstrapToken(secret));
    expect(signIn.tokenStatus).toBe(200);
    const answer = await callRpc(
      webSocketUrl(ready.origin, { orchestrationProtocol: "2", wsTicket: signIn.ticket! }),
      "server.getConfig",
      {},
    );
    expect(answer.exit._tag).toBe("Success");
  });

  it("explains a bad command line and exits 2 without starting", () => {
    const result = ChildProcess.spawnSync(
      process.execPath,
      [new URL("../src/main.ts", import.meta.url).pathname, "--host", "0.0.0.0"],
      { encoding: "utf8", env: { PATH: HERMETIC_PATH }, timeout: 30_000 },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown argument: --host");
    expect(result.stderr).toContain("usage: node cupola/server/src/main.ts");
  });

  // W18-HOST-P0: T3 spawns this entry for an ACP agent's MCP bridge and tool calls; they reached
  // the option parser ("unknown argument") instead of upstream's handler.
  it("hands T3's self-invoked commands to upstream's own handler without starting", () => {
    const run = (args: ReadonlyArray<string>) =>
      ChildProcess.spawnSync(process.execPath, [new URL("../src/main.ts", import.meta.url).pathname, ...args], {
        encoding: "utf8",
        env: { PATH: HERMETIC_PATH },
        timeout: 30_000,
      });
    for (const command of ["acp-mcp-bridge", "acp-mcp-call"]) {
      const result = run([command]);
      expect(result.status).toBe(2);
      expect(result.stderr).toBe(`${command} requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.\n`);
      expect(result.stdout).toBe("");
    }
    const speech = run(["__speech-worker", "not-a-mode"]);
    expect(speech.status).not.toBe(0);
    expect(speech.stderr).toContain("Unknown speech worker mode.");
    expect(speech.stderr).not.toContain("usage: node cupola/server/src/main.ts");
  });
});
