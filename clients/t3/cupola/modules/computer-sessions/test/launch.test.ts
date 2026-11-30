/**
 * Launching the real helper process (crates/wonderd/src/computer_sessions.rs launch_owned_helper):
 * what the Rust host does with the helper's diagnostics. Its test of the reader alone is
 * `codec_summary_ignores_content_and_overlong_diagnostics` (contract.test.ts); these run a helper.
 */
import { assert, describe, it } from "@effect/vitest";

import { eventually, fixture, script, session, useHelper } from "./support.ts";
import { started } from "./supportSupervisor.ts";

const TIMEOUT = 30_000;

describe("computer helper launch", () => {
  it(
    "a helper that keeps writing diagnostics after its codec line is neither blocked nor ended",
    { timeout: TIMEOUT },
    async () => {
      const fx = await fixture();
      try {
        const capabilities = JSON.stringify({
          id: 1,
          result: {
            protocolVersion: 1,
            control: { available: true, provider: "xtest-x11-v1", requiresAccessibility: false },
          },
        });
        const status = JSON.stringify({
          state: "awaitingSource",
          sessionID: "fake-session",
          generation: 1,
          sourceID: null,
          geometryRevision: 0,
        });
        // 300 KB of diagnostics after the codec line: more than a pipe holds, so a host that
        // stopped reading would block the helper, and one that closed the pipe would end it.
        const helper = script(
          fx.directory,
          "chatty-helper",
          [
            "#!/bin/sh",
            "printf '%s\\n' 'WONDER_COMPUTER_CODEC video/VP8' >&2",
            "i=0",
            "while [ $i -lt 4000 ]; do",
            "  printf '%s\\n' 'diagnostic nobody reads ....................................................' >&2",
            "  i=$((i+1))",
            "done",
            "read first",
            `printf '%s\\n' '${capabilities}'`,
            "read second",
            `printf '%s\\n' '{"id":2,"result":{"status":${status}}}'`,
            "read third",
            `printf '%s\\n' '{"id":3,"result":{"status":${status}}}'`,
            'while IFS= read -r line; do case "$line" in *stop*) exit 0;; esac; done',
            "",
          ].join("\n"),
        );
        useHelper(fx.state, helper);
        const stored = await fx.run(fx.state.store.insertComputerSession(session()));
        started(await fx.run(fx.state.supervisor.start(fx.state, stored)));
        // The capabilities answer comes after all the diagnostics were written.
        await eventually("the helper's capabilities", () => fx.state.supervisor.controlCapable);
        assert.strictEqual(fx.state.supervisor.active?.sessionId, stored.id);
        assert.deepStrictEqual(
          fx.state.logger.records.filter((record) => record.event === "computer_session_ended"),
          [],
        );
        await fx.run(fx.state.supervisor.stop(fx.state, stored.id, "test_done"));
      } finally {
        await fx.close();
      }
    },
  );
});
