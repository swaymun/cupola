// @effect-diagnostics nodeBuiltinImport:off -- real stub daemons and their pids, as the Rust tests.
/**
 * crates/wonderd/src/headless/rescue.rs `mod tests`: the six that run the whole supervisor, under
 * their Rust names. Rust ran the supervisor as a separate test process for its signal handlers;
 * here `supervise` runs in the test with its own `Stopper`, the recovery endpoint on plain loopback
 * HTTP (Rust: `Bind::Plain`) and the policy each test names (`rescue_supervisor_fixture`'s
 * "limit first-delay-ms interval-ms timeout-ms failures grace-ms").
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { State } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";

import { CliError } from "../src/paths.ts";
import { DAEMON_STOP_GRACE_MS, RESTARTS_NEVER, Stopper, supervise } from "../src/supervisor.ts";
import { alive, HostFixture, sleep, waitFor } from "./fixture.ts";
import { filled } from "../../api/test/helpers.ts";
import type { RescueCommand } from "../../modules/rescue/src/protocol.ts";

/** One supervisor over a fixture, with the `policy` text of rescue.rs `rescue_supervisor_fixture`. */
class Supervised {
  readonly host: HostFixture;
  readonly stopper = new Stopper();
  readonly run: Promise<void>;
  outcome: unknown = "running";
  #port = 0;

  constructor(host: HostFixture, policy: string) {
    this.host = host;
    const [limit, firstDelay, interval, timeout, failures, grace] = policy.split(" ").map(Number) as [number, number, number, number, number, number];
    this.run = supervise({
      paths: host.paths,
      config: JSON.parse(host.read("headless/config.json")) as Record<string, unknown>,
      env: host.env(),
      restarts:
        limit === 0
          ? RESTARTS_NEVER
          : { limit, windowMs: 600_000, firstDelayMs: firstDelay, maxDelayMs: firstDelay * 2 },
      stopGraceMs: DAEMON_STOP_GRACE_MS,
      rescue: {
        bind: { kind: "plain", port: 0, listening: (port) => (this.#port = port) },
        watchdog: { intervalMs: interval, timeoutMs: timeout, failures, startupGraceMs: grace },
      },
      stopper: this.stopper,
      log: host.log,
      daemonLog: undefined,
      serve: undefined,
    }).then(
      () => {
        this.outcome = undefined;
      },
      (error: unknown) => {
        this.outcome = error;
      },
    );
  }

  static async start(policy: string, files: ReadonlyArray<string> = []): Promise<Supervised> {
    const host = await HostFixture.make({ tunnel: "none", origin: "https://host.example.test", homeNetwork: { enabled: false, port: 3778 } }, files);
    const supervised = new Supervised(host, policy);
    await waitFor("endpoint up", () => supervised.#port !== 0, () => host.hostLog());
    return supervised;
  }

  call(command: RescueCommand): Promise<{ status: number; body: Record<string, unknown> }> {
    return this.host.send(this.#port, command, this.host.sign(command, "phone", this.host.key));
  }

  send(command: RescueCommand, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    return this.host.send(this.#port, command, body);
  }

  async state(): Promise<string> {
    const state = (await this.call("status")).body["state"];
    return typeof state === "string" ? state : "";
  }

  async waitState(wanted: string): Promise<void> {
    // Reads are limited to 60 a minute for all devices. Rust asks every 50 ms; a Node stub daemon
    // starts slower than Rust's Python one, so 50 ms could use up the minute before the test's own reads.
    await waitFor(`state ${wanted}`, async () => (await this.state()) === wanted, () => this.host.hostLog(), 250);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.stopper.stop();
    await this.run;
    this.host.dispose();
  }
}

// limit 1: the first crash is replaced after 100 ms, the second gives up.
const GIVE_UP_FAST = "1 100 200 500 3 5000";
// Watchdog off (interval 0 is "off"), restarts as in GIVE_UP_FAST.
const NO_WATCHDOG = "1 100 0 0 0 0";
// Replaces a crashed daemon; probes every 100 ms, wedged after 3 misses.
const WATCHED = "5 100 100 300 3 1500";

describe("crates/wonderd/src/headless/rescue.rs", () => {
  it("rescue_serves_status_while_the_daemon_is_down_and_restarts_it", { timeout: 120_000 }, async () => {
    await using supervised = await Supervised.start(GIVE_UP_FAST, ["crash"]);
    const { host } = supervised;
    // Two crashes: one replaced, one past the limit. The supervisor stays up and answers a paired phone.
    await supervised.waitState("gaveUp");
    const { status, body } = await supervised.call("status");
    assert.strictEqual(status, 200, JSON.stringify(body));
    assert.strictEqual(body["crashCount"], 2);
    assert.strictEqual(body["version"], State.RELEASE_VERSION);
    assert.include(String(body["lastExit"]), "exit status: 1");
    const starts = host.starts();
    assert.strictEqual(starts, 2);
    // Published for `cupola status` on the loop's next turn.
    await waitFor("gave-up published", () => host.read("headless/origin-status.jsonl").trim().split("\n").at(-1)?.includes('"gave-up"') === true);

    // Anyone else is refused, and nothing starts.
    const stranger = filled(9, 32);
    assert.strictEqual((await supervised.send("restart", host.sign("restart", "stranger", stranger))).status, 401);
    assert.strictEqual((await supervised.send("restart", host.sign("restart", "phone", stranger))).status, 401);
    const once = host.sign("restart", "phone", host.key);
    NodeFS.rmSync(NodePath.join(host.root, "crash"));
    const restarted = await supervised.send("restart", once);
    assert.deepStrictEqual([restarted.status, restarted.body["accepted"]], [200, true], JSON.stringify(restarted.body));
    // The same request again is a replay.
    assert.strictEqual((await supervised.send("restart", once)).status, 401);

    // The daemon is back, answering, and the give-up is forgotten.
    await supervised.waitState("running");
    assert.strictEqual(host.starts(), starts + 1);
    assert.strictEqual((await supervised.call("status")).body["crashCount"], 0);
    const diagnostics = await supervised.call("diagnostics");
    assert.strictEqual(diagnostics.status, 200, JSON.stringify(diagnostics.body));
    assert.strictEqual((diagnostics.body["status"] as Record<string, unknown>)["state"], "running");
    assert.isArray(diagnostics.body["logLines"]);
  });

  it("rescue_restart_replaces_a_running_daemon_and_is_rate_limited", { timeout: 120_000 }, async () => {
    await using supervised = await Supervised.start(NO_WATCHDOG);
    const { host } = supervised;
    await waitFor("daemon started", () => host.starts() === 1);
    await waitFor("daemon pid", () => host.daemonPid() > 0);
    const firstPid = host.daemonPid();
    for (let round = 2; round <= 4; round += 1) {
      const { status, body } = await supervised.call("restart");
      assert.deepStrictEqual([status, body["accepted"]], [200, true], JSON.stringify(body));
      await waitFor("restarted", () => host.starts() === round, () => host.hostLog());
    }
    await waitFor("new daemon pid", () => host.daemonPid() !== firstPid);
    // The old daemon is gone, not left running beside the new one.
    await waitFor("old daemon gone", () => !alive(firstPid));
    // The fourth request in ten minutes is refused and starts nothing.
    const refused = await supervised.call("restart");
    assert.deepStrictEqual([refused.status, refused.body["error"]], [429, "rate_limited"], JSON.stringify(refused.body));
    await sleep(500);
    assert.strictEqual(host.starts(), 4);
    // A requested restart is not a crash.
    assert.strictEqual((await supervised.call("status")).body["crashCount"], 0);
  });

  it("rescue_watchdog_replaces_a_stopped_daemon", { timeout: 120_000 }, async () => {
    await using supervised = await Supervised.start(WATCHED);
    const { host } = supervised;
    await supervised.waitState("running");
    const stopped = host.daemonPid();
    // SIGSTOP: alive, holding its port, answering nothing.
    process.kill(stopped, "SIGSTOP");
    await waitFor("replaced", () => host.starts() === 2, () => host.hostLog());
    await supervised.waitState("running");
    assert.notStrictEqual(host.daemonPid(), stopped);
    await waitFor("stopped daemon killed", () => !alive(stopped));
    const { body } = await supervised.call("status");
    assert.strictEqual(body["crashCount"], 1);
    assert.strictEqual(body["lastExit"], "it stopped answering");
  });

  it("rescue_watchdog_replaces_a_daemon_that_never_answers", { timeout: 120_000 }, async () => {
    // A daemon that accepts and says nothing from the start is wedged once its startup grace is
    // up; its replacement answers.
    await using supervised = await Supervised.start(WATCHED, ["wedge"]);
    const { host } = supervised;
    await waitFor("first start", () => host.starts() === 1);
    await waitFor("daemon pid", () => host.daemonPid() > 0);
    const wedged = host.daemonPid();
    // Its replacement must not wedge too, once it is listening.
    await waitFor("first daemon listening", () => NodeFS.existsSync(NodePath.join(host.root, `up-${wedged}`)));
    NodeFS.rmSync(NodePath.join(host.root, "wedge"));
    await waitFor("replaced", () => host.starts() === 2, () => host.hostLog());
    await supervised.waitState("running");
    assert.notStrictEqual(host.daemonPid(), wedged);
  });

  it("rescue_wedged_daemon_counts_toward_giving_up", { timeout: 120_000 }, async () => {
    // Every daemon wedges, so the watchdog's kills use up the restart limit like crashes do; the
    // host then waits for a phone.
    await using supervised = await Supervised.start("1 100 100 300 2 300", ["wedge"]);
    await supervised.waitState("gaveUp");
    assert.strictEqual(supervised.host.starts(), 2);
    const { body } = await supervised.call("status");
    assert.deepStrictEqual([body["crashCount"], body["lastExit"]], [2, "it stopped answering"]);
  });

  it("rescue_without_a_restart_policy_a_wedged_daemon_ends_the_host", { timeout: 120_000 }, async () => {
    // Linux under systemd: no replacements, so a wedge stops the supervisor and the service
    // manager restarts the host.
    await using supervised = await Supervised.start("0 0 100 300 2 300", ["wedge"]);
    await waitFor("supervisor exited", () => supervised.outcome !== "running", () => supervised.host.hostLog());
    assert.instanceOf(supervised.outcome, CliError);
    assert.include((supervised.outcome as Error).message, "a host process exited");
  });
});
