// @effect-diagnostics nodeBuiltinImport:off -- holds a real port, as another program would, and runs the command itself.
/**
 * `cupola status` on the same Wi-Fi route: the origins the host serves, or why it serves none. The
 * owner's first try: an older host held the home port, and status listed the default port as if it
 * were served.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Lan } from "@cupola/module-lan";
import { assert, describe, it } from "@effect/vitest";

import { agentChecks, agentLines, homeNetworkStatus, hostChecks } from "../src/commands.ts";
import { resolvePaths } from "../src/paths.ts";
import { chosenHelper, startedFrom } from "../src/permissions.ts";

const LOOPBACK = Lan.parseIp("127.0.0.1")!;

/** Another program on a port of `LOOPBACK`, standing in for a home address. */
async function holdPort(): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const server = NodeNet.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { port: address.port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describe("cupola status: the same Wi-Fi route", () => {
  it("names the origins the host serves", async () => {
    const host = { routes: [{ kind: "tailscale", origin: "https://a.example.ts.net" }, { kind: "home", origin: "https://192.168.1.20:3778" }] };
    assert.deepStrictEqual(await homeNetworkStatus(3778, host, [LOOPBACK]), {
      port: 3778,
      serving: ["https://192.168.1.20:3778"],
      problem: null,
    });
  });

  it("says the port is taken by another program when the host could not bind it", async () => {
    const held = await holdPort();
    try {
      const status = await homeNetworkStatus(held.port, { routes: [] }, [LOOPBACK]);
      assert.deepStrictEqual(status.serving, []);
      assert.strictEqual(
        status.problem,
        `port ${held.port} is in use by another program, such as an older Cupola host still running. Quit it; the host tries again every 30 seconds.`,
      );
    } finally {
      await held.close();
    }
    // Freed: nothing holds it, the host has not bound it yet.
    const freed = await homeNetworkStatus(held.port, { routes: [] }, [LOOPBACK]);
    assert.strictEqual(freed.problem, "not listening yet. The host tries again every 30 seconds.");
  });

  it("says so when the computer has no private address", async () => {
    const status = await homeNetworkStatus(3778, { routes: [] }, []);
    assert.include(status.problem ?? "", "no private network address");
  });

  it("does not guess while the host does not answer", async () => {
    assert.deepStrictEqual(await homeNetworkStatus(3778, undefined, [LOOPBACK]), { port: 3778, serving: [], problem: null });
  });
});

// LIVE-CHECK-2 finding 4: status and doctor said Claude was missing while Claude took work. Both
// now repeat the host's own `host.providers` (T3's providers), one line an agent.
describe("cupola status and its --check: the agents the host reports", () => {
  const providers = {
    checked: true,
    providers: [
      { id: "codex", name: "Codex", enabled: true, ready: false, version: null, detail: "Sign in to Codex on this computer." },
      { id: "claudeAgent", name: "Claude", enabled: true, ready: true, version: "2.1.0", detail: null },
      { id: "cursor", name: "Cursor", enabled: false, ready: false, version: null, detail: "Cursor is disabled in Cupola settings." },
    ],
  };

  it("status names each agent turned on and counts the rest", () => {
    assert.deepStrictEqual(agentLines(providers), [
      "Agents:   Codex: not ready. Sign in to Codex on this computer.",
      "          Claude 2.1.0: ready",
      "          1 more turned off",
    ]);
    assert.deepStrictEqual(agentLines({ checked: false, providers: [] }), ["Agents:   still being checked"]);
    // A host that does not answer `host.providers` says nothing of its agents.
    assert.deepStrictEqual(agentLines(undefined), []);
  });

  it("status --check is ok when an agent is ready and names the ones that are not", () => {
    assert.deepStrictEqual(agentChecks(providers), [
      { id: "providers", status: "ok", summary: "Agents ready: Claude", fix: null, fixCommand: null },
      // Only the person can sign in: there is no command for an agent to run.
      { id: "providers", status: "warning", summary: "Codex is not ready", fix: "Sign in to Codex on this computer.", fixCommand: null },
    ]);
    // Still checking, or no answer: the check falls back to the programs on PATH.
    assert.strictEqual(agentChecks({ checked: false, providers: [] }), undefined);
    assert.strictEqual(agentChecks(undefined), undefined);
  });
});

describe("cupola for an agent: one JSON object per command, on a computer never set up", () => {
  const CLI = NodePath.resolve(import.meta.dirname, "../src/main.ts");

  it("answers status, names the fix for every refusal, and helps per command", { timeout: 120_000 }, () => {
    // The real path: that is how every command names the data folder.
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-agent-")));
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, CUPOLA_DATA_DIR: NodePath.join(root, "data") };
    const cli = (args: ReadonlyArray<string>) => NodeChild.spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
    const json = (args: ReadonlyArray<string>): Record<string, unknown> => JSON.parse(cli(["--json", ...args]).stdout) as Record<string, unknown>;
    try {
      // Not set up and stopped is an answer, not a failure.
      const stopped = cli(["--json", "status"]);
      assert.strictEqual(stopped.status, 0, stopped.stderr);
      assert.deepInclude(JSON.parse(stopped.stdout), { initialized: false, state: "stopped", running: false, supervisorPid: null, logPath: NodePath.join(root, "data", "logs", "wonder.log") });
      // --check fails it, and each failed check carries the command that fixes it.
      const checked = cli(["--json", "status", "--check", "--logs", "5"]);
      assert.strictEqual(checked.status, 1);
      const report = JSON.parse(checked.stdout) as { ok: boolean; checks: ReadonlyArray<Record<string, unknown>>; logs: ReadonlyArray<string> };
      assert.isFalse(report.ok);
      assert.deepStrictEqual(report.logs, []);
      assert.deepInclude(report.checks.find((check) => check["id"] === "initialized"), { status: "failed", fixCommand: "cupola setup" });
      assert.deepInclude(report.checks.find((check) => check["id"] === "running"), { status: "warning", fixCommand: "cupola start" });

      // Refusals: {error: {code, message, fix?, retryable?}} on stdout, a sentence on stderr without --json.
      const refusals: ReadonlyArray<readonly [ReadonlyArray<string>, number, Record<string, unknown>]> = [
        [["pair"], 1, { code: "not_set_up", fix: "cupola setup" }],
        [["frobnicate"], 2, { code: "unknown_command", fix: "cupola --help" }],
        [["status", "--sideways"], 2, { code: "usage", fix: "cupola status --help" }],
        [["setup", "--lan", "maybe"], 2, { code: "usage" }],
      ];
      for (const [args, exit, error] of refusals) {
        const ran = cli(["--json", ...args]);
        assert.strictEqual(ran.status, exit, args.join(" "));
        const answer = JSON.parse(ran.stdout) as { error: Record<string, unknown> };
        assert.deepInclude(answer.error, error, args.join(" "));
        assert.isString(answer.error["message"]);
        assert.strictEqual(cli(args).stderr, `cupola: ${String(answer.error["message"])}\n`);
      }

      for (const command of ["setup", "start", "stop", "status", "pair", "allow", "update"]) {
        assert.include(cli([command, "--help"]).stdout, `usage: cupola ${command}`);
        assert.include(String(json(["help", command])["usage"]), `usage: cupola ${command}`);
      }
      assert.deepStrictEqual(json(["--version"]), json(["version"]));

      // `setup` twice: the second run changes nothing. The old `init` and `doctor` still answer, and say what replaced them.
      assert.deepInclude(json(["setup", "--tunnel", "none", "--origin", "https://host.example.invalid", "--lan", "off"]), { created: true, changed: true, running: false, restarted: false });
      assert.deepInclude(json(["setup", "--tunnel", "none", "--origin", "https://host.example.invalid", "--lan", "off"]), { created: false, changed: false });
      const init = cli(["--json", "init"]);
      assert.deepInclude(JSON.parse(init.stdout), { dataDir: NodePath.join(root, "data"), tunnel: "none", changed: false });
      assert.strictEqual(init.stderr, "cupola: `cupola init` is now `cupola setup`; the old name stops working in the next release.\n");
      const doctor = cli(["--json", "doctor"]);
      assert.isTrue((JSON.parse(doctor.stdout) as { ok: boolean }).ok);
      assert.include(doctor.stderr, "is now `cupola status --check`");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});

// PAR-03 (owner 2026-11-24): control failed on a Mac and nothing on it said why. With computer sharing
// on, status --check asks the computer helper for Screen Recording and Accessibility, and a missing
// grant fails with the command that fixes it (the Rust host's `permission_checks`).
describe("cupola status --check on a Mac with computer sharing on: the helper's permissions", () => {
  const CLI = NodePath.resolve(import.meta.dirname, "../src/main.ts");

  it("fails computer-accessibility with `cupola permissions grant` when the helper says no", { timeout: 120_000 }, async () => {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-permissions-")));
    const helper = NodePath.join(root, "helper");
    // The helper's `--permissions` answer: Screen Recording granted, Accessibility not.
    NodeFS.writeFileSync(helper, `#!/bin/sh\n[ "$1" = --permissions ] || exit 2\necho '{"screenRecording":true,"accessibility":false}'\n`, { mode: 0o755 });
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, CUPOLA_DATA_DIR: NodePath.join(root, "data"), WONDER_COMPUTER_USE_BIN: helper };
    const setup = (computer: string) =>
      NodeChild.spawnSync(process.execPath, [CLI, "--json", "setup", "--tunnel", "none", "--origin", "https://host.example.invalid", "--lan", "off", computer], { env, encoding: "utf8", timeout: 60_000 });
    try {
      assert.strictEqual(setup("--computer").status, 0);
      const checks = await hostChecks(resolvePaths(env), env, "darwin", undefined);
      const computer = checks.filter((check) => check.id.startsWith("computer-"));
      assert.deepStrictEqual(
        computer.map((check) => [check.id, check.status, check.fixCommand]),
        [
          ["computer-screen-recording", "ok", null],
          ["computer-accessibility", "failed", "cupola permissions grant"],
        ],
      );
      const accessibility = computer[1]!;
      assert.include(accessibility.summary, "devices can view this computer but not control it");
      assert.include(accessibility.fix ?? "", "Run `cupola permissions grant`, then turn on Cupola in System Settings → Privacy & Security → Accessibility");

      // Computer sharing off: no computer checks.
      assert.strictEqual(setup("--no-computer").status, 0);
      assert.isFalse((await hostChecks(resolvePaths(env), env, "darwin", undefined)).some((check) => check.id.startsWith("computer-")));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  // W18-FIX-PERMISSIONS-WORDING (owner 2026-11-25): in a terminal of Cupola's own host, the inherited
  // WONDER_COMPUTER_USE_BIN (the app's relay) sent the check past Cupola.app, and the answer read
  // "allowed for Cupola at /Applications/Cupola.app, the app this command was started from (not Cupola.app)".
  it("names Cupola.app or another program, never both, and asks through the app despite its own helper", { timeout: 10_000 }, () => {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-permissions-")));
    const app = NodePath.join(root, "Cupola.app");
    const relay = NodePath.join(app, "Contents", "Helpers", "cupola-computer-helper");
    try {
      NodeFS.mkdirSync(NodePath.join(app, "Contents", "Resources", "host"), { recursive: true });
      NodeFS.mkdirSync(NodePath.dirname(relay), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(app, "Contents", "Resources", "host", "cli.mjs"), "");
      NodeFS.writeFileSync(relay, "");
      const macApp = { path: app, bundleId: "com.saimun.wonder.cli-staging", launcher: NodePath.join(app, "Contents", "MacOS", "cupola") };

      // The host's own helper is not a chosen one: the check goes through Cupola.app.
      assert.isUndefined(chosenHelper({ WONDER_COMPUTER_USE_BIN: relay }, macApp));
      assert.strictEqual(chosenHelper({ WONDER_COMPUTER_USE_BIN: "/opt/helper" }, macApp), "/opt/helper");
      assert.strictEqual(chosenHelper({ WONDER_COMPUTER_USE_BIN: relay }, undefined), relay);

      // Started under Cupola.app: macOS answered for Cupola.app, and the sentence says only that.
      const underCupola = startedFrom(macApp.launcher);
      assert.match(underCupola, new RegExp(`^Cupola( \\S+)? at ${app.replaceAll(".", "\\.")}`));
      assert.notInclude(underCupola, "not Cupola.app");
      // Started from another app or program: that one, and never Cupola.app's identity.
      assert.strictEqual(
        startedFrom("/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"),
        "Terminal at /System/Applications/Utilities/Terminal.app, the app this command was started from (not Cupola.app)",
      );
      assert.strictEqual(startedFrom("/usr/sbin/sshd"), "/usr/sbin/sshd, the program this command was started from (not Cupola.app)");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
