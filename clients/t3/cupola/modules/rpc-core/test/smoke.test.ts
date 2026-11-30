/**
 * Not a Rust test: the test host itself (src/testing.ts) serves a request in process and over its
 * loopback listener, so the translated tests fail for what they test and not for the harness.
 */
import { assert, describe, it } from "@effect/vitest";

import * as Events from "../../events/src/index.ts";
import * as RpcCore from "../src/index.ts";
import { makeTestHost, TEST_CAPABILITY, wireRequest } from "../src/testing.ts";

describe("the test host", () => {
  it("answers in process and over the loopback listener", async () => {
    const host = await makeTestHost({ modules: [RpcCore.layer, Events.layer] });
    try {
      const unknown = await host.owner("GET", "/api/v1/no/such/route");
      assert.strictEqual(unknown.status, 404);
      assert.strictEqual(unknown.headers["cache-control"], "no-store");
      const refused = await host.request({ method: "GET", path: "/api/v1/sync/checkpoint" });
      assert.strictEqual(refused.status, 403);
      assert.strictEqual(refused.text, "origin rejected");
      const { base } = await host.listen();
      const checkpoint = await wireRequest(base, {
        method: "GET",
        path: "/api/v1/sync/checkpoint",
        headers: { "x-wonder-loopback-capability": TEST_CAPABILITY },
      });
      assert.strictEqual(checkpoint.status, 200);
      assert.strictEqual(checkpoint.headers["content-type"], "application/json");
      assert.deepStrictEqual(JSON.parse(checkpoint.text), {
        hostEpoch: host.state.hostEpoch,
        hostInstallationId: host.state.hostInstallationId,
        lastSequence: 0,
      });
    } finally {
      await host.close();
    }
  });
});
