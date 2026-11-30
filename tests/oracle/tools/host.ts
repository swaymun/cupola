// A throwaway host for the scripted driver: the launcher given as `wonderd` (the option keeps the
// Rust host's name; for a replay it is clients/t3/cupola/oracle-replay/bin/ts-host), in its own
// temporary home on its own loopback port, with no provider runtime and every outside service
// pointed at a name that cannot resolve. Nothing of the caller's environment reaches it.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as FS from "node:fs";
import * as Http from "node:http";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";

import { BARRIER_HEADER } from "./normalize.ts";
import { REPO } from "./routes.ts";
import { t3Setup } from "./t3.ts";

/** The Cupola extension's fixed ID: the origin a browser client sends (RPC.md, "Browser extension clients"). */
export const EXTENSION_ORIGIN = "chrome-extension://opdmahlgoaegonlapbkioboiecjngegb";

export interface HostAnswer {
  readonly status: number;
  readonly json: unknown;
  readonly text: string;
  readonly headers: Headers;
}

export interface Host {
  readonly root: string;
  readonly port: number;
  readonly base: string;
  /** The caller's scratch folder for this host (made empty at start). */
  readonly rawDir: string;
  /** Literals of this run that the normalizer names (FORMAT.md, "Seeded literals"). */
  readonly literals: Record<string, string>;
  /** One request as the computer's owner (the loopback capability). */
  owner(method: string, path: string, body?: unknown): Promise<HostAnswer>;
  /** One owner request that is fixture setup or a wait: the normalizer drops it (FORMAT.md, "Barriers"). */
  setup(method: string, path: string, body?: unknown): Promise<HostAnswer>;
  /**
   * Setup, not compared: a Project on the first of these folders (T3 has one folder per project),
   * through T3's protocol. Needs `HostOptions.chats: "t3"`.
   */
  project(about: { name: string; folders: ReadonlyArray<string> }): Promise<{ projectId: string }>;
  /**
   * Setup, not compared: a Project on the synthetic workspace of a `replay` host with one chat in
   * it, a new T3 thread whose provider is T3's replay agent. Needs `HostOptions.chats: "t3"`.
   */
  chat(): Promise<{ projectId: string; conversationId: string; workspace: string }>;
  /** One request with exactly these headers (no credential unless given). */
  plain(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<HostAnswer>;
  /** Waits until the host has journaled nothing new: see `barrier` in driver.ts. */
  checkpoint(): Promise<{ hostEpoch: string; sequence: number }>;
  /** Runs the `cupola` CLI beside the host binary against this host. */
  cupola(args: ReadonlyArray<string>, input?: string): Promise<{ code: number; out: string; err: string }>;
  readonly env: Record<string, string>;
  /** With `home`: the home network listener (TLS pinned to the host key, on this box's private address). */
  readonly home?: Route;
  /** With `relay`: the relay address the stand-in relay service gives this host (see `relayOn` in device.ts). */
  readonly relay?: Route & { readonly label: string; readonly grant: string };
  /** With `supervised`: the supervisor's recovery listener, on the port after the home network's. */
  readonly rescue?: Route;
  stop(): Promise<void>;
}

/** One way to reach the host besides its loopback address. */
export interface Route {
  /** The origin a client names on this route, and the string a sealed handshake is bound to. */
  readonly origin: string;
  /** Where the driver sends this route's requests: the listener itself, or loopback for the relay (with `host`). */
  readonly base: string;
  /** The `Host` header of a request that arrived over this route. */
  readonly host: string;
}

/** The label the stand-in relay service knows this host by, and the one-time grant a phone hands over. */
export const RELAY_LABEL = "oraclerelayhostoraclerelay";
export const RELAY_GRANT = "A".repeat(43);
export const RELAY_ORIGIN = `https://r-${RELAY_LABEL}.oracle.invalid`;

/**
 * `cloudflared` for a throwaway host: it announces a registered connection, as the real one does
 * once Cloudflare's edge accepts it, and then waits to be stopped. No tunnel exists; the driver
 * sends "relay" requests to loopback with the relay address as `Host`, which is where a tunnel
 * would deliver them.
 */
const FAKE_CLOUDFLARED = `#!/bin/sh
echo 'INF Registered tunnel connection connIndex=0 protocol=quic' >&2
exec sleep 3600
`;

/**
 * Cupola's relay service (`/v1/relay/hosts/{label}/connect` and `/disable`) for a throwaway host,
 * on loopback: every connect is answered with a tunnel token and this label's own address.
 */
function relayService(): Promise<{ url: string; close(): Promise<void> }> {
  const server = Http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const connect = /^\/v1\/relay\/hosts\/([a-z2-7]+)\/connect$/.exec(request.url ?? "");
      const body = connect === null ? {} : { token: "oracle-tunnel-token", origin: `https://r-${connect[1]}.oracle.invalid`, label: connect[1] };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as Net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = Net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as Net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

export async function eventually<T>(
  what: string,
  probe: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  seconds = 30,
): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function run(
  command: ReadonlyArray<string>,
  env: Record<string, string>,
  input = "",
): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    child.stderr.on("data", (chunk) => (err += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
    child.stdin.end(input);
  });
}

export interface HostOptions {
  /** The host's launcher (named after the Rust host it once was); `cupola`, the supervisor, beside it. */
  readonly wonderd: string;
  /** A scratch folder, made empty first. The Rust host's recorder wrote here; Cupola's host writes nothing. */
  readonly rawDir: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Files to write under the host's root before it starts, by relative path. */
  readonly files?: Readonly<Record<string, string>>;
  /**
   * Give the host the synthetic replay runtime (scripts/replay-session-fixture.py) as its Codex
   * and that fixture's workspace for `Host.chat`: no model, nothing outside loopback.
   */
  readonly replay?: boolean;
  /**
   * Turn on the home network listener (`WONDER_LAN_PORT`): TLS on this box's private address,
   * pinned to the host key. Needs a private address on a real interface (a Boat box has one).
   */
  readonly home?: boolean;
  /**
   * Give the host a relay service and a `cloudflared` that stand in for Cupola's
   * (`WONDER_RELAY_ENDPOINT`, `WONDER_CLOUDFLARED`), both on this box, so the relay can be turned
   * on and requests "over the relay" can be made; see `relayOn` in device.ts.
   */
  readonly relay?: boolean;
  /**
   * Start the host under its supervisor (`cupola start --foreground`), which serves the recovery
   * route (`/api/v1/rescue/{command}`) on the port after the home network's and restarts the
   * daemon. Implies `home`. The supervisor's main route is Tailscale, which no throwaway host
   * has, so such a host publishes no main origin.
   */
  readonly supervised?: boolean;
  /**
   * This scenario was recorded from the client's side, as a replay observes every scenario: the
   * Rust host's recorder did not see its requests. Nothing reads this now.
   */
  readonly clientRecorded?: boolean;
  /** The supervisor to start for `supervised`; by default `cupola` beside `wonderd`. */
  readonly supervisor?: string;
  /**
   * Who serves Projects and chats, for `Host.project` and `Host.chat`. Only `"t3"` (T3's protocol,
   * which Cupola's host serves; the replay sets it) has an implementation: `"wonderd"`, the Rust
   * host's own routes and still the default, makes both throw.
   */
  readonly chats?: "wonderd" | "t3";
}

/** `Host.project` and `Host.chat` on a host started without `chats: "t3"`. */
const NO_RUST_CHATS = 'Projects and chats are T3\'s: start this host with chats: "t3" (the Rust host\'s own routes for them were retired)';

/** The replay runtime refuses any folder outside a `.local` directory, so every host lives in one. */
const WORK_AREA = Path.join(OS.tmpdir(), "cupola-oracle", ".local");

/** Synthetic session bundles, generated once per box (deterministic; no real session is read). */
async function bundle(): Promise<string> {
  const directory = Path.join(WORK_AREA, "bundles");
  if (!FS.existsSync(Path.join(directory, "codex.json"))) {
    FS.rmSync(directory, { recursive: true, force: true });
    const made = await run(
      ["python3", Path.join(REPO, "scripts/generate-session-fixtures.py"), "--turns", "4", "--output", directory],
      process.env as Record<string, string>,
    );
    if (made.code !== 0) throw new Error(`generate-session-fixtures: ${made.err || made.out}`);
  }
  return Path.join(directory, "codex.json");
}

/** This Mac's ComputerName, the name a host on macOS gives itself; empty elsewhere. */
function macComputerName(): string {
  if (process.platform !== "darwin") return "";
  const asked = spawnSync("/usr/sbin/scutil", ["--get", "ComputerName"], { encoding: "utf8" });
  return asked.status === 0 ? asked.stdout.trim() : "";
}
const computerName = macComputerName();

export async function startHost(options: HostOptions): Promise<Host> {
  FS.mkdirSync(WORK_AREA, { recursive: true });
  const root = FS.mkdtempSync(Path.join(WORK_AREA, "host-"));
  let replay: { runtime: string; workspace: string } | undefined;
  if (options.replay === true) {
    const prepared = Path.join(root, "codex");
    const made = await run(
      ["python3", Path.join(REPO, "scripts/replay-session-fixture.py"), "--bundle", await bundle(), "--output", prepared, "--history-turns", "2", "--speed", "50"],
      process.env as Record<string, string>,
    );
    if (made.code !== 0) throw new Error(`replay-session-fixture: ${made.err || made.out}`);
    replay = {
      runtime: Path.join(prepared, "replay-runtime"),
      workspace: Path.join(prepared, "workspace"),
    };
  }
  const port = await freePort();
  const home = options.home === true || options.supervised === true;
  // The home network listener binds this port on the box's private address, and the recovery
  // listener the one after it; both were free on loopback a moment ago.
  let homePort = 0;
  if (home) {
    for (let tries = 0; homePort === 0; tries += 1) {
      const candidate = await freePort();
      if (candidate < 65535 && candidate !== port && candidate + 1 !== port) homePort = candidate;
      else if (tries > 20) throw new Error("No free port for the home network listener");
    }
  }
  const relayStandIn = options.relay === true ? await relayService() : undefined;
  const capability = [...crypto.getRandomValues(new Uint8Array(24))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  for (const folder of ["home", "daemon/headless", "codex-home", "claude-home", "bin"]) {
    FS.mkdirSync(Path.join(root, folder), { recursive: true });
  }
  FS.writeFileSync(
    Path.join(root, "daemon/headless/config.json"),
    JSON.stringify({
      tunnel: "tailscale",
      httpsPort: 8444,
      listenAddr: `127.0.0.1:${port}`,
      ...(options.supervised === true ? { homeNetwork: { enabled: true, port: homePort }, hostName: "Oracle Host" } : {}),
    }),
    { mode: 0o600 },
  );
  FS.writeFileSync(Path.join(root, "daemon/headless/loopback-capability"), capability, { mode: 0o600 });
  if (relayStandIn !== undefined) FS.writeFileSync(Path.join(root, "bin/cloudflared"), FAKE_CLOUDFLARED, { mode: 0o755 });
  for (const [relative, content] of Object.entries(options.files ?? {})) {
    const path = Path.join(root, relative);
    FS.mkdirSync(Path.dirname(path), { recursive: true });
    FS.writeFileSync(path, content, { mode: 0o755 });
  }
  FS.rmSync(options.rawDir, { recursive: true, force: true });
  FS.mkdirSync(options.rawDir, { recursive: true });
  const env: Record<string, string> = {
    // The host's own tools only: no provider CLI of this box is found.
    PATH: `${Path.join(root, "bin")}:/usr/bin:/bin`,
    HOME: Path.join(root, "home"),
    USER: "oracle",
    LANG: "C.UTF-8",
    TZ: "UTC",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    WONDER_DATA_DIR: Path.join(root, "daemon"),
    WONDER_LOG_DIR: Path.join(root, "logs"),
    WONDER_CODEX_BIN: replay?.runtime ?? "/bin/false",
    CODEX_HOME: Path.join(root, "codex-home"),
    CLAUDE_CONFIG_DIR: Path.join(root, "claude-home"),
    WONDER_LOOPBACK_CAPABILITY: capability,
    WONDER_LISTEN_ADDR: `127.0.0.1:${port}`,
    WONDER_PUBLIC_ORIGIN: "https://oracle-host.invalid",
    WONDER_HOST_NAME: "Oracle Host",
    // Outside services: names that never resolve, so nothing leaves the box.
    WONDER_PUSH_ENDPOINT: "https://push.oracle.invalid",
    WONDER_RELAY_ENDPOINT: "https://relay.oracle.invalid",
    WONDER_UPDATE_URL: "https://update.oracle.invalid/feed.json",
    CUPOLA_ORACLE_RECORD: options.rawDir,
    ...(home ? { WONDER_LAN_PORT: String(homePort) } : {}),
    ...(relayStandIn === undefined
      ? {}
      : { WONDER_RELAY_ENDPOINT: relayStandIn.url, WONDER_CLOUDFLARED: Path.join(root, "bin/cloudflared") }),
    ...options.env,
  };
  for (const [name, value] of Object.entries(env)) env[name] = value.split("{root}").join(root);
  const log = FS.openSync(Path.join(root, "daemon.log"), "a");
  const supervisor = options.supervisor ?? Path.join(Path.dirname(options.wonderd), "cupola");
  if (options.supervised === true && !FS.existsSync(supervisor)) {
    throw new Error(`This host has no supervisor to start (${supervisor}): the recovery route is the supervisor's`);
  }
  const child: ChildProcess =
    options.supervised === true
      ? spawn(supervisor, ["start", "--foreground"], { env: { ...env, WONDER_DAEMON_BIN: options.wonderd }, stdio: ["ignore", log, log] })
      : spawn(options.wonderd, [], { env, stdio: ["ignore", log, log] });
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const base = `http://127.0.0.1:${port}`;

  const request = async (
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<HostAnswer> => {
    // A path, or a whole URL for another route. The home network listener's certificate is
    // self-signed by the host key; `pinOf` (device.ts) is how a scenario checks it against the pin.
    const response = await fetch(/^https?:\/\//.test(path) ? path : `${base}${path}`, {
      method,
      redirect: "manual",
      ...(path.startsWith("https://") ? { tls: { rejectUnauthorized: false } } : {}),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, text, headers: response.headers };
  };
  const owner: Host["owner"] = (method, path, body) =>
    request(method, path, body, { "x-wonder-loopback-capability": capability });
  const stop = async () => {
    child.kill();
    await exited;
    await relayStandIn?.close();
    FS.closeSync(log);
    FS.rmSync(root, { recursive: true, force: true });
  };
  try {
    await eventually("the host to listen", async () => {
      if (child.exitCode !== null) {
        throw new Error(`the host exited: ${FS.readFileSync(Path.join(root, "daemon.log"), "utf8")}`);
      }
      // Not recorded as part of the scenario: the wait for the listener is the driver's own.
      return fetch(`${base}/healthz`, { headers: { [BARRIER_HEADER]: "1" } }).then(
        (response) => response.ok,
        () => false,
      );
    });
  } catch (error) {
    await stop();
    throw error;
  }
  // The host chooses the private address it serves; its status names the route once it listens.
  let homeRoute: Route | undefined;
  if (home) {
    try {
      const origin = await eventually("the home network listener (this box needs a private address on a real interface)", async () => {
        const status = (
          await request("GET", "/api/v1/host/status", undefined, {
            "x-wonder-loopback-capability": capability,
            [BARRIER_HEADER]: "1",
          })
        ).json as { routes?: ReadonlyArray<{ kind: string; origin: string }> } | null;
        return status?.routes?.find((route) => route.kind === "home")?.origin;
      });
      homeRoute = { origin, base: origin, host: origin.slice("https://".length) };
    } catch (error) {
      await stop();
      throw error;
    }
  }
  const rescueRoute: Route | undefined =
    options.supervised !== true || homeRoute === undefined
      ? undefined
      : (() => {
          const origin = homeRoute.origin.replace(/:\d+$/, `:${homePort + 1}`);
          return { origin, base: origin, host: origin.slice("https://".length) };
        })();
  /** One owner request the normalizer drops: fixture setup or a wait (FORMAT.md, "Barriers"). */
  const setup = (method: string, path: string, body?: unknown) =>
    request(method, path, body, { "x-wonder-loopback-capability": capability, [BARRIER_HEADER]: "1" });
  return {
    ...(homeRoute === undefined ? {} : { home: homeRoute }),
    ...(rescueRoute === undefined ? {} : { rescue: rescueRoute }),
    ...(relayStandIn === undefined
      ? {}
      : {
          relay: {
            origin: RELAY_ORIGIN,
            base,
            host: RELAY_ORIGIN.slice("https://".length),
            label: RELAY_LABEL,
            grant: RELAY_GRANT,
          },
        }),
    root,
    port,
    base,
    rawDir: options.rawDir,
    literals: {
      [root]: "root",
      [capability]: "capability",
      [OS.hostname()]: "box-hostname",
      // On macOS both hosts name the computer by its ComputerName (scutil), not WONDER_HOST_NAME.
      ...(computerName === "" ? {} : { [computerName]: "computer-name" }),
    },
    owner,
    setup,
    project: async ({ name, folders }) => {
      if (options.chats !== "t3") throw new Error(NO_RUST_CHATS);
      return t3Setup(env).project(name, folders[0]!);
    },
    chat: async () => {
      if (replay === undefined) throw new Error("This host has no replay runtime");
      if (options.chats !== "t3") throw new Error(NO_RUST_CHATS);
      return { ...(await t3Setup(env).chat(replay.workspace)), workspace: replay.workspace };
    },
    plain: (method, path, body, headers = {}) => request(method, path, body, headers),
    checkpoint: async () => {
      const answer = await request("GET", "/api/v1/sync/checkpoint", undefined, {
        "x-wonder-loopback-capability": capability,
        [BARRIER_HEADER]: "1",
      });
      const checkpoint = answer.json as { hostEpoch: string; lastSequence: number };
      return { hostEpoch: checkpoint.hostEpoch, sequence: checkpoint.lastSequence };
    },
    cupola: (args, input) => run([Path.join(Path.dirname(options.wonderd), "cupola"), ...args], env, input),
    env,
    stop,
  };
}
