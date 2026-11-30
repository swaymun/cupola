// @effect-diagnostics nodeBuiltinImport:off -- real archives and release folders on disk.
/**
 * Cupola's release feed (src/release.ts) and the host's update entry (src/updateRoute.ts):
 * crates/wonderd/src/headless/main.rs `version_key`, `trusted_url`, the feed's redirects and
 * format, the release's own SHA256SUMS, and archive paths.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { State } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";

import { DEFAULT_FEED, feedOf, newer, readRelease, targetOf, trustedUrl, unpack, UpdateError, verifySums } from "../src/release.ts";
import { entryFor, makeLatest } from "../src/updateRoute.ts";

const scratch = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-release-"));

/** A fetch that answers from a table of addresses, and records what it was asked. */
const table = (answers: Record<string, () => Response>) => {
  const asked: Array<string> = [];
  const fetcher = async (input: string) => {
    asked.push(input);
    const answer = answers[input];
    return answer === undefined ? new Response(null, { status: 404 }) : answer();
  };
  return { asked, fetcher };
};

const MANIFEST = { version: "0.9.1", artifacts: { "linux-x86_64": { url: "cupola-0.9.1-linux-x64.tar.gz", sha256: "a".repeat(64) } } };

describe("Cupola's release feed", () => {
  it("orders versions as the Rust updater does", () => {
    assert.isTrue(newer("1.2.10", "1.2.9"));
    assert.isTrue(newer("1.0.0", "1.0.0-rc.1"));
    assert.isTrue(newer("1.0.0-rc.2", "1.0.0-rc.1"));
    assert.isTrue(newer("1.0.1", "1.0"));
    assert.isFalse(newer("1.0.0", "1.0.0+build.2"));
    assert.isFalse(newer("0.9.0", "0.10.0"));
    assert.isFalse(newer("1.0.0-rc.1", "1.0.0"));
  });

  it("takes releases over HTTPS, or plain HTTP from this computer only", () => {
    trustedUrl(new URL("https://github.com/swaymun/cupola/releases/latest/download/"));
    trustedUrl(new URL("http://127.0.0.1:8123/feed/"));
    trustedUrl(new URL("http://localhost/"));
    assert.throws(() => trustedUrl(new URL("http://example.com/feed/")), UpdateError, /must use HTTPS/);
    assert.throws(() => trustedUrl(new URL("https://user:pass@example.com/")), UpdateError, /credentials/);
  });

  it("reads the feed from the setting, else the receipt, else the public release folder", () => {
    assert.strictEqual(feedOf({ CUPOLA_UPDATE_URL: "http://127.0.0.1:9/f" }, { feed: "https://example.com/r/" }).href, "http://127.0.0.1:9/f/");
    assert.strictEqual(feedOf({ WONDER_UPDATE_URL: "https://example.com/w" }, undefined).href, "https://example.com/w/");
    assert.strictEqual(feedOf({}, { feed: "https://example.com/r" }).href, "https://example.com/r/");
    assert.strictEqual(feedOf({}, undefined).href, DEFAULT_FEED);
    assert.throws(() => feedOf({ CUPOLA_UPDATE_URL: "http://feed.example/" }, undefined), /must use HTTPS/);
    assert.strictEqual(targetOf("linux", "x64"), "linux-x86_64");
    assert.strictEqual(targetOf("darwin", "arm64"), "macos-aarch64");
    assert.strictEqual(targetOf("win32", "x64"), "windows-x86_64");
  });

  it("follows a redirect only to a trusted address, and resolves the artifact against the manifest", async () => {
    const feed = new URL("https://releases.example/latest/");
    const ok = table({
      "https://releases.example/latest/stable.json": () => new Response(null, { status: 302, headers: { location: "/v0.9.1/stable.json" } }),
      "https://releases.example/v0.9.1/stable.json": () => Response.json(MANIFEST),
    });
    const release = await readRelease(feed, { channel: "stable" }, "linux-x86_64", ok.fetcher);
    assert.strictEqual(release.version, "0.9.1");
    assert.strictEqual(release.artifact?.url.href, "https://releases.example/latest/cupola-0.9.1-linux-x64.tar.gz");
    assert.strictEqual((await readRelease(feed, { channel: "stable" }, "macos-aarch64", ok.fetcher)).artifact, undefined);

    const downgraded = table({
      "https://releases.example/latest/stable.json": () => new Response(null, { status: 302, headers: { location: "http://releases.example/stable.json" } }),
    });
    try {
      await readRelease(feed, { channel: "stable" }, "linux-x86_64", downgraded.fetcher);
      assert.fail("a redirect to plain HTTP was followed");
    } catch (error) {
      assert.match((error as Error).message, /must use HTTPS/);
    }
    assert.deepStrictEqual(downgraded.asked, ["https://releases.example/latest/stable.json"]);
  });

  it("refuses a manifest for another version, and a feed that is not a release", async () => {
    const feed = new URL("https://releases.example/");
    const other = table({ "https://releases.example/versions/0.9.2.json": () => Response.json(MANIFEST) });
    await readRelease(feed, { version: "0.9.2" }, "linux-x86_64", other.fetcher).then(
      () => assert.fail("accepted"),
      (error: Error) => assert.match(error.message, /does not match the requested version/),
    );
    const html = table({ "https://releases.example/stable.json": () => new Response("<html>") });
    await readRelease(feed, { channel: "stable" }, "linux-x86_64", html.fetcher).then(
      () => assert.fail("accepted"),
      (error: Error) => assert.match(error.message, /not a release/),
    );
    await readRelease(feed, { version: "../x" }, "linux-x86_64", html.fetcher).then(
      () => assert.fail("accepted"),
      (error: Error) => assert.match(error.message, /not a Cupola version/),
    );
  });

  it("a release counts only when every file matches SHA256SUMS and every file is listed", () => {
    const root = scratch();
    try {
      NodeFS.mkdirSync(NodePath.join(root, "bin"));
      NodeFS.writeFileSync(NodePath.join(root, "bin/cupola"), "#!/bin/sh\n");
      NodeFS.writeFileSync(NodePath.join(root, "SHA256SUMS"), `${"0".repeat(64)}  bin/cupola\n`);
      assert.throws(() => verifySums(root), /bin\/cupola differs/);
      const sum = NodeChild.execFileSync("sha256sum", ["bin/cupola"], { cwd: root, encoding: "utf8" });
      NodeFS.writeFileSync(NodePath.join(root, "SHA256SUMS"), sum);
      verifySums(root);
      NodeFS.writeFileSync(NodePath.join(root, "bin/extra"), "x");
      assert.throws(() => verifySums(root), /bin\/extra is not in the release's SHA256SUMS/);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("unpacks into its own folder and refuses paths or links that leave it", () => {
    const dir = scratch();
    try {
      NodeFS.mkdirSync(NodePath.join(dir, "src/cupola-1/bin"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "src/cupola-1/bin/cupola"), "x");
      NodeChild.execFileSync("tar", ["-czf", NodePath.join(dir, "good.tar.gz"), "-C", NodePath.join(dir, "src"), "cupola-1"]);
      assert.strictEqual(unpack(NodePath.join(dir, "good.tar.gz"), NodePath.join(dir, "out"), "linux"), NodePath.join(dir, "out/cupola-1"));

      NodeFS.symlinkSync("/etc/passwd", NodePath.join(dir, "src/cupola-1/escape"));
      NodeChild.execFileSync("tar", ["-czf", NodePath.join(dir, "link.tar.gz"), "-C", NodePath.join(dir, "src"), "cupola-1"]);
      assert.throws(() => unpack(NodePath.join(dir, "link.tar.gz"), NodePath.join(dir, "out-link"), "linux"), /links outside itself/);

      // The member name itself steps out of the archive. GNU tar's --transform is not on macOS tar,
      // so the fixture is written with Python's tarfile, which both platforms have.
      NodeChild.execFileSync("python3", [
        "-c",
        "import io, sys, tarfile\npath, name = sys.argv[1], sys.argv[2]\ndata = b'x'\ninfo = tarfile.TarInfo(name)\ninfo.size = len(data)\nwith tarfile.open(path, 'w:gz') as tar:\n    tar.addfile(info, io.BytesIO(data))\n",
        NodePath.join(dir, "dots.tar.gz"),
        "../bin/cupola",
      ]);
      assert.throws(() => unpack(NodePath.join(dir, "dots.tar.gz"), NodePath.join(dir, "out-dots"), "linux"), /Unsafe release archive path/);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the host's update entry (GET /api/v1/host/update)", () => {
  it("names the newest release once per hour, and no newest release when the feed cannot be read", async () => {
    const dir = scratch();
    try {
      const env = { HOME: dir, CUPOLA_UPDATE_URL: "https://releases.example/" };
      const feed = table({ "https://releases.example/stable.json": () => Response.json(MANIFEST) });
      const latest = makeLatest(env, "0.9.0", feed.fetcher);
      assert.deepStrictEqual(await latest(), { version: "0.9.0", latestVersion: "0.9.1", available: true, command: "cupola update", notes: null });
      await latest();
      assert.deepStrictEqual(feed.asked, ["https://releases.example/stable.json"]);

      const down = makeLatest(env, "0.9.1", async () => {
        throw new TypeError("fetch failed");
      });
      assert.deepStrictEqual(await down(), { version: "0.9.1", latestVersion: null, available: false, command: "cupola update" });
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The owner's capture (2026-11-20): "Cupola 1.0.259 is available. This computer runs Cupola 0.1.0".
  it("offers a release only when it is later than this host's own: never an older or equal one", async () => {
    const dir = scratch();
    try {
      const env = { HOME: dir, CUPOLA_UPDATE_URL: "https://releases.example/" };
      const feedAt = (version: string) => table({ "https://releases.example/stable.json": () => Response.json({ version, artifacts: {} }) }).fetcher;
      const entry = (current: string, feed: string) => entryFor(env, current, feedAt(feed))();
      // The public feed still ends at the Rust host's last release.
      assert.deepStrictEqual(await entry("2.0.6", "1.0.259"), { version: "2.0.6", latestVersion: "1.0.259", available: false, command: "cupola update", notes: null });
      assert.deepStrictEqual(await entry("2.0.6", "2.0.6"), { version: "2.0.6", latestVersion: "2.0.6", available: false, command: "cupola update", notes: null });
      assert.deepStrictEqual(await entry("2.0.6", "2.0.7"), { version: "2.0.6", latestVersion: "2.0.7", available: true, command: "cupola update", notes: null });
      assert.deepStrictEqual(await entry("1.0.259", "2.0.6"), { version: "1.0.259", latestVersion: "2.0.6", available: true, command: "cupola update", notes: null });
      assert.isFalse((await entry("2.0.10", "2.0.9")).available);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a host run from a source checkout is no release: it reads no feed and is offered nothing", async () => {
    const dir = scratch();
    try {
      const feed = table({ "https://releases.example/stable.json": () => Response.json({ version: "1.0.259", artifacts: {} }) });
      const entry = await entryFor({ HOME: dir, CUPOLA_UPDATE_URL: "https://releases.example/" }, undefined, feed.fetcher)();
      assert.deepStrictEqual(entry, { version: State.RELEASE_VERSION, latestVersion: null, available: false, command: "cupola update", development: true });
      assert.deepStrictEqual(feed.asked, []);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
