// @effect-diagnostics globalFetch:off -- the tests ask the host as any HTTP client does.
// @effect-diagnostics nodeBuiltinImport:off -- throwaway data folders, stub daemons and loopback sockets.
// @effect-diagnostics globalTimers:off -- the fixtures wait on real processes.
// @effect-diagnostics globalDate:off -- signed requests carry the wall-clock time the supervisor checks.
/**
 * A throwaway host for the supervisor tests: a data folder with settings and a capability, a stub
 * daemon, and a paired phone in the device store (crates/wonderd/src/headless/rescue.rs `Host`,
 * main.rs `headless_supervisor_fixture`).
 */
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Devices } from "@cupola/store";
import * as StoreTesting from "@cupola/store/testing";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";

import { filled, publicJwk, sign } from "../../api/test/helpers.ts";
import { type RescueCommand, rescuePath, transcriptBytes } from "../../modules/rescue/src/protocol.ts";
import type { Paths } from "../src/paths.ts";
import { deviceStorePath } from "../src/supervisor.ts";

export const HOST_ID = "0b9a3a30-4e0c-4c6a-9d19-1f6f3f5c2a11";

/**
 * The stub daemon (rescue.rs DAEMON_PY, in Node): records each start, then serves `/healthz`. With
 * a `wedge` file it accepts connections and never answers; with a `crash` file it exits at once.
 */
const DAEMON = `
const fs = require("node:fs");
const net = require("node:net");
process.chdir(process.env.WONDER_DATA_DIR);
fs.writeFileSync("daemon.pid", String(process.pid));
fs.appendFileSync("starts", "start\\n");
if (fs.existsSync("crash")) process.exit(1);
const wedge = fs.existsSync("wedge");
const held = [];
const port = Number(process.env.WONDER_LISTEN_ADDR.split(":").pop());
net.createServer((socket) => {
  if (wedge) { held.push(socket); return; }
  socket.once("data", () => socket.end("HTTP/1.1 200 OK\\r\\ncontent-length: 2\\r\\nconnection: close\\r\\n\\r\\nok"));
  socket.on("error", () => {});
}).listen(port, "127.0.0.1", () => fs.writeFileSync("up-" + process.pid, ""));
process.on("SIGTERM", () => process.exit(0));
`;

/** A port nothing listens on: bound, read, and closed again. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits up to 60 s for `predicate`, then fails with `label` and the host log. */
export async function waitFor(
  label: string,
  predicate: () => boolean | Promise<boolean>,
  log: () => string = () => "",
  everyMs = 20,
): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`${label} timed out; log=${log()}`);
    await sleep(everyMs);
  }
}

export class HostFixture {
  readonly root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-cli-"));
  readonly paths: Paths = { data: this.root, state: NodePath.join(this.root, "headless") };
  readonly key = filled(7, 32);
  readonly lines: Array<string> = [];
  #nonce = 0;

  /** Settings (`config`), a capability, the stub daemon and, unless `paired` is false, a paired phone. */
  static async make(config: Record<string, unknown>, files: ReadonlyArray<string> = [], paired = true): Promise<HostFixture> {
    const fixture = new HostFixture();
    const { root, paths } = fixture;
    NodeFS.mkdirSync(paths.state, { recursive: true });
    const listenPort = await freePort();
    NodeFS.writeFileSync(
      NodePath.join(paths.state, "config.json"),
      JSON.stringify({ listenAddr: `127.0.0.1:${listenPort}`, ...config }),
      { mode: 0o600 },
    );
    NodeFS.writeFileSync(NodePath.join(paths.state, "loopback-capability"), "fixture-only", { mode: 0o600 });
    NodeFS.writeFileSync(NodePath.join(root, "daemon.cjs"), DAEMON);
    NodeFS.writeFileSync(NodePath.join(root, "host-installation-id"), `${HOST_ID}\n`);
    const daemon = NodePath.join(root, "daemon");
    NodeFS.writeFileSync(daemon, `#!/bin/sh\nexec "${process.execPath}" "${NodePath.join(root, "daemon.cjs")}"\n`, { mode: 0o700 });
    for (const file of files) NodeFS.writeFileSync(NodePath.join(root, file), "");
    if (paired) {
      const storePath = deviceStorePath(paths, {});
      NodeFS.mkdirSync(NodePath.dirname(storePath), { recursive: true });
      const store = ManagedRuntime.make(StoreTesting.layerFile(storePath));
      const jwk = JSON.stringify(publicJwk(fixture.key));
      await store.runPromise(
        Effect.gen(function* () {
          const devices = yield* Devices.DeviceStore;
          yield* devices.upsertOwnerDevice("phone", "Phone", jwk, "now");
        }),
      );
      await store.dispose();
    }
    return fixture;
  }

  get daemonPath(): string {
    return NodePath.join(this.root, "daemon");
  }

  /** The environment the supervisor runs with: this folder, the stub daemon, nothing from the caller's HOME. */
  env(extra: Record<string, string> = {}): Record<string, string> {
    return {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: this.root,
      WONDER_DATA_DIR: this.root,
      WONDER_DAEMON_BIN: this.daemonPath,
      ...extra,
    };
  }

  read(file: string): string {
    try {
      return NodeFS.readFileSync(NodePath.join(this.root, file), "utf8");
    } catch {
      return "";
    }
  }

  starts(): number {
    return this.read("starts").split("\n").filter((line) => line !== "").length;
  }

  daemonPid(): number {
    return Number(this.read("daemon.pid").trim());
  }

  log = (message: string): void => {
    this.lines.push(message);
  };

  hostLog(): string {
    return this.lines.join("\n");
  }

  /** A recovery request signed by `key` as `device` (rescue.rs `Host::sign`). */
  sign(command: RescueCommand, device: string, key: Uint8Array): Record<string, unknown> {
    this.#nonce += 1;
    const nonce = `nonce-${String(this.#nonce).padStart(16, "0")}`;
    const issued = Date.now();
    return {
      deviceId: device,
      actionNonce: nonce,
      issuedAtMs: issued,
      signature: sign(key, transcriptBytes(command, device, HOST_ID, nonce, BigInt(issued))),
    };
  }

  async send(port: number, command: RescueCommand, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(`http://127.0.0.1:${port}${rescuePath(command)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { status: response.status, body: (parsed ?? {}) as Record<string, unknown> };
  }

  dispose(): void {
    NodeFS.rmSync(this.root, { recursive: true, force: true });
  }
}

/** Whether `pid` still exists (`kill(pid, 0)`). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
