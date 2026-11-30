// @effect-diagnostics nodeBuiltinImport:off -- real stub daemons, a stand-in tailscale command and their pids.
// @effect-diagnostics globalTimers:off -- the fixtures wait on real processes.
// @effect-diagnostics globalDate:off -- elapsed wall-clock time is what a stop budget is about.
/**
 * crates/wonderd/src/headless/main.rs `mod tests`: the supervisor's tests, under their Rust names.
 *
 * `ServeFixture` is Rust's: a data folder whose settings publish the Tailscale route, a stand-in
 * `tailscale` (a shell script answering from files) and a stand-in daemon that leaves a descendant
 * (and, asked to, a provider bridge in a process group of its own). Rust ran the supervisor as a
 * separate test process with test-only timings; here `supervise` runs in the test with the Rust
 * test timings (`SERVE_POLL` 200 ms and so on), and the end-to-end tests at the bottom run the real
 * `cupola start --foreground` process.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { Supervisor as RescueSupervisor } from "@cupola/module-rescue";

import { LAUNCH_ONLY, SERVER_NODE_ARGS } from "../../server/src/launch.ts";
import { logStamp, stampedLines } from "../src/hostLog.ts";
import { type Paths } from "../src/paths.ts";
import { crashed, type ExitStatus } from "../src/process.ts";
import {
  CrashHistory,
  type CrashRestarts,
  daemonCommand,
  DAEMON_STOP_GRACE_MS,
  originLine,
  RESTARTS_MAC,
  RESTARTS_NEVER,
  restartsForHost,
  runningSupervisor,
  sendStop,
  SERVER_MAIN,
  Stopper,
  supervise,
} from "../src/supervisor.ts";
import { ServeMonitor, tailscaleRunner } from "../src/tailscale.ts";
import { alive, sleep, waitFor } from "./fixture.ts";

const CLI = NodePath.resolve(import.meta.dirname, "../src/main.ts");

/** rescue.rs's stand-in `tailscale`, answering from files in its folder. */
const TAILSCALE = `#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\\n' "$*" >> calls
case "$*" in
  'status --json')
    if [ -e unavailable ]; then exit 1; fi
    # The Mac app's command prints nothing while Tailscale is stopped.
    if [ -e stopped ]; then exit 0; fi
    cat identity.json ;;
  'serve status --json')
    if [ -e verify-gate ] && [ -e mutations ]; then
      touch verifying
      while [ -e verify-gate ]; do sleep 0.02; done
    fi
    cat serve.json ;;
  'serve --bg --https=8444 http://127.0.0.1:3777')
    printf '%s\\n' "$*" >> mutations
    if [ ! -e no-apply ]; then cp owned.json serve.json; fi ;;
  'serve --https=8444 --set-path=/ off')
    printf '%s\\n' "$*" >> mutations
    echo '{}' > serve.json ;;
  *) exit 99 ;;
esac
`;

/** main.rs ServeFixture's daemon: output on both pipes, a descendant, and on request a drain and a bridge. */
const DAEMON = (ignoreTerm: boolean): string => `#!/bin/sh
${ignoreTerm ? "trap '' TERM" : ""}
cd "$WONDER_DATA_DIR" || exit 1
echo "\${WONDER_LAN_PORT:-}" > lan-port
echo daemon fixture output
echo daemon fixture warning >&2
echo $$ > daemon.pid
if [ -e drain ]; then trap 'sleep 1; echo drained > drained; exit 0' TERM; sh -c 'trap "echo term > helper-term; exit 0" TERM; while :; do sleep 0.05; done' & echo $! > helper.pid; fi
if [ -e bridge ]; then python3 -c 'import os; os.setpgid(0, 0); open("bridge.pid", "w").write(str(os.getpid())); os.execvp("sleep", ["sleep", "60"])' & fi
sleep 60 &
echo $! > descendant.pid
wait
`;

/** main.rs's test timings for the route monitor (`cfg(test)` SERVE_POLL, SERVE_RETRY, SERVE_RETRY_MAX). */
const TEST_SERVE = { pollMs: 200, retryMs: 100, retryMaxMs: 400 };

const OWNED = {
  TCP: { "8444": { HTTPS: true } },
  Web: { "owned.example.ts.net:8444": { Handlers: { "/": { Proxy: "http://127.0.0.1:3777" } } } },
};

class ServeFixture {
  readonly root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-serve-"));
  readonly paths: Paths = { data: this.root, state: NodePath.join(this.root, "headless") };
  readonly lines: Array<string> = [];
  readonly stopper = new Stopper();
  run: Promise<void> | undefined;
  outcome: unknown = "running";

  constructor(options: { ignoreTerm?: boolean; homeNetwork?: unknown; files?: Record<string, string> } = {}) {
    NodeFS.mkdirSync(this.paths.state, { recursive: true });
    this.write(
      "headless/config.json",
      JSON.stringify({ tunnel: "tailscale", httpsPort: 8444, listenAddr: "127.0.0.1:3777", homeNetwork: options.homeNetwork ?? null }),
    );
    this.write("headless/loopback-capability", "fixture-only");
    this.write("identity.json", JSON.stringify({ BackendState: "Running", Self: { ID: "owned-node", DNSName: "owned.example.ts.net." } }));
    this.write("serve.json", JSON.stringify(OWNED));
    this.write("owned.json", JSON.stringify(OWNED));
    this.write("tailscale", TAILSCALE, 0o700);
    this.write("daemon", DAEMON(options.ignoreTerm === true), 0o700);
    for (const [name, contents] of Object.entries(options.files ?? {})) this.write(name, contents);
  }

  write(file: string, contents: string, mode = 0o600): void {
    NodeFS.writeFileSync(NodePath.join(this.root, file), contents, { mode });
  }

  read(file: string): string {
    try {
      return NodeFS.readFileSync(NodePath.join(this.root, file), "utf8");
    } catch {
      return "";
    }
  }

  remove(file: string): void {
    NodeFS.rmSync(NodePath.join(this.root, file), { force: true });
  }

  /** The environment of main.rs's fixture: an exported WONDER_LAN_PORT the host must not pass on. */
  env(): Record<string, string> {
    return {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: this.root,
      WONDER_LAN_PORT: "9",
      WONDER_DATA_DIR: this.root,
      TAILSCALE_BIN: NodePath.join(this.root, "tailscale"),
      WONDER_DAEMON_BIN: NodePath.join(this.root, "daemon"),
    };
  }

  /** `supervise` in this test, with `restarts` and the Rust test timings. */
  start(restarts: CrashRestarts = RESTARTS_NEVER, stopGraceMs = DAEMON_STOP_GRACE_MS): this {
    const config = JSON.parse(this.read("headless/config.json")) as Record<string, unknown>;
    const env = this.env();
    this.run = supervise({
      paths: this.paths,
      config,
      env,
      restarts,
      stopGraceMs,
      rescue: { bind: undefined, watchdog: RescueSupervisor.WATCHDOG_OFF },
      stopper: this.stopper,
      log: (message) => this.lines.push(message),
      daemonLog: undefined,
      serve: new ServeMonitor(config, tailscaleRunner(env), TEST_SERVE),
    }).then(
      () => {
        this.outcome = undefined;
      },
      (error: unknown) => {
        this.outcome = error;
      },
    );
    return this;
  }

  log(): string {
    return this.lines.join("\n");
  }

  state(): Record<string, unknown> {
    const last = this.read("headless/origin-status.jsonl").trim().split("\n").at(-1) ?? "";
    try {
      return JSON.parse(last) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  wait(label: string, predicate: () => boolean | Promise<boolean>): Promise<void> {
    return waitFor(label, predicate, () => `origin=${this.read("headless/origin-status.jsonl")} calls=${this.read("calls")} log=${this.log()}`, 10);
  }

  calls(line: string): number {
    return this.read("calls").split("\n").filter((entry) => entry === line).length;
  }

  daemonStarted(): boolean {
    return this.read("descendant.pid") !== "" && (!NodeFS.existsSync(NodePath.join(this.root, "bridge")) || this.read("bridge.pid") !== "");
  }

  /** Kills the running daemon, as a crash would; its pid, its descendant's and its bridge's. */
  crashDaemon(): [string, string, string] {
    const pids: [string, string, string] = [this.read("daemon.pid"), this.read("descendant.pid"), this.read("bridge.pid")];
    this.remove("descendant.pid");
    this.remove("bridge.pid");
    process.kill(Number(pids[0].trim()), "SIGKILL");
    return pids;
  }

  gone(file: string): boolean {
    const pid = Number(this.read(file).trim());
    return pid > 0 && !alive(pid);
  }

  async stop(): Promise<void> {
    this.stopper.stop();
    await this.run;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
    for (const file of ["daemon.pid", "descendant.pid", "bridge.pid", "helper.pid"]) {
      const pid = Number(this.read(file).trim());
      if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
    }
    NodeFS.rmSync(this.root, { recursive: true, force: true });
  }
}

async function started(fixture: ServeFixture): Promise<ServeFixture> {
  await fixture.wait("initial ready", () => fixture.state()["state"] === "ready");
  await fixture.wait("daemon fixture started", () => fixture.daemonStarted());
  return fixture;
}

/** How `sh -c script` ended. */
function exitOf(script: string): Promise<ExitStatus> {
  return new Promise((resolve) => {
    NodeChild.spawn("sh", ["-c", script], { stdio: "ignore" }).once("exit", (code, signal) => resolve({ code, signal }));
  });
}

describe("crates/wonderd/src/headless/main.rs", () => {
  it("crash_restarts_back_off_and_give_up_only_within_the_window", () => {
    assert.strictEqual(restartsForHost() === RESTARTS_MAC, process.platform === "darwin");
    const history = new CrashHistory(RESTARTS_MAC);
    const start = 1_000_000;
    const delays = [0, 1, 2, 3, 4, 5].map((crash) => history.restartAfter(start + crash * 30_000));
    assert.deepStrictEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, undefined]);
    // Crashes older than ten minutes no longer count.
    assert.strictEqual(history.restartAfter(start + 601_000), 16_000);
    assert.isUndefined(new CrashHistory(RESTARTS_NEVER).restartAfter(start));
  });

  it("only_a_failure_exit_counts_as_a_crash", { timeout: 30_000 }, async () => {
    assert.isFalse(crashed(await exitOf("exit 0")));
    assert.isFalse(crashed(await exitOf("kill -TERM $$")));
    assert.isFalse(crashed(await exitOf("kill -INT $$")));
    assert.isTrue(crashed(await exitOf("exit 1")));
    assert.isTrue(crashed(await exitOf("kill -KILL $$")));
    assert.isTrue(crashed(await exitOf("kill -SEGV $$")));
  });

  it("every_line_of_a_multi_line_host_message_is_stamped", () => {
    assert.strictEqual(
      stampedLines("T", "Tailscale route unavailable: tailscale failed:\nline two\r\n\n"),
      "T Tailscale route unavailable: tailscale failed:\nT line two\n",
    );
    assert.strictEqual(stampedLines("T", "one"), "T one\n");
    assert.match(logStamp(new Date(2026, 10, 17, 9, 5, 7, 42)), /^2026-11-17 09:05:07\.042 [+-]\d{4}$/);
  });

  it("origin_status_line_matches_the_daemon_contract", () => {
    const value = JSON.parse(originLine("ready", "https://host.example", 3778, "tailscale").trim()) as Record<string, unknown>;
    assert.strictEqual(value["state"], "ready");
    assert.strictEqual(value["origin"], "https://host.example");
    assert.strictEqual(value["homePort"], 3778);
    assert.strictEqual(value["tunnel"], "tailscale");
  });

  it("a Mac host set up with --computer turns computer viewing on with the app's helper (FIX-HOST-LIVE)", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-env-"));
    try {
      const paths: Paths = { data: root, state: NodePath.join(root, "headless") };
      NodeFS.mkdirSync(paths.state, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(paths.state, "loopback-capability"), "cap\n");
      const helper = { PATH: "/usr/bin", WONDER_COMPUTER_USE_BIN: "/Applications/Cupola.app/Contents/Helpers/WonderComputerUse" };
      const on = daemonCommand(paths, { computer: true }, helper, "darwin");
      assert.strictEqual(on.env["WONDER_COMPUTER_USE_ENABLED"], "1");
      assert.strictEqual(on.env["WONDER_COMPUTER_USE_BIN"], helper.WONDER_COMPUTER_USE_BIN);
      // The helper's Take control preference lives in <real data folder>/Service (Rust daemon_command).
      assert.strictEqual(on.env["WONDER_SERVICE_DIR"], NodePath.join(NodeFS.realpathSync(paths.data), "Service"));
      assert.isUndefined(daemonCommand(paths, { computer: true }, helper, "linux").env["WONDER_SERVICE_DIR"]);
      // Not set up for it, or no helper to run: viewing stays off, as the Rust host's did.
      assert.isUndefined(daemonCommand(paths, { computer: false }, helper, "darwin").env["WONDER_COMPUTER_USE_ENABLED"]);
      assert.isUndefined(daemonCommand(paths, { computer: true }, { PATH: "/usr/bin" }, "darwin").env["WONDER_COMPUTER_USE_ENABLED"]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("daemon_environment_does_not_pin_the_codex_path", () => {
    // The host's settings reach the daemon; an exported WONDER_LAN_PORT or extension list does not.
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-env-"));
    try {
      const paths: Paths = { data: root, state: NodePath.join(root, "headless") };
      NodeFS.mkdirSync(paths.state, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(paths.state, "loopback-capability"), "cap\n");
      const env = { PATH: "/usr/bin", WONDER_LAN_PORT: "9", WONDER_EXTENSION_IDS: "x", WONDER_CODEX_BIN: "/opt/codex" };
      const off = daemonCommand(paths, { listenAddr: "127.0.0.1:4000", homeNetwork: { enabled: false, port: 3778 } }, env, "linux");
      assert.isUndefined(off.env["WONDER_LAN_PORT"]);
      assert.isUndefined(off.env["WONDER_EXTENSION_IDS"]);
      assert.strictEqual(off.env["WONDER_LOOPBACK_CAPABILITY"], "cap");
      assert.strictEqual(off.env["WONDER_LISTEN_ADDR"], "127.0.0.1:4000");
      assert.strictEqual(off.env["WONDER_LOG_DIR"], NodePath.join(root, "logs"));
      assert.strictEqual(off.env["WONDER_PUBLIC_ORIGIN_FILE"], NodePath.join(paths.state, "origin-status.jsonl"));
      // Only an explicit setting names Codex; the daemon finds it itself otherwise.
      assert.strictEqual(off.env["WONDER_CODEX_BIN"], "/opt/codex");
      assert.strictEqual(off.env["T3CODE_TELEMETRY_ENABLED"], "false");
      // Without WONDER_DAEMON_BIN the daemon is Cupola's server, its T3 data in the data folder.
      assert.strictEqual(off.program, process.execPath);
      // Started the way the server's own launch settings say (server/src/launch.ts): its Node options
      // before the entry, and on Linux the allocator settings, named so the server drops them again.
      assert.deepStrictEqual(off.args, [...SERVER_NODE_ARGS, SERVER_MAIN, "--base-dir", NodePath.join(root, "t3")]);
      assert.isTrue(SERVER_NODE_ARGS.includes("--expose-gc"));
      assert.strictEqual(off.env["MALLOC_ARENA_MAX"], "2");
      assert.strictEqual(off.env[LAUNCH_ONLY], "MALLOC_ARENA_MAX,MALLOC_TRIM_THRESHOLD_");
      assert.isUndefined(daemonCommand(paths, {}, env, "darwin").env[LAUNCH_ONLY]);
      const on = daemonCommand(
        paths,
        { hostName: "Desk", extensionIds: ["abcdefghijklmnopabcdefghijklmnop"] },
        { WONDER_DAEMON_BIN: "/opt/daemon" },
        "linux",
      );
      assert.strictEqual(on.env["WONDER_LAN_PORT"], "3778");
      assert.strictEqual(on.env["WONDER_HOST_NAME"], "Desk");
      assert.strictEqual(on.env["CUPOLA_HOST_NAME"], "Desk");
      assert.strictEqual(on.env["WONDER_EXTENSION_IDS"], "abcdefghijklmnopabcdefghijklmnop");
      assert.deepStrictEqual([on.program, on.args], ["/opt/daemon", []]);
      // Another program is not Cupola's server: it gets none of its launch settings.
      assert.isUndefined(on.env[LAUNCH_ONLY]);
      assert.isUndefined(on.env["MALLOC_ARENA_MAX"]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("healthy_serve_is_probed_without_mutation_or_origin_log_churn", { timeout: 60_000 }, async () => {
    await using fixture = await started(new ServeFixture().start());
    const originLog = fixture.read("headless/origin-status.jsonl");
    await fixture.wait("repeated healthy checks", () => fixture.calls("status --json") >= 4);
    assert.strictEqual(fixture.read("mutations"), "");
    assert.strictEqual(fixture.read("headless/origin-status.jsonl"), originLog);
  });

  it("a stop takes down the Tailscale route the host published, and nothing else (FIX-HOST-LIVE)", { timeout: 60_000 }, async () => {
    const fixture = await started(new ServeFixture().start());
    try {
      await fixture.stop();
      assert.isUndefined(fixture.outcome);
      assert.strictEqual(fixture.read("mutations"), "serve --https=8444 --set-path=/ off\n");
      assert.deepStrictEqual(JSON.parse(fixture.read("serve.json")), {});
      assert.include(fixture.log(), "Removed Cupola's Tailscale route (https 8444)");
    } finally {
      await fixture[Symbol.asyncDispose]();
    }
  });

  it("a stop before the route was ever published leaves Tailscale Serve alone", { timeout: 60_000 }, async () => {
    await using fixture = new ServeFixture({ files: { stopped: "" } }).start();
    await fixture.wait("a failed check", () => fixture.calls("status --json") >= 1 && fixture.state()["state"] === "unavailable");
    await fixture.stop();
    assert.strictEqual(fixture.read("mutations"), "");
    assert.deepStrictEqual(JSON.parse(fixture.read("serve.json")), OWNED);
  });

  it("lost_serve_mapping_is_recovered_while_host_stays_running", { timeout: 60_000 }, async () => {
    await using fixture = await started(new ServeFixture().start());
    // Other ports and handlers must survive the targeted recovery command.
    const expected = structuredClone(OWNED) as { TCP: Record<string, unknown>; Web: Record<string, unknown>; AllowFunnel?: unknown };
    expected.TCP["9443"] = { HTTPS: true };
    expected.Web["other.example.ts.net:9443"] = { Handlers: { "/other": { Proxy: "http://127.0.0.1:9999" } } };
    expected.AllowFunnel = { "other.example.ts.net:9443": true };
    fixture.write("owned.json", JSON.stringify(expected));
    const missing = structuredClone(expected);
    delete missing.TCP["8444"];
    delete missing.Web["owned.example.ts.net:8444"];
    fixture.write("verify-gate", "");
    fixture.write("serve.json", JSON.stringify(missing));
    await fixture.wait("lost Serve mapping recovery", () => fixture.read("mutations") !== "");
    await fixture.wait("origin withdrawn during recovery", () => fixture.state()["state"] === "starting");
    fixture.remove("verify-gate");
    await fixture.wait("verified ready", () => fixture.state()["state"] === "ready");
    assert.strictEqual(fixture.state()["origin"], "https://owned.example.ts.net:8444");
    assert.strictEqual(fixture.read("mutations").trim().split("\n").length, 1);
    assert.deepStrictEqual(JSON.parse(fixture.read("serve.json")), expected);
    assert.strictEqual(fixture.outcome, "running");
  });

  it("host_starts_and_keeps_retrying_while_tailscale_is_turned_off", { timeout: 60_000 }, async () => {
    await using fixture = new ServeFixture({ homeNetwork: { enabled: true, port: 45_678 }, files: { stopped: "" } }).start();
    await fixture.wait("daemon started without Tailscale", () => fixture.read("descendant.pid") !== "");
    await fixture.wait("route unavailable", () => fixture.state()["state"] === "unavailable");
    assert.isNull(fixture.state()["origin"]);
    // The home network route is served meanwhile, on the owner's port, not the exported one.
    assert.strictEqual(fixture.read("lan-port").trim(), "45678");
    assert.strictEqual(fixture.state()["homePort"], 45_678);
    await fixture.wait("repeated checks", () => fixture.calls("status --json") >= 3);
    assert.strictEqual(fixture.outcome, "running");
    assert.strictEqual(fixture.read("mutations"), "");
    fixture.remove("stopped");
    await fixture.wait("Tailscale turned back on", () => fixture.state()["state"] === "ready");
    assert.strictEqual(fixture.state()["origin"], "https://owned.example.ts.net:8444");
    // Each distinct reason is logged once, not on every retry.
    assert.strictEqual(fixture.lines.filter((line) => line.startsWith("Tailscale route unavailable")).length, 1);
  });

  it("crashed_daemon_is_replaced_after_its_descendants_stop", { timeout: 60_000 }, async () => {
    await using fixture = await started(new ServeFixture({ files: { bridge: "" } }).start({ limit: 5, windowMs: 600_000, firstDelayMs: 300, maxDelayMs: 600 }));
    const [crashedPid, descendant, bridge] = fixture.crashDaemon();
    await fixture.wait("route withdrawn while restarting", () => fixture.state()["state"] === "starting");
    assert.isNull(fixture.state()["origin"]);
    await fixture.wait("replacement daemon", () => fixture.daemonStarted());
    assert.notStrictEqual(fixture.read("daemon.pid"), crashedPid);
    // The crashed daemon's bridge, in a process group of its own, was stopped before the
    // replacement started its own.
    assert.isFalse(alive(Number(bridge.trim())), `bridge ${bridge} outlived its daemon`);
    await fixture.wait("route offered again", () => fixture.state()["state"] === "ready");
    assert.strictEqual(fixture.state()["origin"], "https://owned.example.ts.net:8444");
    await fixture.wait("crashed daemon and descendant gone", () => !alive(Number(crashedPid)) && !alive(Number(descendant)));
    assert.isTrue(alive(Number(fixture.read("bridge.pid").trim())));
    assert.strictEqual(fixture.outcome, "running");
    assert.include(fixture.log(), "Restarted the host");
    // A deliberate stop ends the host; nothing replaces the daemon.
    const replacement = fixture.read("daemon.pid");
    await fixture.stop();
    for (const file of ["daemon.pid", "descendant.pid", "bridge.pid"]) assert.isTrue(fixture.gone(file), file);
    assert.strictEqual(fixture.read("daemon.pid"), replacement);
  });

  it("a_daemon_that_keeps_crashing_stops_the_host", { timeout: 60_000 }, async () => {
    await using fixture = await started(new ServeFixture({ files: { bridge: "" } }).start({ limit: 2, windowMs: 600_000, firstDelayMs: 50, maxDelayMs: 100 }));
    for (let round = 0; round < 2; round += 1) {
      const [crashedPid] = fixture.crashDaemon();
      await fixture.wait(`replacement ${round}`, () => fixture.daemonStarted() && fixture.read("daemon.pid") !== crashedPid);
    }
    fixture.crashDaemon();
    await fixture.wait("host gives up", () => fixture.outcome !== "running");
    assert.strictEqual(fixture.state()["state"], "stopped");
    assert.include(String((fixture.outcome as Error).message), "the host stopped unexpectedly 3 times within 10 minutes");
    assert.isTrue(fixture.gone("daemon.pid"));
  });

  it("stop_during_restart_backoff_is_prompt_and_starts_nothing", { timeout: 60_000 }, async () => {
    await using fixture = await started(new ServeFixture().start({ limit: 5, windowMs: 600_000, firstDelayMs: 30_000, maxDelayMs: 60_000 }));
    const [crashedPid] = fixture.crashDaemon();
    await fixture.wait("restart pending", () => fixture.log().includes("restarting it in 30.0 s"));
    const began = Date.now();
    await fixture.stop();
    assert.isBelow(Date.now() - began, 5_000);
    assert.strictEqual(fixture.read("daemon.pid"), crashedPid);
    assert.strictEqual(fixture.read("descendant.pid"), "");
  });
});

/** The real `cupola start --foreground`, as main.rs's fixture ran the real supervisor process. */
function startCli(fixture: ServeFixture): NodeChild.ChildProcess {
  const log = NodeFS.openSync(NodePath.join(fixture.root, "host.log"), "a");
  const child = NodeChild.spawn(process.execPath, [CLI, "start", "--foreground"], { env: fixture.env(), stdio: ["ignore", log, log] });
  NodeFS.closeSync(log);
  return child;
}

const exited = (child: NodeChild.ChildProcess): Promise<number | null> =>
  child.exitCode !== null || child.signalCode !== null ? Promise.resolve(child.exitCode) : new Promise((resolve) => child.once("exit", (code) => resolve(code)));

describe("crates/wonderd/src/headless/main.rs, the supervisor process", () => {
  it("stop_lets_the_daemon_drain_before_its_process_group_is_stopped", { timeout: 60_000 }, async () => {
    await using fixture = new ServeFixture({ files: { drain: "" } });
    const child = startCli(fixture);
    await started(fixture);
    const began = Date.now();
    // `cupola stop`'s message on the private channel.
    await sendStop(fixture.paths);
    await Promise.race([exited(child), sleep(10_000)]);
    assert.isNotNull(child.exitCode, fixture.read("host.log"));
    assert.isAtLeast(Date.now() - began, 1_000);
    assert.strictEqual(fixture.read("drained").trim(), "drained");
    assert.strictEqual(fixture.read("helper-term"), "", "helper signalled directly");
    for (const file of ["daemon.pid", "helper.pid", "descendant.pid"]) assert.isTrue(fixture.gone(file), file);
    // The daemon's output is in the host log, every line stamped.
    assert.match(fixture.read("host.log"), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} [+-]\d{4} daemon fixture output$/m);
    assert.include(fixture.read("logs/wonderd.jsonl"), '"message":"daemon fixture warning"');
    assert.strictEqual(fixture.state()["state"], "stopped");
  });

  it("stale_pid_cannot_claim_the_supervisor_lock", { timeout: 60_000 }, async () => {
    await using fixture = new ServeFixture();
    // A pid file alone, from a host that is gone, is not a running supervisor.
    fixture.write("headless/supervisor.pid", String(process.pid));
    assert.isUndefined(await runningSupervisor(fixture.paths));
    const child = startCli(fixture);
    await started(fixture);
    assert.strictEqual(await runningSupervisor(fixture.paths), child.pid);
    // A second supervisor for the same folder refuses and leaves the first one running.
    const second = NodeChild.spawnSync(process.execPath, [CLI, "start", "--foreground"], { env: fixture.env(), encoding: "utf8" });
    assert.strictEqual(second.status, 1);
    assert.include(second.stderr, "already running");
    assert.isNull(child.exitCode);
    // SIGTERM is a stop like `cupola stop`: not a crash.
    child.kill("SIGTERM");
    assert.strictEqual(await exited(child), 0, fixture.read("host.log"));
    assert.isUndefined(await runningSupervisor(fixture.paths));
    assert.include(fixture.read("host.log"), "Cupola host stopped");
  });

  it("a_host_is_found_by_its_lock_when_its_stop_channel_and_pid_record_are_gone", { timeout: 60_000 }, async () => {
    await using fixture = new ServeFixture();
    const child = startCli(fixture);
    await started(fixture);
    // What another supervisor ending did to a serving host (2026-11-23): its channel and pid record, unlinked by path.
    fixture.remove("headless/control.sock");
    fixture.remove("headless/supervisor.pid");
    assert.isDefined(await runningSupervisor(fixture.paths), "the lock says it runs");
    // The same folder through a symlink is the same host.
    const link = `${fixture.root}-link`;
    NodeFS.symlinkSync(fixture.root, link);
    try {
      assert.isDefined(await runningSupervisor({ data: link, state: NodePath.join(link, "headless") }));
      const second = NodeChild.spawnSync(process.execPath, [CLI, "--json", "start"], { env: { ...fixture.env(), WONDER_DATA_DIR: link }, encoding: "utf8" });
      assert.strictEqual(second.status, 1, second.stdout + second.stderr);
      assert.deepInclude((JSON.parse(second.stdout) as { error: Record<string, unknown> }).error, { code: "already_running", fix: "cupola stop" });
      assert.include(second.stdout, NodeFS.realpathSync(fixture.root), "the refusal names the real folder");
    } finally {
      NodeFS.rmSync(link);
    }
    assert.isNull(child.exitCode);
    // The host puts both back, so a stop reaches it on its channel again.
    await waitFor("channel and pid record repaired", async () => (await runningSupervisor(fixture.paths)) === child.pid && NodeFS.existsSync(NodePath.join(fixture.root, "headless/control.sock")), () => fixture.read("host.log"));
    await sendStop(fixture.paths);
    assert.strictEqual(await exited(child), 0, fixture.read("host.log"));
    assert.isUndefined(await runningSupervisor(fixture.paths));
  });

  it("a_host_whose_folder_was_replaced_leaves_the_files_at_its_old_path_alone", { timeout: 60_000 }, async () => {
    await using fixture = new ServeFixture();
    const child = startCli(fixture);
    await started(fixture);
    // The cutover's swap: this host's folder moved aside, another folder at its path.
    const aside = `${fixture.root}-aside`;
    NodeFS.renameSync(fixture.root, aside);
    try {
      NodeFS.mkdirSync(NodePath.join(fixture.root, "headless"), { recursive: true });
      fixture.write("headless/control.sock", "another host's channel");
      fixture.write("headless/supervisor.pid", "1");
      fixture.write("headless/origin-status.jsonl", "another host's status\n");
      assert.isUndefined(await runningSupervisor(fixture.paths), "no host runs for the folder now at the path");
      const moved = { data: aside, state: NodePath.join(aside, "headless") };
      assert.strictEqual(await runningSupervisor(moved), child.pid, "the moved folder is still the host's");
      await sendStop(moved);
      assert.strictEqual(await exited(child), 0);
      assert.isUndefined(await runningSupervisor(moved));
      assert.strictEqual(fixture.read("headless/control.sock"), "another host's channel");
      assert.strictEqual(fixture.read("headless/supervisor.pid"), "1");
      assert.strictEqual(fixture.read("headless/origin-status.jsonl"), "another host's status\n");
    } finally {
      NodeFS.rmSync(aside, { recursive: true, force: true });
    }
  });
});
