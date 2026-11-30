// @effect-diagnostics globalFetch:off -- the tests ask the host as any HTTP client does.
// @effect-diagnostics nodeBuiltinImport:off -- the end-to-end test runs Cupola's real server and the real CLI.
// @effect-diagnostics globalTimers:off -- waits on a real server.
// @effect-diagnostics globalDate:off -- pairing deadlines are wall-clock.
/**
 * crates/wonderd/src/headless/main.rs `mod tests`: the pairing tests, under their Rust names.
 * Rust's stub daemon answered the HTTP routes behind each RPC method; here a scripted `Caller`
 * answers the methods themselves. The last tests run `cupola pair`, `cupola status` and `cupola setup --lan`
 * against Cupola's real server (cupola/server) over the loopback RPC socket.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { Lan } from "@cupola/module-lan";
import { CUPOLA_EXTENSION_ID } from "@cupola/module-rpc-core/state";

import { publicJwk } from "../../api/test/helpers.ts";
import { RpcError } from "../src/local.ts";
import { type Caller, decide, HOME_NOT_SERVED, pairingOffer, pairWithLocal } from "../src/pair.ts";
import { Stopper } from "../src/supervisor.ts";
import { freePort, sleep, waitFor } from "./fixture.ts";

const OFFER = {
  offerId: "o1",
  url: "https://host.example/pair#secret=s&offerId=o1",
  humanCode: "abcd-efgh",
  expiresAtMs: Date.now() + 60_000,
};
const DEVICE = { offerId: "o1", deviceId: "device-01", label: "Fixture phone", hostInstallationId: "h1" };

/** A daemon that answers pairing methods from a script; `refuse` answers the first confirm. */
function pairingDaemon(refuse?: RpcError): { caller: Caller; seen: Array<[string, unknown]> } {
  const seen: Array<[string, unknown]> = [];
  let pending = [DEVICE];
  let refused = false;
  const caller: Caller = {
    call: (method, params) => {
      seen.push([method, params]);
      switch (method) {
        case "pairing.offer":
          return Promise.resolve(OFFER);
        case "pairing.pending":
          return Promise.resolve(pending);
        case "pairing.confirm":
          if (refuse !== undefined && !refused) {
            refused = true;
            return Promise.reject(refuse);
          }
          pending = [];
          return Promise.resolve(null);
        case "pairing.reject":
          pending = [];
          return Promise.resolve(null);
        case "pairing.cancel":
          return Promise.resolve(null);
        default:
          return Promise.reject(new Error(`unexpected ${method}`));
      }
    },
  };
  return { caller, seen };
}

const mismatch = () => new RpcError(-32003, "verification text does not match", { httpStatus: 403, body: { error: "verification_mismatch" } });
const withdrawn = () => new RpcError(-32003, "verification text did not match 3 times", { httpStatus: 403, body: { error: "verification_withdrawn" } });

/** The error `work` rejects with; fails the test when it resolves. */
async function rejection(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (error) {
    return error as Error;
  }
  return assert.fail("expected a refusal");
}

async function pairWith(caller: Caller, typed: Array<string>, withinMs = 60_000): Promise<{ text: string; asked: number; error: unknown }> {
  let text = "";
  let asked = 0;
  let error: unknown;
  try {
    await pairWithLocal(caller, { kind: "main" }, {
      json: false,
      deadline: Date.now() + withinMs,
      stopper: new Stopper(),
      output: {
        write: (line) => {
          text += line;
        },
        ask: (prompt) => {
          text += prompt;
          asked += 1;
          return Promise.resolve(typed.shift());
        },
      },
    });
  } catch (thrown) {
    error = thrown;
  }
  return { text, asked, error };
}

describe("crates/wonderd/src/headless/main.rs: pairing", () => {
  it("pairing_prints_the_phone_transcript_only_for_its_interactive_terminal", async () => {
    const { caller, seen } = pairingDaemon();
    const { text, asked, error } = await pairWith(caller, ["481 205"]);
    assert.isUndefined(error);
    assert.strictEqual(asked, 1);
    assert.isBelow(text.indexOf("Verification code from your phone"), text.indexOf("Verification code: 481 205"));
    // The link and code are shown here, in this terminal.
    assert.include(text, OFFER.url);
    assert.include(text, "Code:    ABCD-EFGH");
    assert.deepStrictEqual(
      seen.map(([method]) => method),
      ["pairing.offer", "pairing.pending", "pairing.confirm", "pairing.cancel"],
    );
    assert.deepStrictEqual(seen[2]![1], { deviceId: "device-01", code: "481 205" });
  });

  it("pairing_asks_again_after_a_mistyped_code_and_connects_the_same_phone", async () => {
    const { caller, seen } = pairingDaemon(mismatch());
    const typed = ["000000", "481205"];
    const { text, error } = await pairWith(caller, typed);
    assert.isUndefined(error);
    assert.deepStrictEqual(typed, []);
    assert.include(text, "That code does not match “Fixture phone”.");
    assert.include(text, "Read the verification code from your phone again");
    assert.include(text, "Connected “Fixture phone”.");
    assert.deepStrictEqual(
      seen.map(([method]) => method),
      ["pairing.offer", "pairing.pending", "pairing.confirm", "pairing.confirm", "pairing.cancel"],
    );
  });

  it("pairing_ends_on_a_refusal_other_than_a_mistyped_text", async () => {
    const { caller, seen } = pairingDaemon(new RpcError(-32003, "not allowed", { httpStatus: 403, body: { detail: "not allowed" } }));
    const { error } = await pairWith(caller, ["481205", "481205"]);
    assert.include(String((error as Error).message), "not allowed");
    assert.strictEqual(seen.filter(([method]) => method === "pairing.confirm").length, 1);
    // The offer is still cancelled.
    assert.strictEqual(seen.at(-1)![0], "pairing.cancel");
  });

  // The host withdraws the request after the third wrong code: no fourth prompt, and the CLI says to pair again.
  it("pairing_stops_asking_once_the_host_withdraws_the_request", async () => {
    const { caller, seen } = pairingDaemon(withdrawn());
    const typed = ["000000", "481205"];
    const { text, error } = await pairWith(caller, typed);
    assert.strictEqual((error as Error).message, "The code did not match “Fixture phone” three times, so its request was withdrawn. Run `cupola pair` again.");
    assert.deepStrictEqual(typed, ["481205"]);
    assert.notInclude(text, "Connected");
    assert.strictEqual(seen.filter(([method]) => method === "pairing.confirm").length, 1);
    assert.strictEqual(seen.at(-1)![0], "pairing.cancel");
  });

  it("pairing_declining_never_confirms_and_still_cancels", async () => {
    const { caller, seen } = pairingDaemon();
    const { text, error } = await pairWith(caller, [""], 1_000);
    assert.include(String((error as Error).message), "timed out");
    assert.include(text, "Rejected “Fixture phone”.");
    const methods = seen.map(([method]) => method);
    assert.notInclude(methods, "pairing.confirm");
    assert.include(methods, "pairing.reject");
    assert.strictEqual(methods.at(-1), "pairing.cancel");
  });

  it("pair_approve_and_deny_answer_only_the_waiting_phone", async () => {
    const { caller, seen } = pairingDaemon();
    assert.match((await rejection(decide(caller, "device-01", true, undefined))).message, /approval requires --code/);
    assert.match((await rejection(decide(caller, "someone-else", true, "X"))).message, /no phone is waiting as someone-else/);
    assert.deepStrictEqual(await decide(caller, "device-01", true, "481205"), { event: "connected", deviceId: "device-01", label: "Fixture phone" });
    assert.deepStrictEqual(seen.at(-1), ["pairing.confirm", { deviceId: "device-01", code: "481205" }]);
  });

  // The host's own 503 still names a restart `cupola lan on` now does itself; the CLI says what to do instead.
  it("pair_route_home_says_how_to_find_out_why_no_home_address_is_served", { timeout: 10_000 }, async () => {
    const refusal = new RpcError(-32103, "Home network connections are not running on this computer. Turn on same Wi-Fi connections in Settings, under Connections, in Cupola.", { httpStatus: 503 });
    const caller: Caller = { call: (_method, params) => Promise.reject(params === undefined ? new RpcError(-32103, "not ready", { httpStatus: 503 }) : refusal) };
    assert.strictEqual((await rejection(pairingOffer(caller, { kind: "home" }))).message, HOME_NOT_SERVED);
    assert.strictEqual((await rejection(pairingOffer(caller, { kind: "any", home: true }))).message, `Tailscale is not ready yet, and same Wi-Fi pairing failed: ${HOME_NOT_SERVED}`);
    const off = (await rejection(pairingOffer(caller, { kind: "any", home: false }))).message;
    assert.include(off, "Turn them on with `cupola setup --lan on`, or check `cupola status`.");
    for (const message of [HOME_NOT_SERVED, off]) assert.notInclude(message, "restart the host");
  });
});

const CLI = NodePath.resolve(import.meta.dirname, "../src/main.ts");
const SERVER = NodePath.resolve(import.meta.dirname, "../../server/src/main.ts");

/** Runs Cupola's real server in a throwaway folder; `cli` runs the real CLI against it. */
async function withServer(
  publicOrigin: string | undefined,
  body: (cli: (args: ReadonlyArray<string>) => NodeChild.SpawnSyncReturns<string>, state: string, port: number) => Promise<void>,
): Promise<void> {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-pair-"));
  const state = NodePath.join(root, "headless");
  NodeFS.mkdirSync(state, { recursive: true });
  const port = await freePort();
  NodeFS.writeFileSync(
    NodePath.join(state, "config.json"),
    JSON.stringify({ tunnel: "none", origin: publicOrigin ?? "https://host.example.invalid", listenAddr: `127.0.0.1:${port}`, homeNetwork: { enabled: false, port: 3778 } }),
  );
  NodeFS.writeFileSync(NodePath.join(state, "loopback-capability"), "cli-test-capability");
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: NodePath.join(root, "home"),
    WONDER_DATA_DIR: root,
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_OTEL_SDK_DISABLED: "true",
  };
  NodeFS.mkdirSync(env.HOME);
  const server = NodeChild.spawn(process.execPath, [SERVER, "--base-dir", NodePath.join(root, "t3")], {
    env: {
      ...env,
      WONDER_LISTEN_ADDR: `127.0.0.1:${port}`,
      WONDER_LOOPBACK_CAPABILITY: "cli-test-capability",
      ...(publicOrigin === undefined ? {} : { WONDER_PUBLIC_ORIGIN: publicOrigin }),
      WONDER_HOST_NAME: "CLI test host",
    },
    stdio: "ignore",
  });
  const cli = (args: ReadonlyArray<string>) => NodeChild.spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
  try {
    await waitFor("the server", () => fetch(`http://127.0.0.1:${port}/healthz`).then((answer) => answer.ok, () => false));
    await body(cli, state, port);
  } finally {
    server.kill("SIGTERM");
    await new Promise((resolve) => (server.exitCode !== null ? resolve(undefined) : server.once("exit", resolve)));
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

/** `--json` refusals carry a stable code, the sentence, and whether trying again can work. */
const PAIR_TIMED_OUT = { code: "pair_timeout", message: "pairing timed out; run `cupola pair` again", fix: "cupola pair", retryable: true };

describe("cupola pair and status against Cupola's server", () => {
  it("pair_route_loopback_offers_at_once_for_a_browser_on_this_computer", { timeout: 120_000 }, async () => {
    await withServer("https://host.example.invalid", async (cli, state) => {
      // Not supervised, but answering: `status` says so.
      const status = cli(["status"]);
      assert.strictEqual(status.status, 0, status.stderr);
      assert.include(status.stdout, "Daemon answering, but not supervised by cupola");
      const statusJson = JSON.parse(cli(["status", "--json"]).stdout) as Record<string, unknown>;
      assert.isNull(statusJson["supervisorPid"]);
      // An offer at once over the loopback RPC socket; nobody claims it, so it times out and is cancelled.
      const paired = cli(["pair", "--json", "--route", "loopback", "--timeout", "3"]);
      const events = paired.stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.strictEqual(events[0]!["event"], "offer", paired.stdout + paired.stderr);
      // The main route's origin, while there is one.
      assert.match(String(events[0]!["url"]), /^https:\/\/host\.example\.invalid\/pair#secret=/);
      assert.deepStrictEqual(events.at(-1)!["error"], PAIR_TIMED_OUT);
      assert.strictEqual(paired.status, 1);
      // Cancelled: the same offer cannot be cancelled twice by the daemon, but `--cancel` treats gone as done.
      const cancelled = cli(["pair", "--cancel", String(events[0]!["offerId"])]);
      assert.strictEqual(cancelled.status, 0, cancelled.stderr);
      // A wrong capability is not the owner.
      NodeFS.writeFileSync(NodePath.join(state, "loopback-capability"), "wrong");
      const refused = cli(["pair", "--route", "loopback", "--timeout", "3"]);
      assert.strictEqual(refused.status, 1);
      assert.include(refused.stderr, "cupola: ");
    });
  });

  // The owner's first try: no tunnel address yet and the home port taken by another program.
  it("pair_route_loopback_needs_no_connection_address", { timeout: 120_000 }, async () => {
    await withServer(undefined, async (cli) => {
      // A phone has nothing to dial yet.
      const phone = cli(["pair", "--route", "tailscale", "--timeout", "3"]);
      assert.strictEqual(phone.status, 1);
      assert.include(phone.stderr, "connection address isn't ready yet");
      // A browser on this computer still pairs.
      const paired = cli(["pair", "--json", "--route", "loopback", "--timeout", "3"]);
      const events = paired.stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.strictEqual(events[0]!["event"], "offer", paired.stdout + paired.stderr);
      assert.match(String(events[0]!["url"]), /^https:\/\/localhost\/pair#secret=[^&]+&offerId=[0-9a-f-]{36}&hostInstallationId=[^&]+&hostKey=/);
      assert.deepStrictEqual(events.at(-1)!["error"], PAIR_TIMED_OUT);
      const text = cli(["pair", "--route", "loopback", "--timeout", "2"]);
      assert.include(text.stdout, "Paste this pairing link in Cupola in your browser on this computer: https://localhost/pair#");
    });
  });

  // A browser on this computer without Cupola.app's alert: its connect page shows `cupola allow
  // <code>`, and running that here connects it (clients/t3/cupola/modules/pairing localCode.ts).
  it("allow_connects_the_browser_whose_page_shows_the_code", { timeout: 120_000 }, async () => {
    await withServer(undefined, async (cli, _state, port) => {
      const publicKey = publicJwk(new Uint8Array(32).fill(3));
      const fromExtension = (body: unknown) =>
        fetch(`http://127.0.0.1:${port}/api/v1/pairing/local`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: `chrome-extension://${CUPOLA_EXTENSION_ID}` },
          body: JSON.stringify(body),
        }).then(async (answer) => ({ status: answer.status, json: (await answer.json()) as Record<string, unknown> }));
      const opened = await fromExtension({ publicKey, label: "Chrome on Linux", model: "Chrome" });
      assert.strictEqual(opened.status, 202, JSON.stringify(opened.json));
      const command = String(opened.json["command"]);
      // Six digits shown as two groups, `cupola allow 123 456`; typed as shown (two words) it is one code.
      assert.match(command, /^cupola allow [0-9]{3} [0-9]{3}$/);
      const [verb, ...groups] = command.split(" ").slice(1);
      assert.strictEqual(verb, "allow");
      const code = groups.join("");

      const wrong = cli(["allow", code === "000000" ? "111111" : "000000"]);
      assert.strictEqual(wrong.status, 1);
      assert.include(wrong.stderr, "That code does not match the one your browser shows. Check it and try again (2 tries left).");

      const allowed = cli(["allow", ...groups]);
      assert.strictEqual(allowed.status, 0, allowed.stderr);
      assert.strictEqual(
        allowed.stdout.trim(),
        `Allowed “Chrome on Linux” (Chrome), key ${String(opened.json["fingerprint"])}. Check that your browser shows the same key; it connects by itself.`,
      );
      const checked = await fromExtension({ check: true, publicKey });
      assert.strictEqual(checked.status, 200, JSON.stringify(checked.json));
      assert.strictEqual(checked.json["state"], "allowed");

      const again = cli(["--json", "allow", code!]);
      assert.strictEqual(again.status, 1);
      assert.deepStrictEqual(JSON.parse(again.stdout), { error: { code: "local_code_used", message: "That code was already used. Your browser is connected; open Cupola there." } });
      const usage = cli(["allow"]);
      assert.strictEqual(usage.status, 2);
    });
  });
});

/** Whether something accepts a TCP connection at `host:port`. */
function listening(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = NodeNet.connect({ host, port });
    socket.setTimeout(3_000, () => socket.destroy(new Error("timeout")));
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

describe("cupola setup --lan against a supervised host", () => {
  // A throwaway host started by `cupola start` with Cupola's real server as its daemon: `setup --lan on`
  // saves the choice and restarts the running host, so the same Wi-Fi listener is up when the command
  // returns; `--lan off` takes it down again; the same choice again changes and restarts nothing. On a computer with no private network address the listener has nowhere to bind.
  it("setup_lan_on_and_off_save_the_choice_and_restart_the_running_host", { timeout: 900_000 }, async () => {
    // The real path: that is how every command names the data folder.
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-lan-")));
    const state = NodePath.join(root, "headless");
    NodeFS.mkdirSync(state, { recursive: true });
    const [listen, home] = [await freePort(), await freePort()];
    const configFile = NodePath.join(state, "config.json");
    const saved = (): Record<string, unknown> => JSON.parse(NodeFS.readFileSync(configFile, "utf8")) as Record<string, unknown>;
    NodeFS.writeFileSync(
      configFile,
      JSON.stringify({ tunnel: "none", origin: "https://host.example.invalid", listenAddr: `127.0.0.1:${listen}`, hostName: "Lan test", homeNetwork: { enabled: false, port: 3778 } }),
    );
    NodeFS.writeFileSync(NodePath.join(state, "loopback-capability"), "cli-test-capability");
    // A HOME of its own: no service of the person running the tests is found, so the restart is stop and start.
    const env = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: NodePath.join(root, "home"),
      WONDER_DATA_DIR: root,
      T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_OTEL_SDK_DISABLED: "true",
    };
    NodeFS.mkdirSync(env.HOME);
    const cli = (args: ReadonlyArray<string>) => NodeChild.spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 120_000 });
    const json = (args: ReadonlyArray<string>): Record<string, unknown> => {
      const ran = cli(["--json", ...args]);
      assert.strictEqual(ran.status, 0, ran.stdout + ran.stderr);
      return JSON.parse(ran.stdout) as Record<string, unknown>;
    };
    /** The same Wi-Fi route in a command's answer (`setup` and `status` both carry it as `lan`). */
    const lan = (args: ReadonlyArray<string>): Record<string, unknown> => json(args)["lan"] as Record<string, unknown>;
    const hostLog = (): string => {
      try {
        return NodeFS.readFileSync(NodePath.join(root, "logs", "wonder.log"), "utf8");
      } catch {
        return "";
      }
    };
    // Cupola's server starts in seconds, or in minutes on a computer busy with builds and simulators.
    const eventually = async (label: string, check: () => boolean): Promise<void> => {
      const deadline = Date.now() + 240_000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`${label} timed out; log=${hostLog()}`);
        await sleep(250);
      }
    };
    const addresses = Lan.homeAddresses(Lan.interfaceAddresses());
    const origins = addresses.map((ip) => Lan.origin(ip, home));
    try {
      // Stopped: the choice is saved and read at the next start; nothing is restarted.
      const stopped = lan(["setup", "--lan", "off"]);
      assert.deepInclude(stopped, { enabled: false, port: 3778, state: "off", origins: [], restarted: false });
      assert.strictEqual(cli(["start"]).status, 0);
      await eventually("the host answering", () => json(["status"])["host"] !== null);
      const first = json(["status"])["supervisorPid"];
      assert.isNull(json(["status"])["homeNetwork"]);
      assert.deepInclude(lan(["status"]), { enabled: false, state: "off" });
      // The old name still answers for one release, and says on stderr what to run instead.
      const old = cli(["lan"]);
      assert.strictEqual(old.stdout, "Same Wi-Fi connections are off.\n");
      assert.strictEqual(old.stderr, "cupola: `cupola lan` is now `cupola setup --lan on|off` (`cupola status` shows it); the old name stops working in the next release.\n");
      // Advice the person can follow: one command, no restart of their own.
      const refused = cli(["pair", "--route", "home", "--timeout", "3"]);
      assert.strictEqual(refused.status, 1);
      assert.strictEqual(refused.stderr, "cupola: Same Wi-Fi connections are off. Turn them on with `cupola setup --lan on`.\n");
      // For an agent: the same refusal as JSON, with the command that fixes it.
      assert.deepStrictEqual(JSON.parse(cli(["--json", "pair", "--route", "home"]).stdout), {
        error: { code: "lan_off", message: "Same Wi-Fi connections are off. Turn them on with `cupola setup --lan on`.", fix: "cupola setup --lan on" },
      });

      const turnedOn = json(["setup", "--lan", "on", "--lan-port", String(home)]);
      assert.deepInclude(turnedOn, { changed: true, restarted: true, running: true });
      const on = turnedOn["lan"] as Record<string, unknown>;
      assert.deepInclude(on, { enabled: true, port: home, restarted: true });
      // Every other setting stays.
      assert.deepStrictEqual(saved(), { tunnel: "none", origin: "https://host.example.invalid", listenAddr: `127.0.0.1:${listen}`, hostName: "Lan test", homeNetwork: { enabled: true, port: home } });
      const second = json(["status"])["supervisorPid"];
      assert.isNumber(second);
      assert.notStrictEqual(second, first);
      assert.match(String(on["hostKeyPin"]), /^[A-Za-z0-9_-]{43}$/);
      if (addresses.length === 0) {
        assert.deepInclude(on, { state: "unavailable", origins: [] });
        assert.include(cli(["status"]).stdout, "Same Wi-Fi: not available: this computer has no private network address.");
      } else {
        // `setup --lan on` waits a minute for the host it restarted, so the listener is up when it returns; a
        // slower start is reported as starting, and `status` follows it.
        assert.include(["ready", "starting"], on["state"], hostLog());
        assert.deepStrictEqual(on["origins"], origins);
        await eventually("the same Wi-Fi listener", () => lan(["status"])["state"] !== "starting");
        assert.deepInclude(lan(["status"]), { enabled: true, port: home, state: "ready", origins, restarted: false });
        assert.isTrue(await listening(Lan.formatIp(addresses[0]!), home));
        assert.include(cli(["status"]).stdout, `Same Wi-Fi: ${origins.join(", ")}`);
        // The same choice again says where phones connect, and that nothing changed.
        const text = cli(["setup", "--lan", "on", "--lan-port", String(home)]).stdout;
        assert.include(text, "no setting changed");
        assert.include(text, `Same Wi-Fi connections are on. iPhones on this network can connect at ${origins.map((origin) => origin.slice("https://".length)).join(", ")}.`);
        assert.include(text, `Computer key: ${String(on["hostKeyPin"])}`);
        // `pair --route home` now offers a link on that address.
        const paired = cli(["pair", "--json", "--route", "home", "--timeout", "2"]);
        const offer = JSON.parse(paired.stdout.split("\n")[0]!) as Record<string, unknown>;
        assert.strictEqual(offer["event"], "offer", paired.stdout + paired.stderr);
        assert.strictEqual(offer["origin"], origins[0]);
      }
      // The same choice again changes nothing, so nothing is restarted.
      assert.deepInclude(json(["setup", "--lan", "on", "--lan-port", String(home)]), { changed: false, restarted: false });
      // The old name does the same.
      assert.strictEqual(json(["lan", "on", "--port", String(home)])["restarted"], false);
      assert.strictEqual(json(["status"])["supervisorPid"], second);

      const off = cli(["setup", "--lan", "off"]);
      assert.strictEqual(off.status, 0, off.stderr);
      assert.strictEqual(off.stdout, `Saved Cupola's settings in ${root}\nRestarted the Cupola host so it reads them.\nSame Wi-Fi connections are off.\n`);
      assert.deepStrictEqual(saved()["homeNetwork"], { enabled: false, port: home });
      await eventually("the restarted host answering", () => json(["status"])["host"] !== null);
      assert.deepInclude(lan(["status"]), { enabled: false, port: home, state: "off", origins: [], restarted: false });
      const last = json(["status"]);
      assert.isNull(last["homeNetwork"]);
      assert.notStrictEqual(last["supervisorPid"], second);
      assert.notInclude(cli(["status"]).stdout, "Same Wi-Fi");
      if (addresses.length > 0) assert.isFalse(await listening(Lan.formatIp(addresses[0]!), home));

      for (const usage of [["setup", "--lan", "sideways"], ["setup", "--lan", "off", "--lan-port", "3778"], ["setup", "--lan", "on", "--lan-port", "0"], ["setup", "--lan", "on", "--lan-port", "70000"], ["lan", "sideways"], ["lan", "off", "--port", "3778"]]) {
        assert.strictEqual(cli(usage).status, 2, usage.join(" "));
      }
    } finally {
      cli(["stop"]);
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
