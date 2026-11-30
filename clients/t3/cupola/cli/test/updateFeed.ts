// @effect-diagnostics nodeBuiltinImport:off -- a real release feed on loopback and real release folders on disk.
// @effect-diagnostics globalTimers:off -- waits for a fake host process to exit.
/**
 * Test code for `cupola update` (update.test.ts): a release feed on loopback in the Rust host's
 * format, and Linux release archives laid out as cli/pack/build.ts lays them out
 * (`cupola-<v>-linux-<arch>/` with `bin/cupola`, `release.json`, `SHA256SUMS`).
 *
 * A fake release's `bin/cupola` is a shell script. `start` and `service install` start its host,
 * `bin/host`, in the background (a real process whose command line names the release folder, as a
 * real supervisor's does), `status --json` answers while it runs, `stop` ends it, and
 * `version --json` says the release's version. A `broken` release's host exits at once, as a host
 * that crashes on start. Every call is appended to `<state>/calls`.
 */
import * as NodeChild from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { HostControl } from "../src/update.ts";

const sha256 = (bytes: Uint8Array): string => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const SCRIPT = (version: string) => `#!/bin/sh
here=$(cd "$(dirname "$0")" && pwd)
state="$FAKE_CUPOLA_STATE"
echo "${version} $*" >> "$state/calls"
alive() { [ -f "$state/pid" ] && kill -0 "$(cat "$state/pid")" 2>/dev/null; }
case "$1" in
  version) echo '{"version":"${version}","platform":"linux","arch":"${process.arch}"}' ;;
  start|service)
    nohup sh "$here/host" >/dev/null 2>&1 &
    echo $! > "$state/pid" ;;
  status)
    if alive; then echo "{\\"supervisorPid\\":$(cat "$state/pid"),\\"host\\":{\\"state\\":\\"ready\\"}}"
    else echo '{"supervisorPid":null,"host":null}'; fi ;;
  stop) if alive; then kill "$(cat "$state/pid")"; fi; rm -f "$state/pid" ;;
  *) echo "unknown: $*" >&2; exit 2 ;;
esac
`;

const HOST = (broken: boolean) => (broken ? "#!/bin/sh\nexit 1\n" : "#!/bin/sh\nwhile :; do sleep 1; done\n");

/** Writes a fake release folder `<into>/cupola-<v>-linux-<arch>` and returns it. */
export function fakeRelease(into: string, version: string, options: { readonly broken?: boolean } = {}): string {
  const name = `cupola-${version}-linux-${process.arch}`;
  const root = NodePath.join(into, name);
  NodeFS.mkdirSync(NodePath.join(root, "bin"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "bin/cupola"), SCRIPT(version), { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(root, "bin/host"), HOST(options.broken === true), { mode: 0o755 });
  NodeFS.writeFileSync(
    NodePath.join(root, "release.json"),
    `${JSON.stringify({ name: "cupola", host: "typescript", version, platform: "linux", arch: process.arch }, null, 2)}\n`,
  );
  const files = ["bin/cupola", "bin/host", "release.json"];
  NodeFS.writeFileSync(NodePath.join(root, "SHA256SUMS"), files.map((file) => `${sha256(NodeFS.readFileSync(NodePath.join(root, file)))}  ${file}\n`).join(""));
  return root;
}

export interface Feed {
  readonly url: string;
  /** Publishes `version` as `stable.json` (and `versions/<v>.json`); `sha256` overrides the archive's real hash. */
  readonly publish: (version: string, options?: { readonly broken?: boolean; readonly sha256?: string; readonly channel?: string }) => void;
  /** Paths the feed was asked for, in order. */
  readonly requests: Array<string>;
  readonly close: () => Promise<void>;
}

/** A static release folder over HTTP on 127.0.0.1. */
export async function startFeed(scratch: string): Promise<Feed> {
  const dir = NodePath.join(scratch, "feed");
  NodeFS.mkdirSync(NodePath.join(dir, "versions"), { recursive: true });
  const requests: Array<string> = [];
  const server = NodeHttp.createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? "/", "http://feed").pathname);
    requests.push(path);
    const file = NodePath.join(dir, path);
    if (!file.startsWith(`${dir}${NodePath.sep}`) || !NodeFS.existsSync(file) || !NodeFS.statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": path.endsWith(".json") ? "application/json" : "application/octet-stream" });
    response.end(NodeFS.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const target = `linux-${process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch}`;
  return {
    url: `http://127.0.0.1:${address.port}/`,
    requests,
    publish: (version, options = {}) => {
      const build = NodeFS.mkdtempSync(NodePath.join(scratch, "build-"));
      const root = fakeRelease(build, version, options);
      const archive = `${NodePath.basename(root)}.tar.gz`;
      NodeChild.execFileSync("tar", ["-czf", NodePath.join(dir, archive), "-C", build, NodePath.basename(root)]);
      const manifest = `${JSON.stringify({ version, artifacts: { [target]: { url: archive, sha256: options.sha256 ?? sha256(NodeFS.readFileSync(NodePath.join(dir, archive))) } } }, null, 2)}\n`;
      NodeFS.writeFileSync(NodePath.join(dir, `${options.channel ?? "stable"}.json`), manifest);
      NodeFS.writeFileSync(NodePath.join(dir, "versions", `${version}.json`), manifest.replaceAll(`"url": "`, `"url": "../`));
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export interface Installed {
  readonly scratch: string;
  readonly prefix: string;
  readonly binDir: string;
  /** FAKE_CUPOLA_STATE: the fake host's pid and the call log. */
  readonly state: string;
  readonly env: Record<string, string>;
  readonly link: string;
  readonly receipt: () => Record<string, unknown>;
  readonly calls: () => Array<string>;
  /** The command line of the running fake host, or undefined. */
  readonly hostProgram: () => string | undefined;
  readonly host: HostControl & { readonly prepared: Array<boolean>; readonly cancelled: Array<number> };
  readonly cleanup: () => Promise<void>;
}

function hostPid(state: string): number | undefined {
  try {
    const pid = Number(NodeFS.readFileSync(NodePath.join(state, "pid"), "utf8").trim());
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
}

/**
 * An install as cli/src/install.ts leaves one: `versions/<v>`, the `cupola` link, the receipt, and
 * (`running`) its host started by `cupola start`. `service` says a service runs the host.
 */
export function install(version: string, feed: string | undefined, options: { readonly running?: boolean; readonly service?: boolean } = {}): Installed {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-update-"));
  const prefix = NodePath.join(scratch, "share/cupola");
  const binDir = NodePath.join(scratch, "bin");
  const state = NodePath.join(scratch, "state");
  NodeFS.mkdirSync(state, { recursive: true });
  NodeFS.mkdirSync(binDir, { recursive: true });
  const unpacked = fakeRelease(NodePath.join(scratch, "unpacked"), version);
  const release = NodePath.join(prefix, "versions", version);
  NodeFS.mkdirSync(NodePath.dirname(release), { recursive: true });
  NodeFS.renameSync(unpacked, release);
  const command = NodePath.join(release, "bin/cupola");
  const link = NodePath.join(binDir, "cupola");
  NodeFS.symlinkSync(command, link);
  NodeFS.writeFileSync(
    NodePath.join(prefix, "install.json"),
    `${JSON.stringify({ owner: "wonder-cli-v1", prefix, binDir, platform: "linux", channel: "stable", host: "typescript", version, targets: { cupola: command }, ...(feed === undefined ? {} : { feed }) }, null, 2)}\n`,
  );
  const env: Record<string, string> = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: scratch, CUPOLA_INSTALL_DIR: prefix, FAKE_CUPOLA_STATE: state };
  if (options.running !== false) NodeChild.execFileSync(command, ["start"], { env });
  const prepared: Array<boolean> = [];
  const cancelled: Array<number> = [];
  const hostProgram = () => {
    const pid = hostPid(state);
    if (pid === undefined) return undefined;
    const result = NodeChild.spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const stopHost = async () => {
    const pid = hostPid(state);
    if (pid === undefined) return;
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 100 && hostPid(state) !== undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    NodeFS.rmSync(NodePath.join(state, "pid"), { force: true });
  };
  return {
    scratch,
    prefix,
    binDir,
    state,
    env,
    link,
    receipt: () => JSON.parse(NodeFS.readFileSync(NodePath.join(prefix, "install.json"), "utf8")) as Record<string, unknown>,
    calls: () => {
      try {
        return NodeFS.readFileSync(NodePath.join(state, "calls"), "utf8").trim().split("\n");
      } catch {
        return [];
      }
    },
    hostProgram,
    host: {
      prepared,
      cancelled,
      running: async () => hostPid(state) !== undefined,
      serviceInstalled: async () => options.service === true,
      prepare: async (yes) => {
        prepared.push(yes);
        return { cancel: async () => void cancelled.push(prepared.length) };
      },
      stop: stopHost,
      supervisorProgram: async () => hostProgram(),
    },
    cleanup: async () => {
      await stopHost();
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    },
  };
}
