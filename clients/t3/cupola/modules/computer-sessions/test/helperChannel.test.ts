// @effect-diagnostics nodeBuiltinImport:off -- the token file is checked on a real scratch folder.
/**
 * crates/wonderd/src/computer_sessions.rs `helper_channel::tests`, each under its Rust name.
 *
 * Not translated: `the_host_is_recognised_by_its_executable_and_anything_else_is_refused` and
 * `a_different_program_on_the_socket_is_not_the_host`. Both test `require_peer_executable`, which
 * reads the socket peer's process (`SO_PEERCRED`, `LOCAL_PEERPID`); Node has no call for that
 * without native code, so the port has no such function.
 */
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { HelperChannel } from "../src/helper.ts";

const TOKEN = "0123456789abcdef0123456789abcdef";

const scratch = (): string => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-helper-channel-"));

/** The Node error a call threw, or undefined when it returned. */
function failure(call: () => unknown): NodeJS.ErrnoException | undefined {
  try {
    call();
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
  return undefined;
}

describe("helper_channel", () => {
  it("token_file_is_private_and_never_replaced", () => {
    const directory = scratch();
    try {
      const path = HelperChannel.writeTokenFile(directory, TOKEN);
      assert.strictEqual(path, NodePath.join(directory, HelperChannel.TOKEN_FILE));
      assert.strictEqual(NodeFs.statSync(path).mode & 0o777, 0o600);
      assert.strictEqual(HelperChannel.readTokenFile(path), TOKEN);
      assert.isDefined(failure(() => HelperChannel.writeTokenFile(directory, "other")));
      assert.strictEqual(HelperChannel.readTokenFile(path), TOKEN);
    } finally {
      NodeFs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("token_file_that_others_can_read_or_a_symlink_is_refused", () => {
    const directory = scratch();
    try {
      const path = HelperChannel.writeTokenFile(directory, TOKEN);
      NodeFs.chmodSync(path, 0o644);
      const error = failure(() => HelperChannel.readTokenFile(path));
      // `std::io::ErrorKind::PermissionDenied`
      assert.strictEqual(error?.code, "EACCES", String(error));
      NodeFs.chmodSync(path, 0o600);
      const link = NodePath.join(directory, "link");
      NodeFs.symlinkSync(path, link);
      assert.isDefined(failure(() => HelperChannel.readTokenFile(link)), "a symlinked secret was read");
      NodeFs.writeFileSync(path, "short");
      assert.isDefined(failure(() => HelperChannel.readTokenFile(path)), "a wrong-size secret was read");
    } finally {
      NodeFs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
