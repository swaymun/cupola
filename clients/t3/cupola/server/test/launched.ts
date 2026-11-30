// @effect-diagnostics nodeBuiltinImport:off -- a plain Node launcher on purpose, as harness.ts is.
// @effect-diagnostics globalTimers:off
/**
 * Starts Cupola's server the way the supervisor does (cupola/cli/src/supervisor.ts `daemonCommand`):
 * with the server's own launch settings (src/launch.ts), and from a built release when asked. The
 * measuring tools use it (modules/t3-socket/test/bench.ts and profile.ts), so what is measured is
 * what runs.
 *
 * harness.ts `startServer` starts `src/main.ts` bare on this process's Node; the tests use that.
 * This is the same start with another program and other arguments, kept beside it and not in it
 * (PERF-HOST-MEM: harness.ts changed on main while this was written; one function with these
 * options is the follow-up).
 */
import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import type * as Stream from "node:stream";

import { SERVER_NODE_ARGS, serverLaunchEnvironment } from "../src/launch.ts";
import { READY_FILE, READY_LINE_PREFIX, type CupolaServerReady } from "../src/server.ts";
import { EXIT_TIMEOUT_MS, READY_TIMEOUT_MS, type StartedServer, type StartOptions } from "./harness.ts";

const MAIN = Path.resolve(import.meta.dirname, "../src/main.ts");

export interface LaunchOptions extends StartOptions {
  /**
   * Start a built release's server (`<release>/node/bin/node <release>/lib/server.mjs`, the output of
   * scripts/release-t3-linux.sh) and not `src/main.ts` on this process's Node.
   */
  readonly release?: string;
  /** Node options before the entry (a profiler's flags), after the server's own launch settings. */
  readonly nodeArgs?: ReadonlyArray<string>;
  /** False starts the server bare, without the launch settings: only for measuring what they change. */
  readonly launchSettings?: boolean;
}

/** Starts the server in a throwaway home and data directory and waits for its ready line. */
export async function startLaunchedServer(options: LaunchOptions = {}): Promise<StartedServer> {
  const scratch = options.scratch ?? FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-t3-test-"));
  const home = Path.join(scratch, "home");
  const baseDir = Path.join(scratch, "base");
  FS.mkdirSync(home, { recursive: true });
  const node = options.release === undefined ? process.execPath : Path.join(options.release, "node/bin/node");
  const main = options.release === undefined ? MAIN : Path.join(options.release, "lib/server.mjs");
  const launch = options.launchSettings !== false;
  const args = [...(launch ? SERVER_NODE_ARGS : []), ...(options.nodeArgs ?? []), main, "--base-dir", baseDir];
  if (options.bootstrapEnvelope !== undefined) args.push("--bootstrap-fd", "3");
  // Node, git and the system tools only, as harness.ts `HERMETIC_PATH`, with the release's own Node first.
  const env = { PATH: [Path.dirname(node), "/usr/bin", "/bin"].join(Path.delimiter), HOME: home, ...options.env };
  const child = ChildProcess.spawn(node, args, {
    cwd: scratch,
    env: { ...env, ...(launch ? serverLaunchEnvironment(env) : {}) },
    stdio: ["ignore", "pipe", "pipe", options.bootstrapEnvelope === undefined ? "ignore" : "pipe"],
  });
  if (options.bootstrapEnvelope !== undefined) {
    (child.stdio[3] as Stream.Writable).end(`${JSON.stringify(options.bootstrapEnvelope)}\n`);
  }
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const terminate = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), EXIT_TIMEOUT_MS);
    try {
      return await exited;
    } finally {
      clearTimeout(timer);
    }
  };
  const stop = async () => {
    try {
      return await terminate();
    } finally {
      FS.rmSync(scratch, { recursive: true, force: true });
    }
  };
  try {
    const ready = await new Promise<CupolaServerReady>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no ready line in ${READY_TIMEOUT_MS} ms; output:\n${output}`)),
        READY_TIMEOUT_MS,
      );
      child.stdout!.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
        const line = output.split("\n").find((entry) => entry.startsWith(READY_LINE_PREFIX));
        if (line === undefined || !output.includes(`${line}\n`)) return;
        clearTimeout(timer);
        resolve(JSON.parse(line.slice(READY_LINE_PREFIX.length)));
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the server exited with ${code} before it was ready; output:\n${output}`));
      });
    });
    const readyFilePath = Path.join(baseDir, "userdata", READY_FILE);
    const readyFile: CupolaServerReady = JSON.parse(FS.readFileSync(readyFilePath, "utf8"));
    return { child, ready, readyFile, readyFilePath, scratch, home, baseDir, output: () => output, terminate, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
