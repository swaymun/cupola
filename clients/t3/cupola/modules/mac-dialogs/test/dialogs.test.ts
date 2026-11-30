// @effect-diagnostics nodeBuiltinImport:off -- helper scripts in a scratch folder.
/**
 * crates/wonderd/src/mac_dialogs.rs tests, translated. The Rust watcher tests pause tokio's clock
 * and step it; these run the same helper scripts on real time with the same scaled timing (`FAST`),
 * and assert what the Rust tests assert: launches, the retry delays the failure records name, the
 * snapshot the host keeps, and that every helper is gone at the end.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Screens as ScreensModule, State as ScreensState } from "@cupola/module-computer-screens";
import { Wire as ComputerWire } from "@cupola/module-computer-sessions";

import { device, eventually, fixture, reply, script } from "../../computer-sessions/test/support.ts";
import {
  type ComputerPushStore,
  dialogSnapshot,
  type DialogWindow,
  MacDialogs,
  RunningThreads,
  runWatcher,
  snapshotFor,
  startWatcher,
  type Timing,
  TIMING,
  wire,
} from "../src/index.ts";

const FAST: Timing = { poll: 10, retryInitial: 50, retryMax: 200, healthyAfter: 150, firstSnapshot: 2_000, unverifiedAfter: 30_000 };
const window = (windowId: number, owner: string, title?: string, kind?: string): DialogWindow => ({ windowId, owner, title, kind });

/** A `--watch-dialogs` helper running `body`, which records each launch's pid in `launches`. */
function helper(directory: string, body: string): string {
  return script(
    directory,
    "watch-dialogs",
    `#!/bin/sh\n[ "$1" = --watch-dialogs ] || exit 64\ncd "$(dirname "$0")" || exit 70\necho $$ >> launches\n${body}\n`,
  );
}
const launches = (directory: string): number[] =>
  (NodeFS.existsSync(NodePath.join(directory, "launches")) ? NodeFS.readFileSync(NodePath.join(directory, "launches"), "utf8") : "")
    .split("\n")
    .filter((line) => line !== "")
    .map(Number);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

interface Watching {
  readonly dialogs: MacDialogs;
  readonly failures: Array<Record<string, unknown>>;
  readonly running: Set<string>;
  /** Returns once the watcher's loop has gone round `count` more times (each turn ends with a sync). */
  readonly turns: (count: number) => Promise<void>;
  readonly stop: () => Promise<void>;
}

/** The watcher over a helper script, with `running` as the turns that run. */
function watching(binary: string, timing: Timing, running: ReadonlyArray<string>): Watching {
  const dialogs = new MacDialogs();
  const failures: Array<Record<string, unknown>> = [];
  const turns = new Set(running);
  let syncs = 0;
  const watcher = startWatcher({
    dialogs,
    spawn: (args) => NodeChildProcess.spawn(binary, [...args], { stdio: ["pipe", "pipe", "ignore"] }),
    running: () => Promise.resolve(turns),
    sync: () => Promise.resolve(void (syncs += 1)),
    log: (fields) => void failures.push(fields as Record<string, unknown>),
    timing,
  });
  return {
    dialogs,
    failures,
    running: turns,
    turns: async (count) => {
      const target = syncs + count;
      await eventually(`${count} turns of the watcher`, () => syncs >= target);
    },
    stop: watcher.stop,
  };
}

async function reaped(directory: string): Promise<void> {
  await eventually("every helper to exit", () => launches(directory).every((pid) => !alive(pid)));
}

describe("mac dialogs (crates/wonderd/src/mac_dialogs.rs)", () => {
  it("reads the recorded helper lines", () => {
    // Lines as `WonderComputerUse --watch-dialogs` printed them on macOS 26.6.2 for a
    // `UserNotificationCenter` alert that closed on its own.
    const recorded = [
      `{"dialogs":[]}`,
      `{"dialogs":[{"x":626,"y":189,"windowId":31507,"height":202,"width":260,"owner":"UserNotificationCenter","kind":"permission"}]}`,
      `{"dialogs":[]}`,
    ];
    assert.deepStrictEqual(
      recorded.map((line) => dialogSnapshot(line)?.open),
      [false, true, false],
    );
    assert.isUndefined(dialogSnapshot("{}"));
    assert.isUndefined(dialogSnapshot("not json"));
    assert.isUndefined(dialogSnapshot(`{"dialogs":[{}]}`));
    assert.isUndefined(dialogSnapshot(`{"dialogs":[{"windowId":0,"owner":"UserNotificationCenter"}]}`));
    assert.deepStrictEqual(dialogSnapshot(recorded[1]!)?.windows, [window(31507, "UserNotificationCenter", undefined, "permission")]);
    const prefix = "a".repeat(239);
    const long = JSON.stringify({
      dialogs: [
        { windowId: 31507, owner: "UserNotificationCenter", kind: "permission", title: ` ${prefix}é trailing title ` },
        { windowId: 31508, owner: "SecurityAgent", kind: "password" },
      ],
    });
    const snapshot = dialogSnapshot(long);
    assert.isDefined(snapshot, "A long title must not discard the host's dialog snapshot");
    assert.strictEqual(snapshot!.windows.length, 2);
    assert.strictEqual(snapshot!.windows[0]!.title, prefix, "Truncate at a UTF-8 boundary within the phone's 240-byte bound");
  });

  it("duplicate descriptions merge without losing exact window targets", () => {
    const parsed = dialogSnapshot(`{"dialogs":[
      {"windowId":1,"owner":"OracleHelper","kind":"permission"},
      {"windowId":2,"owner":"OracleHelper","kind":"permission"},
      {"windowId":2,"owner":"OracleHelper","kind":"permission"},
      {"windowId":3,"owner":"OracleHelper","kind":"permission"},
      {"windowId":4,"owner":"OracleHelper","title":"Screen recording","kind":"permission"},
      {"windowId":5,"owner":"OracleHelper","title":"Other title","kind":"permission"},
      {"windowId":6,"owner":"OracleHelper","kind":"password"},
      {"windowId":7,"owner":"SecurityAgent","kind":"permission"}
    ]}`)!;
    assert.deepStrictEqual(
      parsed.windows.map((w) => w.windowId),
      [1, 2, 3, 4, 5, 6, 7],
    );
    const notice = snapshotFor(parsed.windows);
    const shown = notice as unknown as { count: number; dialogs: Array<unknown> };
    assert.strictEqual(shown.count, 7);
    assert.strictEqual(shown.dialogs.length, 5, "Only the same owner, title and kind merge");
    assert.deepInclude(
      shown.dialogs,
      { owner: "OracleHelper", title: null, kind: "permission", count: 3 },
      "Missing titles remain unknown rather than an invented recording request",
    );
    assert.deepStrictEqual(snapshotFor([...parsed.windows].reverse()), notice, "Window stacking order is not a new dialog");
  });

  it("a different dialog with the same count emits its new description", async () => {
    const host = await fixture();
    try {
      const screens = ScreensState.makeScreens();
      const wiring = wire(host.state, screens);
      wiring.dialogs.snapshotKnown = true;
      for (const [id, title] of [
        [1, "Screen recording"],
        [2, "Automation"],
      ] as const) {
        wiring.dialogs.windows = [window(id, "OracleHelper", title, "permission")];
        const before = host.events.length;
        await host.run(wiring.sync(new Set()));
        await eventually("the host event", () => host.events.length === before + 1);
        const event = host.events.at(-1)!;
        assert.strictEqual(event.conversationId._tag, "None");
        assert.strictEqual(event.event.type, "activity");
        const data = event.event.data as { category: string; detail: { _tag: string; value: string } };
        assert.strictEqual(data.category, "mac_dialogs");
        const notice = JSON.parse(data.detail.value) as { count: number; dialogs: Array<{ title: string }> };
        assert.strictEqual(notice.count, 1);
        assert.strictEqual(notice.dialogs[0]!.title, title);
        await host.run(wiring.sync(new Set()));
        assert.strictEqual(host.events.length, before + 1, "An unchanged snapshot is not another event");
      }
    } finally {
      await host.close();
    }
  });

  it("computer count tracks distinct windows and taps follow the remaining dialog", async () => {
    const host = await fixture();
    try {
      const screens = ScreensState.makeScreens();
      // The count push sends a computer alert with (W18-HOST-P0: it was always 0, so none was sent).
      const pushCount = { count: () => 0 };
      const wiring = wire(host.state, screens, pushCount);
      const first = window(31_507, "UserNotificationCenter");
      const second = window(31_508, "SecurityAgent");
      const third = window(31_509, "CoreServicesUIAgent");
      const parsed = dialogSnapshot(
        `{"dialogs":[{"windowId":31507,"owner":"UserNotificationCenter"},{"windowId":31507,"owner":"UserNotificationCenter"},{"windowId":31508,"owner":"SecurityAgent"},{"windowId":31509,"owner":"CoreServicesUIAgent"}]}`,
      )!;
      assert.deepStrictEqual(parsed.windows, [first, second, third]);
      wiring.dialogs.windows = [...parsed.windows];
      // Unknown is never an empty measured snapshot: computer-screens answers 503 for it.
      assert.isUndefined(screens.observeMacDialogs());
      wiring.dialogs.snapshotKnown = true;
      assert.strictEqual((screens.observeMacDialogs() as { count: number }).count, 3);
      assert.strictEqual(pushCount.count(), 3);
      await host.run(wiring.sync(new Set()));
      // Each Mac-side close reaches the host as the watcher's next, smaller snapshot.
      for (const remaining of [[second, third], [third], []]) {
        wiring.dialogs.windows = [...remaining];
        await host.run(wiring.clearGone);
        assert.strictEqual(wiring.dialogs.count(), remaining.length);
        assert.strictEqual(pushCount.count(), remaining.length);
      }
      await host.run(wiring.clearGone);
      await eventually("four events", () => host.events.length >= 4);
      const counts = host.events
        .filter((event) => event.event.type === "activity")
        .map((event) => {
          assert.strictEqual(event.conversationId._tag, "None", "Computer attention is host-scoped");
          return (JSON.parse((event.event.data as { detail: { value: string } }).detail.value) as { count: number }).count;
        });
      assert.deepStrictEqual(counts, [3, 2, 1, 0], "Each count change is streamed once, including the last Mac-side close");
    } finally {
      await host.close();
    }
  });

  it("an open dialog alerts the host once, without naming the running chat as blocked, and closing withdraws it", async () => {
    const dialogs = new MacDialogs();
    dialogs.snapshotKnown = true;
    const calls: string[] = [];
    const store: ComputerPushStore = {
      enqueue: (key, conversation) => Effect.sync(() => (calls.push(`enqueue ${key} ${conversation}`), true)),
      withdraw: (key) => Effect.sync(() => void calls.push(`withdraw ${key}`)),
    };
    const publish = () => Effect.succeed(true);
    const conversation = "d19b0f7e-97bb-45d7-8206-324a62386dd9";
    dialogs.windows = [window(31507, "UserNotificationCenter", undefined, "permission")];
    await Effect.runPromise(dialogs.syncComputerPush("test", new Set([conversation]), publish, store));
    assert.strictEqual(calls.length, 1);
    assert.match(calls[0]!, new RegExp(`^enqueue mac-permission:computer:[0-9a-f-]{36} ${conversation}$`));
    const key = calls[0]!.split(" ")[1]!;
    // A second running thread cannot duplicate the computer alert.
    await Effect.runPromise(dialogs.syncComputerPush("test", new Set([conversation, "second-running-thread"]), publish, store));
    assert.strictEqual(calls.length, 1);
    // Ending the model turn does not answer a computer dialog.
    await Effect.runPromise(dialogs.syncComputerPush("test", new Set(), publish, store));
    assert.strictEqual(calls.length, 1);
    // Closing the last dialog withdraws its unsent alert.
    dialogs.windows = [];
    await Effect.runPromise(dialogs.syncComputerPush("test", new Set(), publish, store));
    assert.deepStrictEqual(calls.slice(1), [`withdraw ${key}`]);
  });

  it("T3's live threads are the running turns", () => {
    const running = new RunningThreads();
    running.apply({
      kind: "snapshot",
      snapshot: {
        threads: [
          { id: "a", status: "running" },
          { id: "b", status: "completed" },
          { id: "c", status: "queued" },
        ],
        archivedThreads: [{ id: "d", status: "running" }],
      },
    });
    assert.deepStrictEqual([...running.live()].sort(), ["a", "c"]);
    running.apply({ kind: "thread.updated", location: "active", thread: { id: "a", status: "completed" } });
    running.apply({ kind: "thread.updated", location: "active", thread: { id: "b", status: "waiting" } });
    running.apply({ kind: "thread.removed", threadId: "c" });
    assert.deepStrictEqual([...running.live()], ["b"]);
    running.apply({ kind: "thread.updated", location: "archived", thread: { id: "b", status: "running" } });
    assert.deepStrictEqual([...running.live()], []);
  });
});

describe("the dialog watcher (crates/wonderd/src/mac_dialogs.rs spawn_with_timing)", () => {
  it("failing children escalate and cap retries without resetting on spawn", async () => {
    for (const [mode, body, reason, kind] of [
      ["exit", "exit 42", "eof", null],
      ["invalid", "while :; do echo 'not-json-private-payload'; done", "invalid_output", null],
      ["valid_exit", `echo '{"dialogs":[]}'; exit 42`, "eof", null],
      ["unterminated", `printf '{"dialogs":[]}'`, "read", "UnexpectedEof"],
      ["oversized", `exec /usr/bin/awk 'BEGIN { for (i=0; i<140000; i++) printf "x"; print "" }'`, "read", "InvalidData"],
      ["missing", "exit 42", "launch", "NotFound"],
    ] as const) {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-dialogs-"));
      const binary = helper(directory, body);
      if (mode === "missing") NodeFS.rmSync(binary);
      const watch = watching(binary, FAST, ["running-turn"]);
      try {
        await eventually(`${mode}: six failures`, () => watch.failures.length >= 6, "20 seconds");
      } finally {
        await watch.stop();
      }
      await reaped(directory);
      const records = watch.failures.slice(0, 6);
      assert.deepStrictEqual(
        records.map((record) => record["retryMs"]),
        [50, 100, 200, 200, 200, 200],
        mode,
      );
      for (const record of records) {
        assert.strictEqual(record["reason"], reason, mode);
        if (kind !== null) assert.strictEqual(record["errorKind"], kind, mode);
        assert.notInclude(JSON.stringify(record), "private-payload");
        assert.isBelow(JSON.stringify(record).length, 320);
      }
      if (mode === "missing") assert.deepStrictEqual(launches(directory), []);
      else assert.isAtLeast(launches(directory).length, 6, mode);
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("a silent helper fails its first snapshot", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-dialogs-"));
    const watch = watching(helper(directory, "exec /bin/cat"), { ...FAST, firstSnapshot: 200 }, ["running-turn"]);
    try {
      await eventually("the first snapshot timeout", () => watch.failures.length >= 1);
    } finally {
      await watch.stop();
    }
    await reaped(directory);
    assert.strictEqual(watch.failures[0]!["reason"], "first_snapshot_timeout");
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("a quiet stream survives split lines and large stderr, and keeps its dialog after the turn ends", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-dialogs-"));
    const binary = helper(
      directory,
      `/usr/bin/awk 'BEGIN { for (i=0; i<20000; i++) print "private-stderr-payload" }' >&2
printf '{"dialogs":'
: > partial-snapshot
while [ ! -e complete-snapshot ]; do sleep 0.01; done
printf '[{"windowId":31507,"owner":"UserNotificationCenter"}]}\\n'
exec /bin/cat`,
    );
    const watch = watching(binary, FAST, ["running-turn"]);
    try {
      await eventually("the partial line", () => NodeFS.existsSync(NodePath.join(directory, "partial-snapshot")));
      await watch.turns(5);
      assert.strictEqual(watch.dialogs.count(), 0);
      NodeFS.writeFileSync(NodePath.join(directory, "complete-snapshot"), "");
      await eventually("the dialog", () => watch.dialogs.count() === 1);
      // The turn ends; the dialog it saw still waits, so the watcher keeps running.
      watch.running.clear();
      await watch.turns(10);
      assert.strictEqual(watch.dialogs.count(), 1);
    } finally {
      await watch.stop();
    }
    await reaped(directory);
    assert.strictEqual(launches(directory).length, 1);
    assert.deepStrictEqual(watch.failures, []);
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("with no turn, one check at start learns the count and stops; a turn starts another", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-dialogs-"));
    const watch = watching(helper(directory, `echo '{"dialogs":[]}'; exec /bin/sleep 60`), FAST, []);
    try {
      // The Rust watcher waited for a turn, so a host with none answered "Checking" for as long as it ran.
      await eventually("the first snapshot without a turn", () => watch.dialogs.observe() !== undefined);
      assert.deepStrictEqual(watch.dialogs.observe(), { count: 0, dialogs: [] });
      assert.isUndefined(watch.dialogs.unavailable);
      const first = launches(directory)[0]!;
      // `sleep` ignores its closed standard input: the stop grace ends it.
      await eventually("the check's helper to stop", () => !alive(first));
      await watch.turns(10);
      assert.strictEqual(launches(directory).length, 1, "a known count needs no helper while idle");
      watch.running.add("turn");
      await eventually("the turn's helper", () => launches(directory).length === 2);
      const second = launches(directory)[1]!;
      watch.running.clear();
      await eventually("the turn's helper to stop", () => !alive(second));
      assert.strictEqual(launches(directory).length, 2, "stopped turns must stay idle");
    } finally {
      await watch.stop();
    }
    await reaped(directory);
    assert.strictEqual(launches(directory).length, 2, "stopping must not relaunch");
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("a check whose helper cannot answer ends in a plain reason, and the next snapshot clears it", async () => {
    // The production first-snapshot timeout bounds how long a phone reads "Checking".
    assert.isAtLeast(TIMING.firstSnapshot, 10_000);
    const stopped = "Cupola’s computer helper stopped before it could check the computer’s dialogs. On the computer, run cupola stop, then cupola start.";
    for (const [mode, body, reason] of [
      ["silent", "exec /bin/cat", "Cupola’s computer helper did not answer within 1 second. On the computer, run cupola stop, then cupola start."],
      ["exit", "exit 42", stopped],
      ["invalid", "echo 'not-json-private-payload'; exec /bin/cat", stopped],
      ["missing", "exit 42", "Cupola’s computer helper could not start. Reinstall Cupola on the computer."],
    ] as const) {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-dialogs-"));
      // Fails until `recover` exists, then reports an empty snapshot.
      const binary = helper(directory, `[ -e recover ] && { echo '{"dialogs":[]}'; exec /bin/cat; }\n${body}`);
      if (mode === "missing") NodeFS.rmSync(binary);
      const watch = watching(binary, { ...FAST, firstSnapshot: 1_000 }, []);
      try {
        await eventually(`${mode}: the reason`, () => watch.dialogs.unavailable !== undefined, "10 seconds");
        assert.strictEqual(watch.dialogs.unavailable, reason, mode);
        assert.notInclude(watch.dialogs.unavailable!, "private-payload");
        if (mode === "missing") {
          helper(directory, `echo '{"dialogs":[]}'; exec /bin/cat`);
        } else {
          NodeFS.writeFileSync(NodePath.join(directory, "recover"), "");
        }
        // No turn runs: the check keeps retrying (doubling delay) until its helper answers.
        await eventually(`${mode}: recovery`, () => watch.dialogs.unavailable === undefined, "10 seconds");
        assert.deepStrictEqual(watch.dialogs.observe(), { count: 0, dialogs: [] }, mode);
      } finally {
        await watch.stop();
      }
      await reaped(directory);
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("a Mac host without the helper answers the dialog count with computer viewing's off reason", async () => {
    const host = await fixture();
    try {
      const screens = ScreensState.makeScreens();
      const wiring = wire(host.state, screens);
      const mac = { ...host.state, config: { ...host.state.config, platform: "macos" as const, computerUseBin: undefined } };
      await host.run(Effect.scoped(runWatcher(mac, wiring)));
      const answer = reply(
        await host.run(
          ScreensModule.windowSources(mac, screens, device("phone"), { apps: undefined, macDialogs: true, browserTab: undefined }),
        ),
      );
      assert.deepStrictEqual([answer.status, answer.text], [503, ComputerWire.UNAVAILABLE_REASON]);
      assert.include(answer.text, "cupola setup --computer");
      // A Linux host has no Mac dialogs to check; its answer is the oracle's (tests/oracle/computer-screens).
      const linux = ScreensState.makeScreens();
      const linuxWiring = wire(host.state, linux);
      await host.run(Effect.scoped(runWatcher(host.state, linuxWiring)));
      const checking = reply(
        await host.run(
          ScreensModule.windowSources(host.state, linux, device("phone"), { apps: undefined, macDialogs: true, browserTab: undefined }),
        ),
      );
      assert.deepStrictEqual([checking.status, checking.text], [503, "Checking the computer's dialogs."]);
    } finally {
      await host.close();
    }
  });

  it("a failed helper expires its last dialog instead of waiting forever", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-dialogs-"));
    const binary = helper(
      directory,
      `[ -e fail ] && exit 42
echo '{"dialogs":[{"windowId":31507,"owner":"UserNotificationCenter"}]}'
while [ ! -e fail ]; do sleep 0.01; done
exit 42`,
    );
    const watch = watching(binary, { ...FAST, unverifiedAfter: 300 }, ["running-turn"]);
    try {
      await eventually("the dialog", () => watch.dialogs.count() === 1);
      NodeFS.writeFileSync(NodePath.join(directory, "fail"), "");
      await eventually("a failure", () => watch.failures.length > 0);
      await eventually("the dialog to expire", () => watch.dialogs.count() === 0);
    } finally {
      await watch.stop();
    }
    await reaped(directory);
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("a sustained valid snapshot recovers and resets failure history", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-dialogs-"));
    const binary = helper(
      directory,
      `count=$(wc -l < launches | tr -d ' ')
[ "$count" -lt 3 ] && exit 42
echo '{"dialogs":[{"windowId":31507,"owner":"UserNotificationCenter"}]}'
[ "$count" -eq 3 ] && sleep 0.5
exit 42`,
    );
    const watch = watching(binary, FAST, ["running-turn"]);
    try {
      await eventually("five failures", () => watch.failures.length >= 5, "20 seconds");
    } finally {
      await watch.stop();
    }
    await reaped(directory);
    assert.deepStrictEqual(
      watch.failures.slice(0, 5).map((record) => record["retryMs"]),
      [50, 100, 50, 100, 200],
    );
    assert.isTrue(watch.failures.every((record) => record["reason"] === "eof"));
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });
});
