// @effect-diagnostics nodeBuiltinImport:off -- the installer copies files, makes links and runs the new command.
/**
 * The Linux release's installer (`install.sh` runs it with the release's own Node, after checking every
 * file against SHA256SUMS). Installs this release for this user, with no administrator rights, and
 * replaces an earlier install in place, the Rust host's included:
 *
 * - The install folder and its receipt are the Rust release's (`~/.local/share/cupola`, `install.json`,
 *   owner `wonder-cli-v1`; root install.sh), so its uninstall.sh and an older `cupola` both still read it.
 * - The running host is stopped first (the service or `cupola start`), so the new host's upgrade reads a
 *   store nothing is writing (cupola/migrate/runner.md).
 * - The release goes into `versions/<version>`; `~/.local/bin/cupola` moves to it. The Rust release's
 *   `wonderd` link is removed; its folder stays, so going back is one command (printed at the end).
 * - The service keeps its name, `wonder.service`: `cupola setup --autostart` points it at this release and
 *   sets up a computer that never was (`--name`, `--tunnel`, `--origin` pass through).
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { stop } from "./commands.ts";
import { CliError, configPath, type Env, resolvePaths } from "./paths.ts";
import { systemdInstalled } from "./service.ts";
import { runningSupervisor } from "./supervisor.ts";

/** The receipt's owner, shared with the Rust release so either uninstaller and updater accepts it. */
export const RECEIPT_OWNER = "wonder-cli-v1";

export interface Receipt {
  readonly owner: string;
  readonly prefix: string;
  readonly binDir: string;
  readonly platform: string;
  readonly targets: Readonly<Record<string, string>>;
  readonly [key: string]: unknown;
}

export interface Release {
  readonly name: string;
  readonly host: string;
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
}

export interface InstallOptions {
  readonly release: string;
  readonly prefix: string;
  readonly binDir: string;
  /** False: do not set up a service where none was installed (an installed one is still retargeted). */
  readonly service: boolean;
  /** Passed to `cupola setup` when this computer was never set up. */
  readonly initArgs: ReadonlyArray<string>;
}

export const USAGE = `usage: ./install.sh [--prefix DIR] [--bin-dir DIR] [--no-service] [--name NAME] [--tunnel tailscale|none] [--origin URL]

Installs this Cupola release for you (no administrator rights) and starts the host as a service
(systemd, \`wonder.service\`). An earlier Cupola install, including the previous host, is replaced in
place: paired devices, settings and conversations are kept.

  --prefix DIR     install folder (default ~/.local/share/cupola, or CUPOLA_INSTALL_DIR)
  --bin-dir DIR    where the \`cupola\` command goes (default ~/.local/bin, or CUPOLA_BIN_DIR)
  --no-service     do not set up a service (one already installed is still moved to this release)
  --name, --tunnel, --origin
                   settings for \`cupola setup\` on a computer that was never set up`;

const setting = (env: Env, name: string): string | undefined => {
  const value = env[`CUPOLA_${name}`] ?? env[`WONDER_${name}`];
  return value === undefined || value === "" ? undefined : value;
};

export function parseInstallArgs(argv: ReadonlyArray<string>, env: Env, release: string): InstallOptions | "help" {
  const home = env["HOME"] ?? NodeOS.homedir();
  let prefix = setting(env, "INSTALL_DIR") ?? NodePath.join(home, ".local/share/cupola");
  let binDir = setting(env, "BIN_DIR") ?? NodePath.join(home, ".local/bin");
  let service = true;
  const initArgs: Array<string> = [];
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]!;
    const equals = word.indexOf("=");
    const flag = equals < 0 ? word : word.slice(0, equals);
    const inline = equals < 0 ? undefined : word.slice(equals + 1);
    const next = (): string => {
      if (inline !== undefined) return inline;
      const value = argv[index + 1];
      if (value === undefined) throw new CliError(`${flag} needs a value`, 2);
      index += 1;
      return value;
    };
    if (flag === "--help" || flag === "-h") return "help";
    else if (flag === "--prefix") prefix = next();
    else if (flag === "--bin-dir") binDir = next();
    else if (flag === "--no-service") service = false;
    else if (flag === "--name" || flag === "--tunnel" || flag === "--origin") initArgs.push(flag, next());
    else throw new CliError(`unknown option: ${word} (see ./install.sh --help)`, 2);
  }
  return { release, prefix: NodePath.resolve(prefix), binDir: NodePath.resolve(binDir), service, initArgs };
}

/** The receipt in `prefix`, undefined when there is none; refuses a folder that is not an install. */
export function readReceipt(prefix: string): Receipt | undefined {
  const path = NodePath.join(prefix, "install.json");
  if (!NodeFS.existsSync(path)) {
    if (NodeFS.existsSync(prefix) && NodeFS.readdirSync(prefix).length > 0) {
      throw new CliError(`${prefix} is not empty and has no Cupola receipt; choose another folder with --prefix. Nothing installed.`);
    }
    return undefined;
  }
  const receipt = JSON.parse(NodeFS.readFileSync(path, "utf8")) as Receipt;
  if (receipt.owner !== RECEIPT_OWNER || receipt.prefix !== prefix || receipt.targets === null || typeof receipt.targets !== "object") {
    throw new CliError(`${path} is not a Cupola installation receipt. Nothing installed.`);
  }
  return receipt;
}

/** True when `link` is a symbolic link to a path inside `root`. */
function linksInto(link: string, root: string): boolean {
  try {
    if (!NodeFS.lstatSync(link).isSymbolicLink()) return false;
    const target = NodePath.resolve(NodePath.dirname(link), NodeFS.readlinkSync(link));
    return target === root || target.startsWith(`${root}${NodePath.sep}`);
  } catch {
    return false;
  }
}

/** Points `link` at `target`, replacing the old link in one rename. */
function relink(link: string, target: string): void {
  const temporary = `${link}.cupola-new`;
  NodeFS.rmSync(temporary, { force: true });
  NodeFS.symlinkSync(target, temporary);
  NodeFS.renameSync(temporary, link);
}

function validatePrefix(prefix: string, env: Env): void {
  const home = NodePath.resolve(env["HOME"] ?? NodeOS.homedir());
  if (prefix === home || prefix.split(NodePath.sep).filter(Boolean).length < 2) throw new CliError("Choose a dedicated install folder with --prefix. Nothing installed.");
  if (NodeFS.existsSync(prefix) && NodeFS.lstatSync(prefix).isSymbolicLink()) throw new CliError(`${prefix} is a link; choose a real folder. Nothing installed.`);
}

/** Copies the release into `versions/<version>`; a folder already there for this version is replaced. */
function placeRelease(release: string, versions: string, version: string): string {
  NodeFS.mkdirSync(versions, { recursive: true });
  const destination = NodePath.join(versions, version);
  const partial = `${destination}.partial`;
  NodeFS.rmSync(partial, { recursive: true, force: true });
  NodeFS.cpSync(release, partial, { recursive: true, preserveTimestamps: true });
  if (NodeFS.existsSync(destination)) {
    const old = `${destination}.replaced`;
    NodeFS.rmSync(old, { recursive: true, force: true });
    NodeFS.renameSync(destination, old);
    NodeFS.renameSync(partial, destination);
    NodeFS.rmSync(old, { recursive: true, force: true });
  } else NodeFS.renameSync(partial, destination);
  return destination;
}

/** Runs the installed `cupola` with `args`, its output shown; fails with its exit code. */
function cupola(command: string, args: ReadonlyArray<string>, env: Env): void {
  const result = NodeChild.spawnSync(command, [...args], { stdio: "inherit", env: env as NodeJS.ProcessEnv });
  if (result.error !== undefined) throw new CliError(`${command}: ${result.error.message}`);
  if (result.status !== 0) throw new CliError(`\`cupola ${args.join(" ")}\` failed (exit ${result.status ?? result.signal}).`);
}

export async function install(options: InstallOptions, env: Env, print: (line: string) => void): Promise<void> {
  const release = JSON.parse(NodeFS.readFileSync(NodePath.join(options.release, "release.json"), "utf8")) as Release;
  if (release.name !== "cupola" || release.platform !== "linux") throw new CliError("This folder is not a Cupola release for Linux. Nothing installed.");
  if (release.arch !== process.arch) throw new CliError(`This release is for ${release.arch}; this computer is ${process.arch}. Nothing installed.`);
  validatePrefix(options.prefix, env);
  const receipt = readReceipt(options.prefix);
  const link = NodePath.join(options.binDir, "cupola");
  const legacyLink = NodePath.join(options.binDir, "wonderd");
  if ((NodeFS.existsSync(link) || isLink(link)) && !linksInto(link, options.prefix)) {
    throw new CliError(`${link} exists and is not from this install; remove it or choose --bin-dir. Nothing installed.`);
  }

  // Stop whatever host runs now (Rust or TypeScript, service or not) before its files change.
  const paths = resolvePaths(env);
  const initialized = NodeFS.existsSync(configPath(paths));
  const serviceWasInstalled = systemdInstalled(env);
  if (initialized && (serviceWasInstalled || (await runningSupervisor(paths)) !== undefined)) {
    await stop(paths, env, false, (line) => print(`  ${line}`));
  }

  const destination = placeRelease(options.release, NodePath.join(options.prefix, "versions"), release.version);
  const command = NodePath.join(destination, "bin/cupola");
  NodeFS.mkdirSync(options.binDir, { recursive: true });
  relink(link, command);
  if (linksInto(legacyLink, options.prefix)) NodeFS.rmSync(legacyLink);
  NodeFS.copyFileSync(NodePath.join(destination, "uninstall.sh"), NodePath.join(options.prefix, "uninstall.sh"));
  NodeFS.chmodSync(NodePath.join(options.prefix, "uninstall.sh"), 0o700);
  const previous = receipt?.targets["cupola"];
  const replaced = previous !== undefined && !previous.startsWith(`${destination}${NodePath.sep}`) ? previous : undefined;
  const next: Receipt = {
    ...(receipt ?? {}),
    owner: RECEIPT_OWNER,
    prefix: options.prefix,
    binDir: options.binDir,
    platform: "linux",
    channel: receipt?.["channel"] ?? "stable",
    host: release.host,
    version: release.version,
    targets: { cupola: command },
    ...(replaced === undefined ? {} : { previous: replaced }),
  };
  const receiptPath = NodePath.join(options.prefix, "install.json");
  NodeFS.writeFileSync(`${receiptPath}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(`${receiptPath}.tmp`, receiptPath);
  print(`Installed Cupola ${release.version} in ${destination}.`);

  if (options.service || serviceWasInstalled) {
    // One command sets up a computer that never was (the settings given) and installs the service, which starts the host.
    cupola(command, ["setup", ...(initialized ? [] : options.initArgs), "--autostart"], env);
  } else print("Start it with `cupola start`, or at every sign-in too with `cupola setup --autostart`.");
  if (!(env["PATH"] ?? "").split(NodePath.delimiter).includes(options.binDir)) {
    print(`${options.binDir} is not on this shell's PATH yet. Run: export PATH="${options.binDir}:$PATH"`);
  }
  if (replaced !== undefined) {
    print(`Replaced the earlier install (${replaced}); it is kept. To go back: \`${replaced} service install\`, then \`ln -sf ${replaced} ${link}\`.`);
  }
  print(`Pair a device with \`cupola pair\`. Uninstall (keeps conversations, pairing and settings): ${options.prefix}/uninstall.sh`);
}

function isLink(path: string): boolean {
  try {
    return NodeFS.lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** `node lib/install.mjs RELEASE_DIR [options]`, from install.sh. */
export async function main(argv: ReadonlyArray<string>, env: Env): Promise<number> {
  const [release, ...rest] = argv;
  if (release === undefined) throw new CliError("run ./install.sh from the unpacked release", 2);
  const options = parseInstallArgs(rest, env, NodePath.resolve(release));
  if (options === "help") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  await install(options, env, (line) => process.stdout.write(`${line}\n`));
  return 0;
}
