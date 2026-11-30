// @effect-diagnostics nodeBuiltinImport:off -- helper processes and the token file are plain Node.
/**
 * A computer helper process: the environment it may see, how it is started, and the JSON lines
 * exchanged over its stdio. The helpers themselves are unchanged (the Swift helper on macOS,
 * crates/wonderd/computer-helper on Linux and Windows); the host starts one and pipes JSON over
 * stdio exactly as crates/wonderd/src/computer_sessions.rs does.
 *
 * Ported from crates/wonderd/src/computer_sessions.rs: helper_environment, helper_may_see,
 * helper_channel (the token file), helper_process, helper_command, launch_owned_helper (Unix),
 * read_codec_summary, command_line, write_helper_request and read_line_continuing.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import { Serde } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as LinuxDesktop from "./linuxDesktop.ts";
import type { ComputerConfigShape, Platform } from "./state.ts";

export const MAX_HELPER_LINE_BYTES = 128 * 1024;
// Only the session helper's output carries shared Mac clipboard text: 256 KiB can expand sixfold
// under JSON escaping. Every other helper keeps the default.
export const MAX_SESSION_HELPER_LINE_BYTES = 2 * 1024 * 1024;

const COMMON = [
  "HOME",
  "PATH",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "LANG",
  "TZ",
  // Helper settings: the Take control preference directory, the Python backend's capture choice
  // and opt-in local statistics.
  "WONDER_SERVICE_DIR",
  "WONDER_CAPTURE_BACKEND",
  "WONDER_COMPUTER_STATS",
  "WONDER_COMPUTER_USE_HANDSHAKE",
];
// Display, session bus, portal and audio sockets for X11/Wayland capture.
const LINUX = [
  "DISPLAY",
  "XAUTHORITY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "PULSE_SERVER",
  "PIPEWIRE_RUNTIME_DIR",
  "LD_LIBRARY_PATH",
  "PYTHONPATH",
  "PYTHONHOME",
];
const MACOS = ["__CF_USER_TEXT_ENCODING"];
// cmd.exe (the Python launcher), Winsock, Python's site paths and the capture libraries resolve
// these; Windows compares names without case.
const WINDOWS = [
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "COMPUTERNAME",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "PUBLIC",
  "PYTHONPATH",
  "PYTHONHOME",
];

const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (char) => char.toLowerCase());

/** crates/wonderd/src/computer_sessions.rs helper_may_see */
export function helperMaySee(name: string, platform: Platform): boolean {
  const listed = (names: ReadonlyArray<string>): boolean =>
    names.some((allowed) => (platform === "windows" ? asciiLower(allowed) === asciiLower(name) : allowed === name));
  if (listed(COMMON) || name.startsWith("LC_")) return true;
  if (platform === "macos") return listed(MACOS);
  if (platform === "windows") return listed(WINDOWS);
  return listed(LINUX) || name.startsWith("XDG_");
}

/**
 * crates/wonderd/src/computer_sessions.rs helper_environment. The environment a computer helper
 * may see. Helpers run as the owner but parse peer media and screen content, so they never receive
 * the host's own authority: the loopback capability, the relay and pairing settings, provider keys
 * or anything else not listed. `WONDER_COMPUTER_USE_HANDSHAKE` is set per launch.
 */
export function helperEnvironment(
  variables: Iterable<readonly [string, string]>,
  platform: Platform,
): Array<[string, string]> {
  const kept: Array<[string, string]> = [];
  for (const [name, value] of variables) if (helperMaySee(name, platform)) kept.push([name, value]);
  return kept;
}

/** The helper environment of a host with this configuration, as `spawn` takes it. */
export function helperEnv(config: ComputerConfigShape): Record<string, string> {
  const variables: Array<readonly [string, string]> = [];
  for (const [name, value] of Object.entries(config.env)) if (value !== undefined) variables.push([name, value]);
  return Object.fromEntries(helperEnvironment(variables, config.platform));
}

/**
 * crates/wonderd/src/computer_sessions.rs helper_process. Every computer helper process starts
 * here, with `helperEnvironment` and nothing else of the host's environment. Rust's
 * `kill_on_drop` is the caller's: whoever starts a helper ends it.
 */
export function helperProcess(
  config: ComputerConfigShape,
  binary: string,
  args: ReadonlyArray<string>,
  options: { readonly stdio: NodeChildProcess.StdioOptions; readonly env?: Readonly<Record<string, string>> },
): NodeChildProcess.ChildProcess {
  return NodeChildProcess.spawn(binary, [...args], {
    env: { ...helperEnv(config), ...options.env },
    stdio: options.stdio,
    windowsHide: true,
  });
}

/**
 * crates/wonderd/src/computer_sessions.rs helper_channel. Who may talk to the computer-use
 * helper: the session secret never travels in process arguments, so it is kept in a private file.
 * The other half of the Rust module, checking the executable of the process at the other end of
 * the socket (`peer_identity`, `require_peer_executable`), reads `SO_PEERCRED`, which Node cannot
 * without native code; the macOS helper and launcher do that check on their side.
 */
export const HelperChannel = {
  /** File name of the session secret inside the private socket directory. */
  TOKEN_FILE: "token",
  /** A session secret is a simple UUID: 32 hex digits. */
  TOKEN_LEN: 32,

  /** Stores `token` as `<directory>/token`, readable by the owner only. Never replaces an existing file. */
  writeTokenFile(directory: string, token: string): string {
    const path = NodePath.join(directory, HelperChannel.TOKEN_FILE);
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = NodeFS.constants;
    const file = NodeFS.openSync(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      NodeFS.writeFileSync(file, token, "utf8");
    } finally {
      NodeFS.closeSync(file);
    }
    return path;
  },

  /**
   * Reads the secret written by `writeTokenFile`. Refuses a symlink, a file another user owns,
   * one readable by anyone else, or the wrong size.
   */
  readTokenFile(path: string): string {
    const refuse = (reason: string): Error => Object.assign(new Error(reason), { code: "EACCES" });
    const { O_RDONLY, O_NOFOLLOW } = NodeFS.constants;
    const file = NodeFS.openSync(path, O_RDONLY | O_NOFOLLOW);
    try {
      const metadata = NodeFS.fstatSync(file);
      if (!metadata.isFile()) throw refuse("helper session secret is not a regular file");
      if (metadata.uid !== NodeOS.userInfo().uid) throw refuse("helper session secret belongs to another user");
      if ((metadata.mode & 0o077) !== 0) throw refuse("helper session secret is readable by others");
      if (metadata.size !== HelperChannel.TOKEN_LEN) throw refuse("helper session secret has the wrong size");
      return NodeFS.readFileSync(file, "utf8");
    } finally {
      NodeFS.closeSync(file);
    }
  },
} as const;

/**
 * crates/wonderd/src/computer_sessions.rs read_codec_summary. Ignores arbitrary diagnostics,
 * including overlong lines. Only a fixed codec token can reach the daemon log; SDP, titles and
 * input text never do.
 */
export async function readCodecSummary(input: AsyncIterable<Uint8Array>): Promise<"VP8" | undefined> {
  return (await readHelperNotice(input)) === "VP8" ? "VP8" : undefined;
}

/**
 * What the macOS helper prints, and exits 1, when it was not started by its own app's host: its
 * parent must be the app's `Contents/MacOS/cupola` (the launcher's relay) and that launcher's
 * parent the app's bundled Node, both signed by the helper's team in a signed app
 * (native/computer-use WonderComputerUseCore HelperCaller).
 */
export const HELPER_REFUSED_CALLER = "This helper only runs inside Cupola.";

/**
 * The helper's fixed notices, the only diagnostics that may reach the host's log: the codec summary,
 * or the macOS helper's refusal of its caller (FIX-HOST-LIVE: the TypeScript host starts it from the
 * bundled Node, which the helper refuses, and the view failed with nothing in the log).
 */
export async function readHelperNotice(input: AsyncIterable<Uint8Array>): Promise<"VP8" | "refused-caller" | undefined> {
  const wanted = Buffer.from("WONDER_COMPUTER_CODEC video/VP8", "utf8");
  const refused = Buffer.from(HELPER_REFUSED_CALLER, "utf8");
  let line: number[] = [];
  let overlong = false;
  for await (const chunk of input) {
    for (const byte of chunk) {
      if (byte === 0x0a) {
        if (!overlong && Buffer.from(line).equals(wanted)) return "VP8";
        if (!overlong && Buffer.from(line).equals(refused)) return "refused-caller";
        line = [];
        overlong = false;
      } else if (line.length < 64) line.push(byte);
      else overlong = true;
    }
  }
  return undefined;
}

/** A refused helper line, with its `std::io::ErrorKind`. */
export class HelperLineError extends Schema.TaggedError<HelperLineError>()("HelperLineError", {
  kind: Schema.Literals(["InvalidData", "UnexpectedEof"]),
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs read_line_continuing, over the chunks a pipe delivers:
 * a line is handed over as soon as its newline arrives (no end of stream needed), without its
 * `\n` or `\r\n`; a line longer than the limit is refused before it is buffered.
 */
export class LineBuffer {
  readonly limit: number;
  #partial: Buffer[] = [];
  #length = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** The complete lines `chunk` finishes. Throws `InvalidData` for a line over the limit. */
  push(chunk: Uint8Array): Array<Uint8Array> {
    const lines: Uint8Array[] = [];
    let rest = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    while (rest.length > 0) {
      const newline = rest.indexOf(0x0a);
      const take = newline < 0 ? rest.length : newline + 1;
      if (this.#length + take > this.limit) {
        this.#partial = [];
        this.#length = 0;
        throw new HelperLineError({ kind: "InvalidData", reason: "helper line is too large" });
      }
      this.#partial.push(rest.subarray(0, take));
      this.#length += take;
      rest = rest.subarray(take);
      if (newline >= 0) {
        let line = Buffer.concat(this.#partial, this.#length);
        this.#partial = [];
        this.#length = 0;
        line = line.subarray(0, line.length - 1);
        if (line.at(-1) === 0x0d) line = line.subarray(0, line.length - 1);
        lines.push(line);
      }
    }
    return lines;
  }

  /** The end of the stream: `UnexpectedEof` when a line was left unterminated. */
  end(): void {
    if (this.#length === 0) return;
    this.#partial = [];
    this.#length = 0;
    throw new HelperLineError({ kind: "UnexpectedEof", reason: "helper emitted an unterminated line" });
  }
}

/** crates/wonderd/src/computer_sessions.rs command_line (`json!`: keys sorted). */
export function commandLine(id: number, method: string, params: Serde.Value): Uint8Array {
  return Buffer.from(`${Serde.toStringSorted({ id, method, params })}\n`, "utf8");
}

/**
 * crates/wonderd/src/computer_sessions.rs write_helper_request. False when the request is too
 * large or the helper's input no longer takes it. Like the Rust write, it returns once the pipe
 * took the bytes, so a helper that stopped reading holds the writer.
 */
export function writeHelperRequest(
  stdin: NodeStream.Writable,
  id: number,
  method: string,
  params: Serde.Value,
): Effect.Effect<boolean> {
  return Effect.callback<boolean>((resume) => {
    const line = commandLine(id, method, params);
    if (line.length > MAX_HELPER_LINE_BYTES || stdin.destroyed || stdin.writableEnded) {
      return resume(Effect.succeed(false));
    }
    stdin.write(line, (error) => resume(Effect.succeed(error === null || error === undefined)));
  });
}

/** `std::process::ExitStatus`: an exit code, or the signal that ended the process. */
export interface ExitStatus {
  readonly code: number | undefined;
  readonly signal: number | undefined;
}

/** crates/wonderd/src/computer_sessions.rs LaunchedHelper */
export interface LaunchedHelper {
  readonly child: NodeChildProcess.ChildProcess;
  readonly stdin: NodeStream.Writable;
  readonly stdout: NodeStream.Readable;
}

/**
 * crates/wonderd/src/computer_sessions.rs launch_helper (launch_owned_helper). The helper is a
 * plain executable started as the host's child, so macOS attributes Screen Recording and
 * Accessibility to Cupola. Undefined when it could not be started (`SupervisorStartError::Spawn`).
 */
export function launchHelper(
  config: ComputerConfigShape,
  binary: string,
  handshake: string,
): Effect.Effect<LaunchedHelper | undefined> {
  return Effect.flatMap(helperCommandConfig(config), (launchConfig) => spawnHelper(launchConfig, binary, handshake));
}

/**
 * crates/wonderd/src/computer_sessions.rs helper_command, its Linux part. A phone retry starts a
 * new helper while the service can remain alive across logout and login: resolve that login
 * again, without changing the host's environment or leaking manager or provider settings.
 */
export function helperCommandConfig(config: ComputerConfigShape): Effect.Effect<ComputerConfigShape> {
  if (config.platform !== "linux") return Effect.succeed(config);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(config.env)) if (value !== undefined) env[name] = value;
  return Effect.map(LinuxDesktop.refresh(env, config.env["PATH"] === undefined ? {} : { path: config.env["PATH"] }), (refreshed) => ({
    ...config,
    env: refreshed,
  }));
}

function spawnHelper(
  config: ComputerConfigShape,
  binary: string,
  handshake: string,
): Effect.Effect<LaunchedHelper | undefined> {
  return Effect.callback<LaunchedHelper | undefined>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = helperProcess(config, binary, [], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { WONDER_COMPUTER_USE_HANDSHAKE: handshake },
      });
    } catch {
      return resume(Effect.undefined);
    }
    const { stdin, stdout, stderr } = child;
    // Before `spawn` an error means the helper could not be started; after it (a failed kill),
    // nothing is to be done, and an unhandled `error` would take the host down.
    child.on("error", () => resume(Effect.undefined));
    child.once("spawn", () => {
      if (stdin === null || stdout === null) {
        child.kill("SIGKILL");
        return resume(Effect.undefined);
      }
      // A helper that closed its input must not take the host down with an unhandled EPIPE.
      stdin.on("error", () => undefined);
      if (stderr !== null) {
        stderr.on("error", () => undefined);
        // The one codec summary, then nothing more of the helper's diagnostics; reading on keeps
        // libwebrtc's output from filling its pipe.
        void readHelperNotice(stderr.iterator({ destroyOnReturn: false })).then(
          (notice) => {
            if (notice === "VP8") process.stderr.write(`computer video codec: ${notice}\n`);
            if (notice === "refused-caller") {
              process.stderr.write(
                "computer helper refused to start: it runs only when its own app's host starts it through " +
                  "Contents/Helpers/cupola-computer-helper (same app, same signature), " +
                  `and this host is ${process.execPath}\n`,
              );
            }
            stderr.resume();
          },
          () => undefined,
        );
      }
      resume(Effect.succeed({ child, stdin, stdout }));
    });
  });
}

/** The number of a signal Node names (`SIGKILL` is 9), as `ExitStatusExt::signal` gives it. */
export function signalNumber(name: NodeJS.Signals | null): number | undefined {
  return name === null ? undefined : NodeOS.constants.signals[name];
}
