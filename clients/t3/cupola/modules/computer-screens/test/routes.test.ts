// @effect-diagnostics nodeBuiltinImport:off -- reads this module's own module.json.
/**
 * The module's Layer on a throwaway host, beside `computer-sessions`: every route module.json
 * names is served, a caller that is not a paired device is refused, and the query refusals are
 * axum's words. The permissions routes (W18-UI-PERMISSIONS) answer as `cupola permissions status --json`
 * from the helper's `--permissions` answer, say "not a Mac" elsewhere, and open only the chosen
 * pane, through an injected opener: a test never opens System Settings.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { layer as layerSessions, State as ComputerState } from "@cupola/module-computer-sessions";
import { Http, Router } from "@cupola/module-rpc-core";
import { makeTestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { layer } from "../src/index.ts";
import { NOT_A_MAC, PANES, type Steps } from "../src/permissions.ts";
import { OPEN_ON_THE_COMPUTER, openPermission, permissionsStatus, testOpener, windowSourceQuery } from "../src/screens.ts";
import { makeScreens } from "../src/state.ts";

const DEVICE: Http.AuthenticatedDevice = { deviceId: "device-1", sessionBinding: "binding-1" };
/** Who calls the permissions routes, as the router's middleware leaves them (rpc-core router.ts `authenticated`). */
const ON_THE_MAC: Http.Authority = { localOwner: false, owner: true, device: DEVICE, matchedOrigin: "http://127.0.0.1:3777" };
const OVER_HOME_NETWORK: Http.Authority = { localOwner: false, owner: true, device: DEVICE, matchedOrigin: "https://192.168.1.20:3778" };
const OVER_RELAY: Http.Authority = { localOwner: false, owner: true, device: DEVICE, matchedOrigin: "https://host.relay.example" };


/** The helper's `--permissions` answer, and each call's arguments in `calls`. */
function permissionsHelper(directory: string, grants: string): string {
  const helper = NodePath.join(directory, "helper");
  NodeFS.writeFileSync(
    helper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$(dirname "$0")/calls"\n[ "$1" = --permissions ] || exit 2\necho '${grants}'\n`,
    { mode: 0o755 },
  );
  return helper;
}

const answer = (response: Http.HostResponse): { readonly status: number; readonly body: unknown } => {
  const text = Buffer.from(response.body).toString("utf8");
  const json = response.headers.some(([name, value]) => name === "content-type" && value === "application/json");
  return { status: response.status, body: json ? JSON.parse(text) : text };
};

describe("computer-screens routes", () => {
  it("serves every route module.json names, to paired devices only", { timeout: 30_000 }, async () => {
    const host = await makeTestHost({ modules: [layerSessions, layer] });
    try {
      const manifest: unknown = JSON.parse(
        NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", "module.json"), "utf8"),
      );
      const declared = (manifest as { readonly httpRoutes?: ReadonlyArray<string> }).httpRoutes ?? [];
      assert.strictEqual(declared.length, 10);
      const served = await host.run(Effect.flatMap(Router.HostRouter, (router) => router.routes));
      for (const route of declared) assert.include(served, route, route);
      for (const [method, path] of [
        ["GET", "/api/v1/computer/sources/windows"],
        ["GET", "/api/v1/computer/sources/simulators"],
        ["POST", "/api/v1/computer/sources/windows/browser-permission"],
        ["GET", "/api/v1/computer/permissions"],
        ["POST", "/api/v1/computer/permissions/screenRecording/open"],
        ["GET", "/api/v1/computer/streams"],
        ["POST", "/api/v1/computer/streams/s/stop"],
        ["GET", "/api/v1/computer/streams/s/frame"],
      ] as const) {
        const answer = await host.owner(method, path);
        assert.deepStrictEqual([answer.status, answer.text], [401, "paired device required"], path);
      }
    } finally {
      await host.close();
    }
  });

  it("refuses a query axum's Query extractor refuses", () => {
    const refused = (query: string): string | undefined => {
      const read = windowSourceQuery(query);
      return read._tag === "Failure" ? Buffer.from(read.failure.body).toString("utf8") : undefined;
    };
    assert.strictEqual(refused("macDialogs=yes"), "Failed to deserialize query string: provided string was not `true` or `false`");
    assert.strictEqual(refused("browserTab=-1"), "Failed to deserialize query string: invalid digit found in string");
    assert.strictEqual(refused("apps=a&apps=b"), "Failed to deserialize query string: duplicate field `apps`");
    assert.isUndefined(refused("apps=a&other=1&browserTab=7"));
  });

  it("reads the Mac's permissions from the helper and opens only the chosen pane, for a paired device on the computer", { timeout: 30_000 }, async () => {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-permissions-route-")));
    const screens = makeScreens();
    const opened: Array<string> = [];
    // eslint-disable-next-line require-yield -- the injected opener runs nothing.
    screens.openSettings = function* (url: string): Steps<void> {
      opened.push(url);
    };
    try {
      const helper = permissionsHelper(root, '{"screenRecording":true,"accessibility":false}');
      const mac = ComputerState.computerConfigFromEnv({ PATH: "/usr/bin:/bin", WONDER_COMPUTER_USE_BIN: helper }, "macos");

      // Not paired, or the loopback capability without a device: refused before the helper is asked.
      const loopbackCapability: Http.Authority = { localOwner: true, owner: true, device: undefined, matchedOrigin: undefined };
      assert.deepStrictEqual(answer(await Effect.runPromise(openPermission(mac, screens, loopbackCapability, "accessibility"))), { status: 401, body: "paired device required" });
      assert.deepStrictEqual(answer(await Effect.runPromise(permissionsStatus(mac, Http.NO_AUTHORITY))), { status: 401, body: "paired device required" });
      assert.deepStrictEqual(answer(await Effect.runPromise(openPermission(mac, screens, Http.NO_AUTHORITY, "accessibility"))), { status: 401, body: "paired device required" });
      assert.isFalse(NodeFS.existsSync(NodePath.join(root, "calls")));

      // Opening is for a paired device on the computer only (the loopback capability is refused above, as on
      // every computer route: the CLI calls permissions.ts itself): a paired phone on the home network or the relay
      // may read the permissions but is refused before the helper is asked or anything opens.
      for (const remote of [OVER_HOME_NETWORK, OVER_RELAY]) {
        assert.deepStrictEqual(answer(await Effect.runPromise(openPermission(mac, screens, remote, "screenRecording"))), { status: 403, body: OPEN_ON_THE_COMPUTER });
      }
      assert.isFalse(NodeFS.existsSync(NodePath.join(root, "calls")));
      assert.deepStrictEqual(opened, []);
      assert.strictEqual(answer(await Effect.runPromise(permissionsStatus(mac, OVER_RELAY))).status, 200);
      NodeFS.rmSync(NodePath.join(root, "calls"));

      // The CLI's `permissions status --json` keys, with `applies: true`; nothing is requested or opened.
      const status = answer(await Effect.runPromise(permissionsStatus(mac, ON_THE_MAC)));
      assert.strictEqual(status.status, 200);
      const body = status.body as Record<string, unknown>;
      assert.deepStrictEqual([body["applies"], body["screenRecording"], body["accessibility"]], [true, true, false]);
      assert.isString(body["checkedFor"]);
      assert.deepStrictEqual(NodeFS.readFileSync(NodePath.join(root, "calls"), "utf8").trim().split("\n"), ["--permissions"]);
      assert.deepStrictEqual(opened, []);

      // Open: macOS's prompts (which add Cupola to both lists), then the chosen pane only, granted or not.
      const open = answer(await Effect.runPromise(openPermission(mac, screens, ON_THE_MAC, "screenRecording")));
      assert.strictEqual(open.status, 200);
      assert.deepStrictEqual((open.body as Record<string, unknown>)["opened"], [PANES.screenRecording]);
      assert.deepStrictEqual(opened, [PANES.screenRecording]);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "calls"), "utf8").trim().split("\n").pop(), "--permissions --request-screen --request-input");
      await Effect.runPromise(openPermission(mac, screens, ON_THE_MAC, "accessibility"));
      assert.deepStrictEqual(opened, [PANES.screenRecording, PANES.accessibility]);
      assert.deepStrictEqual(PANES, {
        screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      });

      // Anything else is no permission, and nothing opens.
      assert.deepStrictEqual(answer(await Effect.runPromise(openPermission(mac, screens, ON_THE_MAC, "camera"))), { status: 404, body: "No such permission." });
      assert.strictEqual(opened.length, 2);

      // A helper that cannot say: both unknown, with its reason; opening fails in words, and opens nothing.
      const brokenDir = NodePath.join(root, "broken");
      NodeFS.mkdirSync(brokenDir);
      const broken = ComputerState.computerConfigFromEnv({ PATH: "/usr/bin:/bin", WONDER_COMPUTER_USE_BIN: permissionsHelper(brokenDir, "not json") }, "macos");
      const unknown = answer(await Effect.runPromise(permissionsStatus(broken, ON_THE_MAC)));
      assert.deepStrictEqual(unknown, {
        status: 200,
        body: { applies: true, checkedFor: null, screenRecording: null, accessibility: null, reason: "Cupola's computer helper gave no answer: not json" },
      });
      assert.deepStrictEqual(answer(await Effect.runPromise(openPermission(broken, screens, ON_THE_MAC, "accessibility"))), {
        status: 503,
        body: "Cupola's computer helper gave no answer: not json",
      });
      const none = ComputerState.computerConfigFromEnv({ PATH: "/usr/bin:/bin" }, "macos");
      assert.strictEqual(
        (answer(await Effect.runPromise(permissionsStatus(none, ON_THE_MAC))).body as Record<string, unknown>)["reason"],
        "This Cupola has no computer helper: computer sharing on a Mac needs Cupola.app.",
      );
      assert.strictEqual(opened.length, 2);

      // Linux and Windows: these settings do not apply, and nothing is asked or opened.
      for (const platform of ["linux", "windows"] as const) {
        const other = ComputerState.computerConfigFromEnv({ WONDER_COMPUTER_USE_BIN: helper }, platform);
        assert.deepStrictEqual(answer(await Effect.runPromise(permissionsStatus(other, ON_THE_MAC))), { status: 200, body: { applies: false, reason: NOT_A_MAC } });
        assert.deepStrictEqual(answer(await Effect.runPromise(openPermission(other, screens, ON_THE_MAC, "screenRecording"))), { status: 409, body: NOT_A_MAC });
      }
      assert.strictEqual(opened.length, 2);

      // The browser tests' seam: a host from source on Linux answers as a Mac from the helper, and its
      // opener writes each pane to a file instead of running `open`, which is another program there.
      const openedFile = NodePath.join(root, "opened");
      const seam = ComputerState.computerConfigFromEnv(
        { PATH: "/usr/bin:/bin", WONDER_COMPUTER_USE_BIN: permissionsHelper(brokenDir, '{"screenRecording":false,"accessibility":true}'), CUPOLA_TEST_MAC_PERMISSIONS: "1", CUPOLA_TEST_MAC_PERMISSIONS_OPENED: openedFile },
        "linux",
      );
      const seamScreens = makeScreens();
      seamScreens.openSettings = testOpener(seam)!;
      try {
        const seamStatus = answer(await Effect.runPromise(permissionsStatus(seam, ON_THE_MAC))).body as Record<string, unknown>;
        assert.deepStrictEqual([seamStatus["applies"], seamStatus["screenRecording"], seamStatus["accessibility"]], [true, false, true]);
        assert.strictEqual((await Effect.runPromise(openPermission(seam, seamScreens, ON_THE_MAC, "accessibility"))).status, 200);
        assert.strictEqual(NodeFS.readFileSync(openedFile, "utf8"), `${PANES.accessibility}\n`);
      } finally {
        await Effect.runPromise(seamScreens.shutdown);
      }
      assert.isUndefined(testOpener(mac));
      assert.isUndefined(testOpener(ComputerState.computerConfigFromEnv({}, "linux")));
    } finally {
      await Effect.runPromise(screens.shutdown);
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
