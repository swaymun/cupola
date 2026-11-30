// @effect-diagnostics nodeBuiltinImport:off -- runs the real CLI and the launcher Chrome would run, in a throwaway home.
/**
 * The native messaging host Cupola for Chrome asks where Cupola listens (src/chromeNative.ts;
 * W18-CHROME-FIND-MOVED-HOST). The contract the extension relies on (worker/host/native.ts): who may
 * call it (only Cupola's extension IDs), the framing Chrome speaks, and the answer's shape. Chrome
 * itself running it is clients/chrome/tests/browser/find-moved-host.spec.ts.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { State } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";

import { CHROME_NATIVE_HOST, frame, manifestFolders, nativeHome } from "../src/chromeNative.ts";

const CLI = NodePath.resolve(import.meta.dirname, "../src/main.ts");

/** Runs the launcher as Chrome does (the caller's origin as its argument) with `input` on stdin; returns the decoded answer. */
function ask(launcher: string, input: Buffer): unknown {
  const run = NodeChild.spawnSync(launcher, [`chrome-extension://${State.CUPOLA_EXTENSION_ID}/`], { input, timeout: 30_000 });
  assert.strictEqual(run.status, 0, run.stderr.toString());
  const length = run.stdout.readUInt32LE(0);
  assert.strictEqual(run.stdout.length, 4 + length, "one framed answer and nothing else on stdout");
  return JSON.parse(run.stdout.subarray(4).toString("utf8"));
}

describe("Cupola for Chrome's native messaging host", () => {
  it("is registered by setup for Cupola's extension only, and answers where each Cupola listens", { timeout: 120_000 }, () => {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-chrome-native-")));
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, XDG_CONFIG_HOME: NodePath.join(root, ".config") };
    const cli = (data: string, args: ReadonlyArray<string>) =>
      NodeChild.spawnSync(process.execPath, [CLI, ...args], { env: { ...env, CUPOLA_DATA_DIR: data }, encoding: "utf8", timeout: 60_000 });
    try {
      const moved = NodePath.join(root, "moved");
      const set = cli(moved, ["setup", "--listen", "127.0.0.1:3790", "--tunnel", "none", "--origin", "https://computer.example.ts.net"]);
      assert.strictEqual(set.status, 0, set.stderr);

      // Chrome's manifest, in Chrome's own folder: stdio, this host's name, and only Cupola's extension may call it.
      const folders = manifestFolders(env);
      assert.isAbove(folders.length, 0);
      const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(folders[0]!, `${CHROME_NATIVE_HOST}.json`), "utf8")) as Record<string, unknown>;
      const launcher = NodePath.join(nativeHome(env), "cupola-chrome");
      assert.deepStrictEqual(manifest, {
        name: CHROME_NATIVE_HOST,
        description: "Tells Cupola for Chrome where Cupola listens on this computer",
        path: launcher,
        type: "stdio",
        allowed_origins: State.builtInExtensionIds().map((id) => `chrome-extension://${id}/`),
      });
      // Nothing for a browser that is not on this computer.
      assert.isFalse(NodeFS.existsSync(NodePath.join(root, ".config", "chromium")));

      // A stopped host is still an answer: Cupola is installed here, and where it listens.
      assert.deepStrictEqual(ask(launcher, frame({ t: "where" })), { t: "where", hosts: [{ address: "http://127.0.0.1:3790", running: false }] });

      // A second Cupola set up here (its own folder and port) is answered first; both are named.
      const other = NodePath.join(root, "other");
      assert.strictEqual(cli(other, ["setup", "--listen", "127.0.0.1:3791", "--tunnel", "none", "--origin", "https://computer.example.ts.net"]).status, 0);
      assert.deepStrictEqual(ask(launcher, frame({ t: "where" })), {
        t: "where",
        hosts: [
          { address: "http://127.0.0.1:3791", running: false },
          { address: "http://127.0.0.1:3790", running: false },
        ],
      });
      // An owner's own extension ID (extensionIds in config.json) may call it too.
      const extra = "abcdefghijklmnopabcdefghijklmnop";
      const configPath = NodePath.join(other, "headless", "config.json");
      NodeFS.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(NodeFS.readFileSync(configPath, "utf8")), extensionIds: [extra] }));
      assert.strictEqual(cli(other, ["setup"]).status, 0);
      const widened = JSON.parse(NodeFS.readFileSync(NodePath.join(folders[0]!, `${CHROME_NATIVE_HOST}.json`), "utf8")) as { allowed_origins: Array<string> };
      assert.include(widened.allowed_origins, `chrome-extension://${extra}/`);

      // A folder removed since answers nothing; anything but the one question is refused.
      NodeFS.rmSync(other, { recursive: true, force: true });
      assert.deepStrictEqual(ask(launcher, frame({ t: "where" })), { t: "where", hosts: [{ address: "http://127.0.0.1:3790", running: false }] });
      assert.deepStrictEqual(ask(launcher, frame({ t: "start" })), { error: "unknown request" });
      const oversized = Buffer.alloc(4);
      oversized.writeUInt32LE(1 << 20, 0);
      assert.deepStrictEqual(ask(launcher, oversized), { error: "no request" });
      assert.deepStrictEqual(ask(launcher, Buffer.alloc(0)), { error: "no request" });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
