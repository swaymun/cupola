/**
 * crates/wonderd/src/live_activity_tests.rs: the tests of the aggregate (`Tracker::step`), the
 * desktop reading (`Hub::desktop_reading`), the report rows and `ended_phase`. Each test carries its
 * Rust name.
 */
import { assert, describe, it } from "@effect/vitest";

import {
  type Desktop,
  endedPhase,
  encodeReportRow,
  Hub,
  type Inputs,
  isFinished,
  type Phase,
  PROJECT_CHARS,
  ROW_FINISHED_SECONDS,
  ROW_LIMIT,
  shorten,
  TITLE_CHARS,
  Tracker,
  emptyInputs,
} from "../src/index.ts";

function inputs(
  owned: ReadonlyArray<string>,
  desktop: ReadonlyArray<readonly [string, Desktop]>,
  approvals: ReadonlyArray<string>,
  questions: ReadonlyArray<string>,
): Inputs {
  return {
    muted: new Set(),
    mutedActivity: false,
    owned: new Set(owned),
    desktop: new Map(desktop),
    approvals: [...approvals],
    questions: new Set(questions),
  };
}

const always = (phase: Phase) => () => phase;

describe("live activity aggregate (crates/wonderd/src/live_activity_tests.rs)", () => {
  // The stretch timestamp belongs to observation/push-start scheduling, not a
  // provider turn's age. A restarted daemon observes old work as a new stretch.
  it("stretch_start_is_first_observation_and_survives_updates", () => {
    for (const observed of [
      inputs(["codex-owned"], [], [], []),
      inputs(["claude-owned"], [], [], []),
      inputs([], [["codex-desktop", "working"]], [], []),
      inputs([], [["claude-desktop", "working"]], [], []),
    ]) {
      const tracker = new Tracker();
      assert.strictEqual(tracker.step(observed, 1_000, always("done")).startedAt, 1_000);
      assert.strictEqual(tracker.step(observed, 11_800, always("done")).startedAt, 1_000);
      const restarted = new Tracker();
      const afterRestart = restarted.step(observed, 11_800, always("done"));
      assert.strictEqual(afterRestart.startedAt, 11_800);
      assert.strictEqual(22_600 - afterRestart.startedAt, 10_800); // three hours, not six
    }
  });

  // Contract: one active parent is either working or waiting on the owner.
  // Repeated approvals, questions and desktop observations cannot inflate counts.
  it("counts_partition_work_and_deduplicate_attention_across_sources", () => {
    const observed = inputs(
      ["codex", "claude", "opencode"],
      [
        ["codex", "working"],
        ["desktop", "waiting"],
      ],
      ["codex", "codex", "claude"],
      ["codex", "claude", "desktop"],
    );
    const tracker = new Tracker();
    const aggregate = tracker.step(observed, 100, always("done"));
    assert.strictEqual(aggregate.phase, "needsApproval");
    assert.deepStrictEqual([aggregate.running, aggregate.needsInput], [4, 3]);
    assert.strictEqual(aggregate.running - aggregate.needsInput, 1);
    const resumed = tracker.step(inputs(["codex", "claude", "opencode"], [], [], []), 110, always("done"));
    assert.deepStrictEqual([resumed.running, resumed.needsInput], [3, 0]);
  });

  /** Status-table rows as aggregate steps: what the activity shows after each host transition, and how it ends. */
  it("aggregate_follows_each_status_transition", () => {
    type Step = readonly [Inputs, readonly [string, Phase] | undefined, Phase, number, string | undefined];
    const rows: ReadonlyArray<readonly [string, ReadonlyArray<Step>]> = [
      [
        "codex owned turn completes",
        [
          [inputs(["a"], [], [], []), undefined, "running", 1, "a"],
          [inputs([], [], [], []), ["a", "done"], "done", 0, undefined],
        ],
      ],
      [
        "owned turn interrupted by Stop",
        [
          [inputs(["a"], [], [], []), undefined, "running", 1, "a"],
          [inputs([], [], [], []), ["a", "stopped"], "stopped", 0, undefined],
        ],
      ],
      [
        "runtime crash reads failed",
        [
          [inputs(["a"], [], [], []), undefined, "running", 1, "a"],
          [inputs([], [], [], []), ["a", "failed"], "failed", 0, undefined],
        ],
      ],
      [
        "approval, then resolved, then done",
        [
          [inputs(["a"], [], [], []), undefined, "running", 1, "a"],
          [inputs(["a"], [], ["a"], []), undefined, "needsApproval", 1, "a"],
          [inputs(["a"], [], [], []), undefined, "running", 1, "a"],
          [inputs([], [], [], []), ["a", "done"], "done", 0, undefined],
        ],
      ],
      [
        "unrouted approval still needs the owner",
        [
          [inputs([], [], [""], []), undefined, "needsApproval", 1, undefined],
          [inputs([], [], [], []), undefined, "done", 0, undefined],
        ],
      ],
      [
        "question waits for input",
        [
          [inputs(["a"], [], [], ["a"]), undefined, "needsInput", 1, "a"],
          [inputs([], [], [], []), ["a", "done"], "done", 0, undefined],
        ],
      ],
      [
        "claude desktop: working, waiting at the Mac, idle",
        [
          [inputs([], [["d", "working"]], [], []), undefined, "running", 1, "d"],
          [inputs([], [["d", "waiting"]], [], []), undefined, "needsInput", 1, "d"],
          [inputs([], [], [], []), ["d", "done"], "done", 0, undefined],
        ],
      ],
      [
        "codex desktop turn fails",
        [
          [inputs([], [["d", "working"]], [], []), undefined, "running", 1, "d"],
          [inputs([], [], [], []), ["d", "failed"], "failed", 0, undefined],
        ],
      ],
      [
        "several agents: one aggregate, worst outcome",
        [
          [inputs(["a"], [["d", "working"]], [], []), undefined, "running", 2, undefined],
          [inputs(["a"], [], [], []), ["d", "failed"], "running", 1, "a"],
          [inputs(["a", "b"], [], ["b"], []), undefined, "needsApproval", 2, "b"],
          [inputs([], [], [], []), ["a", "done"], "failed", 0, undefined],
        ],
      ],
    ];
    for (const [name, steps] of rows) {
      const tracker = new Tracker();
      const outcomes = new Map<string, Phase>();
      let started: number | undefined;
      steps.forEach(([input, ended, phase, running, target], index) => {
        if (ended !== undefined) outcomes.set(ended[0], ended[1]);
        const now = 1_000 + index * 10;
        const aggregate = tracker.step(input, now, (id) => outcomes.get(id) ?? "done");
        assert.strictEqual(aggregate.phase, phase, `${name} step ${index}`);
        assert.strictEqual(aggregate.running, running, `${name} step ${index}`);
        assert.strictEqual(aggregate.target, target, `${name} step ${index}`);
        // Push-to-start scheduling preserves this observation boundary.
        started ??= aggregate.startedAt;
        assert.strictEqual(aggregate.startedAt, started, `${name} step ${index}`);
        if (isFinished(phase)) assert.strictEqual(aggregate.needsInput, 0, `${name} step ${index}`);
      });
    }
    // Nothing has run since the Mac started: an activity ends at once.
    const idle = new Tracker();
    const aggregate = idle.step(emptyInputs(), 5, always("running"));
    assert.deepStrictEqual([aggregate.phase, aggregate.running, aggregate.needsInput], ["done", 0, 0]);
    // A new stretch restarts the push-start grace and the outcome.
    const tracker = new Tracker();
    tracker.step(inputs(["a"], [], [], []), 10, always("failed"));
    assert.strictEqual(tracker.step(emptyInputs(), 20, always("failed")).phase, "failed");
    const next = tracker.step(inputs(["b"], [], [], []), 30, always("done"));
    assert.deepStrictEqual([next.phase, next.startedAt], ["running", 30]);
    assert.strictEqual(tracker.step(emptyInputs(), 40, always("done")).phase, "done");
  });

  it("a_vanished_desktop_thread_is_held_for_one_reading", () => {
    const hub = new Hub();
    hub.desktopReading(new Map([["d", "working"]]), []);
    hub.desktopReading(new Map(), []);
    assert.strictEqual(hub.desktop.get("d"), "working");
    hub.desktopReading(new Map(), []);
    assert.strictEqual(hub.desktop.size, 0);
    // A known ending is not held.
    hub.desktopReading(new Map([["d", "working"]]), []);
    hub.desktopReading(new Map(), [["d", "failed"]]);
    assert.strictEqual(hub.desktop.size, 0);
  });

  // Protocol contract: rows list what needs the owner first and keep a finished
  // chat for a short Done moment. The Worker caps the card at five rows.
  it("rows_rank_cap_and_linger_for_the_report", () => {
    let tracker = new Tracker();
    const names = Array.from({ length: 25 }, (_, i) => `chat-${String(i).padStart(2, "0")}`);
    const first = tracker.step(inputs(names, [], ["chat-03"], []), 100, always("done"));
    assert.strictEqual(first.rows.length, ROW_LIMIT);
    assert.strictEqual(first.more, 5);
    assert.strictEqual(first.rows[0]!.thread, "chat-03");
    assert.strictEqual(first.rows[0]!.status, "needsApproval");
    assert.isTrue(first.rows.slice(1).every((row) => row.status === "running"));

    // One finishes: a Done row is reported for a short while, then drops out.
    tracker = new Tracker();
    const observed = inputs(["a", "b", "c"], [], [], []);
    tracker.step(observed, 100, always("done"));
    observed.owned.delete("a");
    const next = tracker.step(observed, 110, always("done"));
    assert.deepStrictEqual(
      next.rows.map((row) => row.status),
      ["running", "running", "done"],
    );
    assert.strictEqual(next.phase, "running");
    const later = tracker.step(observed, 110 + ROW_FINISHED_SECONDS, always("done"));
    assert.isTrue(later.rows.every((row) => !isFinished(row.status)));
    assert.strictEqual(later.rows.length, 2);
  });

  // Long names are cut before they leave the Mac; a row stays small.
  it("report_rows_cut_long_names", () => {
    const row = {
      routeId: "6f1c2a9e-3b7d-4e58-9a0c-1d2e3f405162",
      title: shorten("é".repeat(500), TITLE_CHARS),
      project: shorten(`a\n\t${"p".repeat(500)}`, PROJECT_CHARS),
      status: "running" as const,
      startedAt: 1_800_000_000,
    };
    assert.strictEqual([...row.title].length, 40);
    assert.strictEqual([...row.project].length, 24);
    assert.isTrue(row.title.endsWith("…") && !row.project.includes("\n"));
    assert.isBelow(Buffer.byteLength(encodeReportRow(row), "utf8"), 512);
  });

  // The chat's last row is the one that ended, with how it ended.
  it("the_final_state_keeps_the_rows_that_just_ended", () => {
    const tracker = new Tracker();
    tracker.step(inputs(["a", "b"], [], [], []), 100, always("done"));
    const end = tracker.step(inputs([], [], [], []), 105, (id) => (id === "a" ? "failed" : "done"));
    assert.strictEqual(end.phase, "failed");
    assert.strictEqual(end.rows.length, 2);
    assert.strictEqual(end.rows[0]!.status, "failed");
    assert.strictEqual(end.rows[1]!.status, "done");
  });

  // Contract: a thread that left the inputs with no recorded outcome is
  // Stopped, never Done: missing evidence is not a finished turn.
  it("an_ended_thread_without_an_outcome_is_not_done", () => {
    const outcomes = new Map<string, Phase>([["known", "failed"]]);
    assert.strictEqual(endedPhase(outcomes, "known"), "failed");
    assert.strictEqual(endedPhase(outcomes, "unknown"), "stopped");
    assert.notStrictEqual(endedPhase(outcomes, "unknown"), "done");
  });
});
