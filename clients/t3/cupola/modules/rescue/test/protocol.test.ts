// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 of nothing, as the Rust test computes it.
/**
 * crates/wonder-api/src/rescue.rs `mod tests`, each test under its Rust name.
 */
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";

import { RESCUE_BODY_SHA256, RESCUE_COMMANDS, rescueCommandFromName, transcriptBytes } from "../src/protocol.ts";

describe("crates/wonder-api/src/rescue.rs", () => {
  it("the_empty_body_hash_is_sha256_of_nothing", () => {
    assert.strictEqual(NodeCrypto.createHash("sha256").update(new Uint8Array()).digest("hex"), RESCUE_BODY_SHA256);
  });

  it("each_command_signs_its_own_action_and_path", () => {
    const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
    const bytes = RESCUE_COMMANDS.map((command) => decode(transcriptBytes(command, "phone", "host", "nonce", 7n)));
    assert.strictEqual(
      bytes[1],
      `wonder-action-v1\nrescue.restart\n/api/v1/rescue/restart\n${RESCUE_BODY_SHA256}\nnonce\nrescue-v1\nphone\nhost\n7\n`,
    );
    assert.notStrictEqual(bytes[0], bytes[1]);
    assert.notStrictEqual(bytes[1], bytes[2]);
    assert.strictEqual(rescueCommandFromName("restart"), "restart");
    assert.isUndefined(rescueCommandFromName("shell"));
  });
});
