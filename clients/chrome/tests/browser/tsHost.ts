/**
 * Test code: a throwaway Cupola host on loopback, Cupola's TypeScript entry
 * (clients/t3/cupola/server/src/main.ts) with T3's server inside it and the T3 socket on
 * (`CUPOLA_T3_SOCKET=1`), in its own temporary home and data directory. Nothing outside 127.0.0.1;
 * T3's telemetry is off; no provider program is on its PATH. The chat agent is T3's own replay
 * agent (clients/t3/upstream/apps/server/scripts/dev-replay-agent.ts): recorded turns, no model.
 * Its release feed (`CUPOLA_UPDATE_URL`) is a stub on loopback that names no newer release, so a
 * test never asks the public feed; a test about updates passes its own feed in `env`.
 *
 * Needs clients/t3 installed (`bash clients/t3/check.sh --only install`; clients/chrome/check.sh
 * does it). `CUPOLA_T3_NODE` names the Node to run it with (check.sh passes the pinned one).
 *
 * A host from source is no release (it has no release version and is offered no update); a test
 * about versions starts it as one with `env: { CUPOLA_SOURCE_RELEASE_VERSION: "2.0.6" }`.
 * `CUPOLA_TEST_PACKAGED_APP=/path/to/Cupola.app` runs that packaged app's own server and CLI with its
 * own Node instead (scripts/package-t3-mac.sh), for a check of what a release itself says.
 */
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as Http from "node:http";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";

export const t3Dir = Path.resolve(import.meta.dirname, "../../../t3");
/** A packaged Cupola.app to run instead of the source tree (`CUPOLA_TEST_PACKAGED_APP`), or undefined. */
export const packagedApp = (): string | undefined => {
  const app = process.env.CUPOLA_TEST_PACKAGED_APP;
  return app === undefined || app === "" ? undefined : Path.resolve(app);
};
const packagedHost = (): string | undefined => (packagedApp() === undefined ? undefined : Path.join(packagedApp()!, "Contents/Resources/host"));
const MAIN = packagedHost() === undefined ? Path.join(t3Dir, "cupola/server/src/main.ts") : Path.join(packagedHost()!, "server.mjs");
const CLI = packagedHost() === undefined ? Path.join(t3Dir, "cupola/cli/src/main.ts") : Path.join(packagedHost()!, "cli.mjs");
export const REPLAY_AGENT = Path.join(t3Dir, "upstream/apps/server/scripts/dev-replay-agent.ts");
const PUBLIC_ORIGIN = "https://test-computer.example.ts.net";
const READY_PREFIX = "CUPOLA_SERVER_READY ";
const READY_MS = 90_000;

/** Whether this checkout can run the host: clients/t3 is installed. */
export const tsHostAvailable = (): boolean => FS.existsSync(Path.join(t3Dir, "node_modules/.pnpm"));

/**
 * Environment that starts the host from source as the release the built extension is (its manifest's
 * version): a release reads its feed and compares versions, and at the extension's own version no
 * version notice speaks. Empty with a packaged app, which is a release already.
 */
export function asThisRelease(): Record<string, string> {
  if (packagedApp() !== undefined) return {};
  const manifest = JSON.parse(FS.readFileSync(Path.resolve(import.meta.dirname, "../../dist/extension/manifest.json"), "utf8")) as { version: string };
  return { CUPOLA_SOURCE_RELEASE_VERSION: manifest.version };
}

export const hostNode = (): string =>
  packagedApp() === undefined ? process.env.CUPOLA_T3_NODE || process.execPath : Path.join(packagedApp()!, "Contents/Resources/node/bin/node");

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

/**
 * A release feed on loopback that publishes nothing newer: `stable.json` and `nightly.json` name
 * version 0.0.0 with no download (cupola/modules/host-update/src/release.ts), anything else is 404.
 */
async function startStubFeed(): Promise<{ readonly url: string; readonly asked: Array<string>; readonly close: () => Promise<void> }> {
  const asked: Array<string> = [];
  const server = Http.createServer((request, response) => {
    asked.push(request.url ?? "");
    if (request.url !== "/stable.json" && request.url !== "/nightly.json") return void response.writeHead(404).end();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ version: "0.0.0", artifacts: {} }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as Net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    asked,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface TsHost {
  /** Cupola's own listener: pairing, the sealed channel. */
  readonly port: number;
  /** The public origin a paired phone sends (WONDER_PUBLIC_ORIGIN); nothing listens there. */
  readonly publicOrigin: string;
  /** The loopback owner capability (`x-wonder-loopback-capability`): a test confirms a phone's pairing with it. */
  readonly capability: string;
  /** Cupola's own data folder (WONDER_DATA_DIR): its host key, whose pin a phone checks. */
  readonly dataDir: string;
  readonly scratch: string;
  /** The host's HOME: T3 Code's data would be its `.t3`. */
  readonly home: string;
  /** T3's data directory (`--base-dir`); its database is `<baseDir>/userdata/statev2.sqlite`. */
  readonly baseDir: string;
  /** One request to Cupola's listener as the computer's owner (the loopback capability). */
  readonly api: <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>;
  /**
   * Runs Cupola's real CLI (`cupola …`) against this host as the computer's owner: its own data
   * folder whose settings name this host's address and loopback capability.
   */
  readonly cli: (args: ReadonlyArray<string>) => SpawnSyncReturns<string>;
  readonly output: () => string;
  /** The host's process: a test that freezes it (SIGSTOP) sees a socket that is open but silent. */
  readonly pid: number;
  /**
   * The release feed the host was started with (`CUPOLA_UPDATE_URL`), and the paths the host asked
   * of the stub feed so far. `asked` stays empty when a test passed its own feed.
   */
  readonly updateFeed: { readonly url: string; readonly asked: () => ReadonlyArray<string> };
  readonly stop: () => Promise<void>;
}

/**
 * Starts the host and waits until Cupola's listener answers. `home` and `baseDir` default to
 * folders in the host's own scratch directory (removed on stop); a test that names them keeps them.
 */
export async function startTsHost(
  options: {
    readonly hostName?: string;
    readonly home?: string;
    readonly baseDir?: string;
    /**
     * Cupola's own data folder (`WONDER_DATA_DIR`: its host key and paired devices). A test that names
     * it keeps it, and a host started again with it is the same computer to a paired browser.
     */
    readonly dataDir?: string;
    /** The port Cupola listens on; any free port when not named. Never 3777 (extension.ts `noLiveHost`). */
    readonly port?: number;
    /** More environment for the host, such as `CUPOLA_UPDATE_URL` (a loopback release feed). */
    readonly env?: Readonly<Record<string, string>>;
  } = {},
): Promise<TsHost> {
  const scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-tshost-"));
  const home = options.home ?? Path.join(scratch, "home");
  FS.mkdirSync(home, { recursive: true });
  const baseDir = options.baseDir ?? Path.join(scratch, "base");
  if (options.port === 3777) throw new Error("A test never listens on 3777; use fixtureHost.ts standInPort().");
  const port = options.port ?? (await freePort());
  const capability = Crypto.randomBytes(24).toString("hex");
  const dataDir = options.dataDir ?? Path.join(scratch, "cupola-data");
  const node = hostNode();
  // Never the public release feed: a stub here unless the test names its own.
  const stubFeed = options.env?.CUPOLA_UPDATE_URL === undefined ? await startStubFeed() : undefined;
  const updateFeedUrl = options.env?.CUPOLA_UPDATE_URL ?? stubFeed!.url;
  const child: ChildProcess = spawn(node, [MAIN, "--base-dir", baseDir], {
    cwd: scratch,
    env: {
      PATH: [Path.dirname(node), "/usr/bin", "/bin"].join(Path.delimiter),
      HOME: home,
      TMPDIR: OS.tmpdir(),
      CUPOLA_T3_SOCKET: "1",
      T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_OTEL_SDK_DISABLED: "true",
      WONDER_LOOPBACK_CAPABILITY: capability,
      WONDER_DATA_DIR: dataDir,
      WONDER_LISTEN_ADDR: `127.0.0.1:${port}`,
      // The pairing link names it; the extension never dials it (it pairs over loopback).
      WONDER_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
      WONDER_HOST_NAME: options.hostName ?? "Test computer",
      CUPOLA_UPDATE_URL: updateFeedUrl,
      ...options.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const stop = async () => {
    // A test may have left it frozen; a stopped process takes no SIGTERM until it runs again.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGCONT");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    await exited;
    clearTimeout(timer);
    await stubFeed?.close();
    FS.rmSync(scratch, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ready line in ${READY_MS} ms:\n${output}`)), READY_MS);
      child.stdout!.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
        if (output.includes(READY_PREFIX)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the host exited with ${code} before it was ready:\n${output}`));
      });
    });
    const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          "x-wonder-loopback-capability": capability,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
      return (text === "" ? undefined : JSON.parse(text)) as T;
    };
    // Cupola's listener comes up beside T3's; wait until it answers.
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        await api("GET", "/api/v1/host/status");
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    const cliData = Path.join(scratch, "cli-data");
    FS.mkdirSync(Path.join(cliData, "headless"), { recursive: true });
    FS.writeFileSync(
      Path.join(cliData, "headless", "config.json"),
      JSON.stringify({
        tunnel: "none",
        origin: "https://test-computer.example.ts.net",
        listenAddr: `127.0.0.1:${port}`,
        homeNetwork: { enabled: false, port: 3778 },
      }),
    );
    FS.writeFileSync(Path.join(cliData, "headless", "loopback-capability"), capability);
    const cli = (args: ReadonlyArray<string>) =>
      spawnSync(node, [CLI, ...args], {
        cwd: scratch,
        env: { PATH: [Path.dirname(node), "/usr/bin", "/bin"].join(Path.delimiter), HOME: home, WONDER_DATA_DIR: cliData },
        encoding: "utf8",
        timeout: 60_000,
      });
    const updateFeed = { url: updateFeedUrl, asked: () => [...(stubFeed?.asked ?? [])] };
    return { port, publicOrigin: PUBLIC_ORIGIN, capability, dataDir, scratch, home, baseDir, api, cli, output: () => output, pid: child.pid!, updateFeed, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * A throwaway host as `cupola start` runs it: Cupola's supervisor and server from the CLI, in its own
 * data folder and port, so what Settings changes goes through `cupola setup` and the restarts it
 * makes (W18-UI-HOST-SETTINGS). `api`, `cli` and the pairing helpers work as with `startTsHost`; `cli`
 * names this host's own data folder. `home` defaults to a scratch folder; a test that installs the
 * login service passes the real one, since systemd reads units from there.
 */
export async function startSupervisedHost(options: { readonly hostName?: string; readonly home?: string } = {}): Promise<TsHost> {
  const scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-supervised-"));
  const home = options.home ?? Path.join(scratch, "home");
  FS.mkdirSync(home, { recursive: true });
  const port = await freePort();
  const dataDir = Path.join(scratch, "cupola-data");
  const node = hostNode();
  const stubFeed = await startStubFeed();
  const env = {
    PATH: [Path.dirname(node), "/usr/bin", "/bin"].join(Path.delimiter),
    HOME: home,
    TMPDIR: OS.tmpdir(),
    CUPOLA_DATA_DIR: dataDir,
    CUPOLA_UPDATE_URL: stubFeed.url,
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_OTEL_SDK_DISABLED: "true",
    ...(process.env.XDG_RUNTIME_DIR === undefined ? {} : { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS === undefined ? {} : { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }),
  };
  const cli = (args: ReadonlyArray<string>) => spawnSync(node, [CLI, ...args], { cwd: scratch, env, encoding: "utf8", timeout: 120_000 });
  const must = (args: ReadonlyArray<string>) => {
    const run = cli(args);
    if (run.status !== 0) throw new Error(`cupola ${args.join(" ")} exited ${run.status}:\n${run.stdout}\n${run.stderr}`);
    return run;
  };
  const stop = async () => {
    cli(["stop", "--uninstall"]);
    await stubFeed.close();
    FS.rmSync(scratch, { recursive: true, force: true });
  };
  try {
    must(["setup", "--name", options.hostName ?? "Test computer", "--listen", `127.0.0.1:${port}`, "--tunnel", "none", "--origin", PUBLIC_ORIGIN, "--lan", "off"]);
    must(["start"]);
    const capability = FS.readFileSync(Path.join(dataDir, "headless", "loopback-capability"), "utf8").trim();
    const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { "x-wonder-loopback-capability": capability, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
      return (text === "" ? undefined : JSON.parse(text)) as T;
    };
    const deadline = Date.now() + READY_MS;
    for (;;) {
      try {
        await api("GET", "/api/v1/host/status");
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    const output = () => {
      try {
        return FS.readFileSync(Path.join(dataDir, "logs", "wonder.log"), "utf8");
      } catch {
        return "";
      }
    };
    const updateFeed = { url: stubFeed.url, asked: () => [...stubFeed.asked] };
    return { port, publicOrigin: PUBLIC_ORIGIN, capability, dataDir, scratch, home, baseDir: Path.join(dataDir, "t3"), api, cli, output, pid: 0, updateFeed, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
