// @effect-diagnostics nodeBuiltinImport:off -- the managed folders, stand-in binaries and a stand-in download are on disk and loopback.
/**
 * The relay's own `cloudflared` (src/cloudflared.ts, after T3 Code v0.1.9's pinned relay client):
 * asked first, downloaded from a stand-in release server on this box, checked against its
 * checksum, kept when the owner already has one, and swapped to a newer release without a gap.
 * Nothing is downloaded from the internet.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as Managed from "../src/cloudflared.ts";
import * as Relay from "../src/relay.ts";
import {
  alive,
  downloadServer,
  type Downloads,
  fakeCloudflared,
  GRANT,
  LABEL,
  lines,
  manager,
  sha256,
  type Stub,
  stubWorker,
  tempDir,
  token,
  until,
  untilReady,
  versionedCloudflared,
} from "./helpers.ts";

const { platform, arch } = process;
const PINNED = Managed.PINNED_VERSION;

const remove = (dir: string): void => NodeFs.rmSync(dir, { recursive: true, force: true });
const managedPath = (dir: string, version: string): string =>
  NodePath.join(Managed.managedRoot(dir), version, `${platform}-${arch}`, Managed.executableName(platform));
const viewOf = <E>(result: Result.Result<Relay.RelayView, E>): Relay.RelayView =>
  Result.isSuccess(result) ? result.success : assert.fail(`expected a view, got ${JSON.stringify(result.failure)}`);
const answer = (relay: Relay.Manager, install: boolean): Promise<Relay.CloudflaredView> =>
  Effect.runPromise(relay.answerCloudflared(install));
const cloudflaredOf = (relay: Relay.Manager): Promise<Relay.CloudflaredView> => Effect.runPromise(relay.cloudflared);
const statusIs = (dir: string, state: Relay.RelayState) =>
  until(() => assert.strictEqual(Relay.readStatus(dir).state, state, JSON.stringify(Relay.readStatus(dir))));

/** A data folder, a relay service handing out tokens, a stand-in release of `bytes` and an empty `PATH` folder. */
async function setup(bytes: Uint8Array, checksum = sha256(bytes), archive: Managed.ReleaseAsset["archive"] = "binary") {
  const dir = tempDir();
  const bin = NodePath.join(dir, "bin");
  NodeFs.mkdirSync(bin);
  const stub: Stub = await stubWorker([token("token-one"), token("token-two"), token("token-three")]);
  const downloads: Downloads = await downloadServer(bytes);
  const install = { platform, arch, asset: { url: downloads.url, sha256: checksum, archive } };
  const { relay, close } = await manager(dir, Relay.Cloudflared.search([bin]), stub.base, install);
  const turnOn = async () => {
    viewOf(await Effect.runPromise(Effect.result(relay.setAllowed(true))));
    viewOf(await Effect.runPromise(Effect.result(relay.enable(GRANT, LABEL))));
  };
  const cleanup = async () => {
    await Effect.runPromise(relay.shutdown);
    await close();
    await stub.close();
    await downloads.close();
    remove(dir);
  };
  return { dir, bin, stub, downloads, relay, turnOn, cleanup };
}

describe("the relay's own cloudflared (after T3 Code's pinned relay client)", () => {
  /**
   * No cloudflared anywhere: the relay asks one plain question and downloads nothing until the
   * owner answers; yes downloads the pinned release into the data folder and the tunnel starts.
   */
  it("asks before downloading, then installs the pinned release and starts the tunnel", async () => {
    const dir0 = tempDir();
    const record = NodePath.join(dir0, "runs.log");
    const t = await setup(Buffer.from(versionedCloudflared(PINNED, record)));
    try {
      await t.turnOn();
      await statusIs(t.dir, "unavailable");
      assert.strictEqual(Relay.readStatus(t.dir).detail, Relay.CLOUDFLARED_QUESTION);
      assert.isTrue(Relay.readStatus(t.dir).enabled, "the address is kept for the retry");
      const asked = await cloudflaredOf(t.relay);
      assert.strictEqual(asked.state, "needed");
      assert.strictEqual(asked.question, Relay.CLOUDFLARED_QUESTION);
      assert.strictEqual(asked.version, PINNED);
      assert.deepStrictEqual(t.downloads.requests, [], "nothing is downloaded before the owner answers");

      await answer(t.relay, true);
      await untilReady(t.dir);
      const installed = managedPath(t.dir, PINNED);
      assert.strictEqual(NodeFs.statSync(installed).mode & 0o777, 0o755);
      assert.deepStrictEqual(t.downloads.requests, ["GET /cloudflared"]);
      assert.match(lines(record)[0]!, new RegExp(`^start ${PINNED} \\d+$`));
      assert.deepStrictEqual(JSON.parse(NodeFs.readFileSync(NodePath.join(t.dir, Managed.ANSWER_FILE), "utf8")), { answer: "install" });
      assert.strictEqual(NodeFs.statSync(NodePath.join(t.dir, Managed.ANSWER_FILE)).mode & 0o777, 0o600);
      assert.deepStrictEqual(await cloudflaredOf(t.relay), {
        state: "ready",
        source: "managed",
        version: PINNED,
        question: undefined,
        detail: undefined,
      });
      // Answering again finds the pinned copy and downloads nothing.
      assert.strictEqual((await answer(t.relay, true)).state, "ready");
      assert.strictEqual(t.downloads.requests.length, 1);
      assert.deepStrictEqual(
        NodeFs.readdirSync(NodePath.dirname(installed)),
        [Managed.executableName(platform)],
        "no staging folder is left behind",
      );
    } finally {
      await t.cleanup();
      remove(dir0);
    }
  });

  it("refuses a download whose checksum does not match and installs nothing", async () => {
    const dir0 = tempDir();
    const record = NodePath.join(dir0, "runs.log");
    const bytes = Buffer.from(versionedCloudflared(PINNED, record));
    const t = await setup(bytes, sha256("something else"));
    try {
      await t.turnOn();
      await statusIs(t.dir, "unavailable");
      await answer(t.relay, true);
      await until(() => assert.strictEqual(t.downloads.requests.length, 1));
      await until(() => assert.strictEqual(Relay.readStatus(t.dir).state, "unavailable"));
      await until(() => assert.isFalse(Effect.runSync(t.relay.running), "the supervisor stopped"));
      const status = Relay.readStatus(t.dir);
      assert.strictEqual(
        status.detail,
        Relay.installFailedMessage("the download does not match the checksum Cupola expects, so it was not installed"),
      );
      assert.isFalse(NodeFs.existsSync(managedPath(t.dir, PINNED)), "nothing is put in place");
      assert.deepStrictEqual(NodeFs.readdirSync(NodePath.dirname(managedPath(t.dir, PINNED))), [], "the refused bytes are removed");
      assert.isFalse(NodeFs.existsSync(record), "the refused binary never ran");
      const shown = await cloudflaredOf(t.relay);
      assert.strictEqual(shown.state, "failed");
      assert.strictEqual(shown.question, Relay.CLOUDFLARED_QUESTION, "the owner can try again");
    } finally {
      await t.cleanup();
      remove(dir0);
    }
  });

  it("keeps a cloudflared the owner installed: nothing is asked or downloaded", async () => {
    const t = await setup(Buffer.from("never served"));
    try {
      const { record } = fakeCloudflared(t.bin, undefined);
      await t.turnOn();
      await untilReady(t.dir);
      assert.strictEqual(lines(record).length, 1);
      assert.deepStrictEqual(t.downloads.requests, []);
      assert.isFalse(NodeFs.existsSync(Managed.managedRoot(t.dir)));
      assert.deepStrictEqual(await cloudflaredOf(t.relay), {
        state: "ready",
        source: "path",
        version: undefined,
        question: undefined,
        detail: undefined,
      });
    } finally {
      await t.cleanup();
    }
  });

  it("a no answer downloads nothing and says how to install it by hand", async () => {
    const t = await setup(Buffer.from("never served"));
    try {
      await t.turnOn();
      await statusIs(t.dir, "unavailable");
      const shown = await answer(t.relay, false);
      assert.strictEqual(shown.state, "declined");
      assert.strictEqual(shown.detail, Relay.NO_CLOUDFLARED_MESSAGE);
      assert.strictEqual(Relay.readStatus(t.dir).detail, Relay.NO_CLOUDFLARED_MESSAGE);
      // The next start does not ask again.
      viewOf(await Effect.runPromise(Effect.result(t.relay.setAllowed(true))));
      await until(() => assert.strictEqual(t.stub.requests.length, 2));
      await until(() => assert.isFalse(Effect.runSync(t.relay.running)));
      assert.strictEqual(Relay.readStatus(t.dir).detail, Relay.NO_CLOUDFLARED_MESSAGE);
      assert.deepStrictEqual(t.downloads.requests, []);
    } finally {
      await t.cleanup();
    }
  });

  it("an earlier yes stands: a relay starting with no cloudflared downloads it without asking again", async () => {
    const dir0 = tempDir();
    const record = NodePath.join(dir0, "runs.log");
    const t = await setup(Buffer.from(versionedCloudflared(PINNED, record)));
    try {
      await Effect.runPromise(Relay.writeAnswer(t.dir, "install"));
      await t.turnOn();
      await untilReady(t.dir);
      assert.deepStrictEqual(t.downloads.requests, ["GET /cloudflared"]);
      assert.strictEqual(t.stub.requests.length, 1, "installed within the first connect");
      assert.isTrue(NodeFs.existsSync(managedPath(t.dir, PINNED)));
    } finally {
      await t.cleanup();
      remove(dir0);
    }
  });

  it("unpacks a .tgz release (macOS) before checking it", async () => {
    const dir0 = tempDir();
    const record = NodePath.join(dir0, "runs.log");
    const packed = NodePath.join(dir0, "pack");
    NodeFs.mkdirSync(packed);
    NodeFs.writeFileSync(NodePath.join(packed, "cloudflared"), versionedCloudflared(PINNED, record), { mode: 0o755 });
    // Packed as `./cloudflared`, a member name a match on `cloudflared` alone would miss.
    NodeChildProcess.execFileSync("tar", ["-czf", NodePath.join(dir0, "cloudflared.tgz"), "-C", packed, "."]);
    const t = await setup(NodeFs.readFileSync(NodePath.join(dir0, "cloudflared.tgz")), undefined, "tgz");
    try {
      await answer(t.relay, true);
      await until(() => assert.isTrue(NodeFs.existsSync(managedPath(t.dir, PINNED))));
      await t.turnOn();
      await untilReady(t.dir);
      assert.strictEqual(t.downloads.requests.length, 1, "consented before the relay was on: installed in the background");
    } finally {
      await t.cleanup();
      remove(dir0);
    }
  });

  /**
   * T3's no-gap swap: a host running an older managed release fetches the pinned one, starts it
   * beside the old one on the same token and stops the old one only after the new one registered.
   * Older releases except the newest of them are then pruned.
   */
  it("swaps an older managed release for the pinned one without a gap", async () => {
    const dir0 = tempDir();
    const record = NodePath.join(dir0, "runs.log");
    const t = await setup(Buffer.from(versionedCloudflared(PINNED, record, { registerAfterS: 0.5 })));
    try {
      const old = managedPath(t.dir, "2025.9.1");
      const oldest = managedPath(t.dir, "2025.6.1");
      for (const path of [old, oldest]) {
        NodeFs.mkdirSync(NodePath.dirname(path), { recursive: true });
        NodeFs.writeFileSync(path, versionedCloudflared(NodePath.basename(NodePath.dirname(NodePath.dirname(path))), record), { mode: 0o755 });
      }
      await t.turnOn();
      const oldPid = await until(() => {
        const started = lines(record).find((line) => line.startsWith("registered 2025.9.1 "));
        return Number(started?.split(" ")[2] ?? assert.fail("the old release never registered"));
      });
      await untilReady(t.dir);
      // The record as it was at the first poll that found the old connector gone (a registration is
      // recorded before it is announced, so the new one's must already be there), and the relay's
      // state at every poll until then.
      const states = new Set<string>();
      let atDeath: ReadonlyArray<string> | undefined;
      await until(() => {
        states.add(Relay.readStatus(t.dir).state);
        if (atDeath === undefined && !alive(oldPid)) atDeath = lines(record);
        assert.isDefined(atDeath, "the old release still runs");
      });
      assert.isTrue(
        atDeath!.some((line) => line.startsWith(`registered ${PINNED} `)),
        `the old release was stopped before the new one registered: ${JSON.stringify(atDeath)}`,
      );
      assert.deepStrictEqual([...states], ["ready"]);
      assert.deepStrictEqual(
        lines(record).map((line) => line.split(" ").slice(0, 2).join(" ")),
        ["start 2025.9.1", "registered 2025.9.1", `start ${PINNED}`, `registered ${PINNED}`],
      );
      assert.strictEqual(t.stub.requests.length, 1, "the swap needs no new token");
      await until(() => assert.isFalse(NodeFs.existsSync(NodePath.join(Managed.managedRoot(t.dir), "2025.6.1"))));
      assert.isTrue(NodeFs.existsSync(old), "the newest older release is kept for a rollback");
      assert.strictEqual((await cloudflaredOf(t.relay)).version, PINNED);
    } finally {
      await t.cleanup();
      remove(dir0);
    }
  });

  it("keeps the running release when the replacement exits before registering", async () => {
    const dir0 = tempDir();
    const record = NodePath.join(dir0, "runs.log");
    const t = await setup(Buffer.from(versionedCloudflared(PINNED, record, { exitBeforeRegistering: true })));
    try {
      const old = managedPath(t.dir, "2025.9.1");
      NodeFs.mkdirSync(NodePath.dirname(old), { recursive: true });
      NodeFs.writeFileSync(old, versionedCloudflared("2025.9.1", record), { mode: 0o755 });
      await t.turnOn();
      await until(() => assert.isTrue(lines(record).some((line) => line.startsWith(`exit ${PINNED} `))));
      const oldPid = Number(lines(record).find((line) => line.startsWith("registered 2025.9.1 "))!.split(" ")[2]);
      assert.isTrue(alive(oldPid), "the old release keeps the relay up");
      assert.strictEqual(Relay.readStatus(t.dir).state, "ready");
      assert.strictEqual(t.stub.requests.length, 1);
    } finally {
      await t.cleanup();
      remove(dir0);
    }
  });
});
