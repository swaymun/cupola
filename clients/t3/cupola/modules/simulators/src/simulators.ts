// @effect-diagnostics nodeBuiltinImport:off -- simctl, plutil and codesign are processes; screenshots and the posture helper are files.
/**
 * Typed settings for this Mac's simulators: list, appearance, text size, language, app
 * permissions, links and screenshots (crates/wonderd/src/simulators.rs). The paired phone's
 * Simulator view and outside agents both use these actions.
 *
 * Every action is one fixed `xcrun simctl` argument vector (never a shell), with validated
 * arguments, a timeout and bounded output, and reads its result back where simctl can. Settings
 * actions only touch a simulator that is already booted on this Mac; `boot` and `shutdown` start and
 * stop one. Input (touch, buttons, typing) is not here: it stays behind a computer session's control
 * lease (`computer-sessions`).
 *
 * Cupola's own test simulators ("Wonder Control …") are refused while a `scripts/wonderctl` lease is
 * active, and the nightly's copies always, so nobody changes a device under a running scenario;
 * boot and shutdown refuse every "Wonder Control" device, since pooled lanes hold no lease. Listing
 * still shows them.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Serde } from "@cupola/module-rpc-core";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

export const XCRUN = "/usr/bin/xcrun";
export const PLUTIL = "/usr/bin/plutil";
export const CODESIGN = "/usr/bin/codesign";
/** What the rig accepts for `orient` (the Duo's screens swap by turning 180°). */
export const ORIENTATIONS = ["portrait", "pud", "landscape-left", "landscape-right", "faceup", "facedown"] as const;
/** One simctl call; a hung CoreSimulator never holds a request longer. */
export const CALL_TIMEOUT = Duration.seconds(15);
/** Waiting for a started simulator to finish booting. */
export const BOOT_TIMEOUT = Duration.seconds(120);
/** The posture helper waits for the simulator's virtual device to attach. */
const RIG_TIMEOUT = Duration.seconds(30);
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Base64 twice (here, then in a sealed relay answer) stays under 16 MB. */
export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
export const MAX_URL_BYTES = 2048;
const MAX_LISTED = 200;
const MAX_APPS = 200;
/** Concurrent simctl processes per host. */
const MAX_CALLS = 4;

export const APPEARANCES = ["light", "dark"] as const;
/** The UIContentSizeCategory names `simctl ui <udid> content_size` accepts. */
export const CONTENT_SIZES = [
  "extra-small",
  "small",
  "medium",
  "large",
  "extra-large",
  "extra-extra-large",
  "extra-extra-extra-large",
  "accessibility-medium",
  "accessibility-large",
  "accessibility-extra-large",
  "accessibility-extra-extra-large",
  "accessibility-extra-extra-extra-large",
] as const;
/** Schemes that read local files or run script in whatever opens them. */
const REFUSED_SCHEMES = ["file", "javascript", "data", "blob", "about", "vbscript", "filesystem", "view-source"];
const TEST_DEVICE_PREFIX = "Wonder Control ";
const NIGHTLY_DEVICE_SUFFIX = " Nightly";

export const LANGUAGE_RESTART_MESSAGE =
  "Apps use the new language the next time they open. The Home Screen and Settings change after the simulator restarts.";
/** Outside agents get settings and screenshots; touch input needs the phone's control lease, which an agent cannot hold. */
export const AGENT_INPUT_UNAVAILABLE =
  "Agents can't tap, swipe or type in simulators. They can list simulators, take screenshots and change settings; to use a simulator by touch, open it in Cupola's Simulator view on your phone.";

/** One process to run: a fixed program and its exact argument vector. */
export interface Invocation {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin: Uint8Array | undefined;
  readonly timeout: Duration.Duration;
}

export interface Ran {
  readonly success: boolean;
  readonly stdout: Uint8Array;
}

export type RunFailure = "Missing" | "TimedOut" | "TooLarge" | "Io";

/** Runs simctl/plutil. Tests substitute a recorder; the host runs processes. */
export interface Runner {
  run(invocation: Invocation): Effect.Effect<Ran, RunFailure>;
}

/** The host's runner: one process per call, its standard error dropped, its output bounded. */
export const processes: Runner = {
  run: (invocation) =>
    Effect.timeoutOrElse(spawnBounded(invocation), {
      duration: invocation.timeout,
      // The interrupted process is killed by its finalizer, as dropping the Rust child does.
      orElse: () => Effect.fail<RunFailure>("TimedOut"),
    }),
};

const spawnBounded = (invocation: Invocation): Effect.Effect<Ran, RunFailure> =>
    Effect.callback<Ran, RunFailure>((resume) => {
      let child: NodeChildProcess.ChildProcess;
      try {
        child = NodeChildProcess.spawn(invocation.program, [...invocation.args], {
          stdio: [invocation.stdin === undefined ? "ignore" : "pipe", "pipe", "ignore"],
        });
      } catch (error) {
        return resume(Effect.fail(spawnFailure(error)));
      }
      let settled = false;
      const finish = (result: Effect.Effect<Ran, RunFailure>) => {
        if (settled) return;
        settled = true;
        // On overflow the child is killed, as dropping the Rust child does.
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        resume(result);
      };
      const chunks: Buffer[] = [];
      let size = 0;
      child.on("error", (error) => finish(Effect.fail(spawnFailure(error))));
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) return finish(Effect.fail("TooLarge"));
        chunks.push(chunk);
      });
      child.on("close", (code) => {
        finish(Effect.succeed({ success: code === 0, stdout: new Uint8Array(Buffer.concat(chunks)) }));
      });
      if (invocation.stdin !== undefined && child.stdin !== null) {
        // A closed pipe shows up as the child's own failure.
        child.stdin.on("error", () => undefined);
        child.stdin.end(invocation.stdin);
      }
      return Effect.sync(() => {
        settled = true;
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
    });

const spawnFailure = (error: unknown): RunFailure =>
  (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "Missing" : "Io";

/** Why an action was refused or failed, in words for the person using it. */
export type SimError =
  | { readonly _tag: "Invalid"; readonly message: string }
  | { readonly _tag: "Unavailable"; readonly message: string }
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "NotBooted" }
  | { readonly _tag: "InUseByTests" }
  | { readonly _tag: "AppNotInstalled" }
  | { readonly _tag: "Failed"; readonly message: string };

export const invalid = (message: string): SimError => ({ _tag: "Invalid", message });
export const unavailable = (message: string): SimError => ({ _tag: "Unavailable", message });
export const failed = (message: string): SimError => ({ _tag: "Failed", message });
export const NOT_FOUND: SimError = { _tag: "NotFound" };
export const NOT_BOOTED: SimError = { _tag: "NotBooted" };
export const IN_USE_BY_TESTS: SimError = { _tag: "InUseByTests" };
export const APP_NOT_INSTALLED: SimError = { _tag: "AppNotInstalled" };

export function errorStatus(error: SimError): number {
  switch (error._tag) {
    case "Invalid":
      return 400;
    case "Unavailable":
      return 503;
    case "NotFound":
      return 404;
    case "NotBooted":
    case "InUseByTests":
      return 409;
    case "AppNotInstalled":
      return 422;
    case "Failed":
      return 502;
  }
}

/** Stable for clients (`x-wonder-error`, MCP error codes). */
export function errorCode(error: SimError): string {
  switch (error._tag) {
    case "Invalid":
      return "invalid";
    case "Unavailable":
      return "simulator-unavailable";
    case "NotFound":
      return "simulator-not-found";
    case "NotBooted":
      return "simulator-not-booted";
    case "InUseByTests":
      return "simulator-in-use-by-tests";
    case "AppNotInstalled":
      return "app-not-installed";
    case "Failed":
      return "simulator-action-failed";
  }
}

export function errorMessage(error: SimError): string {
  switch (error._tag) {
    case "Invalid":
    case "Unavailable":
    case "Failed":
      return error.message;
    case "NotFound":
      return "This simulator isn't on this computer anymore.";
    case "NotBooted":
      return "This simulator isn't running. Start it on the computer, then try again.";
    case "InUseByTests":
      return "This simulator is being used for tests right now.";
    case "AppNotInstalled":
      return "That app isn't installed in this simulator.";
  }
}

const NO_XCODE = "Xcode isn't set up on this computer, so its simulators can't be used.";
const NOT_A_MAC = "Simulators work on a Mac with Xcode.";
export const TIMED_OUT = "The simulator didn't answer in time. Try again.";
const BUSY = "The simulator is busy with other requests. Try again in a moment.";
const HINGE_FAILED = "The simulator's hinge couldn't be moved. Try again.";

function runFailure(failure: RunFailure): SimError {
  switch (failure) {
    case "Missing":
      return unavailable(NO_XCODE);
    case "TimedOut":
      return failed(TIMED_OUT);
    case "TooLarge":
      return failed("The simulator's answer was too large.");
    case "Io":
      return failed("The simulator couldn't be reached. Try again.");
  }
}

export type DeviceState = "booted" | "shutdown" | "booting" | "shuttingDown" | "unknown";

/** One simulator as the phone's device picker shows it. */
export interface Device {
  readonly udid: string;
  readonly name: string;
  readonly runtime: string;
  readonly state: DeviceState;
  readonly deviceType: string;
  readonly inUseByTests: boolean;
}

/** Start and stop refuse Cupola's own test simulators, leased or not. */
export const canStop = (device: Device): boolean => !device.inUseByTests && !device.name.startsWith(TEST_DEVICE_PREFIX);

/** Only the iPhone Duo simulator has a hinge to move. */
export const hasHinge = (device: Device): boolean => device.deviceType.includes("Duo");

export const deviceJson = (device: Device): Serde.Writable => ({
  udid: device.udid,
  sourceId: `simulator:${device.udid}`,
  name: device.name,
  runtime: device.runtime,
  state: device.state,
  deviceType: device.deviceType,
  inUseByTests: device.inUseByTests,
  hasHinge: hasHinge(device),
  canStop: canStop(device),
});

export interface Screenshot {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
}

/** Metadata without the image bytes. */
export const screenshotSummary = (shot: Screenshot, udid: string): Record<string, Serde.Writable> => ({
  udid,
  mimeType: "image/png",
  byteCount: shot.png.length,
  width: shot.width,
  height: shot.height,
  sha256: shot.sha256,
});

export const screenshotJson = (shot: Screenshot, udid: string): Serde.Writable => ({
  ...screenshotSummary(shot, udid),
  imageBase64: Buffer.from(shot.png).toString("base64"),
});

export interface SimulatorsOptions {
  readonly runner: Runner | undefined;
  /** `scripts/wonderctl`'s one-simulator-at-a-time lease on this Mac. */
  readonly leaseFile: string | undefined;
  /** Where the compiled posture helper lives; none disables hinge control. */
  readonly rigDir?: string | undefined;
  /** CoreSimulator's folder of device data; a posture helper is only ever copied into the target simulator's own `data/tmp` below it. */
  readonly devicesRoot?: string | undefined;
  /** The posture helper's source and entitlements (apps/ios/control/rig), read when it is first built. */
  readonly rigSource?: () => { readonly source: string; readonly entitlements: string };
  readonly arch?: string;
}

/** apps/ios/control/rig: the Duo posture helper scripts/wonderctl's `simrig` builds; built here from the same source. */
export function repoRigSource(): { source: string; entitlements: string } {
  const rig = new URL("../../../../../../apps/ios/control/rig/", import.meta.url);
  return {
    source: NodeFS.readFileSync(new URL("main.m", rig), "utf8"),
    entitlements: NodeFS.readFileSync(new URL("rig.entitlements", rig), "utf8"),
  };
}

const utf8 = new TextDecoder();
const text = (bytes: Uint8Array): string => utf8.decode(bytes);
const sha256Hex = (bytes: Uint8Array | string): string => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export class Simulators {
  readonly #runner: Runner | undefined;
  readonly #leaseFile: string | undefined;
  readonly #rigDir: string | undefined;
  readonly #devicesRoot: string | undefined;
  readonly #rigSource: () => { readonly source: string; readonly entitlements: string };
  readonly #arch: string;
  readonly #rigBuild = Semaphore.makeUnsafe(1);
  readonly #calls = Semaphore.makeUnsafe(MAX_CALLS);

  constructor(options: SimulatorsOptions) {
    this.#runner = options.runner;
    this.#leaseFile = options.leaseFile;
    this.#rigDir = options.rigDir;
    this.#devicesRoot = options.devicesRoot;
    this.#rigSource = options.rigSource ?? repoRigSource;
    this.#arch = options.arch ?? process.arch;
  }

  /** The host's own simctl on macOS; unavailable elsewhere. `home` is the host's `HOME`. */
  static onThisMac(platform: NodeJS.Platform, home: string | undefined): Simulators {
    if (platform !== "darwin") return Simulators.disabled();
    return new Simulators({
      runner: processes,
      leaseFile: home === undefined ? undefined : NodePath.join(home, "Library/Caches/wonderctl/simulator-lease.json"),
      rigDir: home === undefined ? undefined : NodePath.join(home, "Library/Caches/wonderd/simrig"),
      devicesRoot: home === undefined ? undefined : NodePath.join(home, "Library/Developer/CoreSimulator/Devices"),
    });
  }

  static disabled(): Simulators {
    return new Simulators({ runner: undefined, leaseFile: undefined });
  }

  run(program: string, args: ReadonlyArray<string>, stdin: Uint8Array | undefined, timeout: Duration.Duration): Effect.Effect<Ran, SimError> {
    const runner = this.#runner;
    if (runner === undefined) return Effect.fail(unavailable(NOT_A_MAC));
    const calls = this.#calls;
    return Effect.scoped(
      Effect.gen(function* () {
        const permit = yield* Effect.timeoutOption(Semaphore.takeScoped(calls, 1), CALL_TIMEOUT);
        if (Option.isNone(permit)) return yield* Effect.fail(failed(BUSY));
        return yield* Effect.mapError(runner.run({ program, args, stdin, timeout }), runFailure);
      }),
    );
  }

  simctl(args: ReadonlyArray<string>): Effect.Effect<Ran, SimError> {
    return this.run(XCRUN, ["simctl", ...args], undefined, CALL_TIMEOUT);
  }

  #testLeaseActive(nowMillis: number): boolean {
    if (this.#leaseFile === undefined) return false;
    let content: string;
    try {
      content = NodeFS.readFileSync(this.#leaseFile, "utf8");
    } catch {
      return false;
    }
    return leaseActive(content, nowMillis);
  }

  /** Every simulator this Mac's Xcode can run, booted first. */
  list(): Effect.Effect<ReadonlyArray<Device>, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const ran = yield* self.simctl(["list", "--json"]);
      if (!ran.success) return yield* Effect.fail(unavailable(NO_XCODE));
      const listing = Serde.parseSlice(ran.stdout);
      if (listing._tag === "Failure") return yield* Effect.fail(unavailable(NO_XCODE));
      return parseDevices(listing.success, self.#testLeaseActive(yield* Clock.currentTimeMillis));
    });
  }

  #find(udid: string): Effect.Effect<Device, SimError> {
    return Effect.flatMap(this.list(), (devices) =>
      Effect.mapError(Effect.fromOption(Option.fromNullishOr(devices.find((candidate) => candidate.udid === udid))), () => NOT_FOUND),
    );
  }

  /** The device, only when it is booted here and free to change. */
  booted(raw: string): Effect.Effect<string, SimError> {
    const udid = validUdid(raw);
    if (udid === undefined) return Effect.fail(invalid("That isn't a simulator ID."));
    return Effect.flatMap(this.#find(udid), (device) => {
      if (device.state !== "booted") return Effect.fail(NOT_BOOTED);
      if (device.inUseByTests) return Effect.fail(IN_USE_BY_TESTS);
      return Effect.succeed(udid);
    });
  }

  /** The device to start or stop: never one of Cupola's test simulators, leased or not (pooled lanes hold no lease). */
  #startable(raw: string): Effect.Effect<Device, SimError> {
    const udid = validUdid(raw);
    if (udid === undefined) return Effect.fail(invalid("That isn't a simulator ID."));
    return Effect.filterOrFail(
      this.#find(udid),
      (device) => !device.inUseByTests && !device.name.startsWith(TEST_DEVICE_PREFIX),
      () => IN_USE_BY_TESTS,
    );
  }

  #stateOf(udid: string): Effect.Effect<DeviceState, SimError> {
    return Effect.map(this.list(), (devices) => devices.find((device) => device.udid === udid)?.state ?? "unknown");
  }

  /** Starts a stopped simulator and waits until it has finished booting. A running one is a success too: the answer is its state. */
  boot(raw: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const device = yield* self.#startable(raw);
      const udid = device.udid;
      if (device.state !== "booted" && !(yield* self.simctl(["boot", udid])).success) {
        // Booted or booting meanwhile (someone else started it) is fine.
        const now = yield* self.#stateOf(udid);
        if (now !== "booted" && now !== "booting") return yield* Effect.fail(failed("The simulator couldn't be started. Try again."));
      }
      const waited = yield* Effect.result(self.run(XCRUN, ["simctl", "bootstatus", udid, "-b"], undefined, BOOT_TIMEOUT));
      if (waited._tag === "Success") {
        if (waited.success.success) return { udid, state: "booted" };
        return yield* Effect.fail(failed("The simulator couldn't finish starting. Try again."));
      }
      const error = waited.failure;
      if (error._tag === "Failed" && error.message === TIMED_OUT) {
        return yield* Effect.fail(failed("The simulator is taking too long to start. Try again."));
      }
      return yield* Effect.fail(error);
    });
  }

  /** Stops a simulator; one that is already stopped is a success. */
  shutdown(raw: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const device = yield* self.#startable(raw);
      const udid = device.udid;
      if (device.state !== "shutdown" && !(yield* self.simctl(["shutdown", udid])).success && (yield* self.#stateOf(udid)) !== "shutdown") {
        return yield* Effect.fail(failed("The simulator couldn't be stopped. Try again."));
      }
      return { udid, state: "shutdown" };
    });
  }

  #readUi(udid: string, option: string): Effect.Effect<string, SimError> {
    return Effect.flatMap(this.simctl(["ui", udid, option]), (ran) =>
      ran.success ? Effect.succeed(text(ran.stdout).trim()) : Effect.fail(failed("The simulator's settings couldn't be read.")),
    );
  }

  #readGlobal(udid: string, key: string): Effect.Effect<string | undefined, SimError> {
    // A missing key exits 1; that is an unset value, not a failure.
    return Effect.map(this.simctl(["spawn", udid, "defaults", "read", "-g", key]), (ran) =>
      ran.success ? text(ran.stdout).trim() : undefined,
    );
  }

  #currentLanguage(udid: string): Effect.Effect<readonly [string | undefined, string | undefined], SimError> {
    const self = this;
    return Effect.gen(function* () {
      const languages = yield* self.#readGlobal(udid, "AppleLanguages");
      const locale = yield* self.#readGlobal(udid, "AppleLocale");
      return [
        languages === undefined ? undefined : firstLanguage(languages),
        locale !== undefined && validLocale(locale) ? locale : undefined,
      ] as const;
    });
  }

  settings(raw: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const udid = yield* self.booted(raw);
      const appearance = yield* self.#readUi(udid, "appearance");
      const contentSize = yield* self.#readUi(udid, "content_size");
      const [language, locale] = yield* self.#currentLanguage(udid);
      return {
        udid,
        appearance: appearanceValue(appearance),
        contentSize: contentSizeValue(contentSize),
        language: language ?? null,
        locale: locale ?? null,
      };
    });
  }

  setAppearance(raw: string, appearance: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      if (!(APPEARANCES as ReadonlyArray<string>).includes(appearance)) return yield* Effect.fail(invalid("Choose Light or Dark."));
      const udid = yield* self.booted(raw);
      if (!(yield* self.simctl(["ui", udid, "appearance", appearance])).success) {
        return yield* Effect.fail(failed("The simulator couldn't change its appearance. Try again."));
      }
      const now = appearanceValue(yield* self.#readUi(udid, "appearance"));
      return { udid, appearance: now, applied: now === appearance };
    });
  }

  setContentSize(raw: string, size: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      if (!(CONTENT_SIZES as ReadonlyArray<string>).includes(size)) return yield* Effect.fail(invalid("Choose one of the listed text sizes."));
      const udid = yield* self.booted(raw);
      if (!(yield* self.simctl(["ui", udid, "content_size", size])).success) {
        return yield* Effect.fail(failed("The simulator couldn't change its text size. Try again."));
      }
      const now = contentSizeValue(yield* self.#readUi(udid, "content_size"));
      return { udid, contentSize: now, applied: now === size };
    });
  }

  /** Writes the device's global AppleLanguages and AppleLocale. Running apps and the system keep the old language until they restart. */
  setLanguage(raw: string, language: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const locale = localeFor(language);
      if (locale === undefined) return yield* Effect.fail(invalid("Choose a language such as en, fr-FR or zh-Hans-CN."));
      const udid = yield* self.booted(raw);
      for (const args of [
        ["spawn", udid, "defaults", "write", "-g", "AppleLanguages", "-array", language],
        ["spawn", udid, "defaults", "write", "-g", "AppleLocale", "-string", locale],
      ]) {
        if (!(yield* self.simctl(args)).success) {
          return yield* Effect.fail(failed("The simulator couldn't change its language. Try again."));
        }
      }
      const [nowLanguage, nowLocale] = yield* self.#currentLanguage(udid);
      return {
        udid,
        language: nowLanguage ?? null,
        locale: nowLocale ?? null,
        applied: nowLanguage === language && nowLocale === locale,
        needsRestart: true,
        message: LANGUAGE_RESTART_MESSAGE,
      };
    });
  }

  /** Apps the owner installed, for choosing which one to reset. */
  apps(raw: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const udid = yield* self.booted(raw);
      const listed = yield* self.simctl(["listapps", udid]);
      const unreadable = failed("The simulator's apps couldn't be read.");
      if (!listed.success) return yield* Effect.fail(unreadable);
      // simctl prints an old-style plist; plutil turns it into JSON.
      const converted = yield* self.run(PLUTIL, ["-convert", "json", "-o", "-", "--", "-"], listed.stdout, CALL_TIMEOUT);
      const apps = Serde.parseSlice(converted.stdout);
      if (apps._tag === "Failure" || !converted.success) return yield* Effect.fail(unreadable);
      return { udid, apps: userApps(apps.success) };
    });
  }

  /** Resets every privacy permission of one installed app, so it asks again. */
  resetPermissions(raw: string, bundleId: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      if (!validBundleId(bundleId)) return yield* Effect.fail(invalid("That isn't an app ID."));
      const udid = yield* self.booted(raw);
      if (!(yield* self.simctl(["get_app_container", udid, bundleId])).success) return yield* Effect.fail(APP_NOT_INSTALLED);
      if (!(yield* self.simctl(["privacy", udid, "reset", "all", bundleId])).success) {
        return yield* Effect.fail(failed("The app's permissions couldn't be reset. Try again."));
      }
      return { udid, bundleId, reset: true };
    });
  }

  openUrl(raw: string, given: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const url = validUrl(given);
      if (url === undefined) {
        return yield* Effect.fail(invalid("Open a web link (http or https) or an app link such as myapp://path."));
      }
      const udid = yield* self.booted(raw);
      if (!(yield* self.simctl(["openurl", udid, url])).success) {
        return yield* Effect.fail(failed("No app in this simulator opens that link."));
      }
      return { udid, url, opened: true };
    });
  }

  /** Moves a booted Duo simulator's hinge: 0 is closed, 180 flat open. */
  setHinge(raw: string, degrees: number): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      if (degrees > 180) return yield* Effect.fail(invalid("The hinge opens from 0 to 180 degrees."));
      const udid = yield* self.#rigTarget(raw);
      yield* self.#rig(udid, ["hinge", String(degrees)]);
      return { udid, hinge: degrees };
    });
  }

  /** Turns a booted Duo simulator (portrait, upside down, landscape...); turning it half a turn swaps its two screens. */
  setOrientation(raw: string, orientation: string): Effect.Effect<Serde.Writable, SimError> {
    const self = this;
    return Effect.gen(function* () {
      if (!(ORIENTATIONS as ReadonlyArray<string>).includes(orientation)) return yield* Effect.fail(invalid("That isn't a screen orientation."));
      const udid = yield* self.#rigTarget(raw);
      yield* self.#rig(udid, ["orient", orientation]);
      return { udid, orientation };
    });
  }

  /** The booted Duo this posture change may move. */
  #rigTarget(raw: string): Effect.Effect<string, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const udid = yield* self.booted(raw);
      const device = yield* self.#find(udid);
      if (!hasHinge(device)) return yield* Effect.fail(invalid("Only the iPhone Duo simulator has a hinge."));
      // A pooled test lane belongs to a running scenario; its posture isn't ours to move, the same as Stop.
      if (!canStop(device)) {
        return yield* Effect.fail(invalid("This simulator is in use for tests; its hinge can't be moved from here."));
      }
      return udid;
    });
  }

  /**
   * Builds the helper once (clang, then an ad-hoc signature; the entitlements live in `__TEXT`
   * because launchd_sim rejects them in a signature).
   */
  #rigBinary(): Effect.Effect<readonly [binary: string, digest: string], SimError> {
    const self = this;
    const root = this.#rigDir;
    if (root === undefined) return Effect.fail(unavailable(NOT_A_MAC));
    const target = this.#arch === "x64" ? "x86_64-apple-ios17.0-simulator" : "arm64-apple-ios17.0-simulator";
    const io = failed(HINGE_FAILED);
    const fs = <A>(work: () => A): Effect.Effect<A, SimError> => Effect.try({ try: work, catch: () => io });
    return Semaphore.withPermit(this.#rigBuild)(
      Effect.gen(function* () {
        const { source, entitlements } = yield* fs(self.#rigSource);
        const digest = sha256Hex([source, entitlements, target].join("\0")).slice(0, 16);
        const directory = NodePath.join(root, digest);
        const binary = NodePath.join(directory, "wonder-simrig");
        if (NodeFS.existsSync(binary)) return [binary, digest] as const;
        const sourcePath = NodePath.join(directory, "main.m");
        const entitlementsPath = NodePath.join(directory, "rig.entitlements");
        yield* fs(() => {
          NodeFS.mkdirSync(directory, { recursive: true });
          NodeFS.writeFileSync(sourcePath, source);
          NodeFS.writeFileSync(entitlementsPath, entitlements);
        });
        const partial = NodePath.join(directory, "wonder-simrig.partial");
        const compile = [
          "--sdk",
          "iphonesimulator",
          "clang",
          "-target",
          target,
          "-DWONDER_SIMRIG_STANDALONE=1",
          "-fobjc-arc",
          "-Wall",
          "-Werror",
          "-O1",
          "-framework",
          "Foundation",
          "-framework",
          "CoreFoundation",
          sourcePath,
          "-o",
          partial,
          `-Wl,-sectcreate,__TEXT,__entitlements,${entitlementsPath}`,
        ];
        if (!(yield* self.run(XCRUN, compile, undefined, BOOT_TIMEOUT)).success) return yield* Effect.fail(io);
        if (!(yield* self.run(CODESIGN, ["-s", "-", "--force", partial], undefined, CALL_TIMEOUT)).success) return yield* Effect.fail(io);
        yield* fs(() => NodeFS.renameSync(partial, binary));
        return [binary, digest] as const;
      }),
    );
  }

  /** Runs the helper inside the simulator, from its own `tmp`. */
  #rig(udid: string, args: ReadonlyArray<string>): Effect.Effect<void, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const io = failed(HINGE_FAILED);
      const [binary, digest] = yield* self.#rigBinary();
      const home = text((yield* self.simctl(["getenv", udid, "HOME"])).stdout).trim();
      // Only into this simulator's own data folder, whatever getenv says.
      const expected = self.#devicesRoot === undefined ? undefined : NodePath.join(self.#devicesRoot, udid, "data");
      if (expected === undefined || !samePath(expected, home)) return yield* Effect.fail(io);
      const destination = NodePath.join(home, "tmp", `wonder-simrig-${digest}`);
      if (!NodeFS.existsSync(destination)) {
        // Copy beside it and rename, so an interrupted copy never leaves a truncated helper that every later call would run.
        const partial = `${destination}.partial`;
        const copied = yield* Effect.result(
          Effect.try({
            try: () => {
              NodeFS.mkdirSync(NodePath.join(home, "tmp"), { recursive: true });
              NodeFS.copyFileSync(binary, partial);
              NodeFS.chmodSync(partial, NodeFS.statSync(binary).mode & 0o7777);
              NodeFS.renameSync(partial, destination);
            },
            catch: () => io,
          }),
        );
        if (copied._tag === "Failure") {
          NodeFS.rmSync(partial, { force: true });
          return yield* Effect.fail(io);
        }
      }
      const ran = yield* self.run(XCRUN, ["simctl", "spawn", udid, destination, ...args], undefined, RIG_TIMEOUT);
      if (!ran.success) return yield* Effect.fail(io);
    });
  }

  screenshot(raw: string): Effect.Effect<Screenshot, SimError> {
    const self = this;
    return Effect.gen(function* () {
      const udid = yield* self.booted(raw);
      const unreadable = failed("The simulator's screen couldn't be captured. Try again.");
      // A private directory per capture, removed whatever happens.
      const directory = yield* Effect.try({
        try: () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-simulator-")),
        catch: () => unreadable,
      });
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          const path = NodePath.join(directory, "screen.png");
          if (!(yield* self.simctl(["io", udid, "screenshot", "--type=png", path])).success) return yield* Effect.fail(unreadable);
          const size = yield* Effect.try({ try: () => NodeFS.statSync(path).size, catch: () => unreadable });
          if (size > MAX_SCREENSHOT_BYTES) return yield* Effect.fail(failed("The screenshot was too large to send."));
          const png = yield* Effect.try({ try: () => new Uint8Array(NodeFS.readFileSync(path)), catch: () => unreadable });
          const dimensions = pngDimensions(png);
          if (dimensions === undefined) return yield* Effect.fail(unreadable);
          return { png, width: dimensions[0], height: dimensions[1], sha256: sha256Hex(png) };
        }),
        Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
      );
    });
  }
}

/** Rust `Path` equality: by components, so a doubled or trailing separator and `.` do not matter. */
function samePath(left: string, right: string): boolean {
  const parts = (path: string) => [path.startsWith("/") ? "/" : "", ...path.split("/").filter((part) => part !== "" && part !== ".")].join("\0");
  return parts(left) === parts(right);
}

const HEX = /^[0-9a-fA-F]+$/;

/** Validates and canonicalizes (uppercase) a simulator UDID. */
export function validUdid(udid: string): string | undefined {
  const groups = udid.split("-");
  const lengths = [8, 4, 4, 4, 12];
  const shaped = groups.length === 5 && groups.every((group, index) => group.length === lengths[index] && HEX.test(group));
  return shaped ? udid.toUpperCase() : undefined;
}

const alphanumeric = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);

export function validBundleId(id: string): boolean {
  const parts = id.split(".");
  return (
    Buffer.byteLength(id, "utf8") <= 155 &&
    parts.length >= 2 &&
    parts.every(
      (part) =>
        part.length > 0 &&
        alphanumeric(part.charCodeAt(0)) &&
        [...part].every((char) => alphanumeric(char.charCodeAt(0)) || char === "-" || char === "_"),
    )
  );
}

/**
 * A BCP-47 language with optional script and region: en, pt-BR, zh-Hans-CN. Returns the matching
 * AppleLocale (language_REGION, or the language alone).
 */
export function localeFor(tag: string): string | undefined {
  const parts = tag.split("-");
  const language = parts[0]!;
  if (!/^[a-z]{2,3}$/.test(language)) return undefined;
  let rest = parts.slice(1);
  if (rest.length > 0 && /^[A-Z][a-z]{3}$/.test(rest[0]!)) rest = rest.slice(1);
  if (rest.length === 0) return language;
  if (rest.length === 1 && /^([A-Z]{2}|[0-9]{3})$/.test(rest[0]!)) return `${language}_${rest[0]}`;
  return undefined;
}

function validLocale(locale: string): boolean {
  return locale.length > 0 && locale.length <= 32 && /^[A-Za-z0-9_\-@=]+$/.test(locale);
}

/** The first language of `defaults read -g AppleLanguages`, an old-style plist array such as `(\n    "en-US",\n    fr\n)`. */
export function firstLanguage(output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")") || trimmed.length < 2) return undefined;
  const inner = trimmed.slice(1, -1);
  const first = inner
    .split(",")
    .map((item) => trimQuotes(item.trim()))
    .find((item) => item !== "");
  return first !== undefined && localeFor(first) !== undefined ? first : undefined;
}

/** Rust `trim_matches('"')`. */
const trimQuotes = (item: string): string => item.replace(/^"+/, "").replace(/"+$/, "");

/** simctl's answer, or `unknown` for anything else it might print. */
export function appearanceValue(value: string): string {
  return ["light", "dark", "unsupported"].includes(value) ? value : "unknown";
}

export function contentSizeValue(value: string): string {
  return [...CONTENT_SIZES, "unsupported"].includes(value) ? value : "unknown";
}

/** Rust `char::is_control` and `char::is_whitespace`, and invisible and direction-changing characters that disguise a link. */
const DISGUISED = /[\p{Cc}\p{White_Space}​-‏‪-‮⁠-⁩﻿]/u;

/** Web links, and app links whose scheme is plain letters; nothing that reads files or runs script, no control characters, at most 2 KB. */
export function validUrl(raw: string): string | undefined {
  if (raw === "" || Buffer.byteLength(raw, "utf8") > MAX_URL_BYTES || DISGUISED.test(raw)) return undefined;
  const colon = raw.indexOf(":");
  if (colon < 0) return undefined;
  const scheme = raw.slice(0, colon);
  const schemeOk = scheme.length <= 64 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme);
  if (!schemeOk || REFUSED_SCHEMES.includes(scheme.toLowerCase())) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const protocol = url.protocol.slice(0, -1);
  const web = protocol === "http" || protocol === "https";
  // `http:host` would parse as `http://host/`; ask for the full form.
  if (web && (!raw.slice(scheme.length).startsWith("://") || url.hostname === "")) return undefined;
  const canonical = url.href;
  return Buffer.byteLength(canonical, "utf8") <= MAX_URL_BYTES ? canonical : undefined;
}

const NAIVE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/** `expires` is wonderctl's local, timezone-less ISO time. */
export function leaseActive(content: string, nowMillis: number): boolean {
  const lease = Serde.parse(content);
  if (lease._tag === "Failure" || lease.success === null || typeof lease.success !== "object" || Array.isArray(lease.success)) {
    return false;
  }
  const expires = (lease.success as { readonly [key: string]: Serde.Value })["expires"];
  if (typeof expires !== "string") return false;
  const naive = NAIVE.exec(expires);
  let at: number | undefined;
  if (naive !== null) {
    const [year, month, day, hour, minute, second] = naive.slice(1, 7).map(Number) as [number, number, number, number, number, number];
    const millis = Number((naive[7] ?? "0").padEnd(3, "0").slice(0, 3));
    const local = localMillis(year, month, day, hour, minute, second, millis);
    if (local !== undefined) at = local;
  } else if (RFC3339.test(expires)) {
    const parsed = Date.parse(expires.replace(" ", "T"));
    if (!Number.isNaN(parsed)) at = parsed;
  }
  return at !== undefined && at > nowMillis;
}

/**
 * A wall-clock time in this computer's time zone, as chrono's `NaiveDateTime` compared with
 * `Local::now().naive_local()`; undefined for a date that does not exist (February 30), which chrono
 * refuses and `Date` would roll over.
 */
function localMillis(year: number, month: number, day: number, hour: number, minute: number, second: number, millis: number): number | undefined {
  // @effect-diagnostics-next-line globalDate:off -- wonderctl writes the lease in the computer's own time zone.
  const local = new Date(year, month - 1, day, hour, minute, second, millis);
  const real = local.getFullYear() === year && local.getMonth() === month - 1 && local.getDate() === day && hour < 24 && minute < 60 && second < 60;
  return real ? local.getTime() : undefined;
}

/** Cupola's own test devices: the nightly's always, the rest under a lease. */
export function reservedForTests(name: string, leaseIsActive: boolean): boolean {
  return name.startsWith(TEST_DEVICE_PREFIX) && (leaseIsActive || name.endsWith(NIGHTLY_DEVICE_SUFFIX));
}

/** `com.apple.CoreSimulator.SimRuntime.iOS-27-1` → `iOS 27.1`. */
function runtimeFromIdentifier(identifier: string): string {
  const tail = identifier.slice(identifier.lastIndexOf(".") + 1);
  const dash = tail.indexOf("-");
  return dash < 0 ? tail : `${tail.slice(0, dash)} ${tail.slice(dash + 1).replaceAll("-", ".")}`;
}

function wireState(state: string): DeviceState {
  switch (state) {
    case "Booted":
      return "booted";
    case "Shutdown":
      return "shutdown";
    case "Booting":
      return "booting";
    case "Shutting Down":
      return "shuttingDown";
    default:
      return "unknown";
  }
}

type JsonObject = { readonly [key: string]: Serde.Value };
const isObject = (value: Serde.Value | undefined): value is JsonObject =>
  value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) && !(value instanceof Serde.Float);
const field = (value: Serde.Value | undefined, key: string): Serde.Value | undefined => (isObject(value) ? value[key] : undefined);
const str = (value: Serde.Value | undefined): string | undefined => (typeof value === "string" ? value : undefined);
const array = (value: Serde.Value | undefined): ReadonlyArray<Serde.Value> => (Array.isArray(value) ? (value as ReadonlyArray<Serde.Value>) : []);
/** Rust `.chars().take(n)`: code points, not UTF-16 units. */
const takeChars = (value: string, count: number): string => Array.from(value).slice(0, count).join("");
/** serde_json's map iterates its keys in byte order. */
const sortedEntries = (value: JsonObject): Array<[string, Serde.Value]> =>
  Serde.sortedKeys(value).map((key) => [key, value[key]!]);

/** `simctl list --json`: available devices with runtime and type names. */
export function parseDevices(listing: Serde.Value, leaseIsActive: boolean): ReadonlyArray<Device> {
  const names = (key: string): Map<string, string> => {
    const out = new Map<string, string>();
    for (const item of array(field(listing, key))) {
      const identifier = str(field(item, "identifier"));
      const name = str(field(item, "name"));
      if (identifier !== undefined && name !== undefined) out.set(identifier, name);
    }
    return out;
  };
  const runtimes = names("runtimes");
  const types = names("devicetypes");
  const all = field(listing, "devices");
  const devices: Device[] = [];
  for (const [runtime, entries] of isObject(all) ? sortedEntries(all) : []) {
    const runtimeName = runtimes.get(runtime) ?? runtimeFromIdentifier(runtime);
    for (const device of array(entries)) {
      if (field(device, "isAvailable") === false) continue;
      const rawUdid = str(field(device, "udid"));
      const udid = rawUdid === undefined ? undefined : validUdid(rawUdid);
      const rawName = str(field(device, "name"));
      if (udid === undefined || rawName === undefined) continue;
      const name = takeChars(rawName, 160);
      const typeId = str(field(device, "deviceTypeIdentifier")) ?? "";
      const state = wireState(str(field(device, "state")) ?? "");
      devices.push({
        // A stopped test simulator can't be started from here.
        inUseByTests: reservedForTests(name, leaseIsActive) || (name.startsWith(TEST_DEVICE_PREFIX) && state !== "booted"),
        udid,
        name,
        runtime: runtimeName,
        state,
        deviceType: types.get(typeId) ?? runtimeFromIdentifier(typeId).replaceAll(" ", ""),
      });
    }
  }
  devices.sort(
    (a, b) =>
      Number(a.state !== "booted") - Number(b.state !== "booted") || Serde.compareStr(a.name, b.name) || Serde.compareStr(a.runtime, b.runtime),
  );
  return devices.slice(0, MAX_LISTED);
}

/** Owner-installed apps from `simctl listapps` (as JSON), by name. */
export function userApps(apps: Serde.Value): ReadonlyArray<Serde.Writable> {
  const list: Array<[string, string]> = [];
  for (const [id, app] of isObject(apps) ? sortedEntries(apps) : []) {
    if (field(app, "ApplicationType") !== "User" || !validBundleId(id)) continue;
    const name = str(field(app, "CFBundleDisplayName")) ?? str(field(app, "CFBundleName")) ?? id;
    list.push([takeChars(name, 160), id]);
  }
  list.sort((a, b) => Serde.compareStr(a[0], b[0]) || Serde.compareStr(a[1], b[1]));
  return list.slice(0, MAX_APPS).map(([name, id]) => ({ bundleId: id, name }));
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Bit depths the PNG specification allows per color type (the image crate's decoder refuses others). */
const PNG_DEPTHS: Readonly<Record<number, ReadonlyArray<number>>> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

/** The width and height in a PNG's header, as the image crate's `into_dimensions` reads them. */
export function pngDimensions(bytes: Uint8Array): readonly [number, number] | undefined {
  if (bytes.length < 33 || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || text(bytes.subarray(12, 16)) !== "IHDR") return undefined;
  if (crc32(bytes.subarray(12, 29)) !== view.getUint32(29)) return undefined;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const depth = bytes[24]!;
  const color = bytes[25]!;
  if (!(PNG_DEPTHS[color] ?? []).includes(depth) || width === 0 || height === 0) return undefined;
  return [width, height];
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
