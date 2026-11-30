#!/usr/bin/env node
// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
/**
 * `cupola`: runs and looks after Cupola's host on this computer (crates/wonderd/src/headless/main.rs
 * `main`). Six commands, written for an agent to drive: see USAGE, HELP and RENAMED.
 */
import { allowBrowser, allowedText } from "./allow.ts";
import { CHROME_NATIVE, chromeNative } from "./chromeNative.ts";
import { hostChecks, lanStatus, lanText, logs, setup, type SetupArgs, setupText, start, startForeground, status, stop, unpublish, version, writeChecks } from "./commands.ts";
import { dropLaunchOnlyEnvironment } from "../../server/src/launch.ts";
import { hostLog, logStamp, stampedLines } from "./hostLog.ts";
import { applyHostSettings, HOST_SETTINGS, readHostSettings } from "./hostSettings.ts";
import { Local } from "./local.ts";
import { cancelOffer, decide, pairWithLocal, type PairVia, terminalAsker, waitForStartingHost } from "./pair.ts";
import { CliError, dataDirEnv, DEFAULT_LAN_PORT, errorJson, homePort, loadConfig, resolvePaths } from "./paths.ts";
import { relaySet, relayStatus, relayText } from "./relay.ts";
import { relayCloudflared, relayCloudflaredText } from "./relayCloudflared.ts";
import { macApp, OPEN, runUpgradeStep, appHostEnvironment, SERVE, supervisorIsRust } from "./macApp.ts";
import { grantPermissions, PERMISSIONS, permissionsInsideApp, permissionsText, readPermissions } from "./permissions.ts";
import { service, type ServiceCommand, serviceText } from "./service.ts";
import { runningSupervisor, Stopper, stopOnSignals } from "./supervisor.ts";
import { CLI_MAIN, RELEASE_VERSION } from "./layout.ts";
import { findInstallation, realHost, update, updateText } from "./update.ts";

export const USAGE = `usage: cupola [--json] <command> [options]

Runs Cupola's host on this computer, so your iPhone, iPad or browser can reach it.

  setup      save this computer's settings and apply them (safe to run again, also while the host runs)
  start      start the host; sets this computer up with the defaults on a first run
  stop       stop the host; --uninstall also removes the login service
  status     whether the host runs and is reachable; --check adds checks with fixes, --logs N the log
  pair       show a pairing link and code in this terminal and connect a device
  allow CODE connect the browser whose Cupola connect page shows this code
  relay      the relay for reaching this computer away from home: on, off or status
  update     install Cupola's newest release and restart the host on it
  permissions Screen Recording and Accessibility for computer sharing on a Mac; grant asks for them

  cupola <command> --help   that command's options
  cupola --version          this release

--json prints one JSON object (pair: one per line) instead of text. A failure is then
{"error":{"code","message","fix"?,"retryable"?}} with a nonzero exit; "fix" is a command to run.`;

/** `cupola <command> --help`. */
const HELP: Readonly<Record<string, string>> = {
  setup: `usage: cupola setup [--name NAME] [--tunnel tailscale|none] [--origin URL] [--https-port PORT]
                    [--listen ADDRESS] [--computer|--no-computer] [--lan on|off [--lan-port PORT]]
                    [--autostart] [--cloudflared yes|no] [--json]

Saves this computer's settings and applies them. Every setting whose flag is left out stays as it
is; a first run uses the defaults. A running host whose settings changed is restarted so it reads
them (a changed --listen moves it to the new address), and running the same command again changes nothing.

  --name NAME             the name devices show for this computer
  --tunnel tailscale|none how devices reach it away from home (none needs --origin)
  --origin URL            the https address devices use with --tunnel none
  --https-port PORT       the Tailscale HTTPS port (default 443)
  --listen ADDRESS        the loopback address and port the host serves (default 127.0.0.1:3777)
  --computer              let paired devices view this computer's screen; --no-computer turns it off
  --lan on|off            same Wi-Fi connections for iPhones and iPads (on by default); --lan-port PORT
  --autostart             install the login service (systemd, launchd or a Windows logon task): starts
                          the host now and at every sign-in. Remove it with \`cupola stop --uninstall\`
  --cloudflared yes|no    whether Cupola may download Cloudflare's cloudflared for the relay (host must run)

--json: {dataDir, hostName, tunnel, origin, listenAddr, httpsPort, computer, created, changed, running,
restarted, lan, service, serviceNote, cloudflared}.`,
  start: `usage: cupola start [--autostart] [--foreground] [--json]

Starts the host in the background, through the login service when one is installed. A computer that
was never set up is set up with the defaults first. While a host already runs for this data folder,
start refuses (error code already_running, fix: cupola stop); \`cupola setup\` changes a running host.

  --autostart    also install the login service, so the host starts at every sign-in
  --foreground   stay in this terminal and print the host log; this is what a service manager runs

--json: {state: "starting"|"running", supervisorPid, logPath}; "running" only with --autostart, when the
login service runs it. \`cupola status\` says when it answers.`,
  stop: `usage: cupola stop [--uninstall] [--json]

Stops the host. Your chats, settings and paired devices stay.

  --uninstall   also remove the login service, so nothing starts the host again, and take down
                Cupola's Tailscale route

--json: {state: "stopped"|"notRunning"}; with --uninstall also {service, routeRemoved, note}.`,
  status: `usage: cupola status [--check] [--logs N] [--json]

One probe of the host: whether it runs, its version, login service, routes, agents and paired
devices. A host that is stopped or not set up is an answer, not a failure (exit 0).

  --check    also check this computer's setup; exit 1 when a check failed
  --logs N   also print the host log's last N lines

--json: {initialized, state, running, supervisorPid, version, cliVersion, dataDir, logPath,
daemonLogPath, service, host, routes, providers, devices, deviceCount, homeNetwork, lan, relay}; --check adds
{ok, checks: [{id, status, summary, fix, fixCommand}]} and --logs adds {logs: [line]}.`,
  pair: `usage: cupola pair [--route tailscale|home] [--timeout SECONDS] [--json]
       cupola pair --approve DEVICE_ID --code CODE | --deny DEVICE_ID | --cancel OFFER_ID

Shows a pairing link and code in this terminal and connects the device that opens it. In a
terminal it asks for the six-digit verification code the device shows (123 456; the space is
optional). Three wrong codes withdraw the request; run cupola pair again.

  --route tailscale|home   offer the Tailscale address or a same Wi-Fi address (default: whichever works)
  --timeout SECONDS        give up after this long
  --approve DEVICE_ID --code CODE   connect the waiting device, without a terminal (for agents)
  --deny DEVICE_ID                  refuse it
  --cancel OFFER_ID                 withdraw an offer

--json prints one event per line: offer, verification, connected or rejected.`,
  allow: `usage: cupola allow CODE [--json]

Connects the browser whose Cupola connect page shows CODE, six digits (123 456; the space is
optional). Three wrong codes close the browser's request. Running it is your approval; the page
turns to Connected by itself.

--json: {event: "allowed", deviceId, label, model, fingerprint}.`,
  permissions: `usage: cupola permissions [status|grant] [--json]

Computer sharing on a Mac needs two permissions in System Settings → Privacy & Security: Screen
Recording to view this computer and Accessibility to control it. macOS keeps them per app; the answer
names the app it is for.

  status   whether macOS allows each one (the default; exit 0 either way)
  grant    show macOS's prompts for Cupola and open the settings of each one still missing

--json: {screenRecording, accessibility, checkedFor}; grant adds {opened: [url]}.`,
  relay: `usage: cupola relay [on|off|status] [--json]

The relay carries your iPhone's sealed connection to this computer when it is away from home and
Tailscale is not set up. It needs your consent here and Reach from anywhere on your iPhone.

  on       allow it; a relay that already has an address starts now, without restarting Cupola
  off      stop it; it keeps its address, so \`on\` brings it back without your iPhone
  status   what it is doing and why (the default)

--json: {allowed, enabled, state: "off"|"starting"|"ready"|"unavailable"|"stopped", origin, detail}.`,
  update: `usage: cupola update [--check] [--channel stable|nightly] [--version V] [--yes] [--json]
       cupola update --rollback [--yes]

Installs Cupola's newest release and restarts the host on it; the previous release is kept.

  --check      only say whether there is a newer release
  --channel    follow stable or nightly releases (remembered)
  --version V  install exactly this release
  --yes        pause working agents without asking
  --rollback   go back to the release that ran before the last update`,
};

/**
 * The Rust host's command names, which still run for one release: each prints the command to use
 * instead on stderr (stdout stays what scripts parse) and then does what it always did. Two outlive
 * that release: `cupola update` of every release before this one starts the release it installed
 * with `service install` and reads `version --json` from it (update.ts tries the new names first
 * from this release on), so those stay until no such release is updated from.
 */
const RENAMED: Readonly<Record<string, string>> = {
  init: "`cupola setup`",
  lan: "`cupola setup --lan on|off` (`cupola status` shows it)",
  doctor: "`cupola status --check`",
  logs: "`cupola status --logs N`",
  service: "`cupola setup --autostart`, `cupola stop --uninstall` and `cupola status`",
  unpublish: "`cupola stop --uninstall`",
  version: "`cupola --version`",
};

type Flags = Map<string, string | true>;

/** Splits `argv` into words and `--flag[=value]`s; `valued` flags take the next word. */
function parse(argv: ReadonlyArray<string>, valued: ReadonlySet<string>): { words: Array<string>; flags: Flags } {
  const words: Array<string> = [];
  const flags: Flags = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]!;
    if (word === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!word.startsWith("--")) {
      words.push(word);
      continue;
    }
    const equals = word.indexOf("=");
    const name = equals < 0 ? word.slice(2) : word.slice(2, equals);
    if (equals >= 0) flags.set(name, word.slice(equals + 1));
    else if (valued.has(name)) {
      const value = argv[index + 1];
      if (value === undefined) throw new CliError(`--${name} needs a value`, 2);
      flags.set(name, value);
      index += 1;
    } else flags.set(name, true);
  }
  return { words, flags };
}

const VALUED = new Set([
  "name", "tunnel", "origin", "https-port", "listen", "lan", "lan-port", "cloudflared", "logs", "lines", "route", "timeout",
  "approve", "code", "deny", "cancel", "data-dir", "channel", "version", "port",
]);

const usage = (message: string, command?: string): CliError =>
  new CliError(message, 2, { code: "usage", fix: command === undefined ? "cupola --help" : `cupola ${command} --help` });

function only(flags: Flags, allowed: ReadonlyArray<string>, command: string): void {
  for (const name of flags.keys()) {
    if (name !== "json" && !allowed.includes(name)) throw usage(`unknown option for \`cupola ${command}\`: --${name}`, HELP[command] === undefined ? undefined : command);
  }
}

function value(flags: Flags, name: string): string | undefined {
  const found = flags.get(name);
  return typeof found === "string" ? found : undefined;
}

function integer(flags: Flags, name: string, min: number, max: number): number | undefined {
  const text = value(flags, name);
  if (text === undefined) return undefined;
  const parsed = Number(text);
  if (!/^\d+$/.test(text) || parsed < min || parsed > max) throw usage(`--${name} must be a whole number from ${min} to ${max}`);
  return parsed;
}

/** One of `choices`, or a usage refusal naming them. */
function choice<const T extends string>(flags: Flags, name: string, choices: ReadonlyArray<T>): T | undefined {
  const text = value(flags, name);
  if (text === undefined) {
    if (flags.has(name)) throw usage(`--${name} needs one of: ${choices.join(", ")}`);
    return undefined;
  }
  if (!choices.includes(text as T)) throw usage(`--${name} must be ${choices.join(" or ")}`);
  return text as T;
}

const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const SETUP_FLAGS = ["name", "tunnel", "origin", "https-port", "listen", "computer", "no-computer"];

/** The settings flags `setup` shares with the old `init`. */
function settingsArgs(flags: Flags): SetupArgs {
  const tunnel = choice(flags, "tunnel", ["tailscale", "none"]);
  const httpsPort = integer(flags, "https-port", 1, 65535);
  const computer = flags.has("computer") ? true : flags.has("no-computer") ? false : undefined;
  return {
    ...(value(flags, "name") === undefined ? {} : { name: value(flags, "name")! }),
    ...(tunnel === undefined ? {} : { tunnel }),
    ...(value(flags, "origin") === undefined ? {} : { origin: value(flags, "origin")! }),
    ...(httpsPort === undefined ? {} : { httpsPort }),
    ...(value(flags, "listen") === undefined ? {} : { listen: value(flags, "listen")! }),
    ...(computer === undefined ? {} : { computer }),
  };
}

/** Every flag of `cupola setup`; `--no-autostart` only from Settings (`__host-settings apply`). */
function setupArgs(flags: Flags): SetupArgs {
  const lan = choice(flags, "lan", ["on", "off"]);
  const lanPort = integer(flags, "lan-port", 1, 65535);
  if (lanPort !== undefined && lan !== "on") throw usage("--lan-port goes with --lan on", "setup");
  const cloudflared = choice(flags, "cloudflared", ["yes", "no"]);
  return {
    ...settingsArgs(flags),
    ...(lan === undefined ? {} : { lan }),
    ...(lanPort === undefined ? {} : { lanPort }),
    ...(flags.has("autostart") ? { autostart: true } : flags.has("no-autostart") ? { autostart: false } : {}),
    ...(cloudflared === undefined ? {} : { cloudflared: cloudflared === "yes" }),
  };
}

/**
 * `__host-settings [apply ID FLAGS]` (hostSettings.ts): the host's Settings routes run it. Read, it
 * prints the settings; `apply` runs `setup` with `cupola setup`'s own flags and prints the record.
 */
async function hostSettingsCommand(argv: ReadonlyArray<string>): Promise<number> {
  const env = process.env;
  const paths = resolvePaths(env);
  if (argv.length === 0) {
    print(JSON.stringify(await readHostSettings(paths, env)));
    return 0;
  }
  const [word, id, ...rest] = argv;
  if (word !== "apply" || id === undefined) throw usage(`usage: cupola ${HOST_SETTINGS} [apply ID FLAGS]`);
  const { words, flags } = parse(rest, VALUED);
  if (words.length > 0) throw usage(`unexpected argument: ${words[0]}`, "setup");
  only(flags, [...SETUP_FLAGS, "lan", "lan-port", "autostart", "no-autostart"], "setup");
  const change = await applyHostSettings(paths, env, id, setupArgs(flags));
  print(JSON.stringify(change));
  return change.state === "done" ? 0 : 1;
}

/**
 * `__macos-serve` (macApp.ts): the app's LaunchAgent or `cupola start` opened Cupola.app, whose
 * launcher applied the launch environment and pointed output at the host log. A host already
 * running makes this launch a no-op (macos.rs `serve_host`).
 */
async function macosServe(): Promise<number> {
  const app = macApp();
  if (app === undefined) throw new CliError("This command runs only inside Cupola.app.", 2);
  const env = process.env;
  const paths = resolvePaths(env);
  // `self`: this launch's own launcher holds the launcher's lock (running.ts).
  const running = await runningSupervisor(paths, { self: true });
  if (running !== undefined) {
    hostLog(`Cupola host already running (pid ${running}); this launch exits`);
    return 0;
  }
  runUpgradeStep(paths, env);
  const hostEnv = appHostEnvironment(app, env);
  for (const [key, value] of Object.entries(hostEnv)) if (value !== undefined) env[key] = value;
  await startForeground(paths, env, hostLog);
  return 0;
}

/**
 * `__macos-open`: Cupola.app opened from Finder (the launcher's first run). Stops a previous Rust
 * host still running from before the update, then `cupola setup --autostart`: the defaults when this
 * Mac never was set up, and the login service, which starts the host (and the upgrade step with it).
 */
async function macosOpen(): Promise<number> {
  const app = macApp();
  if (app === undefined) throw new CliError("This command runs only inside Cupola.app.", 2);
  const env = process.env;
  const paths = resolvePaths(env);
  const running = await runningSupervisor(paths);
  if (running !== undefined && supervisorIsRust(running)) {
    print("Stopping the previous version of Cupola.");
    await stop(paths, env, false, print);
  }
  // The defaults on a first run (Tailscale is the main route; this computer's browser needs none),
  // every saved setting otherwise; the login service starts the host.
  const done = await setup(paths, env, { autostart: true });
  for (const line of setupText(done, { autostart: true })) print(line);
  if (!done.running) throw new CliError("Cupola did not start. Run `cupola status --logs 50` in Terminal to see why.", 1, { code: "start_failed", fix: "cupola status --check --logs 50" });
  return 0;
}

async function run(argv: ReadonlyArray<string>, json: boolean): Promise<number> {
  // Chrome's native messaging host (chromeNative.ts): one framed request on stdin, one answer on stdout.
  if (argv[0] === CHROME_NATIVE) return chromeNative(argv.slice(1));
  if (argv[0] === SERVE && argv.length === 1) return macosServe();
  if (argv[0] === OPEN && argv.length === 1) return macosOpen();
  // `open -n -a Cupola.app --args __computer-permissions` (permissions.ts): macOS answers for Cupola.app.
  if (argv[0] === PERMISSIONS) {
    print(permissionsInsideApp(process.env, macApp(), argv.includes("--request")));
    return 0;
  }
  if (argv[0] === HOST_SETTINGS) return hostSettingsCommand(argv.slice(1));
  if (argv.length === 1 && argv[0] === "--version") {
    version(json, print);
    return 0;
  }
  const { words, flags } = parse(argv, VALUED);
  const helped = words[0] === "help" ? words[1] : flags.get("help") === true ? words[0] : undefined;
  if (words.length === 0 || words[0] === "help" || flags.get("help") === true) {
    const text = (helped === undefined ? undefined : HELP[helped]) ?? USAGE;
    print(json ? JSON.stringify({ usage: text }) : text);
    return 0;
  }
  const [command, ...positional] = words;
  // `cupola allow 123 456`: the code as the connect page shows it, two groups, is one argument.
  const [sub, ...rest] = command === "allow" && positional.length > 1 ? [positional.join(" ")] : positional;
  const env = process.env;
  if (rest.length > 0) throw usage(`unexpected argument: ${rest[0]}`);
  const renamed = RENAMED[command!];
  if (renamed !== undefined) {
    process.stderr.write(`cupola: \`cupola ${command}\` is now ${renamed}; the old name stops working in the next release.\n`);
    return renamedCommand(command!, sub, flags, json);
  }
  switch (command) {
    case "relay": {
      if (sub === "cloudflared") {
        process.stderr.write("cupola: `cupola relay cloudflared` is now `cupola setup --cloudflared yes|no`; the old name stops working in the next release.\n");
        return relayCloudflaredCommand(flags, json);
      }
      only(flags, [], command);
      if (sub !== undefined && sub !== "on" && sub !== "off" && sub !== "status") throw usage("usage: cupola relay [on|off|status]", command);
      const paths = resolvePaths(env);
      const local = Local.connect(paths, loadConfig(paths));
      try {
        const request = (method: "GET" | "PUT", path: string, body?: unknown) => local.request(method, path, body);
        const shown = sub === "on" || sub === "off" ? await relaySet(request, sub === "on") : await relayStatus(request);
        print(json ? JSON.stringify(shown) : relayText(shown));
        return 0;
      } finally {
        local.close();
      }
    }
    case "setup": {
      only(flags, [...SETUP_FLAGS, "lan", "lan-port", "autostart", "cloudflared"], command);
      if (sub !== undefined) throw usage(`unexpected argument: ${sub}`, command);
      const args = setupArgs(flags);
      const done = await setup(resolvePaths(env), env, args);
      if (json) print(JSON.stringify(done));
      else for (const line of setupText(done, args)) print(line);
      return done.cloudflared?.state === "failed" ? 1 : 0;
    }
    case "start": {
      only(flags, ["foreground", "autostart", "data-dir"], command);
      if (sub !== undefined) throw usage(`unexpected argument: ${sub}`, command);
      // Set before anything resolves paths or spawns, so the supervisor and its children inherit it.
      const dataDir = value(flags, "data-dir");
      if (dataDir !== undefined) Object.assign(env, dataDirEnv(dataDir));
      if (flags.has("foreground")) {
        if (json) throw usage("--json is not available with --foreground; use `cupola status --json`", command);
        if (flags.has("autostart")) throw usage("--autostart starts the host through its service; drop --foreground", command);
        const app = macApp();
        if (app !== undefined) {
          // Inside Cupola.app, as from its login service: the upgrade step, then the app's host settings.
          runUpgradeStep(resolvePaths(env), env);
          for (const [key, setting] of Object.entries(appHostEnvironment(app, env))) if (setting !== undefined) env[key] = setting;
        }
        await startForeground(resolvePaths(env), env, hostLog);
      } else await start(resolvePaths(env), env, json, print, { autostart: flags.has("autostart") });
      return 0;
    }
    case "stop":
      only(flags, ["uninstall"], command);
      if (sub !== undefined) throw usage(`unexpected argument: ${sub}`, command);
      await stop(resolvePaths(env), env, json, print, { uninstall: flags.has("uninstall") });
      return 0;
    case "status": {
      only(flags, ["check", "logs"], command);
      if (sub !== undefined) throw usage(`unexpected argument: ${sub}`, command);
      const lines = integer(flags, "logs", 0, 100_000);
      if (flags.has("logs") && lines === undefined) throw usage("--logs needs a number of lines", command);
      const ok = await status(resolvePaths(env), env, json, print, { check: flags.has("check"), ...(lines === undefined ? {} : { logs: lines }) });
      return ok ? 0 : 1;
    }
    case "pair":
      if (sub !== undefined) throw usage(`unexpected argument: ${sub}`, command);
      return pair(flags, json);
    case "allow": {
      only(flags, [], command);
      const paths = resolvePaths(env);
      const local = Local.connect(paths, loadConfig(paths));
      const allowed = await allowBrowser((path, body) => local.post(path, body), sub);
      print(json ? JSON.stringify(allowed) : allowedText(allowed));
      return 0;
    }
    case "update": {
      only(flags, ["check", "channel", "version", "yes", "rollback"], command);
      if (sub !== undefined) throw usage(`unexpected argument: ${sub}`, command);
      const channel = choice(flags, "channel", ["stable", "nightly"]);
      const wanted = value(flags, "version");
      const rollback = flags.has("rollback");
      if (rollback && (flags.has("check") || channel !== undefined || wanted !== undefined)) {
        throw usage("--rollback takes no other option but --yes", command);
      }
      const args = {
        check: flags.has("check"),
        yes: flags.has("yes"),
        rollback,
        ...(channel === undefined ? {} : { channel }),
        ...(wanted === undefined ? {} : { version: wanted }),
      };
      const paths = resolvePaths(env);
      const app = macApp();
      const output = await update(args, {
        installation: findInstallation(CLI_MAIN, env, paths, app === undefined ? undefined : { path: app.path, bundleId: app.bundleId }),
        current: RELEASE_VERSION,
        env,
        host: realHost(paths, env),
        print,
        json,
      });
      if (json) print(JSON.stringify(output));
      else for (const line of updateText(args, output)) print(line);
      return 0;
    }
    case "permissions": {
      only(flags, [], command);
      // Bare `cupola permissions` is the status a newcomer expects (plans/acceptance-2026-10-20/UX-NOTES.md).
      if (sub !== undefined && sub !== "status" && sub !== "grant") throw usage("usage: cupola permissions [status|grant]", command);
      if (process.platform !== "darwin") {
        throw new CliError("Screen Recording and Accessibility are Mac permissions; this computer needs neither.", 1, { code: "not_macos" });
      }
      const report = sub === "grant" ? grantPermissions(env, macApp()) : readPermissions(env, macApp());
      if (json) print(JSON.stringify(report));
      else for (const line of permissionsText(report)) print(line);
      return 0;
    }
    default:
      throw new CliError(`unknown command: ${command} (see \`cupola --help\`)`, 2, { code: "unknown_command", fix: "cupola --help" });
  }
}

/** The Rust host's `cupola relay cloudflared [--yes|--no]`, still run for one release. */
async function relayCloudflaredCommand(flags: Flags, json: boolean): Promise<number> {
  only(flags, ["yes", "no"], "relay");
  if (flags.has("yes") && flags.has("no")) throw usage("--yes and --no cannot be used together", "setup");
  const paths = resolvePaths(process.env);
  const local = Local.connect(paths, loadConfig(paths));
  const interactive = !json && process.stdin.isTTY === true && process.stdout.isTTY === true;
  const asker = interactive ? terminalAsker() : undefined;
  try {
    const shown = await relayCloudflared((method, path, body) => local.request(method, path, body), {
      choice: flags.has("yes") ? true : flags.has("no") ? false : undefined,
      ask: asker?.ask,
    });
    print(json ? JSON.stringify(shown) : relayCloudflaredText(shown));
    return shown.state === "failed" ? 1 : 0;
  } finally {
    asker?.close();
  }
}

/**
 * The commands of `RENAMED`, doing what they did under the old name and printing what they printed
 * (their `--json` shapes are what installers and older releases' \`cupola update\` read).
 */
async function renamedCommand(command: string, sub: string | undefined, flags: Flags, json: boolean): Promise<number> {
  const env = process.env;
  const paths = resolvePaths(env);
  switch (command) {
    case "init": {
      only(flags, SETUP_FLAGS, command);
      const args = settingsArgs(flags);
      const done = await setup(paths, env, args);
      if (json) print(JSON.stringify(done));
      else for (const line of setupText(done, args)) print(line);
      return 0;
    }
    case "lan": {
      only(flags, sub === "on" ? ["port"] : [], command);
      if (sub !== undefined && sub !== "on" && sub !== "off" && sub !== "status") throw usage("usage: cupola lan [on [--port PORT]|off|status]", "setup");
      const output =
        sub === "on"
          ? (await setup(paths, env, { lan: "on", lanPort: integer(flags, "port", 1, 65535) ?? DEFAULT_LAN_PORT })).lan
          : sub === "off"
            ? (await setup(paths, env, { lan: "off" })).lan
            : await lanStatus(paths);
      if (json) print(JSON.stringify(output));
      else for (const line of lanText(output)) print(line);
      return 0;
    }
    case "doctor": {
      only(flags, [], command);
      // The old answer, `{ok, checks}`, is part of the new one; its text was the checks alone.
      if (json) return (await status(paths, env, true, print, { check: true })) ? 0 : 1;
      const checks = await hostChecks(paths, env);
      writeChecks(checks, print);
      return checks.every((entry) => entry.status !== "failed") ? 0 : 1;
    }
    case "logs":
      only(flags, ["lines", "follow"], command);
      await logs(paths, integer(flags, "lines", 0, Number.MAX_SAFE_INTEGER) ?? 50, flags.has("follow"), json, print, new Stopper());
      return 0;
    case "service": {
      only(flags, [], command);
      if (sub !== "install" && sub !== "uninstall" && sub !== "status" && sub !== "restart") {
        throw usage("usage: cupola service install|uninstall|status|restart", "setup");
      }
      const result = await service(sub as ServiceCommand, paths, env);
      if (json) print(JSON.stringify(result.state));
      else for (const line of serviceText(sub as ServiceCommand, result)) print(line);
      return 0;
    }
    case "unpublish":
      only(flags, [], command);
      await unpublish(paths, env, json, print);
      return 0;
    default:
      only(flags, [], command);
      version(json, print);
      return 0;
  }
}

/** crates/wonderd/src/headless/main.rs `HostCommand::Pair` and check_pair_route / pair_via. */
async function pair(flags: Flags, json: boolean): Promise<number> {
  only(flags, ["route", "timeout", "approve", "code", "deny", "cancel"], "pair");
  const paths = resolvePaths(process.env);
  const config = loadConfig(paths);
  const local = Local.connect(paths, config);
  try {
    const cancel = value(flags, "cancel");
    const approve = value(flags, "approve");
    const deny = value(flags, "deny");
    if (cancel !== undefined) {
      await cancelOffer(local, cancel);
      print(json ? JSON.stringify({ event: "cancelled", offerId: cancel }) : "Pairing offer cancelled.");
      return 0;
    }
    if (approve !== undefined || deny !== undefined) {
      const event = await decide(local, (approve ?? deny)!, approve !== undefined, value(flags, "code"));
      const label = event.event === "connected" || event.event === "rejected" ? event.label : "";
      print(json ? JSON.stringify(event) : `${event.event === "connected" ? "Connected" : "Rejected"} “${label}”.`);
      return 0;
    }
    const route = value(flags, "route");
    let via: PairVia;
    if (route === undefined) via = { kind: "any", home: homePort(config) !== undefined };
    else if (route === "tailscale") via = { kind: "main" };
    else if (route === "home") {
      if (homePort(config) === undefined) {
        throw new CliError("Same Wi-Fi connections are off. Turn them on with `cupola setup --lan on`.", 1, { code: "lan_off", fix: "cupola setup --lan on" });
      }
      via = { kind: "home" };
    }
    // Not in the help: a browser on this computer pairs with `cupola allow CODE` now; tests and older tools still offer this way.
    else if (route === "loopback") via = { kind: "loopback" };
    else throw usage("--route must be tailscale or home", "pair");
    const timeout = integer(flags, "timeout", 1, 86_400);
    const stopper = new Stopper();
    const release = stopOnSignals(stopper, process.platform === "win32" ? ["SIGINT"] : ["SIGTERM", "SIGINT", "SIGHUP"]);
    const interactive = !json && process.stdin.isTTY === true && process.stdout.isTTY === true;
    const asker = interactive ? terminalAsker() : undefined;
    try {
      await waitForStartingHost(local, async () => (await runningSupervisor(paths)) !== undefined);
      await pairWithLocal(local, via, {
        json,
        deadline: timeout === undefined ? undefined : Date.now() + timeout * 1000,
        stopper,
        output: { write: (text) => process.stdout.write(text), ask: asker?.ask },
      });
    } finally {
      asker?.close();
      release();
    }
    return 0;
  } finally {
    local.close();
  }
}

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const supervising = (argv.includes("start") && argv.includes("--foreground")) || argv[0] === SERVE;
// The host starts `__host-settings` with its own environment; a host it restarts starts clean.
if (argv[0] === HOST_SETTINGS) dropLaunchOnlyEnvironment(process.env);
// A service starts the supervisor with the server's allocator settings (service.ts `serviceEnvironment`);
// they are this process's alone, so they leave its environment before anything is started from it.
if (supervising) dropLaunchOnlyEnvironment(process.env);
try {
  process.exitCode = await run(
    argv.filter((word) => word !== "--json"),
    json,
  );
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const exit = error instanceof CliError ? error.exitCode : 1;
  if (json) process.stdout.write(`${JSON.stringify(errorJson(error))}\n`);
  // The supervisor's stderr is the host log under a service: stamped like every other line.
  else if (supervising) process.stderr.write(stampedLines(logStamp(), `cupola: ${message}`));
  else process.stderr.write(`cupola: ${message}\n`);
  process.exitCode = exit;
}
