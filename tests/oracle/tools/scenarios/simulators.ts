// simulators: a paired device lists this Mac's simulators and changes their settings
// (crates/wonderd/src/simulators.rs). Xcode's tools are a script (fake-xcrun.py) that answers like
// `simctl` for a fixed set of simulators, so nothing depends on the simulators of the box; the real
// /usr/bin/xcrun hands it every call (it runs `$DEVELOPER_DIR/usr/bin/xcrun`), and /usr/bin/plutil
// and /usr/bin/codesign are the system's own. macOS only: a Linux host has no simulators.
import * as FS from "node:fs";
import * as Path from "node:path";

import { scenario, type Platform, type Scenario } from "../scenario.ts";

const MAC: Platform = {
  os: "darwin",
  reason: "macOS only: the host lists and drives simulators with xcrun simctl; a Linux host has none",
};
const FAKE_SIMCTL = FS.readFileSync(Path.join(import.meta.dirname, "fake-xcrun.py"), "utf8");
/**
 * The `xcrun` that /usr/bin/xcrun hands over to. /usr/bin/python3 (like /usr/bin/git) is itself an
 * xcrun shim, so with `DEVELOPER_DIR` pointing here it would come back to this file: every program
 * this runs, it runs without `DEVELOPER_DIR`. simctl and the posture helper's build go to
 * fake-xcrun.py; any other tool to Xcode's own (`simctl` exits 1 when `{simctl}` is `fail`).
 */
const xcrun = (simctl: "script" | "fail") => `#!/bin/sh
here=$(cd "$(dirname "$0")" && pwd)
case "$1" in
  simctl|--sdk) ${simctl === "fail" ? "exit 1" : `exec /usr/bin/env -u DEVELOPER_DIR /usr/bin/python3 "$here/fake-xcrun.py" "$@"`} ;;
  *) exec /usr/bin/env -u DEVELOPER_DIR /usr/bin/xcrun "$@" ;;
esac
`;
/** Xcode's tools for a scenario: fake-xcrun.py, or a simctl that always fails. */
const xcode = (simctl: "script" | "fail" = "script"): NonNullable<Scenario["host"]> => ({
  files: { "xcode/usr/bin/xcrun": xcrun(simctl), "xcode/usr/bin/fake-xcrun.py": FAKE_SIMCTL },
  env: { DEVELOPER_DIR: "{root}/xcode" },
});
const XCODE = xcode();

// The simulators fake-xcrun.py lists.
const BOOTED = "A1B2C3D4-0000-4000-8000-000000000001";
const SHUTDOWN = "A1B2C3D4-0000-4000-8000-000000000002";
const TEST_DEVICE = "A1B2C3D4-0000-4000-8000-000000000003";
const NIGHTLY = "A1B2C3D4-0000-4000-8000-000000000004";
const GONE = "A1B2C3D4-0000-4000-8000-000000000005";
const DEMO_DUO = "A1B2C3D4-0000-4000-8000-000000000006";
const POOL_LANE = "A1B2C3D4-0000-4000-8000-000000000007";
const BROKEN_SCREEN = "A1B2C3D4-0000-4000-8000-000000000008";
const UNKNOWN = "FFFFFFFF-0000-4000-8000-000000000000";
const SIMS = "/api/v1/simulators";

scenario(
  "simulators",
  "settings-and-actions",
  async ({ host, device }) => {
    // Only a paired device: not the computer's owner, not a caller without a session.
    await host.owner("GET", SIMS);
    await host.plain("GET", SIMS);
    await host.owner("POST", `${SIMS}/${BOOTED}/appearance`, { appearance: "dark" });
    const { sealed } = await device();
    await sealed.http("GET", SIMS);
    const udid = BOOTED.toLowerCase();
    const at = (path: string) => `${SIMS}/${udid}/${path}`;
    await sealed.http("GET", at("settings"));
    await sealed.http("POST", at("appearance"), { appearance: "dark" });
    await sealed.http("POST", at("content-size"), { contentSize: "accessibility-extra-large" });
    await sealed.http("POST", at("language"), { language: "zh-Hans-CN" });
    await sealed.http("GET", at("settings"));
    await sealed.http("POST", at("language"), { language: "fr" });
    await sealed.http("GET", at("apps"));
    await sealed.http("POST", at("permissions/reset"), { bundleId: "com.example.notes" });
    await sealed.http("POST", at("permissions/reset"), { bundleId: "com.example.missing" });
    await sealed.http("POST", at("open-url"), { url: "https://example.com/a?b=c" });
    await sealed.http("POST", at("open-url"), { url: "myapp://path/x" });
    await sealed.http("POST", at("open-url"), { url: "HTTPS://Example.COM" });
    await sealed.http("POST", at("open-url"), { url: "myapp://nohandler" });
    await sealed.http("GET", at("screenshot"));
    await sealed.http("GET", `${SIMS}/${BROKEN_SCREEN}/screenshot`);
    // Arguments are refused before any process runs.
    await sealed.http("POST", `${SIMS}/not-a-udid/appearance`, { appearance: "dark" });
    await sealed.http("POST", `${SIMS}/${BOOTED};rm/appearance`, { appearance: "dark" });
    await sealed.http("POST", at("appearance"), { appearance: "sepia" });
    await sealed.http("POST", at("appearance"), { appearance: "Dark" });
    await sealed.http("POST", at("content-size"), { contentSize: "huge" });
    await sealed.http("POST", at("language"), { language: "en_US" });
    await sealed.http("POST", at("language"), { language: "en-US-x-private" });
    await sealed.http("POST", at("permissions/reset"), { bundleId: "notes" });
    await sealed.http("POST", at("permissions/reset"), { bundleId: "-com.example" });
    await sealed.http("POST", at("open-url"), { url: "file:///etc/passwd" });
    await sealed.http("POST", at("open-url"), { url: "JavaScript:alert(1)" });
    await sealed.http("POST", at("open-url"), { url: "https://exa mple.com" });
    await sealed.http("POST", at("open-url"), { url: "http:relative" });
    await sealed.http("POST", at("open-url"), { url: `https://example.com/${"a".repeat(2048)}` });
    // The request bodies: unknown and missing fields, the wrong types.
    await sealed.http("POST", at("appearance"), { appearance: "dark", extra: true });
    await sealed.http("POST", at("appearance"), {});
    await sealed.http("POST", at("content-size"), { content_size: "small" });
    await sealed.http("POST", at("language"), { language: 7 });
    await sealed.http("POST", at("hinge"), { degrees: -1 });
    await sealed.http("POST", at("hinge"), { degrees: 70000 });
    // Simulators that are stopped, gone, never here, or Cupola's own test devices.
    await sealed.http("POST", `${SIMS}/${SHUTDOWN}/appearance`, { appearance: "dark" });
    await sealed.http("GET", `${SIMS}/${SHUTDOWN}/settings`);
    await sealed.http("POST", `${SIMS}/${GONE}/appearance`, { appearance: "dark" });
    await sealed.http("GET", `${SIMS}/${UNKNOWN}/apps`);
    await sealed.http("POST", `${SIMS}/${NIGHTLY}/open-url`, { url: "https://example.com" });
    await sealed.http("POST", `${SIMS}/${POOL_LANE}/appearance`, { appearance: "dark" });
    // Without a wonderctl lease, a booted test simulator still takes settings.
    await sealed.http("POST", `${SIMS}/${TEST_DEVICE}/appearance`, { appearance: "dark" });
  },
  XCODE,
  MAC,
);

scenario(
  "simulators",
  "start-stop-and-posture",
  async ({ device }) => {
    const { sealed } = await device();
    await sealed.http("POST", `${SIMS}/${SHUTDOWN}/boot`);
    await sealed.http("GET", SIMS);
    // Already running: only the wait, and still a success.
    await sealed.http("POST", `${SIMS}/${BOOTED.toLowerCase()}/boot`);
    await sealed.http("POST", `${SIMS}/${SHUTDOWN}/shutdown`);
    // Already stopped: a success without a call.
    await sealed.http("POST", `${SIMS}/${SHUTDOWN}/shutdown`);
    await sealed.http("GET", SIMS);
    // Cupola's test simulators are never started or stopped from here; unknown ones are not found.
    for (const udid of [TEST_DEVICE, NIGHTLY, POOL_LANE]) {
      await sealed.http("POST", `${SIMS}/${udid}/boot`);
      await sealed.http("POST", `${SIMS}/${udid}/shutdown`);
    }
    await sealed.http("POST", `${SIMS}/${GONE}/boot`);
    await sealed.http("POST", `${SIMS}/not-a-udid/shutdown`);
    // The Duo's hinge and orientation: the posture helper is built once, signed, copied into the
    // simulator's own tmp and run there.
    await sealed.http("POST", `${SIMS}/${DEMO_DUO}/hinge`, { degrees: 90 });
    await sealed.http("POST", `${SIMS}/${DEMO_DUO}/orientation`, { orientation: "pud" });
    await sealed.http("POST", `${SIMS}/${DEMO_DUO}/hinge`, { degrees: 180 });
    await sealed.http("POST", `${SIMS}/${DEMO_DUO}/hinge`, { degrees: 181 });
    await sealed.http("POST", `${SIMS}/${DEMO_DUO}/orientation`, { orientation: "sideways" });
    await sealed.http("POST", `${SIMS}/${DEMO_DUO}/orientation`, { orientation: "pud", extra: 1 });
    await sealed.http("POST", `${SIMS}/${TEST_DEVICE}/hinge`, { degrees: 90 });
    await sealed.http("POST", `${SIMS}/${BOOTED}/hinge`, { degrees: 90 });
    await sealed.http("POST", `${SIMS}/${SHUTDOWN}/hinge`, { degrees: 90 });
    await sealed.http("POST", `${SIMS}/${SHUTDOWN}/orientation`, { orientation: "portrait" });
  },
  XCODE,
  MAC,
);

scenario(
  "simulators",
  "test-lease",
  async ({ device }) => {
    // A wonderctl lease (scripts/wonderctl) is held: Cupola's test simulators are listed but refused.
    const { sealed } = await device();
    await sealed.http("GET", SIMS);
    await sealed.http("POST", `${SIMS}/${TEST_DEVICE}/appearance`, { appearance: "dark" });
    await sealed.http("GET", `${SIMS}/${TEST_DEVICE}/screenshot`);
    await sealed.http("GET", `${SIMS}/${TEST_DEVICE}/settings`);
    await sealed.http("POST", `${SIMS}/${BOOTED}/appearance`, { appearance: "dark" });
  },
  {
    ...XCODE,
    files: {
      ...XCODE.files,
      "home/Library/Caches/wonderctl/simulator-lease.json": JSON.stringify({
        holder: "/checkouts/wt-other",
        note: "scenario",
        expires: "2099-01-01T00:00:00",
      }),
    },
  },
  MAC,
);

scenario(
  "simulators",
  "expired-lease",
  async ({ device }) => {
    // A lease that has run out frees the test simulators; the nightly's copies stay refused.
    const { sealed } = await device();
    await sealed.http("POST", `${SIMS}/${TEST_DEVICE}/appearance`, { appearance: "dark" });
    await sealed.http("POST", `${SIMS}/${NIGHTLY}/appearance`, { appearance: "dark" });
  },
  {
    ...XCODE,
    files: {
      ...XCODE.files,
      "home/Library/Caches/wonderctl/simulator-lease.json": JSON.stringify({ holder: "/x", expires: "2020-01-01T00:00:00" }),
    },
  },
  MAC,
);

scenario(
  "simulators",
  "xcode-unavailable",
  async ({ device }) => {
    // simctl fails: the list says why, and every action is unavailable.
    const { sealed } = await device();
    await sealed.http("GET", SIMS);
    await sealed.http("GET", `${SIMS}/${BOOTED}/settings`);
    await sealed.http("POST", `${SIMS}/${BOOTED}/boot`);
    await sealed.http("POST", `${SIMS}/${BOOTED}/appearance`, { appearance: "sepia" });
  },
  xcode("fail"),
  MAC,
);
