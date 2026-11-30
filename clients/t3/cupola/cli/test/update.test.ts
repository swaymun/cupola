// @effect-diagnostics nodeBuiltinImport:off -- real release folders, links and processes on disk.
/**
 * `cupola update` against a release feed on loopback (updateFeed.ts): the check, the verified
 * download, the switch to the new release and its restart, and the way back when the new release
 * does not come up. Real archives, links, receipts and host processes; the host control is the
 * fake host's (the real one goes through the supervisor, checked live on a Boat box).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { CliError, type Paths } from "../src/paths.ts";
import { findInstallation, type Installation, update, type UpdateArgs, type UpdateContext, updateText } from "../src/update.ts";
import { type Feed, fakeRelease, install, type Installed, startFeed } from "./updateFeed.ts";

const UPDATE: UpdateArgs = { check: false, yes: false, rollback: false };

async function withFeed<T>(run: (feed: Feed, scratch: string) => Promise<T>): Promise<T> {
  const scratch = NodeFS.mkdtempSync(NodePath.join(process.env["TMPDIR"] ?? "/tmp", "cupola-feed-"));
  const feed = await startFeed(scratch);
  try {
    return await run(feed, scratch);
  } finally {
    await feed.close();
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

const context = (installed: Installed, current: string, startMs = 5_000): UpdateContext => {
  const paths: Paths = { data: NodePath.join(installed.scratch, "data"), state: NodePath.join(installed.scratch, "data/headless") };
  const cliMain = NodePath.join(installed.prefix, "versions", current, "lib/cli.mjs");
  return {
    installation: findInstallation(cliMain, installed.env, paths, undefined, "linux"),
    current,
    env: installed.env,
    host: installed.host,
    print: () => {},
    json: true,
    startMs,
  };
};

const linkTarget = (installed: Installed) => NodeFS.readlinkSync(installed.link);
const releaseDir = (installed: Installed, version: string) => NodePath.join(installed.prefix, "versions", version);

async function rejects(promise: Promise<unknown>): Promise<CliError> {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, CliError);
    return error as CliError;
  }
  assert.fail("expected the update to fail");
}

describe("cupola update: Cupola's own releases from its feed", () => {
  it("--check names the newer release and changes nothing", () =>
    withFeed(async (feed) => {
      feed.publish("0.9.1");
      const installed = install("0.9.0", feed.url);
      try {
        const output = await update({ ...UPDATE, check: true }, context(installed, "0.9.0"));
        assert.deepInclude(output, { current: "0.9.0", latest: "0.9.1", updateAvailable: true, installed: false, channel: "stable" });
        assert.deepStrictEqual(updateText({ ...UPDATE, check: true }, output), [
          "Cupola 0.9.1 is available (this is 0.9.0). Install it with `cupola update`.",
        ]);
        assert.deepStrictEqual(feed.requests, ["/stable.json"]);
        assert.strictEqual(linkTarget(installed), NodePath.join(releaseDir(installed, "0.9.0"), "bin/cupola"));
        assert.isFalse(NodeFS.existsSync(releaseDir(installed, "0.9.1")));
      } finally {
        await installed.cleanup();
      }
    }));

  it("an install already on the newest release is up to date", () =>
    withFeed(async (feed) => {
      feed.publish("0.9.0");
      const installed = install("0.9.0", undefined, { running: false });
      try {
        // CUPOLA_UPDATE_URL wins over the receipt (which names no feed here).
        const ctx = context(installed, "0.9.0");
        const output = await update(UPDATE, { ...ctx, env: { ...ctx.env, CUPOLA_UPDATE_URL: feed.url } });
        assert.deepInclude(output, { latest: "0.9.0", updateAvailable: false, installed: false });
        assert.deepStrictEqual(updateText(UPDATE, output), ["Cupola 0.9.0 is up to date."]);
      } finally {
        await installed.cleanup();
      }
    }));

  it("installs the verified release, restarts the host on it and keeps the previous one", () =>
    withFeed(async (feed) => {
      feed.publish("0.9.1");
      const installed = install("0.9.0", feed.url);
      try {
        assert.include(installed.hostProgram(), "/versions/0.9.0/bin/host");
        const output = await update(UPDATE, context(installed, "0.9.0"));
        assert.deepInclude(output, { latest: "0.9.1", updateAvailable: true, installed: true, restarted: true, rolledBack: false, previous: "0.9.0" });
        const command = NodePath.join(releaseDir(installed, "0.9.1"), "bin/cupola");
        assert.strictEqual(linkTarget(installed), command);
        assert.deepInclude(installed.receipt(), {
          version: "0.9.1",
          targets: { cupola: command },
          previous: NodePath.join(releaseDir(installed, "0.9.0"), "bin/cupola"),
        });
        // The host was asked first (no --yes), then runs the new release.
        assert.deepStrictEqual(installed.host.prepared, [false]);
        assert.include(installed.hostProgram(), "/versions/0.9.1/bin/host");
        assert.includeMembers(installed.calls(), ["0.9.1 version --json", "0.9.1 start", "0.9.1 status --json"]);
        // The previous release stays for going back; the download and staging are gone.
        assert.isTrue(NodeFS.existsSync(releaseDir(installed, "0.9.0")));
        assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(installed.prefix, "versions")).sort(), ["0.9.0", "0.9.1"]);
        assert.deepStrictEqual(feed.requests, ["/stable.json", `/cupola-0.9.1-linux-${process.arch}.tar.gz`]);
      } finally {
        await installed.cleanup();
      }
    }));

  it("a service-run host is restarted through the new release's `service install`", () =>
    withFeed(async (feed) => {
      feed.publish("0.9.1");
      const installed = install("0.9.0", feed.url, { service: true });
      try {
        const output = await update({ ...UPDATE, yes: true }, context(installed, "0.9.0"));
        assert.isTrue(output.restarted);
        assert.deepStrictEqual(installed.host.prepared, [true]);
        assert.include(installed.calls(), "0.9.1 service install");
        assert.notInclude(installed.calls(), "0.9.1 start");
      } finally {
        await installed.cleanup();
      }
    }));

  it("a download that does not match its published SHA-256 changes nothing", () =>
    withFeed(async (feed) => {
      feed.publish("0.9.1", { sha256: "0".repeat(64) });
      const installed = install("0.9.0", feed.url);
      try {
        const error = await rejects(update(UPDATE, context(installed, "0.9.0")));
        assert.include(error.message, "did not match its published SHA-256, so nothing changed");
        assert.strictEqual(linkTarget(installed), NodePath.join(releaseDir(installed, "0.9.0"), "bin/cupola"));
        assert.strictEqual(installed.receipt()["version"], "0.9.0");
        assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(installed.prefix, "versions")), ["0.9.0"]);
        // The host was never asked to pause, and still runs.
        assert.deepStrictEqual(installed.host.prepared, []);
        assert.include(installed.hostProgram(), "/versions/0.9.0/bin/host");
      } finally {
        await installed.cleanup();
      }
    }));

  it("a release whose host does not come up is rolled back to the one before", () =>
    withFeed(async (feed) => {
      feed.publish("0.9.2", { broken: true });
      const installed = install("0.9.0", feed.url);
      try {
        const error = await rejects(update(UPDATE, context(installed, "0.9.0", 2_000)));
        assert.include(error.message, "Cupola 0.9.2 did not come up (it did not start within 2 seconds)");
        assert.include(error.message, "went back to the release before. Cupola 0.9.0 runs again.");
        const command = NodePath.join(releaseDir(installed, "0.9.0"), "bin/cupola");
        assert.strictEqual(linkTarget(installed), command);
        assert.deepInclude(installed.receipt(), { version: "0.9.0", targets: { cupola: command } });
        assert.notProperty(installed.receipt(), "previous");
        assert.include(installed.hostProgram(), "/versions/0.9.0/bin/host");
        assert.isFalse(NodeFS.existsSync(releaseDir(installed, "0.9.2")));
        assert.includeMembers(installed.calls(), ["0.9.2 start", "0.9.0 start"]);
      } finally {
        await installed.cleanup();
      }
    }));

  it("--rollback goes back to the kept release, and an update goes forward again", () =>
    withFeed(async (feed) => {
      feed.publish("0.9.1");
      const installed = install("0.9.0", feed.url);
      try {
        await update(UPDATE, context(installed, "0.9.0"));
        const back = await update({ ...UPDATE, rollback: true }, context(installed, "0.9.1"));
        assert.deepInclude(back, { latest: "0.9.0", installed: true, restarted: true });
        assert.deepStrictEqual(updateText({ ...UPDATE, rollback: true }, back), ["Went back to Cupola 0.9.0 (was 0.9.1). The host is running again."]);
        assert.strictEqual(linkTarget(installed), NodePath.join(releaseDir(installed, "0.9.0"), "bin/cupola"));
        assert.deepInclude(installed.receipt(), { version: "0.9.0", previous: NodePath.join(releaseDir(installed, "0.9.1"), "bin/cupola") });
        assert.include(installed.hostProgram(), "/versions/0.9.0/bin/host");
        const forward = await update(UPDATE, context(installed, "0.9.0"));
        assert.deepInclude(forward, { latest: "0.9.1", installed: true, restarted: true });
        assert.include(installed.hostProgram(), "/versions/0.9.1/bin/host");
      } finally {
        await installed.cleanup();
      }
    }));

  it("--version installs exactly that release, and --channel nightly is remembered", () =>
    withFeed(async (feed) => {
      feed.publish("0.9.1");
      feed.publish("0.9.3-nightly.1", { channel: "nightly" });
      const installed = install("0.9.0", feed.url, { running: false });
      try {
        const exact = await update({ ...UPDATE, version: "0.9.1" }, context(installed, "0.9.0"));
        assert.deepInclude(exact, { latest: "0.9.1", installed: true, restarted: false });
        assert.strictEqual(installed.receipt()["channel"], "stable");
        const nightly = await update({ ...UPDATE, channel: "nightly" }, context(installed, "0.9.1"));
        assert.deepInclude(nightly, { latest: "0.9.3-nightly.1", installed: true, channel: "nightly" });
        assert.strictEqual(installed.receipt()["channel"], "nightly");
        // Older releases than the one kept are removed.
        assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(installed.prefix, "versions")).sort(), ["0.9.1", "0.9.3-nightly.1"]);
      } finally {
        await installed.cleanup();
      }
    }));

  it("a source checkout or a CLI outside the receipt's releases is not updated", () => {
    const installed = install("0.9.0", undefined, { running: false });
    try {
      const paths: Paths = { data: installed.scratch, state: installed.scratch };
      assert.throws(() => findInstallation("/src/cupola/cli/src/main.ts", installed.env, paths, undefined), /not the release/);
      assert.throws(
        () => findInstallation("/src/cupola/cli/src/main.ts", { HOME: installed.scratch, CUPOLA_INSTALL_DIR: NodePath.join(installed.scratch, "none") }, paths, undefined),
        /not installed from a release/,
      );
    } finally {
      void installed.cleanup();
    }
  });
});

describe("cupola update: the Mac app is swapped whole", () => {
  /** A fake Cupola.app: `Contents/MacOS/cupola` is the fake release's command. */
  const fakeApp = (into: string, version: string, broken = false): string => {
    const release = fakeRelease(NodePath.join(into, `build-${version}`), version, { broken });
    const app = NodePath.join(into, `app-${version}`, "Cupola.app");
    NodeFS.mkdirSync(NodePath.join(app, "Contents"), { recursive: true });
    NodeFS.renameSync(NodePath.join(release, "bin"), NodePath.join(app, "Contents", "MacOS"));
    return app;
  };

  it("--rollback puts the kept app back in place and starts it; a kept app that fails is undone", async () => {
    const installed = install("0.9.1", undefined, { running: false });
    try {
      const applications = NodePath.join(installed.scratch, "Applications");
      NodeFS.mkdirSync(applications);
      const app = NodePath.join(applications, "Cupola.app");
      NodeFS.renameSync(fakeApp(installed.scratch, "0.9.1"), app);
      const keep = NodePath.join(installed.scratch, "data/headless/previous/Cupola.app");
      NodeFS.mkdirSync(NodePath.dirname(keep), { recursive: true });
      NodeFS.renameSync(fakeApp(installed.scratch, "0.9.0"), keep);
      NodeFS.writeFileSync(NodePath.join(installed.state, "calls"), "");
      const installation: Installation = { kind: "app", app, bundleId: "com.saimun.wonder", keep };
      const ctx: UpdateContext = { ...context(installed, "0.9.1"), installation };
      // The app's host runs, as its LaunchAgent started it.
      await update({ ...UPDATE, rollback: true }, { ...ctx, host: { ...installed.host, serviceInstalled: async () => true } });
      assert.include(installed.hostProgram(), `${app}/Contents/MacOS/host`);
      assert.include(installed.calls(), "0.9.0 start --json");
      assert.include(NodeFS.readFileSync(NodePath.join(app, "Contents/MacOS/cupola"), "utf8"), '"version":"0.9.0"');
      assert.include(NodeFS.readFileSync(NodePath.join(keep, "Contents/MacOS/cupola"), "utf8"), '"version":"0.9.1"');

      // Now the kept app (0.9.1) is broken: going "back" to it fails and 0.9.0 stays.
      NodeFS.writeFileSync(NodePath.join(keep, "Contents/MacOS/host"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const error = await rejects(update({ ...UPDATE, rollback: true }, { ...ctx, current: "0.9.0", startMs: 2_000 }));
      assert.include(error.message, "Cupola 0.9.1 did not come up");
      assert.include(error.message, "went back to the app before. Cupola 0.9.0 runs again.");
      assert.include(NodeFS.readFileSync(NodePath.join(app, "Contents/MacOS/cupola"), "utf8"), '"version":"0.9.0"');
      assert.include(installed.hostProgram(), `${app}/Contents/MacOS/host`);
      // The kept app is still there (it was not ours to delete).
      assert.isTrue(NodeFS.existsSync(NodePath.join(keep, "Contents/MacOS/cupola")));
    } finally {
      await installed.cleanup();
    }
  });
});
