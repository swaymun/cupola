// @effect-diagnostics nodeBuiltinImport:off -- reads this module's own module.json.
/**
 * The module's Layer on a throwaway host, beside `computer-sessions`: every route module.json
 * names is served and a caller that is not a paired device is refused.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { layer as layerSessions } from "@cupola/module-computer-sessions";
import { Router } from "@cupola/module-rpc-core";
import { makeTestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { layer } from "../src/index.ts";

describe("computer-dock routes", () => {
  it("serves every route module.json names, to paired devices only", { timeout: 30_000 }, async () => {
    const host = await makeTestHost({ modules: [layerSessions, layer] });
    try {
      const manifest: unknown = JSON.parse(
        NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", "module.json"), "utf8"),
      );
      const declared = (manifest as { readonly httpRoutes?: ReadonlyArray<string> }).httpRoutes ?? [];
      assert.strictEqual(declared.length, 4);
      const served = await host.run(Effect.flatMap(Router.HostRouter, (router) => router.routes));
      for (const route of declared) assert.include(served, route, route);
      for (const [method, path] of [
        ["GET", "/api/v1/computer/apps"],
        ["GET", "/api/v1/computer/dock"],
        ["GET", "/api/v1/computer/apps/icon?id=a.b"],
      ] as const) {
        const answer = await host.owner(method, path);
        assert.deepStrictEqual([answer.status, answer.text], [401, "paired device required"], path);
      }
    } finally {
      await host.close();
    }
  });
});
