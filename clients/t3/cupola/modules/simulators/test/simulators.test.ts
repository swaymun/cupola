// @effect-diagnostics globalDate:off nodeBuiltinImport:off -- the wonderctl lease is a local wall-clock time; screenshots and the rig are files.
/**
 * crates/wonderd/src/simulators_tests.rs, translated: arguments are validated before any process
 * runs, each action is one exact simctl vector (no shell), answers are read back, and Cupola's test
 * simulators are refused under a lease. The live tests there (`#[ignore]`, a booted simulator) are
 * not translated: tests/oracle/simulators drives the routes against both hosts instead.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { Http, Router } from "@cupola/module-rpc-core";
import { makeTestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { contractErrors } from "../../computer-sessions/test/httpContract.ts";
import {
  CALL_TIMEOUT,
  canStop,
  CODESIGN,
  appearanceValue,
  contentSizeValue,
  deviceJson,
  errorCode,
  errorMessage,
  firstLanguage,
  hasHinge,
  type Invocation,
  layerWith,
  leaseActive,
  localeFor,
  makeRoutes,
  MAX_SCREENSHOT_BYTES,
  MAX_URL_BYTES,
  parseDevices,
  PLUTIL,
  processes,
  type Ran,
  reservedForTests,
  type RunFailure,
  type Runner,
  screenshotJson,
  type SimError,
  Simulators,
  SimulatorsService,
  TIMED_OUT,
  validUdid,
  validUrl,
  XCRUN,
} from "../src/index.ts";

export const BOOTED = "A1B2C3D4-0000-4000-8000-000000000001";
const SHUTDOWN = "A1B2C3D4-0000-4000-8000-000000000002";
export const TEST_DEVICE = "A1B2C3D4-0000-4000-8000-000000000003";
const NIGHTLY = "A1B2C3D4-0000-4000-8000-000000000004";
const GONE = "A1B2C3D4-0000-4000-8000-000000000005";
const DEMO_DUO = "A1B2C3D4-0000-4000-8000-000000000006";

const listing = () => ({
  devicetypes: [{ identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", name: "iPhone 17 Pro" }],
  runtimes: [{ identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-5", name: "iOS 26.5" }],
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
      { udid: SHUTDOWN, name: "iPhone 17 Pro", state: "Shutdown", isAvailable: true, deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro" },
      { udid: BOOTED.toLowerCase(), name: "Demo iPhone", state: "Booted", isAvailable: true, deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro" },
      { udid: GONE, name: "Old", state: "Shutdown", isAvailable: false, deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro" },
    ],
    "com.apple.CoreSimulator.SimRuntime.iOS-27-1": [
      { udid: TEST_DEVICE, name: "Wonder Control iPhone Duo", state: "Booted", isAvailable: true, deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo" },
      { udid: NIGHTLY, name: "Wonder Control iPhone Nightly", state: "Booted", isAvailable: true, deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro" },
      { udid: DEMO_DUO, name: "Demo iPhone Duo", state: "Booted", isAvailable: true, deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo" },
    ],
  },
});

/** A real PNG of this size (the image crate's `RgbaImage::new(w, h).write_to(…)`). */
export function png(width: number, height: number): Uint8Array {
  const chunk = (kind: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(kind, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(NodeZlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 4 + 1) * height);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", NodeZlib.deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

const ok = (stdout: string): Effect.Effect<Ran, RunFailure> => Effect.succeed({ success: true, stdout: new TextEncoder().encode(stdout) });
const failedRun = (): Effect.Effect<Ran, RunFailure> => Effect.succeed({ success: false, stdout: new Uint8Array() });

/** Records every invocation and answers like simctl, keeping written settings. */
export class Fake implements Runner {
  readonly calls: Invocation[] = [];
  readonly settings = new Map<string, string>();
  screenshot: Uint8Array | undefined;
  screenshotPath: string | undefined;
  timedOut = false;
  /** Stands in for CoreSimulator's device-data folder. */
  devicesRoot = "";

  run(invocation: Invocation): Effect.Effect<Ran, RunFailure> {
    const answer = this.#answer(invocation);
    this.calls.push(invocation);
    return answer;
  }

  #answer(invocation: Invocation): Effect.Effect<Ran, RunFailure> {
    if (invocation.program === PLUTIL) {
      return ok(
        JSON.stringify({
          "com.example.notes": { ApplicationType: "User", CFBundleDisplayName: "Notes Pro" },
          "com.example.zeta": { ApplicationType: "User", CFBundleName: "Zeta" },
          "com.apple.mobilesafari": { ApplicationType: "System", CFBundleDisplayName: "Safari" },
        }),
      );
    }
    if (invocation.program === CODESIGN) return ok("");
    const args = invocation.args;
    if (args[0] === "--sdk") {
      // The clang build: leave an executable where `-o` says.
      NodeFS.writeFileSync(args[args.indexOf("-o") + 1]!, "rig");
      return ok("");
    }
    if (this.timedOut) return Effect.fail("TimedOut");
    const settings = this.settings;
    const read = (key: string, fallback: string) => settings.get(key) ?? fallback;
    const [simctl, verb, udid, ...rest] = args;
    assert.strictEqual(simctl, "simctl");
    const is = (...expected: ReadonlyArray<string | undefined>) =>
      args.length === expected.length + 1 && expected.every((value, index) => value === undefined || args[index + 1] === value);
    if (is("list", "--json")) return ok(JSON.stringify(listing()));
    if (is("ui", undefined, undefined)) return ok(`${read(rest[0]!, rest[0] === "appearance" ? "light" : "large")}\n`);
    if (is("ui", undefined, undefined, undefined)) {
      settings.set(rest[0]!, rest[1]!);
      return ok("");
    }
    if (is("spawn", undefined, "defaults", "read", "-g", "AppleLanguages")) return ok(`(\n    "${read("AppleLanguages", "en-US")}",\n    en\n)\n`);
    if (is("spawn", undefined, "defaults", "read", "-g", "AppleLocale")) return ok(`${read("AppleLocale", "en_US")}\n`);
    if (is("spawn", undefined, "defaults", "write", "-g", undefined, undefined, undefined)) {
      settings.set(rest[3]!, rest[5]!);
      return ok("");
    }
    if (is("get_app_container", undefined, "com.example.notes")) return ok("/apps/Notes.app\n");
    if (verb === "get_app_container") return failedRun();
    if (verb === "privacy") return ok("");
    if (is("listapps", undefined)) return ok("{ }");
    if (verb === "openurl" && rest[0]?.includes("nohandler") === true) return failedRun();
    if (verb === "openurl") return ok("");
    if (is("getenv", undefined, "HOME")) return ok(`${this.devicesRoot}/${udid}/data\n`);
    if (verb === "spawn" && rest[0]?.includes("wonder-simrig-") === true && ["hinge", "orient"].includes(rest[1]!) && rest.length === 3) {
      return ok("wonder-simrig: dispatched");
    }
    if (is("boot", undefined) || is("shutdown", undefined) || is("bootstatus", undefined, "-b")) return ok("");
    if (is("io", undefined, "screenshot", "--type=png", undefined)) {
      const path = rest[2]!;
      if (this.screenshot !== undefined) NodeFS.writeFileSync(path, this.screenshot);
      this.screenshotPath = path;
      return ok("");
    }
    throw new Error(`unexpected invocation ${JSON.stringify(args)}`);
  }
}

class Rig {
  readonly fake: Fake;
  readonly simulators: Simulators;
  readonly lease: string;

  constructor(fake: Fake = new Fake()) {
    this.lease = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-simulators-test-"));
    fake.devicesRoot = NodePath.join(this.lease, "devices");
    this.fake = fake;
    this.simulators = this.shared();
  }

  /** Another handle on the same fake and lease, for a host. */
  shared(): Simulators {
    return new Simulators({
      runner: this.fake,
      leaseFile: NodePath.join(this.lease, "simulator-lease.json"),
      rigDir: NodePath.join(this.lease, "simrig"),
      devicesRoot: NodePath.join(this.lease, "devices"),
      rigSource: () => ({ source: "int main(void) { return 0; }\n", entitlements: "<plist/>\n" }),
    });
  }

  holdLease(expires: Date) {
    const pad = (value: number) => String(value).padStart(2, "0");
    const local = `${expires.getFullYear()}-${pad(expires.getMonth() + 1)}-${pad(expires.getDate())}T${pad(expires.getHours())}:${pad(expires.getMinutes())}:${pad(expires.getSeconds())}`;
    NodeFS.writeFileSync(
      NodePath.join(this.lease, "simulator-lease.json"),
      JSON.stringify({ holder: "/checkouts/wt-other", note: "scenario", expires: local }),
    );
  }

  /** Argument vectors after the booted check's listing. */
  actions(): string[][] {
    return this.fake.calls.filter((call) => call.args.join(" ") !== "simctl list --json").map((call) => [...call.args]);
  }

  programs(): string[] {
    return this.fake.calls.map((call) => call.program);
  }

  callCount(): number {
    return this.fake.calls.length;
  }
}

/**
 * `assert_http_contract`: the value against its definition in packages/protocol/schemas/wonder-http-v1.json.
 * `contentEncoding` and `contentMediaType` are annotations the Rust test's validator does not assert
 * either; the screenshot test checks the base64 is the PNG itself.
 */
function assertHttpContract(definition: string, value: unknown): void {
  const annotations = [
    `${definition}.imageBase64: the keyword contentEncoding is not read here`,
    `${definition}.imageBase64: the keyword contentMediaType is not read here`,
  ];
  assert.deepStrictEqual(
    contractErrors(definition, value).filter((error) => !annotations.includes(error)),
    [],
    definition,
  );
}

const run = <A>(effect: Effect.Effect<A, SimError>): Promise<A> => Effect.runPromise(effect);
const refusal = async (effect: Effect.Effect<unknown, SimError>): Promise<SimError | undefined> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return undefined;
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return failure?._tag === "Fail" ? (failure.error as SimError) : undefined;
};
const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);

describe("simulators (crates/wonderd/src/simulators_tests.rs)", () => {
  it("each action runs one exact simctl vector and reads it back", async () => {
    const rig = new Rig();
    const s = rig.simulators;
    // Lowercase IDs are canonicalized before they reach simctl.
    const udid = BOOTED.toLowerCase();

    assert.deepStrictEqual(await run(s.setAppearance(udid, "dark")), { udid: BOOTED, appearance: "dark", applied: true });
    const size = (await run(s.setContentSize(udid, "accessibility-extra-large"))) as Record<string, unknown>;
    assert.strictEqual(size["contentSize"], "accessibility-extra-large");
    assert.strictEqual(size["applied"], true);
    const language = (await run(s.setLanguage(udid, "zh-Hans-CN"))) as Record<string, unknown>;
    assert.strictEqual(language["language"], "zh-Hans-CN");
    assert.strictEqual(language["locale"], "zh_CN");
    assert.strictEqual(language["applied"], true);
    assert.strictEqual(language["needsRestart"], true);
    assert.strictEqual(((await run(s.resetPermissions(udid, "com.example.notes"))) as Record<string, unknown>)["reset"], true);
    assert.strictEqual(((await run(s.openUrl(udid, "https://example.com/a?b=c"))) as Record<string, unknown>)["opened"], true);
    await run(s.openUrl(udid, "myapp://path/x"));

    assert.deepStrictEqual(rig.actions(), [
      ["simctl", "ui", BOOTED, "appearance", "dark"],
      ["simctl", "ui", BOOTED, "appearance"],
      ["simctl", "ui", BOOTED, "content_size", "accessibility-extra-large"],
      ["simctl", "ui", BOOTED, "content_size"],
      ["simctl", "spawn", BOOTED, "defaults", "write", "-g", "AppleLanguages", "-array", "zh-Hans-CN"],
      ["simctl", "spawn", BOOTED, "defaults", "write", "-g", "AppleLocale", "-string", "zh_CN"],
      ["simctl", "spawn", BOOTED, "defaults", "read", "-g", "AppleLanguages"],
      ["simctl", "spawn", BOOTED, "defaults", "read", "-g", "AppleLocale"],
      ["simctl", "get_app_container", BOOTED, "com.example.notes"],
      ["simctl", "privacy", BOOTED, "reset", "all", "com.example.notes"],
      ["simctl", "openurl", BOOTED, "https://example.com/a?b=c"],
      ["simctl", "openurl", BOOTED, "myapp://path/x"],
    ]);
    // Only xcrun runs, never a shell; no call carries stdin.
    assert.isTrue(rig.programs().every((program) => program === XCRUN));
    assert.isTrue(rig.fake.calls.every((call) => call.stdin === undefined));

    assert.deepStrictEqual(await run(s.settings(BOOTED)), {
      udid: BOOTED,
      appearance: "dark",
      contentSize: "accessibility-extra-large",
      language: "zh-Hans-CN",
      locale: "zh_CN",
    });
  });

  it("app list converts simctl plist through plutil stdin", async () => {
    const rig = new Rig();
    const reply = (await run(rig.simulators.apps(BOOTED))) as Record<string, unknown>;
    assert.deepStrictEqual(reply["apps"], [
      { bundleId: "com.example.notes", name: "Notes Pro" },
      { bundleId: "com.example.zeta", name: "Zeta" },
    ]);
    const plutil = rig.fake.calls.at(-1)!;
    assert.strictEqual(plutil.program, PLUTIL);
    assert.deepStrictEqual(plutil.args, ["-convert", "json", "-o", "-", "--", "-"]);
    assert.strictEqual(new TextDecoder().decode(plutil.stdin), "{ }");
  });

  it("invalid arguments are refused before any process runs", async () => {
    const rig = new Rig();
    const s = rig.simulators;
    const longUrl = `https://example.com/${"a".repeat(MAX_URL_BYTES)}`;
    const refusals = [
      s.setAppearance("not-a-udid", "dark"),
      s.setAppearance(`${BOOTED};rm`, "dark"),
      s.setAppearance(BOOTED, "sepia"),
      s.setAppearance(BOOTED, "Dark"),
      s.setContentSize(BOOTED, "huge"),
      s.setContentSize(BOOTED, "increment"),
      s.setLanguage(BOOTED, "english"),
      s.setLanguage(BOOTED, "en_US"),
      s.setLanguage(BOOTED, "-g"),
      s.setLanguage(BOOTED, "en-US-x-private"),
      s.resetPermissions(BOOTED, "notes"),
      s.resetPermissions(BOOTED, "-com.example"),
      s.resetPermissions(BOOTED, "com.example/../x"),
      s.openUrl(BOOTED, "file:///etc/passwd"),
      s.openUrl(BOOTED, "JavaScript:alert(1)"),
      s.openUrl(BOOTED, "data:text/html,<b>x</b>"),
      s.openUrl(BOOTED, "https://example.com/\u0000"),
      s.openUrl(BOOTED, "https://exa mple.com"),
      s.openUrl(BOOTED, longUrl),
    ];
    for (const action of refusals) {
      const error = await refusal(action);
      assert.strictEqual(error?._tag, "Invalid", JSON.stringify(error));
    }
    assert.strictEqual(rig.callCount(), 0);
  });

  it("links are web or plain app schemes only", () => {
    for (const allowed of ["https://example.com/a?b=c#d", "http://localhost:8080/", "myapp://path/x?y=1", "com.example.app:/callback", "mailto:someone@example.com"]) {
      assert.isDefined(validUrl(allowed), allowed);
    }
    for (const refused of [
      "",
      "example.com",
      "//example.com",
      "1app://x",
      "https://",
      "http:relative",
      "file:///etc/passwd",
      "FILE:///etc/passwd",
      "javascript:alert(1)",
      "data:,x",
      "blob:https://example.com/x",
      "about:blank",
      "vbscript:x",
      "view-source:https://example.com",
      "https://example.com/\nX",
      "https://example.com/\u007f",
      "https://example.com/‮",
      "my app://x",
    ]) {
      assert.isUndefined(validUrl(refused), JSON.stringify(refused));
    }
    assert.isDefined(validUrl(`https://e.com/${"a".repeat(2048 - 14)}`));
    assert.isUndefined(validUrl(`https://e.com/${"a".repeat(2048 - 13)}`));
  });

  it("simctl answers are read back into known values", () => {
    assert.strictEqual(firstLanguage('(\n    "en-US"\n)\n'), "en-US");
    assert.strictEqual(firstLanguage("(\n    fr,\n    en\n)"), "fr");
    assert.isUndefined(firstLanguage("()"));
    assert.isUndefined(firstLanguage("en-US"));
    assert.isUndefined(firstLanguage('(\n    "not a tag"\n)'));
    assert.strictEqual(appearanceValue("dark"), "dark");
    assert.strictEqual(appearanceValue("unsupported"), "unsupported");
    assert.strictEqual(appearanceValue("Dark mode?"), "unknown");
    assert.strictEqual(contentSizeValue("extra-extra-large"), "extra-extra-large");
    assert.strictEqual(contentSizeValue("gigantic"), "unknown");
    assert.strictEqual(localeFor("en"), "en");
    assert.strictEqual(localeFor("pt-BR"), "pt_BR");
    assert.strictEqual(localeFor("es-419"), "es_419");
    assert.strictEqual(localeFor("sr-Latn"), "sr");
    assert.strictEqual(validUdid(BOOTED.toLowerCase()), BOOTED);
    assert.isUndefined(validUdid("A1B2C3D4-0000-4000-8000-00000000000G"));

    const devices = parseDevices(listing(), false);
    assert.deepStrictEqual(
      devices.map((d) => [d.name, d.runtime, d.state, d.deviceType, d.inUseByTests]),
      [
        ["Demo iPhone", "iOS 26.5", "booted", "iPhone 17 Pro", false],
        ["Demo iPhone Duo", "iOS 27.1", "booted", "iPhoneDuo", false],
        // Names absent from the listing fall back to the identifiers.
        ["Wonder Control iPhone Duo", "iOS 27.1", "booted", "iPhoneDuo", false],
        ["Wonder Control iPhone Nightly", "iOS 27.1", "booted", "iPhone 17 Pro", true],
        ["iPhone 17 Pro", "iOS 26.5", "shutdown", "iPhone 17 Pro", false],
      ],
    );
    assert.strictEqual(devices[0]!.udid, BOOTED);
  });

  it("wonderctl lease marks Cupola's test simulators", () => {
    const now = new Date(2026, 9, 25, 14, 0, 0).getTime();
    const lease = (expires: string) => JSON.stringify({ holder: "/x", expires });
    assert.isTrue(leaseActive(lease("2026-10-25T14:30:00"), now));
    assert.isFalse(leaseActive(lease("2026-10-25T13:59:59"), now));
    assert.isFalse(leaseActive("not json", now));
    assert.isFalse(leaseActive("{}", now));
    assert.isTrue(reservedForTests("Wonder Control iPhone", true));
    assert.isFalse(reservedForTests("Wonder Control iPhone", false));
    assert.isTrue(reservedForTests("Wonder Control iPad Nightly", false));
    assert.isFalse(reservedForTests("My iPhone", true));
  });

  it("test simulators are refused while leased but still listed", async () => {
    const rig = new Rig();
    rig.holdLease(minutesFromNow(20));
    const refused = await refusal(rig.simulators.setAppearance(TEST_DEVICE, "dark"));
    assert.deepStrictEqual(refused, { _tag: "InUseByTests" });
    assert.strictEqual(errorMessage(refused!), "This simulator is being used for tests right now.");
    assert.isDefined(await refusal(rig.simulators.screenshot(TEST_DEVICE)));
    // Nothing but the listing ran for the leased device.
    assert.deepStrictEqual(rig.actions(), []);
    const listed = await run(rig.simulators.list());
    assert.isTrue(listed.find((d) => d.udid === TEST_DEVICE)?.inUseByTests);
    await run(rig.simulators.setAppearance(BOOTED, "dark"));

    // An expired lease frees it; the nightly's copies stay refused.
    rig.holdLease(minutesFromNow(-1));
    await run(rig.simulators.setAppearance(TEST_DEVICE, "dark"));
    assert.deepStrictEqual(await refusal(rig.simulators.openUrl(NIGHTLY, "https://example.com")), { _tag: "InUseByTests" });
  });

  it("boot starts a stopped simulator and never touches test devices", async () => {
    const rig = new Rig();
    const s = rig.simulators;
    assert.deepStrictEqual(await run(s.boot(SHUTDOWN)), { udid: SHUTDOWN, state: "booted" });
    // Already running: no boot, just the wait, and still a success.
    await run(s.boot(BOOTED.toLowerCase()));
    await run(s.shutdown(BOOTED));
    // Already stopped is a success without a call.
    assert.strictEqual(((await run(s.shutdown(SHUTDOWN))) as Record<string, unknown>)["state"], "shutdown");
    assert.deepStrictEqual(rig.actions(), [
      ["simctl", "boot", SHUTDOWN],
      ["simctl", "bootstatus", SHUTDOWN, "-b"],
      ["simctl", "bootstatus", BOOTED, "-b"],
      ["simctl", "shutdown", BOOTED],
    ]);
    // Test simulators are refused with no lease held, and unknown ones are not found.
    for (const udid of [TEST_DEVICE, NIGHTLY]) {
      assert.deepStrictEqual(await refusal(s.boot(udid)), { _tag: "InUseByTests" });
      assert.deepStrictEqual(await refusal(s.shutdown(udid)), { _tag: "InUseByTests" });
    }
    assert.deepStrictEqual(await refusal(s.boot(GONE)), { _tag: "NotFound" });
    assert.strictEqual(rig.actions().length, 4);
  });

  it("only booted simulators of this host take actions", async () => {
    const rig = new Rig();
    const s = rig.simulators;
    assert.deepStrictEqual(await refusal(s.setAppearance(SHUTDOWN, "dark")), { _tag: "NotBooted" });
    assert.deepStrictEqual(await refusal(s.setAppearance(GONE, "dark")), { _tag: "NotFound" });
    assert.deepStrictEqual(await refusal(s.setAppearance("FFFFFFFF-0000-4000-8000-000000000000", "dark")), { _tag: "NotFound" });
    assert.deepStrictEqual(await refusal(s.resetPermissions(BOOTED, "com.example.missing")), { _tag: "AppNotInstalled" });
    assert.strictEqual((await refusal(s.openUrl(BOOTED, "myapp://nohandler")))?._tag, "Failed");
    assert.isTrue(rig.actions().every((args) => args[1] !== "privacy"));
    const disabled = Simulators.disabled();
    assert.strictEqual(errorCode((await refusal(disabled.list()))!), "simulator-unavailable");
    const slow = new Fake();
    slow.timedOut = true;
    const timedOut = new Rig(slow);
    assert.deepStrictEqual(await refusal(timedOut.simulators.setAppearance(BOOTED, "dark")), { _tag: "Failed", message: TIMED_OUT });
  });

  it("screenshots are validated PNG with a hash and leave no file", async () => {
    const image = png(3, 2);
    const fake = new Fake();
    fake.screenshot = image;
    const rig = new Rig(fake);
    const shot = await run(rig.simulators.screenshot(BOOTED));
    assert.deepStrictEqual([shot.width, shot.height], [3, 2]);
    assert.strictEqual(shot.sha256, NodeCrypto.createHash("sha256").update(image).digest("hex"));
    const value = screenshotJson(shot, BOOTED) as Record<string, unknown>;
    assert.strictEqual(value["mimeType"], "image/png");
    assert.strictEqual(value["byteCount"], image.length);
    const path = rig.fake.screenshotPath!;
    assert.strictEqual(NodePath.basename(path), "screen.png");
    assert.isFalse(NodeFS.existsSync(path) || NodeFS.existsSync(NodePath.dirname(path)));
    assert.deepStrictEqual(rig.actions().at(-1)!.slice(0, 5), ["simctl", "io", BOOTED, "screenshot", "--type=png"]);

    for (const bytes of [new TextEncoder().encode("GIF89a not a png"), new Uint8Array(MAX_SCREENSHOT_BYTES + 1)]) {
      const bad = new Fake();
      bad.screenshot = bytes;
      const badRig = new Rig(bad);
      assert.strictEqual((await refusal(badRig.simulators.screenshot(BOOTED)))?._tag, "Failed");
      assert.isFalse(NodeFS.existsSync(badRig.fake.screenshotPath!));
    }
  });

  it("processes pass stdin, bound output and report missing programs", async () => {
    const ran = await Effect.runPromise(processes.run({ program: "/bin/cat", args: [], stdin: new TextEncoder().encode("hello"), timeout: CALL_TIMEOUT }));
    assert.isTrue(ran.success);
    assert.strictEqual(new TextDecoder().decode(ran.stdout), "hello");
    const flood = await Effect.runPromiseExit(processes.run({ program: "/usr/bin/yes", args: [], stdin: undefined, timeout: CALL_TIMEOUT }));
    assert.isTrue(Exit.isFailure(flood) && JSON.stringify(flood.cause).includes("TooLarge"));
    const missing = await Effect.runPromiseExit(processes.run({ program: "/nonexistent/simctl", args: [], stdin: undefined, timeout: CALL_TIMEOUT }));
    assert.isTrue(Exit.isFailure(missing) && JSON.stringify(missing.cause).includes("Missing"));
  });

  it("phone routes need a paired device and match the HTTP schema", async () => {
    const fake = new Fake();
    fake.screenshot = png(4, 4);
    const rig = new Rig(fake);
    rig.holdLease(minutesFromNow(5));
    const host = await makeTestHost({ modules: [layerWith(rig.shared())] });
    try {
      // The computer's owner is not a paired device.
      assert.strictEqual((await host.owner("GET", "/api/v1/simulators")).status, 401);
      const refused = await host.owner("POST", `/api/v1/simulators/${BOOTED}/appearance`, { appearance: "dark" });
      assert.strictEqual(refused.status, 401);
      assert.strictEqual(refused.text, "paired device required");
      assert.strictEqual(rig.callCount(), 0);

      const routes = await host.run(Effect.provideService(makeRoutes, SimulatorsService, rig.shared()));
      const call = async (method: string, path: string, body?: unknown) => {
        const route = routes.find((candidate) => candidate.method === method && matches(candidate.path, path))!;
        const answer = await host.run(route.handler(deviceContext(method, path, body, params(route.path, path)!)));
        const text = Buffer.from(answer.body).toString("utf8");
        return { status: answer.status, code: Http.header(answer, "x-wonder-error"), text, json: text.startsWith("{") ? JSON.parse(text) : text };
      };
      const list = await call("GET", "/api/v1/simulators");
      assert.strictEqual(list.status, 200);
      assert.strictEqual(list.json.host.id, host.state.hostInstallationId);
      assert.strictEqual(list.json.host.name, "Test Computer");
      assert.strictEqual(list.json.simulators[0].sourceId, `simulator:${BOOTED}`);
      assertHttpContract("simulatorList", list.json);

      const at = (path: string) => `/api/v1/simulators/${BOOTED}/${path}`;
      const replies: Array<[string, string, string, unknown]> = [
        ["simulatorSettings", "GET", at("settings"), undefined],
        ["simulatorAppearanceResult", "POST", at("appearance"), { appearance: "dark" }],
        ["simulatorContentSizeResult", "POST", at("content-size"), { contentSize: "small" }],
        ["simulatorLanguageResult", "POST", at("language"), { language: "fr-FR" }],
        ["simulatorApps", "GET", at("apps"), undefined],
        ["simulatorPermissionsResetResult", "POST", at("permissions/reset"), { bundleId: "com.example.notes" }],
        ["simulatorOpenUrlResult", "POST", at("open-url"), { url: "https://example.com" }],
        ["simulatorScreenshot", "GET", at("screenshot"), undefined],
      ];
      for (const [definition, method, path, body] of replies) {
        const answer = await call(method, path, body);
        assert.strictEqual(answer.status, 200, `${definition}: ${answer.text}`);
        assertHttpContract(definition, answer.json);
        if (definition === "simulatorScreenshot") {
          assert.deepStrictEqual(new Uint8Array(Buffer.from(answer.json.imageBase64, "base64")), fake.screenshot);
          assert.strictEqual(answer.json.udid, BOOTED);
        }
      }

      const leased = await call("GET", `/api/v1/simulators/${TEST_DEVICE}/settings`);
      assert.deepStrictEqual([leased.status, leased.code, leased.text], [409, "simulator-in-use-by-tests", "This simulator is being used for tests right now."]);
      const file = await call("POST", at("open-url"), { url: "file:///etc/hosts" });
      assert.deepStrictEqual([file.status, file.code], [400, "invalid"]);
    } finally {
      await host.close();
    }
  });

  it("hinge and orientation run the rig inside a booted Duo only", async () => {
    const rig = new Rig();
    const s = rig.simulators;

    // The helper is built once, signed, then copied into the Duo's own tmp.
    const hinge = await run(s.setHinge(DEMO_DUO, 90));
    assert.deepStrictEqual(hinge, { udid: DEMO_DUO, hinge: 90 });
    assertHttpContract("simulatorHingeResult", hinge);
    const orientation = (await run(s.setOrientation(DEMO_DUO, "pud"))) as Record<string, unknown>;
    assert.strictEqual(orientation["orientation"], "pud");
    assertHttpContract("simulatorOrientationResult", orientation);
    const actions = rig.actions();
    assert.strictEqual(actions.filter((args) => args[0] === "--sdk").length, 1, "built once for two actions");
    const spawns = actions.filter((args) => args[1] === "spawn");
    assert.strictEqual(spawns.length, 2);
    assert.strictEqual(spawns[0]![2], DEMO_DUO);
    assert.isTrue(spawns[0]![3]!.startsWith(NodePath.join(rig.lease, "devices", DEMO_DUO, "data/tmp/wonder-simrig-")));
    assert.deepStrictEqual(spawns[0]!.slice(4), ["hinge", "90"]);
    assert.deepStrictEqual(spawns[1]!.slice(4), ["orient", "pud"]);
    assert.include(rig.programs(), CODESIGN);

    // Arguments are checked before any process runs.
    const before = rig.callCount();
    assert.strictEqual(errorCode((await refusal(s.setHinge(DEMO_DUO, 181)))!), "invalid");
    assert.strictEqual(errorCode((await refusal(s.setOrientation(DEMO_DUO, "sideways")))!), "invalid");
    assert.strictEqual(rig.callCount(), before);

    // A pooled test lane's posture belongs to its scenario, not to a phone.
    assert.strictEqual(errorCode((await refusal(s.setHinge(TEST_DEVICE, 90)))!), "invalid");
    assert.strictEqual(errorCode((await refusal(s.setOrientation(TEST_DEVICE, "pud")))!), "invalid");

    // A phone has no hinge, and a stopped Duo can't be moved.
    assert.strictEqual(errorCode((await refusal(s.setHinge(BOOTED, 90)))!), "invalid");
    assert.strictEqual(errorCode((await refusal(s.setHinge(SHUTDOWN, 90)))!), "simulator-not-booted");
  });

  it("the device list says which simulators have a hinge", async () => {
    const rig = new Rig();
    const devices = await run(rig.simulators.list());
    assert.deepStrictEqual(
      devices.filter((device) => (deviceJson(device) as Record<string, unknown>)["hasHinge"] === true).map((device) => device.udid),
      [DEMO_DUO, TEST_DEVICE],
    );
    assert.isTrue(devices.filter(hasHinge).length === 2);
    // Test simulators say they can't be stopped; ordinary ones can.
    const stoppable = devices.filter(canStop).map((device) => device.udid);
    assert.isTrue(stoppable.includes(BOOTED) && !stoppable.includes(TEST_DEVICE));
  });
});

/** Whether a route template (`/a/{udid}/b`) matches a path. */
function matches(template: string, path: string): boolean {
  return params(template, path) !== undefined;
}

function params(template: string, path: string): Record<string, string> | undefined {
  const want = template.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return undefined;
  const out: Record<string, string> = {};
  for (const [index, part] of want.entries()) {
    if (part.startsWith("{")) out[part.slice(1, -1)] = got[index]!;
    else if (part !== got[index]) return undefined;
  }
  return out;
}

/** A request of a paired device, as the router hands it to a route (the Rust tests pass `Extension(AuthenticatedDevice)`). */
function deviceContext(method: string, path: string, body: unknown, params: Record<string, string>): Router.RouteContext {
  return {
    request: {
      method,
      path,
      query: undefined,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(body)),
    },
    params,
    authority: { ...Http.NO_AUTHORITY, device: { deviceId: "phone", sessionBinding: "fixture" } },
  };
}
