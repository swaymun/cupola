// @effect-diagnostics nodeBuiltinImport:off -- throwaway home folders on disk.
/**
 * The tests of crates/wonderd/src/data_home.rs `mod tests`, each under its Rust name.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  accountIn,
  defaultDir,
  lockFile,
  MOVE_MARKER,
  moveLegacy,
  prepare,
  WONDER_MOVE_MARKER,
} from "../src/dataHome.ts";

const tempHome = (): string => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-home-"));

function wonderHome(): readonly [string, string] {
  const home = tempHome();
  const legacy = NodePath.join(home, ".wonder");
  NodeFS.mkdirSync(NodePath.join(legacy, "headless"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(legacy, "host-key"), "key");
  NodeFS.writeFileSync(NodePath.join(legacy, "host-installation-id"), "id\n");
  NodeFS.writeFileSync(NodePath.join(legacy, "headless/config.json"), "{}");
  return [home, legacy];
}

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);
const fails = async <A, E>(effect: Effect.Effect<A, E>): Promise<boolean> =>
  Exit.isFailure(await Effect.runPromiseExit(effect));
const isSymlink = (path: string): boolean => {
  try {
    return NodeFS.lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};
const exists = (path: string): boolean => NodeFS.existsSync(path);
const read = (path: string): string => NodeFS.readFileSync(path, "utf8");

describe("crates/wonderd/src/data_home.rs mod tests", () => {
  it("a_fresh_home_uses_cupola", async () => {
    const home = tempHome();
    assert.strictEqual(defaultDir(home), NodePath.join(home, ".cupola"));
    assert.strictEqual(await run(moveLegacy(home)), NodePath.join(home, ".cupola"));
    assert.isFalse(exists(NodePath.join(home, ".wonder")));
  });

  it("the_move_keeps_every_file_and_links_the_old_name", async () => {
    const [home, legacy] = wonderHome();
    assert.strictEqual(defaultDir(home), legacy);
    const target = await run(moveLegacy(home));
    assert.strictEqual(target, NodePath.join(home, ".cupola"));
    assert.isTrue(NodeFS.lstatSync(target).isDirectory());
    assert.isTrue(isSymlink(legacy));
    assert.strictEqual(read(NodePath.join(target, "host-key")), "key");
    // The previous release finds the same files under the old name.
    assert.strictEqual(read(NodePath.join(legacy, "host-installation-id")), "id\n");
    assert.isFalse(exists(NodePath.join(target, WONDER_MOVE_MARKER)));
    assert.strictEqual(defaultDir(home), target);
    assert.strictEqual(await run(moveLegacy(home)), target);
  });

  it("a_running_host_keeps_its_directory_until_it_stops", async () => {
    const [home, legacy] = wonderHome();
    const host = await lockFile(NodePath.join(legacy, "headless/supervisor.lock"));
    assert.isDefined(host, "the test holds the supervisor lock");
    try {
      assert.strictEqual(await run(moveLegacy(home)), legacy);
      assert.isFalse(isSymlink(legacy));
      assert.isFalse(exists(NodePath.join(home, ".cupola")));
    } finally {
      await host!.release();
    }
    assert.strictEqual(await run(moveLegacy(home)), NodePath.join(home, ".cupola"));
  });

  it("an_interrupted_move_finishes_its_link", async () => {
    const [home, legacy] = wonderHome();
    NodeFS.writeFileSync(NodePath.join(legacy, WONDER_MOVE_MARKER), "");
    NodeFS.renameSync(legacy, NodePath.join(home, ".cupola"));
    assert.strictEqual(defaultDir(home), NodePath.join(home, ".cupola"));
    await run(moveLegacy(home));
    assert.isTrue(isSymlink(legacy));
    assert.isFalse(exists(NodePath.join(home, ".cupola", WONDER_MOVE_MARKER)));
  });

  it("an_interrupted_mac_app_move_survives_the_wonder_move", async () => {
    // An older release moved the Mac app's directory to ~/.wonder and stopped before linking
    // the old name.
    const [home, legacy] = wonderHome();
    const old = NodePath.join(home, "Library/Application Support/Wonder");
    NodeFS.mkdirSync(NodePath.dirname(old), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(legacy, MOVE_MARKER), "");
    const target = await run(moveLegacy(home));
    assert.isTrue(isSymlink(legacy));
    assert.isTrue(exists(NodePath.join(target, MOVE_MARKER)));
    assert.isFalse(exists(NodePath.join(target, WONDER_MOVE_MARKER)));
    // The daemon then finishes the older link, to the new directory.
    assert.strictEqual(await run(prepare(home)), target);
    assert.isTrue(isSymlink(old));
    assert.strictEqual(read(NodePath.join(old, "host-key")), "key");
    assert.isFalse(exists(NodePath.join(target, MOVE_MARKER)));
  });

  it("two_data_directories_are_never_merged", async () => {
    {
      const [home, legacy] = wonderHome();
      // An empty one is a leftover and gives way.
      NodeFS.mkdirSync(NodePath.join(home, ".cupola"));
      await run(moveLegacy(home));
      assert.isTrue(isSymlink(legacy));
    }
    const [home, legacy] = wonderHome();
    NodeFS.mkdirSync(NodePath.join(home, ".cupola/headless"), { recursive: true });
    assert.isTrue(await fails(moveLegacy(home)));
    assert.isFalse(isSymlink(legacy));
    assert.isTrue(NodeFS.statSync(NodePath.join(home, ".cupola/headless")).isDirectory());
  });

  it("keychain_items_keep_the_name_they_were_saved_under", () => {
    const home = "/Users/ada";
    const saved = "/Users/ada/.wonder";
    assert.strictEqual(accountIn(home, NodePath.join(home, ".cupola")), saved);
    assert.strictEqual(accountIn(home, NodePath.join(home, ".wonder")), saved);
    // A development data directory keeps its own items.
    assert.strictEqual(accountIn(home, "/tmp/dev"), "/tmp/dev");
  });

  it("mac_app_data_moves_into_the_default_directory", async () => {
    const home = tempHome();
    const old = NodePath.join(home, "Library/Application Support/Wonder");
    NodeFS.mkdirSync(NodePath.join(old, "projects/ada"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(old, "projects/ada/work.txt"), "saved");
    const created = await run(prepare(home));
    assert.strictEqual(created, NodePath.join(home, ".cupola"));
    assert.strictEqual(read(NodePath.join(created, "projects/ada/work.txt")), "saved");
    assert.strictEqual(read(NodePath.join(old, "projects/ada/work.txt")), "saved");
    assert.strictEqual(await run(prepare(home)), created);
  });

  it("mac_app_data_already_linked_to_wonder_is_reached_after_the_move", async () => {
    const [home, legacy] = wonderHome();
    const old = NodePath.join(home, "Library/Application Support/Wonder");
    NodeFS.mkdirSync(NodePath.dirname(old), { recursive: true });
    NodeFS.symlinkSync(legacy, old);
    await run(moveLegacy(home));
    assert.strictEqual(await run(prepare(home)), NodePath.join(home, ".cupola"));
  });

  it("interrupted_alias_installation_recovers", async () => {
    const home = tempHome();
    const old = NodePath.join(home, "Library/Application Support/Wonder");
    NodeFS.mkdirSync(old, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(old, MOVE_MARKER), "");
    NodeFS.renameSync(old, NodePath.join(home, ".cupola"));
    await run(prepare(home));
    assert.isTrue(isSymlink(old));
  });

  it("conflicting_homes_are_never_overwritten", async () => {
    const home = tempHome();
    NodeFS.mkdirSync(NodePath.join(home, "Library/Application Support/Wonder"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(home, ".cupola"), { recursive: true });
    assert.isTrue(await fails(prepare(home)));
  });

  it("active_supervisor_blocks_migration", async () => {
    const home = tempHome();
    const service = NodePath.join(home, "Library/Application Support/Wonder/Service");
    NodeFS.mkdirSync(service, { recursive: true });
    const lock = await lockFile(NodePath.join(service, "launcher.pid"));
    assert.isDefined(lock);
    try {
      assert.isTrue(await fails(prepare(home)));
      assert.isFalse(exists(NodePath.join(home, ".cupola")));
    } finally {
      await lock!.release();
    }
  });
});
