/**
 * The launcher tests of crates/wonderd/src/computer_sessions.rs `mod tests`, under their Rust
 * names. Rust's `cfg(test)` seams (`TEST_DOCK`, `LAUNCHED`, `set_catalog_for_test`) are a test
 * `AppsHost`: a fixed dock and catalog, and a list of what was launched.
 */
import { Sessions, Wire } from "@cupola/module-computer-sessions";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { PNG } from "pngjs";

import { playHelper, control, answer as helperAnswer } from "../../computer-sessions/test/supportControl.ts";
import {
  device,
  fakeHelper,
  fixture,
  reply,
  request,
  session,
  type Fixture,
} from "../../computer-sessions/test/support.ts";
import type { Dock as DockShape, DockApp, InstalledApp } from "../src/apps.ts";
import * as Dock from "../src/dock.ts";
import type { AppsHost } from "../src/host.ts";

const TIMEOUT = 60_000;

/** The Rust test build's launcher: `TEST_DOCK`, the test catalog and `LAUNCHED`. */
function testHost(options: { dock?: DockShape; catalog?: ReadonlyArray<InstalledApp> } = {}): AppsHost & {
  launched: string[];
} {
  const launched: string[] = [];
  return {
    platform: "macos",
    launched,
    catalog: Effect.succeed(options.catalog ?? []),
    dock: () => Effect.succeed(options.dock ?? { available: false, pinned: [], recent: [] }),
    lastDock: () => options.dock,
    launch: (found) => Effect.sync(() => void launched.push(found.id)).pipe(Effect.as(true)),
    launchDockApp: (_helper, id) => Effect.sync(() => void launched.push(id)).pipe(Effect.as(true)),
  };
}

const insert = (fx: Fixture, create: ReturnType<typeof session>) => fx.run(fx.state.store.insertComputerSession(create));

describe("computer_sessions launcher tests", () => {
  /** The dock route answers the owner only, and its icons come from the generalised icon route. */
  it("dock_route_lists_the_hosts_dock_and_serves_its_icons", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    try {
      const state = fx.state;
      const create = session({ hostInstallationId: state.hostInstallationId });
      await insert(fx, create);
      const auth = device(create.ownerDeviceId);
      const app = (id: string, icon: Uint8Array | undefined): DockApp => ({ id, name: id, running: true, icon });
      const icon = PNG.sync.write(new PNG({ width: 64, height: 64 }));
      const host = testHost({
        dock: { available: true, pinned: [app("org.example.Files.desktop", icon)], recent: [app("xterm", undefined)] },
      });
      assert.strictEqual((await fx.run(Dock.dock(state, host, undefined))).status, 401);
      const answer = reply(await fx.run(Dock.dock(state, host, auth))).json;
      assert.strictEqual(answer.available, true);
      assert.strictEqual(answer.pinned[0].iconURL, "/api/v1/computer/apps/icon?id=org.example.Files.desktop");
      assert.deepStrictEqual(answer.recent[0], { id: "xterm", name: "xterm", running: true });
      const served = reply(await fx.run(Dock.installedAppIcon(host, auth, { id: "org.example.Files.desktop" })));
      assert.strictEqual(served.status, 200);
      assert.isTrue(typeof served.json.iconPNG === "string" && served.json.iconPNG !== "");
      const missing = await fx.run(Dock.installedAppIcon(host, auth, { id: "xterm" }));
      assert.strictEqual(missing.status, 404);
    } finally {
      await fx.close();
    }
  });

  /**
   * The launcher lists installed apps and opens one only while the phone holds control of this
   * exact view; launching renews the lease.
   */
  it("installed_apps_open_only_with_the_current_control_lease", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    try {
      const state = fx.state;
      state.supervisor.setControlCapable(true);
      const host = testHost({
        catalog: [{ id: "com.apple.calculator", name: "Calculator", path: "/System/Applications/Calculator.app" }],
      });
      const create = session({
        hostInstallationId: state.hostInstallationId,
        state: "live",
        sourceId: Option.some("display:1"),
        sourceKind: Option.some("display"),
      });
      await insert(fx, create);
      const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
      let renew = true;
      const worker = playHelper(fake.requests, (queued) => {
        const command = control(queued);
        if (command.method === "control.consent") helperAnswer(command, { granted: true });
        else if (command.method === "control.activate") helperAnswer(command, { activated: true });
        else if (command.method === "control.heartbeat") helperAnswer(command, { renewed: renew });
        else helperAnswer(command, { accepted: true });
        return undefined;
      });
      const auth = device(create.ownerDeviceId);

      const listed = reply(await fx.run(Dock.installedApps(state, host, auth)));
      assert.deepStrictEqual(listed.json, {
        available: true,
        apps: [{ id: "com.apple.calculator", name: "Calculator" }],
      });
      assert.strictEqual((await fx.run(Dock.installedApps(state, host, undefined))).status, 401);

      const open = async (binding: Record<string, unknown>, bundle: string) =>
        reply(
          await fx.run(
            Dock.openApp(state, host, auth, create.id, request(Wire.OpenAppRequest, { ...binding, bundleId: bundle })),
          ),
        );
      // Without control there is no lease to prove.
      const noLease = { leaseId: "missing", generation: 1, geometryRevision: 0, sourceId: "display:1" };
      assert.strictEqual((await open(noLease, "com.apple.calculator")).status, 409);
      assert.deepStrictEqual(host.launched, []);

      const acquired = reply(
        await fx.run(
          Sessions.acquireControl(
            state,
            auth,
            create.id,
            request(Wire.AcquireControlRequest, {
              clientRequestId: "launcher",
              generation: 1,
              geometryRevision: 0,
              sourceId: "display:1",
            }),
          ),
        ),
      ).json;
      assert.strictEqual(acquired.granted, true);
      const binding = { leaseId: acquired.lease.id, generation: 1, geometryRevision: 0, sourceId: "display:1" };

      // A stale view, an unknown app or a malformed ID opens nothing.
      assert.strictEqual((await open({ ...binding, geometryRevision: 7 }, "com.apple.calculator")).status, 409);
      const unknown = await open(binding, "com.example.gone");
      assert.strictEqual(unknown.status, 404);
      assert.strictEqual(unknown.json.reason, "That app is no longer installed on this computer.");
      assert.strictEqual((await open(binding, "../evil")).status, 400);
      assert.deepStrictEqual(host.launched, []);

      const opened = await open(binding, "com.apple.calculator");
      assert.strictEqual(opened.status, 200);
      assert.strictEqual(opened.json.opened, true);
      assert.strictEqual(opened.json.lease.id, acquired.lease.id);
      assert.deepStrictEqual(host.launched, ["com.apple.calculator"]);

      // Control turned off on the computer: the helper refuses renewal, so the launch is refused
      // and the lease ends.
      renew = false;
      assert.strictEqual((await open(binding, "com.apple.calculator")).status, 409);
      assert.deepStrictEqual(host.launched, ["com.apple.calculator"]);
      await worker.abort();
    } finally {
      await fx.close();
    }
  });

  /**
   * The `open_app` part of `simulator_input_uses_the_lease_and_refuses_what_a_simulator_cannot_take`
   * (the rest is translated in `computer-sessions`): a simulator view opens no Mac app.
   */
  it("simulator_input_uses_the_lease_and_refuses_what_a_simulator_cannot_take", { timeout: TIMEOUT }, async () => {
    const source = "simulator:201B72F4-1302-4474-A801-737B18507A1A";
    const fx = await fixture();
    try {
      const state = fx.state;
      state.supervisor.setControlCapable(false);
      state.supervisor.setSimulatorControl({ sourceId: source, available: true, reason: undefined });
      const create = session({
        hostInstallationId: state.hostInstallationId,
        state: "live",
        sourceId: Option.some(source),
        sourceKind: Option.some("simulator"),
      });
      await insert(fx, create);
      const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId });
      const worker = playHelper(fake.requests, (queued) => {
        const command = control(queued);
        if (command.method === "control.consent") helperAnswer(command, { granted: true });
        else if (command.method === "control.activate") helperAnswer(command, { activated: true });
        else helperAnswer(command, { accepted: true });
        return undefined;
      });
      const auth = device(create.ownerDeviceId);
      const acquired = reply(
        await fx.run(
          Sessions.acquireControl(
            state,
            auth,
            create.id,
            request(Wire.AcquireControlRequest, {
              clientRequestId: "sim-control",
              generation: 1,
              geometryRevision: 0,
              sourceId: source,
            }),
          ),
        ),
      ).json;
      assert.strictEqual(acquired.granted, true);
      const host = testHost({
        catalog: [{ id: "com.apple.Safari", name: "Safari", path: "/Applications/Safari.app" }],
      });
      const opened = reply(
        await fx.run(
          Dock.openApp(
            state,
            host,
            auth,
            create.id,
            request(Wire.OpenAppRequest, {
              leaseId: acquired.lease.id,
              generation: 1,
              geometryRevision: 0,
              sourceId: source,
              bundleId: "com.apple.Safari",
            }),
          ),
        ),
      );
      assert.strictEqual(opened.status, 409);
      assert.strictEqual(opened.json.opened, false);
      assert.deepStrictEqual(host.launched, []);
      await worker.abort();
    } finally {
      await fx.close();
    }
  });
});

describe("computer-dock queries", () => {
  it("refuses an icon query axum's Query extractor refuses", () => {
    const refused = (query: string | undefined): string | undefined => {
      const read = Dock.installedAppQuery(query);
      return Result.isFailure(read) ? Buffer.from(read.failure.body).toString("utf8") : undefined;
    };
    assert.strictEqual(refused(undefined), "Failed to deserialize query string: missing field `id`");
    assert.strictEqual(refused("id=a&id=b"), "Failed to deserialize query string: duplicate field `id`");
    assert.isUndefined(refused("id=a.b&size=64"));
  });
});
