// @effect-diagnostics nodeBuiltinImport:off -- throwaway log files and data folders.
/**
 * crates/wonderd/src/headless/main.rs, windows_task.rs and os_windows.rs `mod tests`: the pure
 * parts of the CLI (Tailscale status and Serve, the log tail, service definitions, settings), under
 * their Rust names.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { initConfig, optionalTailscale, servePermission, tailscaleDoctorCheck } from "../src/commands.ts";
import { rotateHostLog } from "../src/hostLog.ts";
import { followLog, lastLines, LOG_TAIL_BYTES, logTail, Utf8Carry } from "../src/logs.ts";
import { type Config, extensionIds, homePort, resolvePaths, validateConfig } from "../src/paths.ts";
import {
  commandLine,
  decodeOutput,
  launchAgentPlist,
  parseTaskAction,
  quoteArgument,
  relocateUnit,
  retargetUnit,
  serviceEnvironment,
  serviceTaskXml,
  unitFile,
} from "../src/service.ts";
import {
  identityOrigin,
  type Output,
  type Runner,
  serveAlreadyMatches,
  statusIdentity,
  TailscaleNotReady,
  tailscaleRunner,
  tailscaleServe,
  tailscaleUnpublish,
} from "../src/tailscale.ts";

const valid = (config: Config): boolean => {
  try {
    validateConfig(config);
    return true;
  } catch {
    return false;
  }
};

/** An in-memory `tailscale`: one node on host.example.ts.net whose Serve config the commands change. */
class FakeTailscale {
  readonly mutations: Array<ReadonlyArray<string>> = [];
  #serve: unknown = {};
  readonly #capabilities: Record<string, unknown> | undefined;
  readonly #serveStderr: string | undefined;

  constructor(options: { readonly capabilities?: Record<string, unknown>; readonly serveStderr?: string } = {}) {
    this.#capabilities = options.capabilities;
    this.#serveStderr = options.serveStderr;
  }

  /** The Serve config as `tailscale serve status --json` prints it. */
  serveStatus(): string {
    return JSON.stringify(this.#serve);
  }

  readonly run: Runner = (args) => {
    const ok = (stdout: string): Promise<Output> => Promise.resolve({ ok: true, stdout, stderr: "" });
    const command = args.join(" ");
    if (command === "status --json") {
      const self = { ID: "node", DNSName: "host.example.ts.net.", ...(this.#capabilities === undefined ? {} : { CapMap: this.#capabilities }) };
      return ok(JSON.stringify({ BackendState: "Running", Self: self }));
    }
    if (command === "serve status --json") return ok(this.serveStatus());
    this.mutations.push(args);
    if (this.#serveStderr !== undefined) return Promise.resolve({ ok: false, stdout: "", stderr: this.#serveStderr });
    // How tailscaled reads a publish: `--bg` and `--yes` change prompting and lifetime, not the mapping.
    const published = /^serve --bg (?:--yes )?--https=(\d+) (\S+)$/.exec(command);
    if (published !== null) {
      this.#serve = {
        TCP: { [published[1]!]: { HTTPS: true } },
        Web: { [`host.example.ts.net:${published[1]}`]: { Handlers: { "/": { Proxy: published[2] } } } },
      };
      return ok("");
    }
    if (/^serve --https=\d+ --set-path=\/ off$/.test(command)) {
      this.#serve = {};
      return ok("");
    }
    return Promise.resolve({ ok: false, stdout: "", stderr: `unexpected: ${command}` });
  };
}

const temporary = (): string => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-units-"));

describe("crates/wonderd/src/headless/main.rs: Tailscale", () => {
  it("tailscale_status_explains_each_state_the_person_can_fix", () => {
    // Rust runs this off Linux, where the Tailscale app has its own Connect switch.
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["", "Tailscale is turned off: open Tailscale and Connect"],
      ["\n", "Tailscale is turned off: open Tailscale and Connect"],
      ['{"BackendState":"Stopped"}', "Tailscale is turned off: open Tailscale and Connect"],
      ['{"BackendState":"NeedsLogin"}', "This computer is not signed in to Tailscale: open Tailscale and sign in"],
      ['{"BackendState":"NeedsMachineAuth"}', "Tailscale is waiting for the tailnet admin to approve this computer"],
      ['{"BackendState":"Starting"}', "Tailscale is still connecting; the host keeps retrying"],
      ["{", "Tailscale's status could not be read"],
    ];
    for (const [stdout, expected] of cases) {
      assert.throws(() => statusIdentity(true, stdout, "darwin"), new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
    // Linux names `sudo tailscale up` and tailscaled.
    assert.throws(() => statusIdentity(true, "", "linux"), /^Tailscale is not running: start tailscaled, then run `sudo tailscale up`/);
    // Doctor shows the reason itself, not a parse error or a generic line.
    let error: unknown;
    try {
      statusIdentity(true, "", "darwin");
    } catch (thrown) {
      error = thrown;
    }
    assert.instanceOf(error, TailscaleNotReady);
    const check = tailscaleDoctorCheck({ error }, () => assert.fail("no identity"));
    assert.strictEqual(check.summary, "Tailscale is turned off: open Tailscale and Connect");
    assert.strictEqual(check.fix, "Needs the person: open Tailscale and click Connect.");
    const running = '{"BackendState":"Running", "Self":{"ID":"node","DNSName":"host.example.ts.net."}}';
    assert.deepStrictEqual(statusIdentity(true, running, "darwin"), { name: "host.example.ts.net", node: "node", httpsServe: null });
    // T3's parser reads the HTTPS capability; a name outside a tailnet is still refused.
    const capable = '{"BackendState":"Running","Self":{"ID":"node","DNSName":"host.example.ts.net.","CapMap":{"https":null}}}';
    assert.strictEqual(statusIdentity(true, capable, "darwin").httpsServe, true);
    assert.strictEqual(statusIdentity(true, capable.replace('"https"', '"funnel"'), "darwin").httpsServe, false);
    assert.throws(() => statusIdentity(true, running.replace("host.example.ts.net.", "host.local"), "darwin"), /MagicDNS name unavailable/);
  });

  it("the_origin_is_the_magicdns_name_and_the_configured_port", () => {
    const identity = { name: "host.example.ts.net", node: "node" };
    assert.strictEqual(identityOrigin(identity, { tunnel: "tailscale" }), "https://host.example.ts.net");
    assert.strictEqual(identityOrigin(identity, { tunnel: "tailscale", httpsPort: 8444 }), "https://host.example.ts.net:8444");
  });

  it("serve_does_not_replace_or_reuse_another_service", () => {
    const target = "http://127.0.0.1:3777";
    const existing = {
      TCP: { "443": { HTTPS: true } },
      Web: { "host.example.ts.net:443": { Handlers: { "/": { Proxy: target } } as Record<string, unknown> } },
    } as { TCP: unknown; Web: Record<string, { Handlers: Record<string, unknown> }>; AllowFunnel?: unknown };
    assert.isTrue(serveAlreadyMatches(existing, "host.example.ts.net", 443, target));
    assert.isFalse(serveAlreadyMatches(existing, "host.example.ts.net", 8444, target));
    existing.Web["host.example.ts.net:443"]!.Handlers["/other"] = { Path: "/tmp" };
    assert.throws(() => serveAlreadyMatches(existing, "host.example.ts.net", 443, target));
    delete existing.Web["host.example.ts.net:443"]!.Handlers["/other"];
    existing.AllowFunnel = { "host.example.ts.net:443": true };
    assert.throws(() => serveAlreadyMatches(existing, "host.example.ts.net", 443, target));
    existing.AllowFunnel = {};
    existing.Web["host.example.ts.net:443"]!.Handlers["/"] = { Proxy: "http://127.0.0.1:8888" };
    assert.throws(() => serveAlreadyMatches(existing, "host.example.ts.net", 443, target));
    // A scalar or an unknown field is never a free port.
    assert.throws(() => serveAlreadyMatches(3, "host.example.ts.net", 443, target), /malformed/);
    assert.throws(() => serveAlreadyMatches({ Services: {} }, "host.example.ts.net", 443, target), /unsupported or malformed/);
  });

  it("serve_publishes_and_unpublishes_only_cupolas_route_through_t3", { timeout: 10_000 }, async () => {
    const tailnet = new FakeTailscale();
    const config: Config = { tunnel: "tailscale", httpsPort: 8444, listenAddr: "127.0.0.1:3777" };
    let recovering = 0;
    const identity = await tailscaleServe(tailnet.run, config, undefined, () => (recovering += 1));
    assert.deepStrictEqual(identity, { name: "host.example.ts.net", node: "node" });
    assert.strictEqual(recovering, 1);
    // T3's ensureTailscaleServe, on Cupola's port and loopback target, then read back.
    assert.deepStrictEqual(tailnet.mutations, [["serve", "--bg", "--https=8444", "http://127.0.0.1:3777"]]);
    // Already published: nothing changes.
    await tailscaleServe(tailnet.run, config, identity, () => assert.fail("no recovery"));
    assert.strictEqual(tailnet.mutations.length, 1);
    // T3's disableTailscaleServe takes down the `/` handler on that port, and only after a match.
    assert.isTrue(await tailscaleUnpublish(tailnet.run, config, true));
    assert.deepStrictEqual(tailnet.mutations[1], ["serve", "--https=8444", "--set-path=/", "off"]);
    assert.isFalse(await tailscaleUnpublish(tailnet.run, config, true));
    assert.strictEqual(tailnet.mutations.length, 2);
    // An IPv6 listener keeps its brackets in the target.
    await tailscaleServe(tailnet.run, { ...config, listenAddr: "[::1]:3777" }, identity, () => undefined);
    assert.deepStrictEqual(tailnet.mutations[2], ["serve", "--bg", "--https=8444", "http://[::1]:3777"]);
  });

  it("t3s_serve_commands_run_cupolas_tailscale_command", { timeout: 10_000 }, async () => {
    // TAILSCALE_BIN and TAILSCALE_SOCKET reach T3's ensureTailscaleServe, as they reach status reads.
    const root = temporary();
    try {
      const bin = NodePath.join(root, "tailscale");
      NodeFS.writeFileSync(
        bin,
        `#!/bin/sh
printf '%s\\n' "$*" >> "$(dirname "$0")/calls"
case "$*" in
  *'serve status --json') if [ -e "$(dirname "$0")/published" ]; then printf '%s' '${JSON.stringify({ TCP: { "443": { HTTPS: true } }, Web: { "host.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3777" } } } } })}'; else printf '{}'; fi ;;
  *'status --json') printf '%s' '{"BackendState":"Running","Self":{"ID":"node","DNSName":"host.example.ts.net."}}' ;;
  *'serve --bg --https=443 http://127.0.0.1:3777') touch "$(dirname "$0")/published" ;;
  *) exit 99 ;;
esac
`,
        { mode: 0o700 },
      );
      const run = tailscaleRunner({ PATH: process.env["PATH"], TAILSCALE_BIN: bin, TAILSCALE_SOCKET: "/run/test.sock" }, "linux");
      await tailscaleServe(run, { tunnel: "tailscale", listenAddr: "127.0.0.1:3777" }, undefined, () => undefined);
      const calls = NodeFS.readFileSync(NodePath.join(root, "calls"), "utf8").trim().split("\n");
      assert.include(calls, "--socket /run/test.sock serve --bg --https=443 http://127.0.0.1:3777");
      assert.isTrue(calls.every((call) => call.startsWith("--socket /run/test.sock ")));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  // Owner 2026-11-17 (S1): paired phones pinned the origin and reach it through this Serve mapping,
  // so moving to T3's package must leave both byte-identical for the same settings.
  it("the_published_origin_and_serve_mapping_are_unchanged_by_t3s_package", { timeout: 10_000 }, async () => {
    const identity = { name: "host.example.ts.net", node: "node" };
    const configs: ReadonlyArray<Config> = [
      { tunnel: "tailscale" },
      { tunnel: "tailscale", httpsPort: 443, listenAddr: "127.0.0.1:3777" },
      { tunnel: "tailscale", httpsPort: 8444, listenAddr: "127.0.0.1:3777" },
      { tunnel: "tailscale", httpsPort: 10000, listenAddr: "127.0.0.1:41234" },
      { tunnel: "tailscale", httpsPort: 8443, listenAddr: "[::1]:3777" },
    ];
    for (const config of configs) {
      const port = Number(config["httpsPort"] ?? 443);
      const listen = String(config["listenAddr"] ?? "127.0.0.1:3777");
      // Before: ServeIdentity::origin and `serve --bg --yes --https=<port> http://<listenAddr>`.
      const before = new FakeTailscale();
      const beforeOrigin = port === 443 ? `https://${identity.name}` : `https://${identity.name}:${port}`;
      assert.isTrue((await before.run(["serve", "--bg", "--yes", `--https=${port}`, `http://${listen}`])).ok);
      // After: the same settings through T3's package.
      const after = new FakeTailscale();
      await tailscaleServe(after.run, config, undefined, () => undefined);
      assert.strictEqual(identityOrigin(identity, config), beforeOrigin, JSON.stringify(config));
      assert.strictEqual(after.serveStatus(), before.serveStatus(), JSON.stringify(config));
      // And the mapping the old code would accept as its own is what T3 publishes.
      assert.isTrue(serveAlreadyMatches(JSON.parse(after.serveStatus()), identity.name, port, `http://${listen}`));
    }
  });

  it("serve_explains_why_tailscale_cannot_publish", { timeout: 10_000 }, async () => {
    const config: Config = { tunnel: "tailscale", httpsPort: 8444, listenAddr: "127.0.0.1:3777" };
    // T3's capability check: without HTTPS certificates `tailscale serve` would wait on a link.
    const noHttps = new FakeTailscale({ capabilities: { funnel: null } });
    const refused = await tailscaleServe(noHttps.run, config, undefined, () => assert.fail("no recovery")).then(
      () => assert.fail("published"),
      (error: unknown) => error,
    );
    assert.instanceOf(refused, TailscaleNotReady);
    assert.strictEqual((refused as TailscaleNotReady).message, "HTTPS certificates are turned off for this tailnet");
    assert.strictEqual(noHttps.mutations.length, 0);
    // A failed Serve is named from T3's label, never by quoting the CLI's output.
    const cases: ReadonlyArray<readonly [string, RegExp]> = [
      ["error: not logged in, tskey-auth-secret", /^Tailscale Serve could not publish Cupola: this computer is not signed in to Tailscale$/],
      ["access denied: tskey-auth-secret", /^Tailscale Serve could not publish Cupola: Tailscale does not let this account change Serve$/],
      ["something new tskey-auth-secret", /^Tailscale Serve could not publish Cupola \(tailscale exited with code 1\)$/],
    ];
    for (const [stderr, expected] of cases) {
      const failing = new FakeTailscale({ serveStderr: stderr });
      const error = await tailscaleServe(failing.run, config, undefined, () => undefined).then(
        () => assert.fail("published"),
        (thrown: unknown) => thrown as Error,
      );
      assert.match(error.message, expected);
      assert.notInclude(error.message, "tskey");
    }
    // Not installed at all.
    const missing: Runner = () => Promise.reject(Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" }));
    const absent = await tailscaleServe(missing, config, undefined, () => undefined).then(
      () => assert.fail("published"),
      (thrown: unknown) => thrown as Error,
    );
    assert.instanceOf(absent, TailscaleNotReady);
    assert.strictEqual(absent.message, "Tailscale is not installed");
  });

  it("tailscale_serve_needs_root_or_the_operator", () => {
    // Measured on Ubuntu 24.04 with Tailscale 1.104: a non-root user that is not the operator gets
    // "serve config denied" on every start.
    for (const prefs of [{}, { OperatorUser: "" }, { OperatorUser: "other" }]) {
      assert.throws(() => servePermission(prefs, "fresh"), /`sudo tailscale set --operator=fresh`/);
    }
    servePermission({ OperatorUser: "fresh" }, "fresh");
  });

  it("doctor_treats_a_missing_tailscale_as_optional_while_same_wifi_is_on", () => {
    const signedOut = () => tailscaleDoctorCheck({ error: new Error("signed out") }, () => undefined);
    const warned = optionalTailscale(signedOut(), true);
    assert.strictEqual(warned.status, "warning");
    assert.include(warned.summary, "same Wi-Fi");
    assert.isTrue(warned.fix?.startsWith("Needs the person:"));
    // Without the home network, Tailscale is the only way in.
    assert.strictEqual(optionalTailscale(signedOut(), false).status, "failed");
  });
});

describe("crates/wonderd/src/headless/main.rs: logs", () => {
  it("a host log over its limit is moved aside in place, and the open log keeps taking lines", () => {
    const directory = temporary();
    try {
      const path = NodePath.join(directory, "wonder.log");
      // The service manager's descriptor: opened for appending before the host starts, and kept.
      const held = NodeFS.openSync(path, "a", 0o600);
      NodeFS.writeSync(held, "old one\nold two\n");
      assert.isFalse(rotateHostLog(path, 1024), "under the limit: left alone");
      NodeFS.writeSync(held, `${"x".repeat(2048)}\n`);
      assert.isTrue(rotateHostLog(path, 1024));
      assert.deepStrictEqual(logTail(`${path}.1`, 3).lines.slice(0, 2), ["old one", "old two"]);
      assert.strictEqual(NodeFS.statSync(path).size, 0);
      NodeFS.writeSync(held, "new one\n");
      NodeFS.closeSync(held);
      // Nothing of the old log comes back, and no gap of zero bytes before the new line.
      assert.strictEqual(NodeFS.readFileSync(path, "utf8"), "new one\n");
      assert.isFalse(rotateHostLog(NodePath.join(directory, "missing.log"), 1024), "no log yet");
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("following_the_log_survives_bytes_that_are_not_text", () => {
    const directory = temporary();
    try {
      const path = NodePath.join(directory, "wonder.log");
      NodeFS.writeFileSync(path, Buffer.from([...Buffer.from("one "), 0xff, 0xfe, ...Buffer.from("\ntwo\nthree\n")]));
      const tail = logTail(path, 2);
      assert.deepStrictEqual(tail.lines, ["two", "three"]);
      assert.strictEqual(tail.offset, NodeFS.statSync(path).size);
      const state = { offset: tail.offset, carry: new Utf8Carry() };
      let output = "";
      const write = (text: string): void => {
        output += text;
      };
      followLog(path, state, write);
      assert.strictEqual(output, "");
      NodeFS.appendFileSync(path, Buffer.from([...Buffer.from("bad "), 0xff, ...Buffer.from(" then "), 0xc3]));
      followLog(path, state, write);
      NodeFS.appendFileSync(path, Buffer.from([0xa9, 0x0a]));
      followLog(path, state, write);
      followLog(path, state, write);
      assert.strictEqual(output, "bad \ufffd then \u00e9\n");
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("the_log_tail_reads_only_the_end_of_a_large_log", () => {
    const directory = temporary();
    try {
      const path = NodePath.join(directory, "wonder.log");
      const line = `${"x".repeat(1023)}\n`;
      const log = `${line.repeat(LOG_TAIL_BYTES / 1024 + 64)}last\n`;
      NodeFS.writeFileSync(path, log);
      const tail = logTail(path, 3);
      assert.strictEqual(tail.lines.at(-1), "last");
      assert.strictEqual(tail.lines.length, 3);
      assert.strictEqual(tail.offset, log.length);
      const all = logTail(path, Number.MAX_SAFE_INTEGER).lines;
      assert.isBelow(all.length, LOG_TAIL_BYTES / 1024 + 1);
      assert.isTrue(all.every((entry) => entry === "last" || entry.length === 1023));
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("headless_logs_show_the_latest_lines_oldest_first", () => {
    assert.deepStrictEqual(lastLines("a\nb\nc\n", 2), ["b", "c"]);
    assert.deepStrictEqual(lastLines("a\nb", 10), ["a", "b"]);
    assert.deepStrictEqual(lastLines("", 5), []);
    assert.deepStrictEqual(lastLines("a\n", 0), []);
  });
});

describe("crates/wonderd/src/headless/main.rs: service files", () => {
  it("headless_service_unit_quotes_paths_and_appends_to_the_host_log", () => {
    const unit = unitFile({ program: "/home/a b/.local/bin/cupola$x%", args: [] }, "/home/a b/.wonder/logs/wonder.log", [
      ["PATH", '/usr/bin:/home/a "b"/bin'],
    ]);
    assert.include(unit, 'ExecStart="/home/a b/.local/bin/cupola$$x%%" start --foreground\n');
    assert.include(unit, 'Environment="PATH=/usr/bin:/home/a \\"b\\"/bin"\n');
    assert.include(unit, "StandardOutput=append:/home/a b/.wonder/logs/wonder.log\n");
    assert.include(unit, "KillMode=mixed\n");
    assert.include(unit, "TimeoutStopSec=45\n");
    assert.include(unit, "WantedBy=default.target\n");
    assert.throws(() => unitFile({ program: "/x\ny", args: [] }, "/l", []));
    // The TypeScript CLI runs as this Node with its entry file: both words are quoted.
    const node = unitFile({ program: "/opt/node/bin/node", args: ["/opt/cupola/cli/src/main.ts"] }, "/l", []);
    assert.include(node, 'ExecStart="/opt/node/bin/node" "/opt/cupola/cli/src/main.ts" start --foreground\n');
  });

  it("a_moved_data_directory_moves_the_service_log", () => {
    const env = [["WONDER_DATA_DIR", "/home/a/.wonder"]] as const;
    const exe = { program: "/home/a/.local/bin/cupola", args: [] };
    const old = unitFile(exe, "/home/a/.wonder/logs/wonder.log", env);
    const moved = relocateUnit(old, "/home/a/.wonder", "/home/a/.cupola");
    // The service install of the new release writes this same unit.
    assert.strictEqual(moved, unitFile(exe, "/home/a/.cupola/logs/wonder.log", env));
    assert.isUndefined(relocateUnit(moved!, "/home/a/.wonder", "/home/a/.cupola"));
  });

  it("headless_update_points_a_pinned_service_at_the_switched_links", () => {
    const env = [["WONDER_DATA_DIR", "/home/a/.wonder"]] as const;
    const log = "/home/a/.wonder/logs/wonder.log";
    const link = { program: "/home/a/.local/bin/cupola", args: [] };
    const pinned = unitFile({ program: "/home/a/src/target/release/cupola", args: [] }, log, env);
    const fresh = unitFile(link, log, env);
    // The retargeted unit is the one `service install` writes from the link.
    assert.strictEqual(retargetUnit(pinned, link), fresh);
    assert.isUndefined(retargetUnit(fresh, link));
    assert.throws(() => retargetUnit("[Service]\nType=simple\n", link));
  });

  it("the_login_task_definition_reads_back_as_its_command_line", () => {
    // os_windows.rs: the XML this file writes gives back the same program and arguments.
    const program = { program: String.raw`C:\Users\A & B\AppData\Local\Programs\Cupola\node.exe`, args: [String.raw`C:\Users\A & B\cupola\cli\src\main.ts`] };
    const data = String.raw`C:\Users\A & B\AppData\Local\Wonder`;
    const action = parseTaskAction(serviceTaskXml(program, data, "S-1-5-21-1-2-3-1001"))!;
    assert.strictEqual(action.command, program.program);
    assert.strictEqual(action.arguments, `${quoteArgument(program.args[0]!)} start --data-dir ${quoteArgument(data)}`);
    assert.strictEqual(quoteArgument(String.raw`C:\a b\\`), String.raw`"C:\a b\\\\"`);
    assert.strictEqual(quoteArgument('say "hi"'), String.raw`"say \"hi\""`);
  });

  it("the_action_is_read_from_the_xml_in_any_language", () => {
    const task = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Settings><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>
  <Actions Context="Author"><Exec><Command>C:\\Users\\A &amp; B\\cupola.exe</Command><Arguments>start --data-dir &quot;C:\\Users\\A\\AppData\\Local\\Cupola&quot;</Arguments></Exec></Actions>
</Task>`;
    const action = parseTaskAction(task)!;
    assert.strictEqual(action.command, String.raw`C:\Users\A & B\cupola.exe`);
    assert.strictEqual(action.arguments, String.raw`start --data-dir "C:\Users\A\AppData\Local\Cupola"`);
    assert.strictEqual(commandLine(action), String.raw`C:\Users\A & B\cupola.exe start --data-dir "C:\Users\A\AppData\Local\Cupola"`);
    // windows_task.rs output_is_decoded_from_utf16_with_or_without_a_mark_and_from_utf8
    const utf16 = Buffer.from(task, "utf16le");
    for (const bytes of [Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]), utf16, Buffer.from(task)]) {
      assert.strictEqual(decodeOutput(bytes), task);
    }
  });

  it("a_task_without_an_exec_action_or_arguments", () => {
    assert.isUndefined(parseTaskAction("<Task><Actions/></Task>"));
    assert.strictEqual(commandLine(parseTaskAction("<Actions><Exec><Command>a.exe</Command></Exec></Actions>")!), "a.exe");
    // `ExecutionTimeLimit` must not be mistaken for `Exec`.
    assert.isUndefined(parseTaskAction("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
  });

  it("the_launch_agent_runs_the_supervisor_in_the_login_session", () => {
    const plist = launchAgentPlist({ program: "/opt/node", args: ["/Apps/A&B/main.ts"] }, "/Users/a/.cupola/logs/wonder.log", [["WONDER_DATA_DIR", "/Users/a/.cupola"]]);
    assert.include(plist, "<string>/opt/node</string><string>/Apps/A&amp;B/main.ts</string><string>start</string><string>--foreground</string>");
    assert.include(plist, "<key>WONDER_DATA_DIR</key><string>/Users/a/.cupola</string>");
    assert.include(plist, "<key>LimitLoadToSessionType</key><string>Aqua</string>");
    assert.include(plist, "<key>StandardErrorPath</key><string>/Users/a/.cupola/logs/wonder.log</string>");
  });
});

describe("crates/wonderd/src/headless/main.rs: settings", () => {
  it("the_data_folder_is_cupola_data_dir_then_wonder_data_dir_then_the_default", () => {
    // Every command names the data folder by its real path; macOS's temporary folder is behind a symlink.
    const home = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-paths-")));
    NodeFS.mkdirSync(NodePath.join(home, "real"));
    NodeFS.symlinkSync(NodePath.join(home, "real"), NodePath.join(home, "link"));
    try {
      const cases: ReadonlyArray<readonly [string, Record<string, string>, string]> = [
        ["CUPOLA_DATA_DIR wins", { CUPOLA_DATA_DIR: "/data/cupola", WONDER_DATA_DIR: "/data/wonder" }, "/data/cupola"],
        ["CUPOLA_DATA_DIR alone", { CUPOLA_DATA_DIR: "/data/cupola" }, "/data/cupola"],
        ["WONDER_DATA_DIR still works", { WONDER_DATA_DIR: "/data/wonder" }, "/data/wonder"],
        ["an empty CUPOLA_DATA_DIR is unset", { CUPOLA_DATA_DIR: "", WONDER_DATA_DIR: "/data/wonder" }, "/data/wonder"],
        ["a relative folder becomes absolute", { CUPOLA_DATA_DIR: "rel/data" }, NodePath.resolve("rel/data")],
        ["neither: ~/.cupola", {}, NodePath.join(home, ".cupola")],
        ["both empty: ~/.cupola", { CUPOLA_DATA_DIR: "", WONDER_DATA_DIR: "" }, NodePath.join(home, ".cupola")],
        ["a folder reached through a symlink is the real folder", { CUPOLA_DATA_DIR: NodePath.join(home, "link") }, NodePath.join(home, "real")],
        ["and so is one not made yet below a symlink", { CUPOLA_DATA_DIR: NodePath.join(home, "link", "new", "data") }, NodePath.join(home, "real", "new", "data")],
      ];
      for (const [name, env, data] of cases) {
        const paths = resolvePaths({ HOME: home, ...env }, "linux");
        assert.deepStrictEqual(paths, { data, state: NodePath.join(data, "headless") }, name);
      }
      // The service and the host's children get both names, so any reader finds the same folder.
      const service = serviceEnvironment({ CUPOLA_DATA_DIR: "/stale", WONDER_DATA_DIR: "/stale" }, "/data/cupola");
      assert.deepStrictEqual(
        service.filter(([key]) => key.endsWith("_DATA_DIR")),
        [["CUPOLA_DATA_DIR", "/data/cupola"], ["WONDER_DATA_DIR", "/data/cupola"]],
      );
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("home_network_choice_is_validated_and_survives_init", () => {
    const base = { tunnel: "tailscale", listenAddr: "127.0.0.1:3777" };
    const cases: ReadonlyArray<readonly [unknown, boolean]> = [
      [null, true],
      [{ enabled: true, port: 3778 }, true],
      [{ enabled: false, port: 1 }, true],
      [{ enabled: true, port: 0 }, false],
      [{ enabled: true, port: 65536 }, false],
      [{ enabled: "yes", port: 3778 }, false],
      [{ enabled: true }, false],
    ];
    for (const [home, ok] of cases) assert.strictEqual(valid({ ...base, homeNetwork: home }), ok, JSON.stringify(home));
    // A new setup serves the same Wi-Fi without `cupola lan on`; setting up again keeps a saved choice.
    const fresh = initConfig(undefined, { tunnel: "none", origin: "https://wonder.example" });
    assert.strictEqual(homePort(fresh, "linux"), 3778);
    assert.isUndefined(homePort(fresh, "win32"));
    const off = { ...fresh, homeNetwork: { enabled: false, port: 3778 } };
    assert.isUndefined(homePort(initConfig(off, {}), "linux"));
    assert.deepStrictEqual(initConfig(off, {})["origin"], "https://wonder.example");
    // A new tunnel drops the address routed for the old one.
    assert.strictEqual(initConfig(off, { tunnel: "tailscale" })["origin"], null);
  });

  it("listener_and_origin_are_private_and_unambiguous", () => {
    const config: Record<string, unknown> = { tunnel: "none", origin: "https://host.example", listenAddr: "127.0.0.1:3777" };
    assert.isTrue(valid(config));
    for (const listen of ["0.0.0.0:3777", "[::]:3777", "100.64.0.1:3777", "localhost:3777", "127.0.0.1:0"]) {
      assert.isFalse(valid({ ...config, listenAddr: listen }), listen);
    }
    assert.isTrue(valid({ ...config, listenAddr: "[::1]:3777" }));
    for (const origin of ["http://host.example", "https://user@host.example", "https://host.example/path", "https://host.example?query", "https://host.example/#fragment"]) {
      assert.isFalse(valid({ ...config, origin }), origin);
    }
    config["origin"] = "https://host.example:8444";
    // Extra browser extensions the owner trusts: exact Chrome IDs only.
    assert.isUndefined(extensionIds(config));
    config["extensionIds"] = ["abcdefghijklmnopabcdefghijklmnop", "ponmlkjihgfedcbaponmlkjihgfedcba"];
    assert.isTrue(valid(config));
    assert.strictEqual(extensionIds(config), "abcdefghijklmnopabcdefghijklmnop,ponmlkjihgfedcbaponmlkjihgfedcba");
    for (const ids of ["abcdefghijklmnopabcdefghijklmnop", ["*"], ["chrome-extension://abcdefghijklmnopabcdefghijklmnop"]]) {
      assert.isFalse(valid({ ...config, extensionIds: ids }), JSON.stringify(ids));
    }
  });
});
