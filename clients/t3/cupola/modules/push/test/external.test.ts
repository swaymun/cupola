// @effect-diagnostics nodeBuiltinImport:off -- transcripts and rollout logs are files; a session's process is a real process.
/**
 * crates/wonderd/src/external_push.rs `mod tests`, each test under its Rust name.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  type Answered,
  type ClaudeSeen,
  claudeTransition,
  codexTransition,
  type CodexActivity,
  indexRolloutsIn,
  type Notify,
  POLL_SECONDS,
  PromptWatch,
  QUIET_POLLS,
  SETTLE_POLLS,
  sightingOf,
} from "../src/external.ts";
import { type ClaudeSessionActivity, type ExternalActivity, processIdentity } from "../src/promptLog.ts";

const scratch: string[] = [];
const tempdir = (): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-external-"));
  scratch.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratch) NodeFS.rmSync(dir, { recursive: true, force: true });
});

type Entry = Record<string, unknown>;

/** A Claude Code transcript as 2.1.29x writes it, one line per entry. */
class Transcript {
  readonly path: string;
  constructor() {
    this.path = NodePath.join(tempdir(), "session.jsonl");
    NodeFS.writeFileSync(this.path, "");
  }
  add(entries: ReadonlyArray<Entry>): void {
    for (const entry of entries) NodeFS.appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
  }
  append(text: string): void {
    NodeFS.appendFileSync(this.path, text);
  }
}

const prompt = (uuid: string, text: string): Entry => ({
  type: "user",
  uuid,
  promptSource: "sdk",
  turnOrigin: "human",
  origin: { kind: "human" },
  message: { role: "user", content: text },
});
/**
 * What a background task reports when it ends (`status`), or as it goes on (none: a monitor's
 * event, a command's progress).
 */
const report = (task: string, status?: string): string =>
  `<task-notification>\n<task-id>${task}</task-id>\n${status === undefined ? "" : `<status>${status}</status>\n`}<summary>Report</summary>\n</task-notification>`;
/** Claude Code queues a report as soon as the task sends it. */
const queued = (text: string): Entry => ({ type: "queue-operation", operation: "enqueue", content: text });
/** A queued report wakes an idle session for a new turn. */
const wakeWith = (uuid: string, text: string): Entry => ({
  type: "user",
  uuid,
  promptSource: "system",
  turnOrigin: "task_notification",
  origin: { kind: "task-notification" },
  message: { role: "user", content: text },
});
/** A background agent reporting back wakes the session for a new turn. */
const wake = (uuid: string, task: string): Entry => wakeWith(uuid, report(task, "completed"));
/** A monitor's event: the monitor goes on. */
const event = (uuid: string, task: string): Entry => ({
  type: "user",
  uuid,
  promptSource: "system",
  turnOrigin: "task_notification",
  origin: { kind: "task-notification" },
  message: {
    role: "user",
    content: `<task-notification>\n<task-id>${task}</task-id>\n<summary>Monitor event</summary>\n</task-notification>`,
  },
});
/**
 * The tool result that started background work, as Claude Code 2.1.30x records an agent, a
 * command and a monitor run in the background.
 */
const started = (kind: string, task: string): Entry => ({
  type: "user",
  toolUseResult:
    kind === "agent"
      ? { isAsync: true, status: "async_launched", agentId: task }
      : kind === "command"
        ? { stdout: "", backgroundTaskId: task }
        : { taskId: task, timeoutMs: 1_800_000, persistent: kind === "persistent" },
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Started." }] },
});
const say = (message: string, text: string, stop: string): Entry => ({
  type: "assistant",
  message: { id: message, role: "assistant", content: [{ type: "text", text }], stop_reason: stop },
});
const call = (message: string): Entry => ({
  type: "assistant",
  message: {
    id: message,
    role: "assistant",
    content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }],
    stop_reason: "tool_use",
  },
});
const result = (): Entry => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
});

/** Polls `times` times in one state and returns what notified. */
function polls(
  watch: PromptWatch,
  transcript: Transcript,
  state: ExternalActivity,
  background: boolean,
  times: number,
): ReadonlyArray<Answered> {
  const answered: Answered[] = [];
  for (let poll = 0; poll < times; poll += 1) {
    const got = watch.poll(transcript.path, Option.some(state), background, false);
    if (Option.isSome(got)) answered.push(got.value);
  }
  return answered;
}

const answer = (promptId: string, reply: string): ReadonlyArray<Answered> => [
  { prompt: promptId, reply: Option.some(reply) },
];
const some = (activity: ExternalActivity) => Option.some(activity);

describe("crates/wonderd/src/external_push.rs mod tests", () => {
  it("claude_sessions_notify_once_per_prompt_and_finished_reply", () => {
    const seen = (previous: Option.Option<ExternalActivity>, current: Option.Option<ExternalActivity>) =>
      claudeTransition(previous, current, false, Option.none());
    const notifies = (notify: Notify) => Option.some(notify);
    // First sighting never notifies (restart safety).
    assert.deepStrictEqual(seen(Option.none(), some("Waiting")), Option.none());
    assert.deepStrictEqual(seen(Option.none(), some("Idle")), Option.none());
    assert.deepStrictEqual(seen(some("Working"), some("Waiting")), notifies("Attention"));
    assert.deepStrictEqual(seen(some("Idle"), some("Waiting")), notifies("Attention"));
    assert.deepStrictEqual(seen(some("Waiting"), some("Waiting")), Option.none());
    assert.deepStrictEqual(seen(some("Waiting"), some("Working")), Option.none());
    assert.deepStrictEqual(seen(some("Working"), some("Working")), Option.none());
    assert.deepStrictEqual(seen(some("Working"), some("Idle")), notifies("Completed"));
    assert.deepStrictEqual(seen(some("Waiting"), some("Idle")), notifies("Completed"));
    assert.deepStrictEqual(seen(some("Idle"), some("Idle")), Option.none());
    // A record that could not be read is not an exit.
    assert.deepStrictEqual(seen(some("Working"), Option.none()), Option.none());
    // The process quit mid-reply: its transcript says how the reply ended.
    const exited = (previous: ExternalActivity, finished: Option.Option<boolean>) =>
      claudeTransition(some(previous), Option.none(), true, finished);
    assert.deepStrictEqual(exited("Working", Option.some(false)), notifies("Failed"));
    assert.deepStrictEqual(exited("Waiting", Option.some(false)), notifies("Failed"));
    assert.deepStrictEqual(exited("Working", Option.some(true)), notifies("Completed"));
    assert.deepStrictEqual(exited("Working", Option.none()), notifies("Ended"));
    assert.deepStrictEqual(exited("Idle", Option.none()), Option.none(), "an idle session closing is not news");
  });

  // Owner report (Oct 21): a lead session woken by each background agent notified after every
  // wakeup (191 a day). One prompt notifies once, after the last turn that follows it, with that
  // turn's reply.
  it("a_prompt_notifies_once_after_the_wakeups_that_follow_it", () => {
    const transcript = new Transcript();
    transcript.add([prompt("p0", "Earlier"), say("m0", "Earlier answer", "end_turn")]);
    const watch = new PromptWatch();
    assert.isEmpty(polls(watch, transcript, "Idle", false, 3), "an old prompt is not news");

    const wakeups = 4;
    transcript.add([prompt("p1", "Run the agents")]);
    assert.isEmpty(polls(watch, transcript, "Working", false, 1));
    for (let n = 1; n <= wakeups; n += 1) transcript.add([call("m1"), started("agent", `a${n}`)]);
    assert.isEmpty(polls(watch, transcript, "Working", false, 1));
    transcript.add([say("m2", "Started four agents.", "end_turn")]);
    // Its agents run on and will wake it.
    assert.isEmpty(polls(watch, transcript, "Idle", true, 5));
    const answered: Answered[] = [];
    for (let n = 1; n <= wakeups; n += 1) {
      transcript.add([wake(`w${n}`, `a${n}`)]);
      assert.isEmpty(polls(watch, transcript, "Working", true, 1));
      transcript.add([say(`r${n}`, `Agent ${n} finished.`, "end_turn")]);
      const last = n === wakeups;
      answered.push(...polls(watch, transcript, "Idle", !last, 3));
      assert.strictEqual(answered.length === 0, !last, `wakeup ${n}`);
    }
    assert.deepStrictEqual(answered, answer("p1", "Agent 4 finished."));
    // Later wakeups the owner did not start stay quiet.
    transcript.add([wake("w9", "b9"), say("r9", "Monitor tick.", "end_turn")]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, 5));
  });

  // Review (Oct 21): an agent that ran 3 minutes, past the 2 minute quiet window, notified with
  // "Started the agent." and never with its result. Second review: once the agent ended, its
  // report sat queued while the session was idle, and the prompt closed before the report woke it
  // ("Started agent" notified, "Final audit" did not).
  it("a_prompt_waits_for_the_background_work_it_started", () => {
    const transcript = new Transcript();
    const watch = new PromptWatch();
    assert.isEmpty(polls(watch, transcript, "Idle", false, 1));
    transcript.add([
      prompt("p1", "Audit the code"),
      call("m1"),
      started("agent", "a1"),
      say("m2", "Started agent.", "end_turn"),
    ]);
    const threeMinutes = 180 / POLL_SECONDS;
    assert.isTrue(threeMinutes > QUIET_POLLS);
    assert.isEmpty(polls(watch, transcript, "Idle", true, threeMinutes));
    // The agent ends: the session shows no background work, and its report waits in Claude
    // Code's queue until a turn takes it in.
    let done = report("a1", "completed");
    transcript.add([queued(done)]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, QUIET_POLLS + 1));
    transcript.add([{ type: "queue-operation", operation: "dequeue" }, wakeWith("w1", done)]);
    assert.isEmpty(polls(watch, transcript, "Working", false, 2));
    transcript.add([say("r1", "Final audit: two bugs.", "end_turn")]);
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, 5), answer("p1", "Final audit: two bugs."));

    // A report that arrives while a turn runs is taken into that turn.
    transcript.add([prompt("p2", "Check both"), call("m3"), started("agent", "a2"), call("m4")]);
    assert.isEmpty(polls(watch, transcript, "Working", true, 2));
    done = report("a2", "completed");
    transcript.add([
      queued(done),
      result(),
      { type: "attachment", attachment: { type: "queued_command", prompt: done } },
      { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content: done },
      say("m5", "Both checked.", "end_turn"),
    ]);
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, SETTLE_POLLS), answer("p2", "Both checked."));

    // A command's progress report that its final report replaces is never taken in, and holds
    // nothing.
    transcript.add([
      prompt("p3", "Build it"),
      call("m6"),
      started("command", "b3"),
      say("m7", "Building.", "end_turn"),
    ]);
    const stopped = report("b3", "stopped");
    transcript.add([queued(report("b3")), queued(stopped)]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, 3));
    transcript.add([wakeWith("w3", stopped)]);
    assert.isEmpty(polls(watch, transcript, "Working", false, 1));
    transcript.add([say("r3", "The build stopped.", "end_turn")]);
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, SETTLE_POLLS), answer("p3", "The build stopped."));

    // A report queued by a process that has since restarted never comes.
    transcript.add([
      prompt("p4", "Check again"),
      call("m8"),
      started("agent", "a4"),
      say("m9", "Started agent.", "end_turn"),
      queued(report("a4", "completed")),
    ]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, QUIET_POLLS + 1));
    watch.restarted();
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, SETTLE_POLLS), answer("p4", "Started agent."));
    // Nor one queued by a process that exited: the owner's next prompt, once the session is
    // opened again, is not held for it.
    transcript.add([
      prompt("p5", "Once more"),
      call("m10"),
      started("agent", "a5"),
      say("m11", "Started agent.", "end_turn"),
      queued(report("a5", "completed")),
    ]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, 3));
    assert.deepStrictEqual(
      watch.poll(transcript.path, Option.none(), false, true),
      Option.some({ prompt: "p5", reply: Option.some("Started agent.") }),
    );
    transcript.add([prompt("p6", "Back"), say("m12", "Hello.", "end_turn")]);
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, SETTLE_POLLS), answer("p6", "Hello."));
  });

  // Second review (Oct 21): after 10 minutes of background work the reply so far notified.
  // Nothing notifies as finished while that work runs.
  it("background_work_holds_the_prompt_however_long_it_runs", () => {
    const transcript = new Transcript();
    const watch = new PromptWatch();
    assert.isEmpty(polls(watch, transcript, "Idle", false, 1));
    transcript.add([
      prompt("p1", "Start the server"),
      call("m1"),
      started("command", "b1"),
      say("m2", "The server is up.", "end_turn"),
    ]);
    const halfAnHour = 1800 / POLL_SECONDS;
    assert.isEmpty(polls(watch, transcript, "Idle", true, halfAnHour));
    // Its final reply, after the command ends, notifies once.
    transcript.add([wake("w1", "b1")]);
    assert.isEmpty(polls(watch, transcript, "Working", false, 1));
    transcript.add([say("r1", "The server stopped.", "end_turn")]);
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, 5), answer("p1", "The server stopped."));
    // A monitor's event wakes the session but does not end the monitor.
    transcript.add([
      prompt("p2", "Watch the log"),
      call("m3"),
      started("monitor", "m1"),
      say("m4", "Watching.", "end_turn"),
    ]);
    assert.isEmpty(polls(watch, transcript, "Idle", true, halfAnHour));
    transcript.add([event("e1", "m1"), say("r2", "Saw a line.", "end_turn")]);
    assert.isEmpty(polls(watch, transcript, "Idle", true, halfAnHour));
    transcript.add([wake("w2", "m1"), say("r3", "The log is quiet.", "end_turn")]);
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, 5), answer("p2", "The log is quiet."));
    // A monitor that never ends, or work the transcript does not name, only has to stay quiet
    // before the reply notifies.
    transcript.add([
      prompt("p4", "Status?"),
      call("m7"),
      started("persistent", "m3"),
      say("m8", "All green.", "end_turn"),
    ]);
    assert.isEmpty(polls(watch, transcript, "Idle", true, QUIET_POLLS - 1));
    assert.deepStrictEqual(polls(watch, transcript, "Idle", true, 1), answer("p4", "All green."));
  });

  // Review (Oct 21): the idle count carried over from earlier polls, so a prompt answered between
  // two polls notified on the first poll.
  it("a_new_prompt_settles_from_the_start", () => {
    const transcript = new Transcript();
    transcript.add([prompt("p0", "Earlier"), say("m0", "Old.", "end_turn")]);
    const watch = new PromptWatch();
    assert.isEmpty(polls(watch, transcript, "Idle", true, 40));
    transcript.add([prompt("p1", "Quick one"), say("m1", "Quick.", "end_turn")]);
    assert.isEmpty(polls(watch, transcript, "Idle", true, QUIET_POLLS - 1));
    assert.deepStrictEqual(polls(watch, transcript, "Idle", true, 1), answer("p1", "Quick."));
    assert.isEmpty(polls(watch, transcript, "Idle", false, 40));
    transcript.add([prompt("p2", "Another"), say("m2", "Sure.", "end_turn")]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, SETTLE_POLLS - 1));
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, 1), answer("p2", "Sure."));
  });

  // Final review (Oct 21): history the watch had not read in full left a report that looked
  // queued, and the owner's next prompt never notified. The watch follows only what is written
  // after it began.
  it("a_watch_begins_clean_at_the_transcript_end", () => {
    // Before the watch: an agent's report queued by a process that has since gone, so no turn
    // will take it in.
    let transcript = new Transcript();
    transcript.add([
      prompt("p1", "Audit the code"),
      call("m1"),
      started("agent", "a1"),
      say("m2", "Started agent.", "end_turn"),
      queued(report("a1", "completed")),
    ]);
    let watch = new PromptWatch();
    assert.isEmpty(polls(watch, transcript, "Idle", false, 3));
    transcript.add([prompt("p2", "Thanks"), say("m3", "Welcome.", "end_turn")]);
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, 5), answer("p2", "Welcome."));

    // A prompt under way when the watch began, its newest record still being written, does not
    // notify; the next one does, once.
    transcript = new Transcript();
    transcript.add([prompt("p1", "Read the logs"), call("m1")]);
    const output = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "x".repeat(4096) }] },
    });
    transcript.append(output.slice(0, 2048));
    watch = new PromptWatch();
    assert.isEmpty(polls(watch, transcript, "Working", false, 2));
    transcript.append(`${output.slice(2048)}\n`);
    transcript.add([say("m2", "The logs are clean.", "end_turn")]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, 5));
    transcript.add([prompt("p2", "Thanks"), say("m3", "Welcome.", "end_turn")]);
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, 5), answer("p2", "Welcome."));
    assert.isEmpty(polls(watch, transcript, "Idle", false, 5));
  });

  // Fifth review (Oct 21): a report left queued blocked every later prompt. Whatever earlier
  // prompts left outstanding, the owner's next prompt notifies once, after its own reply.
  it("a_new_prompt_is_never_held_by_what_earlier_prompts_left", () => {
    const transcript = new Transcript();
    const watch = new PromptWatch();
    assert.isEmpty(polls(watch, transcript, "Idle", false, 1));
    // A report queued that no turn takes in.
    transcript.add([
      prompt("p1", "Audit the code"),
      call("m1"),
      started("agent", "a1"),
      say("m2", "Started agent.", "end_turn"),
      queued(report("a1", "completed")),
    ]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, QUIET_POLLS + 1));
    transcript.add([prompt("p2", "Thanks"), say("m3", "Welcome.", "end_turn")]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, SETTLE_POLLS - 1));
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, 1), answer("p2", "Welcome."));
    assert.isEmpty(polls(watch, transcript, "Idle", false, 5));
    // A task that never reports back, while other work keeps the session's background busy.
    transcript.add([
      prompt("p3", "Watch it"),
      call("m4"),
      started("persistent", "m1"),
      call("m5"),
      started("agent", "a3"),
      say("m6", "Watching.", "end_turn"),
    ]);
    assert.isEmpty(polls(watch, transcript, "Idle", true, 3 * QUIET_POLLS));
    transcript.add([prompt("p4", "Status?"), say("m7", "All green.", "end_turn")]);
    assert.isEmpty(polls(watch, transcript, "Idle", true, QUIET_POLLS - 1));
    assert.deepStrictEqual(polls(watch, transcript, "Idle", true, 1), answer("p4", "All green."));
    assert.isEmpty(polls(watch, transcript, "Idle", true, 3 * QUIET_POLLS));
  });

  // Fifth review (Oct 21): a session whose record went missing for a poll was forgotten, so its
  // process's later exit, or another process taking the session, went unseen and the report it
  // had queued held the prompt.
  it("a_missing_record_keeps_the_process_until_it_exits_or_is_replaced", async () => {
    const record = (pid: number): ClaudeSessionActivity => ({
      state: "Idle",
      background: false,
      statusAt: undefined,
      cwd: "/work",
      process: processIdentity(pid),
    });
    interface Session {
      seen: Option.Option<ClaudeSeen>;
      readonly watch: PromptWatch;
    }
    // One poll of the session, as the watcher takes it.
    const step = (session: Session, path: string, activity: Option.Option<ClaudeSessionActivity>) => {
      const sighting = sightingOf(session.seen, activity);
      session.seen = sighting.seen;
      if (sighting.restarted) session.watch.restarted();
      return session.watch.poll(path, Option.map(activity, (known) => known.state), false, sighting.exited);
    };
    const queuedReport = (transcript: Transcript, n: number) => {
      transcript.add([
        prompt(`p${n}`, "Audit the code"),
        call(`m${n}`),
        started("agent", `a${n}`),
        say(`r${n}`, "Started agent.", "end_turn"),
        queued(report(`a${n}`, "completed")),
      ]);
    };
    const sleeper = () => NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
    const killed = (child: NodeChildProcess.ChildProcess) =>
      new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      });

    // The process exits while its record is missing.
    const first = sleeper();
    let transcript = new Transcript();
    let session: Session = { seen: Option.none(), watch: new PromptWatch() };
    const alive = Option.some(record(first.pid!));
    assert.isTrue(Option.isNone(step(session, transcript.path, alive)));
    queuedReport(transcript, 1);
    for (let poll = 0; poll < 3; poll += 1) assert.isTrue(Option.isNone(step(session, transcript.path, alive)));
    assert.isTrue(Option.isNone(step(session, transcript.path, Option.none())));
    assert.isTrue(
      Option.isSome(session.seen) && Option.isNone(session.seen.value.state),
      "a missing record keeps its process",
    );
    await killed(first);
    assert.deepStrictEqual(
      step(session, transcript.path, Option.none()),
      Option.some({ prompt: "p1", reply: Option.some("Started agent.") }),
      "the exit is seen, and the report went with the process",
    );
    assert.isTrue(Option.isNone(session.seen));

    // Another process takes the session while its record is missing.
    const second = sleeper();
    transcript = new Transcript();
    session = { seen: Option.none(), watch: new PromptWatch() };
    const before = Option.some(record(second.pid!));
    assert.isTrue(Option.isNone(step(session, transcript.path, before)));
    queuedReport(transcript, 2);
    for (let poll = 0; poll < 3; poll += 1) assert.isTrue(Option.isNone(step(session, transcript.path, before)));
    assert.isTrue(Option.isNone(step(session, transcript.path, Option.none())));
    const after = Option.some(record(process.pid));
    const answered: Answered[] = [];
    for (let poll = 0; poll < SETTLE_POLLS; poll += 1) {
      const got = step(session, transcript.path, after);
      if (Option.isSome(got)) answered.push(got.value);
    }
    assert.deepStrictEqual(answered, answer("p2", "Started agent."));
    await killed(second);
  });

  // A reply whose last step was a tool call, with no text after it, does not quote the commentary
  // written before that call.
  it("a_reply_ending_in_a_tool_call_has_no_body", () => {
    const transcript = new Transcript();
    const watch = new PromptWatch();
    assert.isEmpty(polls(watch, transcript, "Idle", false, 1));
    transcript.add([
      prompt("p1", "Run the tests"),
      say("m1", "Running the tests now.", "tool_use"),
      call("m1"),
      result(),
      {
        type: "assistant",
        message: { id: "m2", role: "assistant", content: [{ type: "thinking", thinking: "Done." }], stop_reason: "end_turn" },
      },
    ]);
    assert.deepStrictEqual(polls(watch, transcript, "Idle", false, 2), [{ prompt: "p1", reply: Option.none() }]);
    // Text after the call is the reply, including one written in parts.
    transcript.add([
      prompt("p2", "Again"),
      call("m3"),
      result(),
      say("m4", "Tests pass.", "end_turn"),
      say("m4", "All 12 of them.", "end_turn"),
    ]);
    assert.deepStrictEqual(
      polls(watch, transcript, "Idle", false, 2)[0]?.reply,
      Option.some("Tests pass.\nAll 12 of them."),
    );
  });

  it("stopped_running_or_cut_short_prompts_do_not_notify_completion", () => {
    const transcript = new Transcript();
    const watch = new PromptWatch();
    assert.isEmpty(polls(watch, transcript, "Idle", false, 1));
    transcript.add([prompt("p1", "Go"), call("m1")]);
    assert.isEmpty(polls(watch, transcript, "Working", false, 1));
    transcript.add([result(), say("m2", "Went.", "end_turn")]);
    assert.strictEqual(polls(watch, transcript, "Idle", false, 3).length, 1);
    // The owner stopped it at the computer.
    transcript.add([
      prompt("p2", "Go on"),
      call("m3"),
      { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
    ]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, 3));
    // Still writing, as the transcript tells it, though the record lags.
    transcript.add([prompt("p3", "Next"), call("m4")]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, 3));
    // Its process quit mid-reply: that exit notifies as a failure instead.
    assert.isTrue(Option.isNone(watch.poll(transcript.path, Option.none(), false, true)));
    transcript.add([result(), say("m5", "Late.", "end_turn")]);
    assert.isEmpty(polls(watch, transcript, "Idle", false, 3));
    // A process that exits after its final reply notifies at once.
    transcript.add([prompt("p4", "Last"), say("m6", "Bye.", "end_turn")]);
    assert.isEmpty(polls(watch, transcript, "Idle", true, 1));
    assert.deepStrictEqual(
      watch.poll(transcript.path, Option.none(), false, true),
      Option.some({ prompt: "p4", reply: Option.some("Bye.") }),
    );
  });

  it("codex_notifies_when_the_open_turn_completes_or_fails", () => {
    const tail = (turn: string, status: string, reply?: string): CodexActivity => ({
      turn,
      status,
      reply: Option.fromUndefinedOr(reply),
    });
    assert.deepStrictEqual(
      codexTransition(Option.some("t1"), tail("t1", "completed", "Done.")),
      Option.some(["t1", "Completed", "Done."] as const),
    );
    assert.deepStrictEqual(
      codexTransition(Option.some("t1"), tail("t1", "failed")),
      Option.some(["t1", "Failed", ""] as const),
    );
    // Stopped by the owner at the computer: no notification, as for Cupola's Stop.
    assert.deepStrictEqual(codexTransition(Option.some("t1"), tail("t1", "interrupted")), Option.none());
    // Another turn's ending, a turn still running, or no open turn before.
    assert.deepStrictEqual(codexTransition(Option.some("t1"), tail("t0", "completed", "Old")), Option.none());
    assert.deepStrictEqual(codexTransition(Option.some("t1"), tail("t1", "inProgress")), Option.none());
    assert.deepStrictEqual(codexTransition(Option.none(), tail("t1", "completed", "Done.")), Option.none());
  });

  it("rollouts_are_found_by_thread_in_dated_folders", () => {
    const dir = tempdir();
    const thread = "01a12bb1-ee34-7b31-a385-e42c3b66acf6";
    const day = NodePath.join(dir, "2026/10/11");
    NodeFS.mkdirSync(day, { recursive: true });
    const file = NodePath.join(day, `rollout-2026-10-11T12-00-43-${thread}.jsonl`);
    NodeFS.writeFileSync(file, "");
    NodeFS.writeFileSync(NodePath.join(day, "rollout-2026-10-11T12-00-43-other.jsonl"), "");
    const found = new Map<string, string>();
    indexRolloutsIn(dir, [thread], found);
    assert.strictEqual(found.get(thread), file);
    assert.strictEqual(found.size, 1);
  });
});
