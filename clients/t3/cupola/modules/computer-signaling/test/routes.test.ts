// @effect-diagnostics nodeBuiltinImport:off -- reads this module's own module.json.
/**
 * The module's Layer on a throwaway host, beside `computer-sessions`: every route module.json
 * names is served, and both modules work on one state (one supervisor), which the signaling
 * routes need to find the view a session route opened.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { layer as layerSessions } from "@cupola/module-computer-sessions";
import { Router } from "@cupola/module-rpc-core";
import { makeTestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { layer, MAX_SIGNALING_BODY_BYTES } from "../src/index.ts";

describe("computer-signaling routes", () => {
  it("serves every route module.json names, beside computer-sessions", async () => {
    const host = await makeTestHost({ modules: [layerSessions, layer] });
    try {
      const manifest: unknown = JSON.parse(
        NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", "module.json"), "utf8"),
      );
      const declared = (manifest as { readonly httpRoutes?: ReadonlyArray<string> }).httpRoutes ?? [];
      assert.strictEqual(declared.length, 4);
      const served = await host.run(Effect.flatMap(Router.HostRouter, (router) => router.routes));
      for (const route of declared) assert.include(served, route, route);
      const binding = { generation: 1, conversationId: "wonder-host-view", hostInstallationId: "x", cursor: 0 };
      const poll = await host.owner("POST", "/api/v1/computer/sessions/s/signaling", binding);
      assert.deepStrictEqual([poll.status, poll.text], [401, "paired device required"]);
      assert.strictEqual(poll.headers["cache-control"], "no-store");
      // crates/wonderd/src/lib.rs router: these routes read at most 96 KiB.
      const large = await host.owner("POST", "/api/v1/computer/sessions/s/signaling/answer", {
        ...binding,
        type: "answer",
        sdp: "v".repeat(MAX_SIGNALING_BODY_BYTES),
      });
      assert.deepStrictEqual(
        [large.status, large.text],
        [413, "Failed to buffer the request body: length limit exceeded"],
      );
      // The binding is flattened into the request: a missing part of it is the body's refusal.
      const partial = await host.owner("POST", "/api/v1/computer/sessions/s/signaling", { generation: 1 });
      assert.strictEqual(partial.status, 422);
      assert.include(partial.text, "conversationId: Missing field");
    } finally {
      await host.close();
    }
  });
});
