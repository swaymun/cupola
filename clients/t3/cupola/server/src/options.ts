// @effect-diagnostics nodeBuiltinImport:off -- parsed before any Effect runtime exists.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface CupolaServerOptions {
  /** T3's data directory (its `--base-dir`). Default `~/.cupola/t3`; tests pass a throwaway. */
  readonly baseDir: string;
  /** Loopback port. Absent means a free port chosen at start. */
  readonly port: number | undefined;
  /**
   * A file descriptor carrying T3's one-line desktop bootstrap envelope
   * (`DesktopBackendBootstrap`), exactly as T3's desktop app passes on fd 3. Absent means this
   * process makes its own bootstrap secret and records it in the ready file.
   */
  readonly bootstrapFd: number | undefined;
}

/** A refused command line: `message` says what to fix. */
export interface UsageProblem {
  readonly problem: string;
}

export const USAGE = `usage: node cupola/server/src/main.ts [--base-dir DIR] [--port N] [--bootstrap-fd N]

Starts T3 Code's server for Cupola: desktop mode, 127.0.0.1 only, no browser,
with T3's cloud, hosted relay, sign-in and telemetry off.

  --base-dir DIR     data directory (default ~/.cupola/t3, or CUPOLA_T3_HOME)
  --port N           loopback port (default: a free port)
  --bootstrap-fd N   read T3's desktop bootstrap envelope from this descriptor

Cupola's own routes (pairing, the sealed channel, RPC) are served on WONDER_LISTEN_ADDR
(default 127.0.0.1:3777) when WONDER_LOOPBACK_CAPABILITY and WONDER_DATA_DIR are set,
as they were for the Rust host. On start they move the Rust host's data first (its devices
before any listener, its chats in the background): from CUPOLA_UPGRADE_FROM (default
WONDER_DATA_DIR), reading provider history with CUPOLA_UPGRADE_LAUNCHES (JSON) or WONDER_CODEX_BIN.

When ready it prints one line, "CUPOLA_SERVER_READY {json}", and writes
<base-dir>/userdata/cupola-server.json (owner-only).`;

function integer(name: string, value: string | undefined, min: number, max: number): number | UsageProblem {
  const parsed = Number(value);
  if (value === undefined || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    return { problem: `${name} needs a whole number from ${min} to ${max}, got ${value ?? "nothing"}` };
  }
  return parsed;
}

export function parseOptions(
  argv: ReadonlyArray<string>,
  env: Record<string, string | undefined>,
  home: string = NodeOS.homedir(),
): CupolaServerOptions | UsageProblem {
  let baseDir = env.CUPOLA_T3_HOME?.trim() || NodePath.join(home, ".cupola", "t3");
  let port: number | undefined;
  let bootstrapFd: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    const equals = flag.indexOf("=");
    const name = equals === -1 ? flag : flag.slice(0, equals);
    const value = equals === -1 ? argv[++index] : flag.slice(equals + 1);
    if (name === "--base-dir") {
      if (!value || value.trim() === "") return { problem: "--base-dir needs a directory" };
      baseDir = value;
    } else if (name === "--port") {
      const parsed = integer("--port", value, 1, 65535);
      if (typeof parsed !== "number") return parsed;
      port = parsed;
    } else if (name === "--bootstrap-fd") {
      const parsed = integer("--bootstrap-fd", value, 3, 1024);
      if (typeof parsed !== "number") return parsed;
      bootstrapFd = parsed;
    } else return { problem: `unknown argument: ${flag}` };
  }
  return { baseDir: NodePath.resolve(baseDir), port, bootstrapFd };
}
