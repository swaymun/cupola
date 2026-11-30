// @effect-diagnostics nodeBuiltinImport:off -- reads the installed helper's files and writes its launcher.
/**
 * Windows: which computer helper the host runs when the owner turned computer viewing on
 * (`cupola setup --computer`). crates/wonderd/src/headless/os_windows.rs `computer_helper_launcher`
 * and main.rs `parse_computer_backend`, `computer_backend`, `packaged_native_unavailable`,
 * `native_computer_helper`, under their Rust names.
 *
 * The Rust host looked beside its own executable. An installed Cupola package keeps the helper in
 * `share\wonder` beside `app\` (scripts/windows/t3-package.ts), which is where `helperDir` points:
 * `wonder-computer-helper.exe` with `computer-backends.json`, and the Python helper in
 * `computer-windows\`. The source tree has no `share`, and uses the repository's Python helper.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { PACKAGED } from "./layout.ts";
import { CliError, type Config, type Env, type Paths, writePrivate } from "./paths.ts";
import { which } from "./tailscale.ts";

export type ComputerBackend = "python" | "native";

const NATIVE_HELPER = "wonder-computer-helper.exe";
const PYTHON_HELPER = "wonder_computer_windows.py";

/** Where this installation keeps its computer helper: `share\wonder` in a package, the repository's helper in the source tree. */
export const HELPER_DIR = PACKAGED
  ? NodePath.resolve(import.meta.dirname, "../share/wonder")
  : NodePath.resolve(import.meta.dirname, "../../../../../native/computer-use-windows");

const isFile = (path: string): boolean => {
  try {
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
};

/** main.rs parse_computer_backend: an explicit choice is kept; with none, native unless the package left it out. */
export function parseComputerBackend(value: string | undefined, nativeUnavailable: boolean): ComputerBackend {
  if (value === undefined) return nativeUnavailable ? "python" : "native";
  if (value === "python" || value === "native") return value;
  throw new CliError("Screen sharing backend is invalid. Set WONDER_COMPUTER_BACKEND to python or native, then restart Cupola.");
}

/**
 * main.rs packaged_native_unavailable: the package's `computer-backends.json` says native sharing was
 * left out. With no manifest (a source installation), native sharing exists only when its helper does.
 */
export function packagedNativeUnavailable(dir: string): boolean {
  let bytes: string;
  try {
    bytes = NodeFS.readFileSync(NodePath.join(dir, "computer-backends.json"), "utf8");
  } catch {
    return !isFile(NodePath.join(dir, NATIVE_HELPER));
  }
  try {
    const manifest = JSON.parse(bytes) as { native?: { included?: unknown } } | null;
    return manifest?.native?.included === false;
  } catch {
    return false;
  }
}

/** main.rs native_computer_helper: the installed native helper, never a silent fallback to Python. */
export function nativeComputerHelper(dir: string): string {
  const path = NodePath.join(dir, NATIVE_HELPER);
  if (isFile(path)) return path;
  if (packagedNativeUnavailable(dir)) {
    throw new CliError(
      "Native screen sharing is not included for this platform in this Cupola installation. Set WONDER_COMPUTER_BACKEND=python, install the documented Python screen sharing requirements, and restart Cupola.",
    );
  }
  throw new CliError("Native screen sharing is not installed. Reinstall the complete Cupola archive, or set WONDER_COMPUTER_BACKEND=python and restart Cupola.");
}

/** main.rs computer_backend: `WONDER_COMPUTER_BACKEND`, else the saved choice, else what the package includes. */
export function computerBackend(paths: Paths, env: Env, dir: string): ComputerBackend {
  const chosen = env["WONDER_COMPUTER_BACKEND"];
  if (chosen !== undefined) return parseComputerBackend(chosen, false);
  let saved: string | undefined;
  try {
    saved = NodeFS.readFileSync(NodePath.join(paths.state, "computer-backend"), "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return parseComputerBackend(saved, packagedNativeUnavailable(dir));
}

/** The launcher `computerHelperLauncher` writes: the Python helper in UTF-8 mode, every argument passed on. */
export const pythonLauncher = (python: string, script: string): string => `@echo off\r\n"${python}" -X utf8 "${script}" %*\r\n`;

/**
 * os_windows.rs computer_helper_launcher: `WONDER_COMPUTER_USE_BIN` as given; else the native helper
 * when that backend is chosen; else a launcher in the state folder that runs the Python helper with
 * `WONDER_COMPUTER_PYTHON` (default `python` on PATH).
 */
export function computerHelperLauncher(paths: Paths, env: Env, dir: string = HELPER_DIR): string {
  const given = env["WONDER_COMPUTER_USE_BIN"];
  if (given !== undefined) {
    if (!isFile(given)) throw new CliError("WONDER_COMPUTER_USE_BIN does not name a file");
    return given;
  }
  if (computerBackend(paths, env, dir) === "native") return nativeComputerHelper(dir);
  const found = [NodePath.join(dir, "computer-windows", PYTHON_HELPER), NodePath.join(dir, PYTHON_HELPER)].find(isFile);
  if (found === undefined) throw new CliError("the Windows computer helper is not installed (share\\wonder\\computer-windows)");
  const configured = env["WONDER_COMPUTER_PYTHON"];
  const python = configured !== undefined ? configured : which("python", env, "win32");
  if (python === undefined) throw new CliError("Python was not found; set WONDER_COMPUTER_PYTHON");
  const script = NodeFS.realpathSync(found);
  for (const part of [python, script]) {
    if (/["%\r\n]/.test(part)) throw new CliError("the computer helper path cannot be used in a launcher");
  }
  const launcher = NodePath.join(paths.state, "computer-helper.cmd");
  writePrivate(launcher, pythonLauncher(python, script));
  return launcher;
}

/**
 * headless/main.rs daemon_command (Windows): with computer viewing on, the host runs the installed
 * helper. supervisor.ts `daemonCommand` lays these over the server's environment; elsewhere none.
 */
export function windowsComputerEnv(
  paths: Paths,
  config: Config,
  env: Env,
  platform: NodeJS.Platform,
  dir: string = HELPER_DIR,
): Record<string, string> {
  if (platform !== "win32" || config["computer"] !== true) return {};
  return { WONDER_COMPUTER_USE_ENABLED: "1", WONDER_COMPUTER_USE_BIN: computerHelperLauncher(paths, env, dir) };
}
