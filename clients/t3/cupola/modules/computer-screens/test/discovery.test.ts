// @effect-diagnostics nodeBuiltinImport:off -- the helper fixtures are real files and processes, as in the Rust tests.
/**
 * The source-discovery tests of crates/wonderd/src/computer_sessions.rs `mod tests`, each under
 * its Rust name. The helper is a real `/bin/sh` worker (`discoveryHelper`), as in Rust. Tests that
 * pause tokio's clock run on the fixture's test clock and move it with `advance`; the two that
 * slept five real seconds (`discovery_keeps_windows_through_a_transient_helper_failure`) or
 * paused only to advance (`discovery_rejects_invalid_snapshots_…`) move the test clock instead.
 *
 * The Rust tests marked `#[cfg(target_os = "macos")]` run here on every platform: what they test
 * (one worker, its cache and backoff) is the same on each, and the fixture's own configuration
 * decides the helper's environment.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { State, Wire } from "@cupola/module-computer-sessions";
import { Serde } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { eventually, fixture, reply } from "../../computer-sessions/test/support.ts";
import * as Discovery from "../src/discovery.ts";
import { alive, discoveryHelper, json, lines, plain, starts, turns, windowSnapshot } from "./support.ts";

const TIMEOUT = 60_000;
const IDLE = Duration.toMillis(Discovery.SOURCE_DISCOVERY_IDLE);
const DISCOVERY_TIMEOUT = Duration.toMillis(Discovery.SOURCE_DISCOVERY_TIMEOUT);

/** The `discovery_states` the logger kept, oldest first. */
function discoveryStates(records: ReadonlyArray<{ readonly event: string; readonly fields: Serde.Writable }>): unknown[] {
  return records
    .filter((record) => record.event === "computer_source_discovery_state")
    .map((record) => (JSON.parse(Serde.toStringSorted(record.fields)) as { state: unknown }).state);
}

describe("computer_sessions source discovery tests", () => {
  /**
   * An unused discovery worker exits after `SOURCE_DISCOVERY_IDLE`, timed from its last query,
   * and the next query starts a fresh one.
   */
  it("discovery_worker_retires_when_idle_and_restarts_on_demand", { timeout: TIMEOUT }, async () => {
    const fx = await fixture({ paused: true });
    const discovery = new Discovery.SourceDiscovery();
    try {
      const helper = discoveryHelper(fx.directory, windowSnapshot());
      const apps = ["com.apple.TextEdit"];
      const config = fx.state.config;
      assert.isDefined(await fx.run(discovery.pollSources(config, helper, apps, undefined)));
      const pid = starts(fx.directory)[0]!;
      await fx.advance(Duration.millis(IDLE - 1000));
      assert.isDefined(await fx.run(discovery.pollSources(config, helper, apps, undefined)));
      // Past the first launch's deadline, but used one second before it.
      await fx.advance(Duration.seconds(2));
      await turns();
      assert.isTrue(alive(pid), "a worker in use was retired");
      assert.strictEqual(starts(fx.directory).length, 1);
      await fx.advance(Discovery.SOURCE_DISCOVERY_IDLE);
      await eventually("the idle worker to exit", () => !alive(pid));
      await eventually("the slot to be empty", () => discovery.helper === undefined);
      assert.isDefined(await fx.run(discovery.pollSources(config, helper, apps, undefined)));
      assert.strictEqual(starts(fx.directory).length, 2);
    } finally {
      await fx.run(discovery.shutdown());
      await fx.close();
    }
  });

  /** A steady discovery stream must not create one native process per poll. */
  it("discovery_reuses_one_process_across_polls", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    const discovery = new Discovery.SourceDiscovery();
    try {
      const snapshot = windowSnapshot();
      const helper = discoveryHelper(fx.directory, snapshot);
      const apps = ["com.apple.TextEdit"];
      for (let round = 0; round < 3; round += 1) {
        const found = await fx.run(discovery.discover(fx.state.config, helper, apps, undefined, fx.state.logger));
        assert.deepStrictEqual(plain(found), snapshot);
        const held = await fx.run(discovery.entry(Discovery.SourceDiscoveryKey.make(helper, apps, undefined)));
        assert.isDefined(held);
        held!.entry.nextPollAt = undefined;
        held!.release();
      }
      const launched = lines(fx.directory, "starts");
      assert.strictEqual(launched.length, 1);
      const pid = Number(launched[0]);
      assert.isTrue(alive(pid), "worker stays alive between polls");
      await fx.run(discovery.shutdown());
      assert.isFalse(alive(pid), "shutdown reaps the worker");
      assert.isUndefined(await fx.run(discovery.pollSources(fx.state.config, helper, apps, undefined)));
      assert.deepStrictEqual(lines(fx.directory, "starts"), launched);
    } finally {
      await fx.run(discovery.shutdown());
      await fx.close();
    }
  });

  it("discovery_reaps_and_restarts_on_timeout_cancellation_and_binary_change", { timeout: TIMEOUT }, async () => {
    const fx = await fixture({ paused: true });
    const other = NodeFS.mkdtempSync(NodePath.join(fx.directory, "other-"));
    const discovery = new Discovery.SourceDiscovery();
    try {
      const config = fx.state.config;
      const snapshot = windowSnapshot();
      const helper = discoveryHelper(fx.directory, snapshot);
      const replacement = discoveryHelper(other, snapshot);
      const apps = ["com.apple.TextEdit"];
      assert.deepStrictEqual(plain(await fx.run(discovery.pollSources(config, helper, apps, undefined))), snapshot);
      const first = discovery.helper!.pid!;
      assert.deepStrictEqual(plain(await fx.run(discovery.pollSources(config, replacement, apps, undefined))), snapshot);
      assert.isFalse(alive(first), "replacement reaps the old binary");

      NodeFS.writeFileSync(NodePath.join(other, "hang"), "");
      const second = discovery.helper!.pid!;
      let poll = await fx.run(Effect.forkDetach(discovery.pollSources(config, replacement, apps, undefined)));
      await eventually("the hung request to reach the helper", () => lines(other, "calls").length === 2);
      assert.isUndefined(poll.pollUnsafe(), "hung discovery request completed before the timeout");
      await fx.advance(Duration.millis(DISCOVERY_TIMEOUT + 1));
      await turns();
      // The expired request is in its one-second graceful shutdown window; expire that window.
      await eventually("the hung request to give up", async () => {
        if (poll.pollUnsafe() !== undefined) return true;
        await fx.advance(Duration.millis(1001));
        await turns();
        return false;
      });
      assert.isUndefined(await Effect.runPromise(Fiber.join(poll)));
      assert.isFalse(alive(second), "timeout reaps the hung process");
      NodeFS.rmSync(NodePath.join(other, "hang"));
      assert.deepStrictEqual(
        plain(await fx.run(discovery.discover(config, replacement, apps, undefined, fx.state.logger))),
        snapshot,
      );

      NodeFS.writeFileSync(NodePath.join(other, "hang"), "");
      const third = discovery.helper!.pid!;
      poll = await fx.run(Effect.forkDetach(discovery.pollSources(config, replacement, apps, undefined)));
      await eventually("the hung request to reach the helper", () => lines(other, "calls").length === 4);
      // Cancel while this query owns the helper and awaits its reply.
      await Effect.runPromise(Fiber.interrupt(poll));
      await eventually("the cancelled query's helper to exit", () => !alive(third), Duration.seconds(60));
      NodeFS.rmSync(NodePath.join(other, "hang"));
      assert.deepStrictEqual(plain(await fx.run(discovery.pollSources(config, replacement, apps, undefined))), snapshot);
    } finally {
      await fx.run(discovery.shutdown());
      await fx.close();
    }
  });

  it("discovery_cap_preserves_validation_and_drops_only_an_omitted_exact_tab_binding", () => {
    const apps = ["com.google.Chrome"];
    const sources = Array.from({ length: 40 }, (_, index) => ({
      kind: "window",
      id: `app:com.google.Chrome#${index + 1}`,
      appId: "com.google.Chrome",
      name: `Fixture ${index + 1}`,
    }));
    const snapshot = { available: true, sources, browserTab: "exact", browserTabSource: "app:com.google.Chrome#40" };
    const answer = plain(Discovery.validatedDiscoveryAnswer(json(snapshot), apps)) as Record<string, unknown>;
    assert.strictEqual((answer["sources"] as unknown[]).length, 32);
    assert.strictEqual(answer["browserTab"], "notFound");
    assert.notProperty(answer, "browserTabSource");
    sources[39]!.appId = "com.apple.Notes";
    assert.isUndefined(Discovery.validatedDiscoveryAnswer(json(snapshot), apps), "validate even the omitted tail");
  });

  /** An oversized eligible answer is a bounded selection, not an outage. */
  it("discovery_cuts_an_oversized_recent_first_answer", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    const discovery = new Discovery.SourceDiscovery();
    try {
      const sources = Array.from({ length: 40 }, (_, index) => 40 - index).map((id) => ({
        kind: "window",
        id: `app:com.apple.TextEdit#${id}`,
        appId: "com.apple.TextEdit",
        name: `Fixture ${id}`,
      }));
      const helper = discoveryHelper(fx.directory, { available: true, sources });
      const actual = await fx.run(
        discovery.discover(fx.state.config, helper, ["com.apple.TextEdit"], undefined, fx.state.logger),
      );
      assert.deepStrictEqual(plain(actual), { available: true, sources: sources.slice(0, 32) });
    } finally {
      await fx.run(discovery.shutdown());
      await fx.close();
    }
  });

  it("all_window_discovery_and_simulators_use_distinct_jsonl_requests", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    const discovery = new Discovery.SourceDiscovery();
    try {
      fx.state.config.computerUseEnabled = true;
      fx.state.config.computerUseBin = discoveryHelper(fx.directory, windowSnapshot());
      const all = await fx.run(Discovery.discoverSources(fx.state, discovery, [Discovery.ALL_WINDOWS], undefined));
      assert.strictEqual(all.status, 200);
      NodeFS.writeFileSync(NodePath.join(fx.directory, "snapshot.json"), '{"available":false,"sources":[]}');
      const simulators = await fx.run(Discovery.discoverSources(fx.state, discovery, [], undefined));
      assert.strictEqual(simulators.status, 200);
      const requests = lines(fx.directory, "queries").map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.strictEqual(requests.length, 2);
      assert.deepStrictEqual(requests[0]!["apps"], []);
      assert.strictEqual(requests[0]!["allWindows"], true);
      assert.deepStrictEqual(requests[1]!["apps"], []);
      assert.strictEqual(requests[1]!["allWindows"], false);
      assert.strictEqual(starts(fx.directory).length, 1);
    } finally {
      await fx.run(discovery.shutdown());
      await fx.close();
    }
  });

  it("disabled_capture_is_not_offered_even_when_a_helper_is_installed", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    const discovery = new Discovery.SourceDiscovery();
    try {
      fx.state.config.computerUseEnabled = false;
      fx.state.config.computerUseBin = discoveryHelper(fx.directory, windowSnapshot());
      const answer = reply(
        await fx.run(Discovery.discoverSources(fx.state, discovery, [Discovery.ALL_WINDOWS], undefined)),
      );
      assert.deepStrictEqual(answer.json, { available: false, sources: [] });
      assert.isFalse(NodeFS.existsSync(NodePath.join(fx.directory, "starts")));
    } finally {
      await fx.run(discovery.shutdown());
      await fx.close();
    }
  });

  /** Discovery transport failure must not make a known window disappear. */
  it("discovery_keeps_windows_through_a_transient_helper_failure", { timeout: TIMEOUT }, async () => {
    const fx = await fixture({ paused: true });
    const discovery = new Discovery.SourceDiscovery();
    try {
      const failure = NodePath.join(fx.directory, "fail");
      const snapshot = windowSnapshot();
      fx.state.config.computerUseEnabled = true;
      fx.state.config.computerUseBin = discoveryHelper(fx.directory, snapshot);
      const apps = ["com.apple.TextEdit"];
      const first = await fx.run(Discovery.discoverSources(fx.state, discovery, apps, undefined));
      assert.strictEqual(first.status, 200);
      NodeFS.writeFileSync(failure, "");
      // Let the next five-second UI poll actually exercise the helper.
      await fx.advance(Duration.seconds(5));
      const retained = reply(await fx.run(Discovery.discoverSources(fx.state, discovery, apps, undefined)));
      assert.strictEqual(retained.status, 200);
      assert.deepStrictEqual(retained.json, snapshot);

      NodeFS.rmSync(failure);
      const closed = { available: true, sources: [] };
      NodeFS.writeFileSync(NodePath.join(fx.directory, "snapshot.json"), JSON.stringify(closed));
      await fx.advance(Duration.seconds(5));
      const recovered = reply(await fx.run(Discovery.discoverSources(fx.state, discovery, apps, undefined)));
      assert.strictEqual(recovered.status, 200);
      assert.deepStrictEqual(recovered.json, closed);
      assert.strictEqual(lines(fx.directory, "calls").length, 3);
      assert.strictEqual(starts(fx.directory).length, 2, "only the failed worker is restarted");
    } finally {
      await fx.run(discovery.shutdown());
      await fx.close();
    }
  });

  /**
   * The retry schedule and stale deadline are independent: cached reads and repeated failures
   * cannot keep an old window alive indefinitely.
   */
  it("discovery_backoff_expires_snapshots_and_logs_only_health_changes", () => {
    const logger = new State.Logger();
    const entry = new Discovery.SourceDiscoveryEntry();
    const start = 1_000_000;
    const snapshot = json(windowSnapshot());
    entry.finishPoll(snapshot, start);
    assert.deepStrictEqual(plain(entry.answer(start, logger)), plain(snapshot));
    assert.deepStrictEqual(discoveryStates(logger.records), []);
    for (const [seconds, delay] of [
      [5, 5],
      [10, 10],
      [20, 20],
    ] as const) {
      const now = start + seconds * 1000;
      entry.finishPoll(undefined, now);
      assert.strictEqual(entry.nextPollAt, now + delay * 1000);
      assert.deepStrictEqual(plain(entry.answer(now, logger)), plain(snapshot));
    }
    assert.deepStrictEqual(plain(entry.answer(start + 29_000, logger)), plain(snapshot));
    assert.isUndefined(entry.answer(start + 30_000, logger));
    for (const seconds of [40, 70, 100]) {
      const now = start + seconds * 1000;
      entry.finishPoll(undefined, now);
      assert.strictEqual(entry.nextPollAt, now + 30_000);
      assert.isUndefined(entry.answer(now, logger));
    }
    const fresh = json({ available: true, sources: [] });
    const now = start + 130_000;
    entry.finishPoll(fresh, now);
    assert.deepStrictEqual(plain(entry.answer(now, logger)), plain(fresh));
    assert.strictEqual(entry.failures, 0);
    assert.strictEqual(entry.nextPollAt, now + 5000);
    assert.deepStrictEqual(discoveryStates(logger.records), ["retaining", "unavailable", "recovered"]);
  });

  it("discovery_cache_is_bounded_and_never_evicts_an_inflight_query", async () => {
    const discovery = new Discovery.SourceDiscovery();
    const apps = ["com.apple.TextEdit"];
    const binary = "fixture-helper";
    const held: Discovery.EntryHandle[] = [];
    for (let tab = 0n; tab < 16n; tab += 1n) {
      const handle = await Effect.runPromise(discovery.entry(Discovery.SourceDiscoveryKey.make(binary, apps, tab)));
      assert.isDefined(handle);
      held.push(handle!);
    }
    const extra = Discovery.SourceDiscoveryKey.make(binary, apps, 16n);
    assert.isUndefined(await Effect.runPromise(discovery.entry(extra)));
    held.pop()!.release();
    assert.isDefined(await Effect.runPromise(discovery.entry(extra)));
    assert.strictEqual(discovery.entries.size, 16);
    const original = await Effect.runPromise(discovery.entry(Discovery.SourceDiscoveryKey.make(binary, apps, 0n)));
    assert.strictEqual(original!.entry, held[0]!.entry);
  });

  it("discovery_coalesces_identical_polls_and_isolates_tab_bindings", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    const discovery = new Discovery.SourceDiscovery();
    try {
      const snapshot = {
        available: true,
        sources: [
          { kind: "window", id: "app:com.google.Chrome#41", appId: "com.google.Chrome", name: "Chrome — Owned fixture" },
        ],
        browserTab: "exact",
        browserTabSource: "app:com.google.Chrome#41",
      };
      const helper = discoveryHelper(fx.directory, snapshot);
      const { config, logger } = fx.state;
      const apps = ["com.google.Chrome", "com.apple.Notes"];
      const reversed = [apps[1]!, apps[0]!, apps[0]!];
      const [first, duplicate] = await fx.run(
        Effect.all(
          [discovery.discover(config, helper, apps, 7n, logger), discovery.discover(config, helper, reversed, 7n, logger)],
          { concurrency: "unbounded" },
        ),
      );
      assert.deepStrictEqual(plain(first), snapshot);
      assert.deepStrictEqual(plain(duplicate), plain(first));
      assert.strictEqual(lines(fx.directory, "calls").length, 1);
      const otherTab = { available: true, sources: [], browserTab: "notFound" };
      NodeFS.writeFileSync(NodePath.join(fx.directory, "snapshot.json"), JSON.stringify(otherTab));
      assert.deepStrictEqual(plain(await fx.run(discovery.discover(config, helper, apps, 8n, logger))), otherTab);
      assert.strictEqual(lines(fx.directory, "calls").length, 2);
      // A missing app must not reuse an otherwise fresh snapshot, either.
      NodeFS.writeFileSync(NodePath.join(fx.directory, "fail"), "");
      assert.isUndefined(await fx.run(discovery.discover(config, helper, ["com.apple.Safari"], 7n, logger)));
      assert.isUndefined(await fx.run(discovery.discover(config, helper, ["com.apple.Safari"], 7n, logger)));
      assert.strictEqual(lines(fx.directory, "calls").length, 3);
      assert.deepStrictEqual(discoveryStates(logger.records), ["unavailable"], "backing-off requests must not add logs");
    } finally {
      await fx.run(discovery.shutdown());
      await fx.close();
    }
  });

  it("discovery_rejects_invalid_snapshots_and_honors_authoritative_unavailability", { timeout: TIMEOUT }, async () => {
    const fx = await fixture({ paused: true });
    const discovery = new Discovery.SourceDiscovery();
    try {
      const { config, logger } = fx.state;
      const snapshot = windowSnapshot();
      const helper = discoveryHelper(fx.directory, snapshot);
      const apps = ["com.apple.TextEdit"];
      assert.deepStrictEqual(plain(await fx.run(discovery.discover(config, helper, apps, undefined, logger))), snapshot);
      const invalid = {
        available: true,
        sources: [{ kind: "window", id: "app:com.apple.Notes#41", appId: "com.apple.Notes", name: "Unrequested app" }],
      };
      NodeFS.writeFileSync(NodePath.join(fx.directory, "snapshot.json"), JSON.stringify(invalid));
      await fx.advance(Duration.seconds(5));
      assert.deepStrictEqual(plain(await fx.run(discovery.discover(config, helper, apps, undefined, logger))), snapshot);
      const unavailable = { available: false, sources: [] };
      NodeFS.writeFileSync(NodePath.join(fx.directory, "snapshot.json"), JSON.stringify(unavailable));
      await fx.advance(Duration.seconds(5));
      assert.deepStrictEqual(
        plain(await fx.run(discovery.discover(config, helper, apps, undefined, logger))),
        unavailable,
      );
      assert.strictEqual(lines(fx.directory, "calls").length, 3);
    } finally {
      await fx.run(discovery.shutdown());
      await fx.close();
    }
  });

  /** The helper's answer for a Claude in Chrome tab may name only a window it listed, and only when exact. */
  it("browser_tab_answers_name_only_a_listed_window", () => {
    const sources = [
      { kind: "window", id: "app:com.google.Chrome#21220", appId: "com.google.Chrome", name: "Google Chrome — Docs" },
    ];
    const answer = (extra: Record<string, unknown>): boolean =>
      Discovery.validBrowserTab(json({ available: true, sources, ...extra }));
    assert.isTrue(answer({}));
    assert.isTrue(answer({ browserTab: "exact", browserTabSource: "app:com.google.Chrome#21220" }));
    for (const state of ["ambiguous", "notFound", "automationNeeded", "automationDenied", "unavailable"]) {
      assert.isTrue(answer({ browserTab: state }), state);
    }
    assert.isFalse(answer({ browserTab: "exact", browserTabSource: "app:com.google.Chrome#9" }));
    assert.isFalse(answer({ browserTab: "exact" }));
    assert.isFalse(answer({ browserTab: "ambiguous", browserTabSource: "app:com.google.Chrome#21220" }));
    assert.isFalse(answer({ browserTab: "focused" }));
    assert.isFalse(answer({ browserTabSource: "app:com.google.Chrome#21220" }));
  });

  it("discovery_preserves_capture_recovery_without_turning_no_display_into_a_choice", () => {
    const apps = [Discovery.ALL_WINDOWS];
    for (const reason of ["screen_recording_permission_required", "no_display", "secure_desktop"]) {
      const capture = { available: false, reason, liveQualityChange: true };
      const answer = plain(
        Discovery.validatedDiscoveryAnswer(json({ available: false, sources: [], capture }), apps),
      ) as Record<string, unknown>;
      assert.deepStrictEqual(answer["capture"], capture);
      assert.deepStrictEqual(answer["sources"], []);
    }
    for (const capture of [
      { available: true, reason: "screen_recording_permission_required" },
      { available: false, reason: "invented" },
      { available: false, liveQualityChange: "true" },
    ]) {
      assert.isUndefined(Discovery.validatedDiscoveryAnswer(json({ available: false, sources: [], capture }), apps));
    }
  });

  it("discovery_words_the_helpers_control_like_a_session_and_omits_what_the_helper_omits", () => {
    const apps = [Discovery.ALL_WINDOWS];
    const mac = (available: boolean, reason: string | null) => ({
      available,
      provider: "core-graphics-v1",
      requiresAccessibility: true,
      windowControlAvailable: available,
      reason,
    });
    const control = (value: unknown) =>
      (
        plain(
          Discovery.validatedDiscoveryAnswer(json({ available: false, sources: [], control: value }), apps),
        ) as Record<string, unknown>
      )["control"];
    // The same sentence a session's control carries (`blockedControlCapability`), for each helper reason.
    for (const [reason, block] of [
      ["accessibility_permission_required", 1],
      ["control_disabled", 5],
    ] as const) {
      assert.deepStrictEqual(control(mac(false, reason)), plain(Wire.blockedControlCapability(false, block)));
    }
    assert.deepStrictEqual(control(mac(true, null)), plain(Wire.blockedControlCapability(true, 0)));
    // An unverified provider is never offered as control.
    assert.strictEqual(
      (control({ ...mac(true, null), provider: "invented" }) as { available: boolean }).available,
      false,
    );
    // A helper that reports no control (Linux, Windows) leaves the answer without one.
    const answer = plain(
      Discovery.validatedDiscoveryAnswer(json({ available: false, sources: [] }), apps),
    ) as Record<string, unknown>;
    assert.isFalse(Object.hasOwn(answer, "control"));
  });

  it("all_window_discovery_preserves_exact_cross_platform_sources_and_bounds_icons", () => {
    const apps = [Discovery.ALL_WINDOWS];
    for (const app of ["com.apple.TextEdit", "notepad.exe", "org.gnome.TextEditor"]) {
      const source = {
        kind: "window",
        id: `app:${app}#41`,
        appId: app,
        name: "Editor — Notes",
        appName: "Editor",
        windowTitle: "Notes",
      };
      assert.isTrue(Discovery.validDiscoveredSource(json(source), apps));
      const answer = plain(Discovery.validatedDiscoveryAnswer(json({ available: true, sources: [source] }), apps)) as {
        sources: unknown[];
      };
      assert.deepStrictEqual(answer.sources[0], source);
      const unavailable = plain(
        Discovery.validatedDiscoveryAnswer(json({ available: false, sources: [source] }), apps),
      ) as { sources: unknown[] };
      assert.deepStrictEqual(unavailable.sources, []);
      for (const field of ["appName", "windowTitle", "iconPNG"]) {
        const invalid = { ...source, [field]: "x".repeat(3073) };
        assert.isFalse(Discovery.validDiscoveredSource(json(invalid), apps), field);
      }
    }
    assert.isFalse(Discovery.validSourceApp("../bad#app"));
    assert.isFalse(Discovery.validSourceApp(""));
    const source = { ...(windowSnapshot()["sources"] as Array<Record<string, unknown>>)[0], iconPNG: "bm90IGEgcG5n" };
    assert.isFalse(Discovery.validDiscoveredSource(json(source), apps));
  });

  it("discovered_windows_require_requested_app_and_exact_positive_id", () => {
    const apps = ["com.apple.TextEdit"];
    for (const [id, app, valid] of [
      ["app:com.apple.TextEdit#41", "com.apple.TextEdit", true],
      ["app:com.apple.TextEdit", "com.apple.TextEdit", false],
      ["app:com.apple.TextEdit#0", "com.apple.TextEdit", false],
      ["app:com.apple.TextEdit#+41", "com.apple.TextEdit", false],
      ["app:com.apple.TextEdit#4294967296", "com.apple.TextEdit", false],
      ["app:com.apple.Notes#41", "com.apple.TextEdit", false],
      ["app:com.apple.Notes#41", "com.apple.Notes", false],
    ] as const) {
      const source = json({ kind: "window", id, appId: app, name: "TextEdit — Rear document" });
      assert.strictEqual(Discovery.validDiscoveredSource(source, apps), valid, `${id} ${app}`);
      assert.isFalse(Discovery.validDiscoveredSource(source, []));
    }
    const simulator = json({
      kind: "simulator",
      id: "simulator:00000000-0000-0000-0000-000000000001",
      name: "Preview iPhone",
    });
    assert.isTrue(Discovery.validDiscoveredSource(simulator, []));
    assert.isFalse(Discovery.validDiscoveredSource(simulator, apps));
  });
});
