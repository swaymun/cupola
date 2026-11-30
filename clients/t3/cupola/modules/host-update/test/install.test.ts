// @effect-diagnostics nodeBuiltinImport:off -- the progress file is plain files on disk, as install.ts writes it.
// @effect-diagnostics globalDate:off -- the progress file carries wall-clock times, as the updater and host write them.
/**
 * Install update from a device (src/install.ts, updateRoute.ts): the progress file the updater and
 * the host share across the restart, and who may start an update. The update itself (download,
 * restart, the host coming back on the new release) is proven with real releases by
 * clients/chrome/tests/browser/update-install.spec.ts and cli/pack/acceptance/update.sh.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as RpcCore from "@cupola/module-rpc-core";
import { makeTestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";

import {
  ALREADY_UPDATING,
  Install,
  layerUpdateRoute,
  NOT_A_RELEASE,
} from "../src/index.ts";

const feed = "http://127.0.0.1:9/";
/** A feed that offers 2.0.7 with notes beside its manifest. */
const fetcher = async () =>
  new Response(JSON.stringify({ version: "2.0.7", notes: "notes/2.0.7.html", artifacts: {} }), { status: 200, headers: { "content-type": "application/json" } });

const scratch = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-install-test-"));

describe("install progress", () => {
  it("an updater whose process is gone before an end failed, and the file says so", () => {
    const dir = scratch();
    try {
      const file = Install.progressPath(dir);
      // A pid no process has: the kernel's own limit is far below this.
      Install.writeProgress(file, { step: "downloading", from: "2.0.6", to: "2.0.7", pid: 2 ** 30, at: Date.now() });
      const told = Install.currentProgress(file);
      assert.deepStrictEqual({ ...told, at: 0 }, { step: "failed", from: "2.0.6", to: "2.0.7", reason: Install.STOPPED_REASON, at: 0 });
      assert.strictEqual(Install.readProgress(file)?.step, "failed");
      assert.isFalse(Install.updating(file));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("one on its way is told and blocks another; an end is told for half an hour", () => {
    const dir = scratch();
    try {
      const file = Install.progressPath(dir);
      Install.writeProgress(file, { step: "restarting", from: "2.0.6", to: "2.0.7", pid: process.pid, at: Date.now() });
      assert.isTrue(Install.updating(file));
      const at = Date.now();
      Install.writeProgress(file, { step: "done", from: "2.0.6", to: "2.0.7", at });
      assert.strictEqual(Install.currentProgress(file, at + 29 * 60_000)?.step, "done");
      assert.isUndefined(Install.currentProgress(file, at + 31 * 60_000));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the updater's own refusal is the `--json` error line's message", () => {
    const dir = scratch();
    try {
      const log = NodePath.join(dir, "update.log");
      NodeFS.writeFileSync(log, `noise\n${JSON.stringify({ error: { code: "x", message: "This Cupola was not installed from a release." } })}\n`);
      assert.strictEqual(Install.lastError(log), "This Cupola was not installed from a release.");
      NodeFS.writeFileSync(log, "plain words\n\n");
      assert.strictEqual(Install.lastError(log), "plain words");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("under a systemd service the updater runs in a scope of its own, so stopping the service does not end it", () => {
    const base = { dataDir: "/d", from: "2.0.6", cli: "/r/lib/cli.mjs", node: "/r/node" };
    assert.deepStrictEqual(Install.updaterCommand({ ...base, env: {}, platform: "linux" }), { program: "/r/node", args: ["/r/lib/cli.mjs", "update", "--json"] });
    const scoped = Install.updaterCommand({ ...base, env: { INVOCATION_ID: "abc" }, platform: "linux" });
    assert.strictEqual(scoped.program, "systemd-run");
    assert.deepStrictEqual(scoped.args.slice(0, 4), ["--user", "--scope", "--quiet", "--collect"]);
    assert.deepStrictEqual(scoped.args.slice(-4), ["/r/node", "/r/lib/cli.mjs", "update", "--json"]);
    assert.strictEqual(Install.updaterCommand({ ...base, env: { INVOCATION_ID: "abc" }, platform: "darwin" }).program, "/r/node");
  });
});

describe("POST /api/v1/host/update/install", () => {
  it("a caller with no session is refused; a source checkout has nothing to install", async () => {
    const host = await makeTestHost({ modules: [RpcCore.layer, layerUpdateRoute({ CUPOLA_UPDATE_URL: feed }, fetcher, undefined)] });
    try {
      const remote = await host.request({ method: "POST", path: "/api/v1/host/update/install", body: "{}" });
      assert.isTrue(remote.status >= 400 && remote.status < 500, String(remote.status));
      const source = await host.owner("POST", "/api/v1/host/update/install", {});
      assert.strictEqual(source.status, 409);
      assert.strictEqual(source.text, NOT_A_RELEASE);
      const entry = await host.owner("GET", "/api/v1/host/update");
      assert.deepInclude(entry.json as object, { development: true, canInstall: false, progress: null });
    } finally {
      await host.close();
    }
  });

  it("a release names its notes and the update on its way, and refuses a second one", async () => {
    const host = await makeTestHost({ modules: [RpcCore.layer, layerUpdateRoute({ CUPOLA_UPDATE_URL: feed }, fetcher, "2.0.6")] });
    try {
      const file = Install.progressPath(host.config.dataDir);
      Install.writeProgress(file, { step: "downloading", from: "2.0.6", to: "2.0.7", pid: process.pid, at: Date.now() });
      const entry = await host.owner("GET", "/api/v1/host/update");
      assert.deepInclude(entry.json as object, {
        version: "2.0.6",
        latestVersion: "2.0.7",
        available: true,
        notes: `${feed}notes/2.0.7.html`,
        canInstall: true,
      });
      assert.strictEqual((entry.json as { progress: { step: string } }).progress.step, "downloading");
      const second = await host.owner("POST", "/api/v1/host/update/install", {});
      assert.strictEqual(second.status, 409);
      assert.strictEqual(second.text, ALREADY_UPDATING);
    } finally {
      await host.close();
    }
  });
});
