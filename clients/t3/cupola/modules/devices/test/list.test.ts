/**
 * The device list (`GET /api/v1/devices`, crates/wonderd/src/lib.rs list_devices). The Rust tests
 * that pair real devices and read this list are in ../../pairing/test/enrollment.test.ts
 * (crates/wonderd/src/enrollment_tests.rs); these hold the list's own rules to the Rust code.
 */
import { makeTestHost } from "@cupola/module-rpc-core/testing";
import { Devices } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { deviceKind, layer } from "../src/index.ts";

describe("device list (crates/wonderd/src/lib.rs)", () => {
  // Not a Rust test: `device_kind` case by case, as its match arms read.
  it("device_kind names tablets, browsers and phones from the reported model", () => {
    assert.strictEqual(deviceKind(undefined), "phone");
    assert.strictEqual(deviceKind("iPhone17,1"), "phone");
    assert.strictEqual(deviceKind("iPad16,3"), "tablet");
    assert.strictEqual(deviceKind("  iPad16,3 "), "tablet");
    assert.strictEqual(deviceKind("ipad"), "phone");
    for (const browser of ["Chrome", "chromium", "EDGE", "Firefox", "Safari", "Brave", "Opera", " chrome "]) {
      assert.strictEqual(deviceKind(browser), "browser", browser);
    }
    assert.strictEqual(deviceKind("Chrome 140"), "phone");
    assert.strictEqual(deviceKind(""), "phone");
  });

  // Not a Rust test: the route's answer, key order included (`Json(Vec<DeviceSummary>)`).
  it("the list is the store's rows as DeviceSummary writes them, for the owner only", async () => {
    const host = await makeTestHost({ modules: [layer] });
    try {
      const refused = await host.request({ method: "GET", path: "/api/v1/devices" });
      assert.strictEqual(refused.status, 403);
      assert.strictEqual(refused.text, "origin rejected");

      assert.strictEqual((await host.owner("GET", "/api/v1/devices")).text, "[]");
      await host.run(
        Effect.gen(function* () {
          const store = yield* Devices.DeviceStore;
          yield* store.upsertOwnerDeviceWithExpiration("device-1", "Studio browser", "{}", Option.none(), "1000");
          yield* store.setOwnerDeviceModel("device-1", "Chrome");
          yield* store.upsertOwnerDeviceWithExpiration("device-2", "Tablet", "{}", Option.some(5000), "2000");
          yield* store.setOwnerDeviceModel("device-2", "iPad16,3");
        }),
      );
      const listed = await host.owner("GET", "/api/v1/devices");
      assert.strictEqual(listed.status, 200);
      assert.strictEqual(listed.headers["content-type"], "application/json");
      assert.strictEqual(listed.headers["cache-control"], "no-store");
      const rows = listed.json as ReadonlyArray<Record<string, unknown>>;
      assert.deepStrictEqual(Object.keys(rows[0]!), [
        "id",
        "createdAt",
        "label",
        "role",
        "lastSeenAt",
        "revokedAt",
        "sessionExpiresAtMs",
        "model",
        "kind",
      ]);
      const byId = new Map(rows.map((row) => [row["id"], row]));
      assert.deepInclude(byId.get("device-1"), {
        label: "Studio browser",
        role: "owner",
        revokedAt: null,
        sessionExpiresAtMs: null,
        model: "Chrome",
        kind: "browser",
      });
      assert.deepInclude(byId.get("device-2"), { sessionExpiresAtMs: 5000, model: "iPad16,3", kind: "tablet" });

      // The same list over RPC's route call is what a paired device reads; a HEAD has no body.
      const head = await host.request({
        method: "HEAD",
        path: "/api/v1/devices",
        headers: { "x-wonder-loopback-capability": host.config.loopbackCapability },
      });
      assert.strictEqual(head.status, 200);
      assert.strictEqual(head.text, "");
    } finally {
      await host.close();
    }
  });
});
