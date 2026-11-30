// @effect-diagnostics nodeBuiltinImport:off -- a launcher for a real host process, plain files and signals.
// @effect-diagnostics globalDate:off globalConsole:off -- a command-line launcher prints to its terminal.
/**
 * Serves Cupola's own entry (cupola/server/src/main.ts) with `t3.socket` on, for the phone's live
 * check (apps/native/Tests/WonderPairingTests/T3SocketLiveTests.swift). Not a test: run it, point
 * the Swift test at the file it writes, stop it with Ctrl-C (or SIGTERM).
 *
 *   node clients/t3/cupola/modules/t3-socket/test/phoneHost.ts /tmp/t3-live-host.json
 *
 * The host gets a throwaway home and data directory (removed on stop), the public origin
 * https://wonder.example.ts.net (the phone sends it as `Origin` to 127.0.0.1) and a loopback owner
 * capability, so the Swift test can play the owner confirming the pairing. As the computer's owner
 * on T3's own socket it makes the scratch project a thread needs (`projects.ensureScratch` is not a
 * phone tag) and adds T3's free replay agent as a provider. No model is called.
 *
 * It writes `{cupolaPort, origin, capability, pin, projectId, scratch}` to the file, and the
 * server's output to `<file>.server.log` on stop.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeOs from "node:os";

import { HostKeyFile } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";

import { callRpc, desktopBootstrapToken, desktopSignIn, startServer, webSocketUrl } from "../../../server/test/harness.ts";

const ORIGIN = "https://wonder.example.ts.net";
const REPLAY_AGENT = NodePath.resolve(import.meta.dirname, "../../../../upstream/apps/server/scripts/dev-replay-agent.ts");

const out = process.argv[2];
if (out === undefined || out === "") {
  console.error("usage: node phoneHost.ts <file to write the host's details to>");
  process.exit(2);
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

const capability = NodeCrypto.randomBytes(24).toString("hex");
const scratch = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-t3-phone-live-"));
const cupolaPort = await freePort();
const server = await startServer({
  scratch,
  env: {
    CUPOLA_T3_SOCKET: "1",
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_OTEL_SDK_DISABLED: "true",
    WONDER_LOOPBACK_CAPABILITY: capability,
    WONDER_DATA_DIR: NodePath.join(scratch, "cupola-data"),
    WONDER_LISTEN_ADDR: `127.0.0.1:${cupolaPort}`,
    WONDER_PUBLIC_ORIGIN: ORIGIN,
  },
});

let stopping = false;
const stop = async (code: number): Promise<never> => {
  if (!stopping) {
    stopping = true;
    NodeFs.writeFileSync(`${out}.server.log`, server.output());
    NodeFs.rmSync(out, { force: true });
    await server.stop();
  }
  process.exit(code);
};
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));

try {
  const token = await desktopBootstrapToken(server.readyFile.bootstrapSecret!);
  const owner = await desktopSignIn(server.ready.origin, token);
  const ownerSocket = () => webSocketUrl(server.ready.origin, { orchestrationProtocol: "2", wsTicket: owner.ticket! });
  const ensured = await callRpc(ownerSocket(), "projects.ensureScratch", {});
  if (ensured.exit._tag !== "Success") throw new Error(`projects.ensureScratch: ${JSON.stringify(ensured)}`);
  // A ticket is single-use: a new one for the second call.
  const again = await desktopSignIn(server.ready.origin, token);
  const provider = await callRpc(
    webSocketUrl(server.ready.origin, { orchestrationProtocol: "2", wsTicket: again.ticket! }),
    "server.updateSettings",
    {
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: "devReplay",
        instance: {
          driver: "acpRegistry",
          displayName: "Replay (dev)",
          config: { source: "local", commandPath: process.execPath, commandArgs: [REPLAY_AGENT] },
        },
      },
    },
  );
  if (provider.exit._tag !== "Success") throw new Error(`server.updateSettings: ${JSON.stringify(provider)}`);
  const pin = (await Effect.runPromise(HostKeyFile.hostKey(NodePath.join(scratch, "cupola-data")))).pin();
  const details = { cupolaPort, origin: ORIGIN, capability, pin, projectId: String(ensured.exit.value.projectId), scratch };
  NodeFs.writeFileSync(out, `${JSON.stringify(details, null, 2)}\n`, { mode: 0o600 });
  console.log(`cupola host with t3.socket on 127.0.0.1:${cupolaPort}; details in ${out}; Ctrl-C stops it`);
} catch (error) {
  console.error(error);
  await stop(1);
}
