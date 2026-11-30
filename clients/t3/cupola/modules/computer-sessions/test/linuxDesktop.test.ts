// @effect-diagnostics nodeBuiltinImport:off -- a scratch folder with a stand-in `loginctl`.
/** The tests of crates/wonderd/src/linux_desktop.rs `mod tests`, each under its Rust name. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { properties, refresh, replaceSession, sessionEnvironment } from "../src/linuxDesktop.ts";
import { script } from "./support.ts";

const TIMEOUT = 30_000;

describe("crates/wonderd/src/linux_desktop.rs tests", () => {
  it("switching_sessions_replaces_all_stale_values_without_copying_secrets", () => {
    const session = properties("User=1000\nActive=yes\nRemote=no\nClass=user\nType=x11\nDisplay=:2");
    const manager = properties(
      "DISPLAY=:2\nXAUTHORITY=/run/user/1000/new cookie\nWAYLAND_DISPLAY=wayland-0\nXDG_SESSION_TYPE=wayland\nSECRET=keep-private",
    );
    let env = replaceSession(
      {
        WONDER_COMPUTER_DISPLAY: ":0",
        XDG_SESSION_TYPE: "wayland",
        WAYLAND_DISPLAY: "wayland-0",
        XAUTHORITY: "/old/cookie",
      },
      sessionEnvironment("1000", "2", session, manager),
    );
    assert.strictEqual(env["DISPLAY"], ":2");
    assert.strictEqual(env["XDG_SESSION_TYPE"], "x11");
    assert.strictEqual(env["XAUTHORITY"], "/run/user/1000/new cookie");
    assert.isFalse(Object.hasOwn(env, "WAYLAND_DISPLAY"));
    assert.isFalse(Object.hasOwn(env, "SECRET"));
    for (const [key, value] of [
      ["Type", "wayland"],
      ["Active", "no"],
      ["Remote", "yes"],
      ["User", "1001"],
      ["Class", "greeter"],
    ] as const) {
      const switched = new Map(session);
      switched.set(key, value);
      env = replaceSession(env, sessionEnvironment("1000", "3", switched, manager));
      assert.isFalse(Object.hasOwn(env, "DISPLAY"), `${key}=${value}`);
      assert.isFalse(Object.hasOwn(env, "XAUTHORITY"), `${key}=${value}`);
    }
    const foreignCookie = properties("DISPLAY=:3\nXAUTHORITY=/other/cookie");
    assert.isFalse(Object.hasOwn(sessionEnvironment("1000", "2", session, foreignCookie), "XAUTHORITY"));
    const earlyLogin = new Map(session);
    earlyLogin.set("Display", "");
    const early = sessionEnvironment("1000", "2", earlyLogin, manager);
    assert.strictEqual(early["DISPLAY"], ":2");
    assert.strictEqual(early["XAUTHORITY"], "/run/user/1000/new cookie");
    assert.isFalse(Object.hasOwn(early, "WAYLAND_DISPLAY"));
  });

  it("private_display_keeps_its_own_authority", { timeout: TIMEOUT }, async () => {
    const own = { DISPLAY: ":1", XAUTHORITY: "/cupola/cookie" };
    assert.deepStrictEqual(await Effect.runPromise(refresh(own)), own);
  });

  it("missing_graphical_session_preserves_manual_servers", { timeout: TIMEOUT }, async () => {
    // Production discovery with a successful, empty logind reply. The Rust test isolates PATH in
    // a child process; here the lookup path is the function's own option.
    const fixture = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-logind-"));
    try {
      script(fixture, "loginctl", "#!/bin/sh\nexit 0\n");
      const refreshed = (env: Record<string, string>) => Effect.runPromise(refresh(env, { path: fixture }));
      const manual = {
        WONDER_COMPUTER_DISPLAY: ":99",
        DISPLAY: ":99",
        XAUTHORITY: "/manual/cookie",
        KEEP_UNRELATED: "unchanged",
      };
      assert.deepStrictEqual(await refreshed(manual), manual);
      const tty = { ...manual, XDG_SESSION_TYPE: "tty" };
      assert.deepStrictEqual(await refreshed(tty), tty);
      // The same empty reply must keep the chosen server, even when the service inherited a
      // graphical login's markers, but retire those markers so a retry cannot treat the saved
      // login as current.
      for (const [key, value] of [
        ["XDG_SESSION_TYPE", "x11"],
        ["XDG_SESSION_TYPE", "wayland"],
        ["WAYLAND_DISPLAY", "wayland-0"],
      ] as const) {
        const graphical = { ...manual, [key]: value, XDG_SESSION_ID: "2" };
        assert.deepStrictEqual(await refreshed(graphical), manual, `${key}=${value}`);
      }
    } finally {
      NodeFS.rmSync(fixture, { recursive: true, force: true });
    }
  });
});
