// @effect-diagnostics nodeBuiltinImport:off -- reads a spawned helper's output, as the Rust test does.
/**
 * crates/wonderd/src/computer_sessions.rs `mod tests`, each under its Rust name: the request and
 * capability contract of computer sessions, and what a helper process may see.
 *
 * Not here: the source-discovery tests of that module (`discovery_*`,
 * `browser_tab_answers_name_only_a_listed_window`, `all_window_discovery_*`,
 * `discovered_windows_require_requested_app_and_exact_positive_id`,
 * `disabled_capture_is_not_offered_even_when_a_helper_is_installed`), which belong to the
 * `computer-screens` group, and `windows_helper_that_cannot_join_its_job_is_refused_and_ended`,
 * which tests a Windows job object.
 */
import type * as NodeChildProcess from "node:child_process";

import { Decode, Serde } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { repositoryFile } from "../../host-status/test/contract.ts";
import { HELPER_REFUSED_CALLER, helperEnvironment, helperMaySee, helperProcess, readCodecSummary, readHelperNotice } from "../src/helper.ts";
import type { Platform } from "../src/state.ts";
import { OpenTimeline } from "../src/supervisor.ts";
import * as Wire from "../src/wire.ts";
import { isValidHttpContract, validateHttpContract } from "./httpContract.ts";
import { fixture, json, request } from "./support.ts";

/** `serde_json::Value` indexing on plain data: undefined where the path does not lead. */
function at(value: unknown, ...path: ReadonlyArray<string | number>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

/** A copy of plain JSON data with one value replaced (`value["a"]["b"] = json!(…)`). */
function withValue(value: unknown, path: ReadonlyArray<string>, replacement: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return replacement;
  const object = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return { ...object, [head]: withValue(object[head], rest, replacement) };
}

async function* inChunks(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += 512) yield bytes.subarray(offset, offset + 512);
}

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => new Uint8Array(Buffer.concat(parts));

describe("computer_sessions tests", () => {
  it("open_timeline_keeps_the_first_time_of_each_hop_and_completes_on_link_and_frame", () => {
    const timeline = new OpenTimeline();
    const capabilities = json({ id: 1, result: {} });
    const selected = json({ event: "capture.sourceSelected" });
    const connecting = json({ event: "signal.peerState", state: "checking" });
    const connected = json({ event: "signal.peerState", state: "connected" });
    const frame = json({ event: "capture.frameMetadata" });
    assert.isFalse(timeline.observe(capabilities, 400));
    assert.isFalse(timeline.observe(selected, 280));
    assert.isFalse(timeline.observe(connecting, 300));
    // A frame alone is not an opened view; the link must be up too.
    assert.isFalse(timeline.observe(frame, 320));
    assert.isTrue(timeline.observe(connected, 360));
    // Later frames neither move the recorded first time nor log again.
    assert.isFalse(timeline.observe(frame, 1320));
    assert.deepStrictEqual(
      [...timeline.hops.entries()].toSorted(([left], [right]) => Serde.compareStr(left, right)),
      [
        ["capabilities", 400],
        ["firstFrame", 320],
        ["peerConnected", 360],
        ["sourceSelected", 280],
      ],
    );
  });

  it("codec_summary_ignores_content_and_overlong_diagnostics", async () => {
    const start = concat([
      ascii("private title and input\nWONDER_COMPUTER_CODEC video/H264\n"),
      new Uint8Array(4096).fill(0x78),
      ascii("WONDER_COMPUTER_CODEC video/VP8\n"),
      ascii("WONDER_COMPUTER_CODEC video/VP8 extra\n"),
    ]);
    assert.isUndefined(await readCodecSummary(inChunks(start)));
    const withCodec = concat([start, ascii("WONDER_COMPUTER_CODEC video/VP8\n")]);
    assert.strictEqual(await readCodecSummary(inChunks(withCodec)), "VP8");
  });

  it("the macOS helper's refusal of its caller is the one other notice the host log may show (FIX-HOST-LIVE)", async () => {
    // native/computer-use WonderComputerUse.swift prints exactly this before exiting 1.
    assert.strictEqual(HELPER_REFUSED_CALLER, "This helper only runs inside Cupola.");
    assert.strictEqual(await readHelperNotice(inChunks(ascii(`${HELPER_REFUSED_CALLER}\n`))), "refused-caller");
    assert.isUndefined(await readHelperNotice(inChunks(ascii(`private ${HELPER_REFUSED_CALLER}\n`))));
    assert.isUndefined(await readCodecSummary(inChunks(ascii(`${HELPER_REFUSED_CALLER}\n`))));
    assert.strictEqual(await readHelperNotice(inChunks(ascii("WONDER_COMPUTER_CODEC video/VP8\n"))), "VP8");
  });

  it("helper_environment_keeps_platform_needs_and_drops_host_authority", () => {
    const host: ReadonlyArray<readonly [string, string]> = [
      "WONDER_LOOPBACK_CAPABILITY",
      "WONDER_PUBLIC_ORIGIN",
      "WONDER_PUBLIC_ORIGIN_FILE",
      "WONDER_LISTEN_ADDR",
      "WONDER_DATA_DIR",
      "WONDER_LOG_DIR",
      "WONDER_LAN_PORT",
      "WONDER_COMPUTER_USE_BIN",
      "TS_AUTHKEY",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GITHUB_TOKEN",
      "DYLD_INSERT_LIBRARIES",
      "HOME",
      "PATH",
      "LC_CTYPE",
      "WONDER_SERVICE_DIR",
      "WONDER_COMPUTER_USE_HANDSHAKE",
      "DISPLAY",
      "XDG_RUNTIME_DIR",
      "SystemRoot",
      "ComSpec",
    ].map((name) => [name, "value"] as const);
    const common = ["HOME", "PATH", "LC_CTYPE", "WONDER_SERVICE_DIR", "WONDER_COMPUTER_USE_HANDSHAKE"];
    // The Rust test checks the platform it was built for (`cfg!`); the port takes the platform.
    const expected: ReadonlyArray<readonly [Platform, ReadonlyArray<string>]> = [
      ["windows", [...common, "SystemRoot", "ComSpec"]],
      ["macos", common],
      ["linux", [...common, "DISPLAY", "XDG_RUNTIME_DIR"]],
    ];
    for (const [platform, names] of expected) {
      const kept = helperEnvironment(host, platform).map(([name]) => name);
      assert.deepStrictEqual(kept, [...names], platform);
    }
  });

  it("helper_spawns_receive_only_the_helper_environment", async () => {
    const fx = await fixture();
    try {
      const platform = fx.state.config.platform;
      // The host's environment holds names a helper must not see (cargo's `CARGO_*` in Rust).
      fx.state.config.env = {
        ...process.env,
        WONDER_LOOPBACK_CAPABILITY: "host authority",
        WONDER_DATA_DIR: fx.directory,
      };
      const inherited = Object.keys(fx.state.config.env);
      assert.isTrue(inherited.some((name) => !helperMaySee(name, platform)));
      const child: NodeChildProcess.ChildProcess = helperProcess(fx.state.config, "/usr/bin/env", [], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
      const status = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      });
      assert.strictEqual(status, 0);
      // Report names only; values stay out of test output.
      const leaked = Buffer.concat(chunks)
        .toString("utf8")
        .split("\n")
        .flatMap((line) => (line.includes("=") ? [line.slice(0, line.indexOf("="))] : []))
        .filter((name) => !helperMaySee(name, platform));
      assert.deepStrictEqual(leaked, [], `helper inherited ${JSON.stringify(leaked)}`);
    } finally {
      await fx.close();
    }
  });

  it("video_height_hint_preserves_older_mac_1080p_request", () => {
    const start = request(Wire.StartRequest, {
      clientRequestId: "request",
      conversationId: "chat",
      hostInstallationId: "mac",
      videoQuality: "auto",
      videoMaxHeight: 1080,
    });
    assert.deepStrictEqual(
      Wire.requestedVideoQuality(start.videoQuality, start.videoMaxHeight),
      Result.succeed("medium"),
    );

    const invalid = request(Wire.StartRequest, {
      clientRequestId: "request",
      conversationId: "chat",
      hostInstallationId: "mac",
      videoQuality: "high",
      videoMaxHeight: 1080,
    });
    assert.deepStrictEqual(
      Wire.requestedVideoQuality(invalid.videoQuality, invalid.videoMaxHeight),
      Result.fail("video quality is invalid"),
    );
  });

  it("frame_rate_ceiling_is_15_to_120_and_old_clients_get_15", () => {
    const old = request(Wire.StartRequest, {
      clientRequestId: "request",
      conversationId: "chat",
      hostInstallationId: "mac",
    });
    assert.isUndefined(old.videoMaxFramesPerSecond);
    assert.deepStrictEqual(
      Wire.requestedVideoFps(old.videoMaxFramesPerSecond, Wire.MIN_VIDEO_FPS),
      Result.succeed(15),
    );
    // A quality change that omits it keeps the session's ceiling.
    assert.deepStrictEqual(Wire.requestedVideoFps(undefined, 60), Result.succeed(60));
    for (const fps of [15, 30, 60, 120]) {
      assert.deepStrictEqual(Wire.requestedVideoFps(fps, 15), Result.succeed(fps));
    }
    for (const fps of [0, 14, 121, 240]) {
      assert.deepStrictEqual(Wire.requestedVideoFps(fps, 15), Result.fail("video frame rate is invalid"));
    }
    const newer = request(Wire.StartRequest, {
      clientRequestId: "request",
      conversationId: "chat",
      hostInstallationId: "mac",
      videoMaxFramesPerSecond: 60,
    });
    assert.strictEqual(newer.videoMaxFramesPerSecond, 60);
    const quality = request(Wire.QualityRequest, {
      generation: 1,
      videoQuality: "high",
      videoMaxFramesPerSecond: 120,
    });
    assert.strictEqual(quality.videoMaxFramesPerSecond, 120);

    // The HTTP contract names the same range, and old wires stay valid.
    const start = (fps: number | undefined): unknown => ({
      clientRequestId: "request",
      conversationId: "chat",
      hostInstallationId: "mac",
      ...(fps === undefined ? {} : { videoMaxFramesPerSecond: fps }),
    });
    const adjust = (fps: number | undefined): unknown => ({
      generation: 1,
      videoQuality: "high",
      ...(fps === undefined ? {} : { videoMaxFramesPerSecond: fps }),
    });
    for (const fps of [undefined, 15, 30, 60, 120]) {
      validateHttpContract("startComputerSessionRequest", start(fps));
      validateHttpContract("computerSessionQualityRequest", adjust(fps));
    }
    const definitions: ReadonlyArray<readonly [string, (fps: number | undefined) => unknown]> = [
      ["startComputerSessionRequest", start],
      ["computerSessionQualityRequest", adjust],
    ];
    for (const [definition, wire] of definitions) {
      for (const fps of [14, 121]) {
        assert.isFalse(isValidHttpContract(definition, wire(fps)), `${definition} ${fps}`);
      }
    }
  });

  it("source_crop_is_bounded_and_requires_a_positive_rectangle", () => {
    const valid: Wire.SourceRequest = {
      id: "display-1",
      name: "Mac display",
      kind: "display",
      width: 1280,
      height: 720,
      scale: 2.0,
      crop: { x: 0.0, y: 0.0, width: 1280.0, height: 720.0 },
    };
    assert.isTrue(Result.isSuccess(Wire.sourceFields(valid)));

    const invalid: Wire.SourceRequest = {
      id: undefined,
      name: undefined,
      kind: undefined,
      width: undefined,
      height: undefined,
      scale: undefined,
      crop: { x: 0.0, y: 0.0, width: 0.0, height: 720.0 },
    };
    assert.deepStrictEqual(Wire.sourceFields(invalid), Result.fail("source crop is invalid"));
  });

  it("capability_is_explicitly_unavailable_until_a_provider_exists", () => {
    const value = { available: false, action: Wire.UNAVAILABLE_ACTION, reason: Wire.UNAVAILABLE_REASON };
    assert.strictEqual(value.available, false);
    assert.strictEqual(value.action, "update-host");
    assert.strictEqual(
      value.reason,
      "Computer viewing is off on this computer. To turn it on, run cupola setup --computer on the computer.",
    );
  });

  it("no refusal names a command today's cupola CLI does not have", () => {
    // The retired Rust CLI's `init`, `permissions`, `service restart` and `computer control`; today's
    // commands are setup, start, stop, status, pair, allow and update (clients/t3/cupola/cli/src/main.ts).
    const reasons = Object.entries(Wire).filter(([name, value]) => name.endsWith("_REASON") && typeof value === "string");
    assert.isAtLeast(reasons.length, 10);
    for (const [name, reason] of reasons) {
      assert.notMatch(reason as string, /cupola (init|permissions|service|computer)\b/, name);
    }
  });

  it("control_contract_rejects_unbounded_actions_and_reserves_release_all", () => {
    const valid: Wire.InputBatchRequest = {
      leaseId: "lease-1",
      generation: 1n,
      geometryRevision: 2n,
      sourceId: "display-1",
      sequence: 1n,
      actions: [{ type: "text", text: "hello" }],
    };
    assert.isTrue(Result.isSuccess(Wire.validateInputBatch(valid)));

    const invalid: Wire.InputBatchRequest = {
      ...valid,
      actions: [{ type: "pointer", x: 2.0, y: 0.5, phase: "move", button: undefined }],
    };
    assert.deepStrictEqual(Wire.validateInputBatch(invalid), Result.fail("input batch is invalid"));

    const releaseAll: Wire.InputBatchRequest = { ...invalid, actions: [{ type: "releaseAll" }] };
    assert.isTrue(Result.isSuccess(Wire.validateInputBatch(releaseAll)));

    assert.isTrue(Wire.validateInputAction({ type: "key", key: "escape", phase: "up", modifiers: 0 }));
    assert.isFalse(Wire.validateInputAction({ type: "key", key: "escape", phase: "press", modifiers: 1 << 5 }));
    assert.isTrue(Wire.validateInputAction({ type: "clipboard", operation: "copyToPhone", text: undefined }));
    assert.isFalse(Wire.validateInputAction({ type: "clipboard", operation: "pasteFromPhone", text: undefined }));
    assert.isFalse(
      Wire.validateInputAction({ type: "pointer", x: 0.5, y: 0.5, phase: "up", button: undefined }),
    );

    const pasteWithAnotherAction: Wire.InputBatchRequest = {
      ...releaseAll,
      actions: [
        { type: "clipboard", operation: "pasteFromPhone", text: "hello" },
        { type: "key", key: "return", phase: "press", modifiers: 0 },
      ],
    };
    assert.deepStrictEqual(
      Wire.validateInputBatch(pasteWithAnotherAction),
      Result.fail("input batch is invalid"),
    );

    const singlePaste = {
      leaseId: "lease-1",
      generation: 1,
      geometryRevision: 2,
      sourceId: "display-1",
      sequence: 1,
      actions: [{ type: "clipboard", operation: "pasteFromPhone", text: "hello" }],
    };
    assert.isTrue(isValidHttpContract("computerInputBatchRequest", singlePaste));
    const mixedPaste = {
      leaseId: "lease-1",
      generation: 1,
      geometryRevision: 2,
      sourceId: "display-1",
      sequence: 1,
      actions: [
        { type: "clipboard", operation: "pasteFromPhone", text: "hello" },
        { type: "key", key: "return", phase: "press", modifiers: 0 },
      ],
    };
    assert.isFalse(isValidHttpContract("computerInputBatchRequest", mixedPaste));
  });

  it("protocol_scroll_reaches_the_helper_with_its_wire_field_names", () => {
    // Written as text: the wire's `0.0` and `-40.0` are floats, which `JSON.stringify` would lose.
    const actions = '[{"type":"scroll","deltaX":0.0,"deltaY":-40.0}]';
    const wire = `{"leaseId":"lease-1","generation":1,"geometryRevision":2,"sourceId":"display-1","sequence":1,"actions":${actions}}`;
    const batch = Result.getOrThrow(Decode.fromStr(Wire.InputBatchRequest, wire));
    const first = batch.actions[0];
    assert.isDefined(first);
    assert.isTrue(first !== undefined && Wire.validateInputAction(first));
    assert.strictEqual(
      Serde.toStringSorted(Wire.inputActionsValue(batch.actions)),
      Serde.toStringSorted(Result.getOrThrow(Serde.parse(actions))),
    );
  });

  it("phone_paste_accepts_multiline_unicode_but_rejects_unsafe_controls_and_oversize", () => {
    const clipboard: unknown = JSON.parse(repositoryFile("packages/protocol/fixtures/computer-clipboard-v1.json"));
    const texts = (key: string): string[] => {
      const list = at(clipboard, key);
      assert.isTrue(Array.isArray(list), key);
      return (list as ReadonlyArray<unknown>).map((value) => {
        assert.isString(value);
        return value as string;
      });
    };
    const valid = texts("valid");
    assert.isAbove(valid.length, 0);
    for (const text of valid) {
      assert.isTrue(Wire.validateInputAction({ type: "clipboard", operation: "pasteFromPhone", text }), text);
    }
    const invalid = texts("invalid");
    invalid.push("x".repeat(Wire.MAX_CLIPBOARD_TEXT + 1));
    invalid.push("e\u{301}".repeat(Wire.MAX_CLIPBOARD_TEXT / 2 + 1));
    for (const text of invalid) {
      assert.isFalse(Wire.validateInputAction({ type: "clipboard", operation: "pasteFromPhone", text }));
    }
  });

  it("accepted_input_recovery_cannot_be_reported_as_retryable", () => {
    const recovery = Wire.acceptedInputRecovery();

    assert.isTrue(recovery.acknowledged);
    assert.strictEqual(recovery.status, "stale");
    assert.include(recovery.reason, "reached the computer");
    assert.include(recovery.reason, "Do not retry");
  });

  it("helper_control_capability_requires_the_exact_protocol_and_provider", () => {
    const control = (value: unknown): boolean => Wire.verifiedHelperControlCapability(json(value));
    const windowControl = (value: unknown): boolean => Wire.verifiedHelperWindowControlCapability(json(value));
    const qualityChange = (value: unknown): boolean => Wire.verifiedHelperQualityCapability(json(value));

    const valid = {
      result: {
        protocolVersion: 1,
        control: { available: true, provider: "core-graphics-v1", requiresAccessibility: true },
      },
    };
    assert.isTrue(control(valid));
    // Legacy Mac helpers are gated too; an explicit field advertises the
    // current bundled helper policy without disabling whole-screen input.
    assert.isFalse(windowControl(valid));
    const windowUnavailable = withValue(valid, ["result", "control", "windowControlAvailable"], false);
    assert.isTrue(control(windowUnavailable));
    assert.isFalse(windowControl(windowUnavailable));

    const wrongProvider = {
      result: {
        protocolVersion: 1,
        control: { available: true, provider: "unknown", requiresAccessibility: true },
      },
    };
    assert.isFalse(control(wrongProvider));

    const noAccessibility = {
      result: {
        protocolVersion: 1,
        control: { available: true, provider: "core-graphics-v1", requiresAccessibility: false },
      },
    };
    assert.isFalse(control(noAccessibility));

    const input = (provider: string, requiresAccessibility: boolean): unknown => ({
      result: {
        protocolVersion: 1,
        control: { available: true, provider, requiresAccessibility },
      },
    });
    assert.isTrue(control(input("xtest-x11-v1", false)));
    assert.isFalse(control(input("xtest-x11-v1", true)));
    assert.isTrue(control(input("sendinput-win32-v1", false)));
    assert.isFalse(control(input("sendinput-win32-v1", true)));
    const unavailable = withValue(input("sendinput-win32-v1", false), ["result", "control", "available"], false);
    assert.isFalse(control(unavailable));
    const wrongVersion = withValue(input("sendinput-win32-v1", false), ["result", "protocolVersion"], 2);
    assert.isFalse(control(wrongVersion));
    for (const provider of ["xtest-x11-v1", "sendinput-win32-v1"]) {
      const capability = input(provider, false);
      assert.isTrue(windowControl(capability), provider);
      assert.isFalse(
        windowControl(withValue(capability, ["result", "control", "windowControlAvailable"], false)),
        provider,
      );
    }

    const quality = {
      result: { protocolVersion: 1, capture: { available: true, liveQualityChange: true } },
    };
    assert.isTrue(qualityChange(quality));
    const reasons: ReadonlyArray<readonly [string, boolean]> = [
      ["screen_recording_permission_required", true],
      ["no_display", false],
    ];
    for (const [reason, expected] of reasons) {
      const blocked = withValue(
        withValue(quality, ["result", "capture", "available"], false),
        ["result", "capture", "reason"],
        reason,
      );
      assert.strictEqual(qualityChange(blocked), expected, reason);
    }
    assert.isFalse(qualityChange(valid));
    assert.isFalse(
      qualityChange({
        result: { protocolVersion: 2, capture: { available: true, liveQualityChange: true } },
      }),
    );
  });

  // With control off on the Mac the phone says "View only." and why, with
  // no update or doctor advice; once on, the helper's next answer offers it.
  it("helper_control_answers_become_the_phone_reason", () => {
    const answer = (available: boolean, reason: string | null): Serde.Value =>
      json({
        id: 1,
        result: {
          protocolVersion: 1,
          control: {
            available,
            provider: "core-graphics-v1",
            requiresAccessibility: true,
            windowControlAvailable: false,
            reason,
          },
        },
      });
    const phone = (value: Serde.Value) =>
      Wire.blockedControlCapability(Wire.verifiedHelperControlCapability(value), Wire.helperControlBlock(value));
    const off = phone(answer(false, "control_disabled"));
    assert.isFalse(off.available);
    assert.strictEqual(off.action, "none");
    assert.strictEqual(off.reason, "Control is turned off on this computer, so it can only be viewed.");
    assert.notInclude(off.reason, "doctor");
    const accessibility = phone(answer(false, "accessibility_permission_required"));
    assert.isFalse(accessibility.available);
    assert.include(accessibility.reason, "Accessibility");
    // Windows' Python helper cannot ask locally: view only, said plainly.
    const unasked = phone(answer(false, "local_approval_unavailable"));
    assert.isFalse(unasked.available);
    assert.strictEqual(unasked.action, "none");
    assert.strictEqual(unasked.reason, Wire.LOCAL_APPROVAL_UNAVAILABLE_REASON);
    const on = phone(answer(true, null));
    assert.isTrue(on.available);
    assert.strictEqual(on.reason, Wire.CONTROL_AVAILABLE_REASON);
    assert.strictEqual(phone(answer(false, null)).action, Wire.UNAVAILABLE_ACTION);
  });

  it("control_capability_never_claims_control_without_a_provider", () => {
    const value = Wire.controlCapabilityFor(false);
    assert.strictEqual(value.available, false);
    assert.strictEqual(value.heartbeatIntervalSeconds, 3);
    assert.strictEqual(value.leaseExpirySeconds, 10);
    assert.include(value.reason, "unavailable");
  });
});
