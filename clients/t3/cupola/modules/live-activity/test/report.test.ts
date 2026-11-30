/**
 * crates/wonderd/src/live_activity_tests.rs: what the host reads (`read_inputs`), the aggregate it
 * steps (`evaluate`) and what it reports to the push Worker (`deliver`), against a real store and
 * a local Worker. The chats are a `FakeChats` (see helpers.ts). Each test carries its Rust name.
 */
import { Devices, Push } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";

import {
  type Aggregate,
  ChatActivity,
  deliver,
  evaluate,
  fromMessageState,
  HEARTBEAT_SECONDS,
  layerFrom,
  readInputs,
  ShellChats,
  Tracker,
} from "../src/index.ts";
import {
  assertPrivate,
  CHAT,
  type Fixture,
  finish,
  fixture,
  handoffFixture,
  paired,
  REGISTRATION,
  statuses,
  take,
} from "./helpers.ts";

const TIMEOUT = 30_000;

async function step(made: Fixture, tracker: Tracker, now: number): Promise<Aggregate> {
  const aggregate = Option.getOrThrow(await made.run(evaluate(tracker, now)));
  await made.run(deliver(aggregate, now));
  return aggregate;
}

const inputsOf = async (made: Fixture) => Option.getOrThrow(await made.run(readInputs));

const pushRoute = (made: Fixture, device: string, route: string) =>
  made.run(
    Effect.gen(function* () {
      const push = yield* Push.PushStore;
      return yield* push.pushRoute(device, route);
    }),
  );

const nowMs = (made: Fixture) => made.run(Clock.currentTimeMillis);

describe("live activity reports (crates/wonderd/src/live_activity_tests.rs)", () => {
  // Not a Rust test (W18-HOST-P0): the host's chats come from T3's shell stream. The module
  // defaulted to no chats, so the Live Activity counted 0 while a chat ran.
  it(
    "a running T3 chat is counted once, with its title and Project",
    async () => {
      const shell = new ShellChats();
      const changes = await Effect.runPromise(PubSub.sliding<void>(1));
      const made = await fixture({ chats: layerFrom(shell, changes) });
      const thread = (id: string, status: string, fields: Record<string, unknown> = {}) => ({
        id,
        projectId: "project-1",
        title: `Chat ${id}`,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        latestRunId: "run-1",
        status,
        pendingRuntimeRequest: null,
        latestVisibleMessage: null,
        pendingBackgroundTasks: [],
        ...fields,
      });
      try {
        // No chats yet: nothing to report.
        assert.deepStrictEqual([...(await inputsOf(made)).owned], []);
        shell.apply({
          kind: "snapshot",
          snapshot: {
            projects: [{ id: "project-1", title: "Todo app" }],
            threads: [
              thread("running-chat", "running"),
              thread("idle-chat", "idle"),
              // A subagent of the running chat counts as its parent, not as another chat.
              thread("child", "running", {
                lineage: { parentThreadId: "running-chat", relationshipToParent: "subagent", rootThreadId: "running-chat" },
              }),
            ],
            archivedThreads: [thread("archived-chat", "running")],
          },
        });
        const observed = await inputsOf(made);
        assert.deepStrictEqual([...observed.owned], ["running-chat"]);
        const aggregate = Option.getOrThrow(await made.run(evaluate(new Tracker(), 100)));
        assert.strictEqual(aggregate.running, 1);
        assert.strictEqual(aggregate.phase, "running");
        assert.deepStrictEqual(
          aggregate.rows.map((row) => [row.thread, row.title, row.project]),
          [["running-chat", "Chat running-chat", "Todo app"]],
        );
        // It asks for an approval: the attention phase, still one chat.
        shell.apply({
          kind: "thread.updated",
          sequence: 2,
          location: "active",
          thread: thread("running-chat", "waiting", {
            pendingRuntimeRequest: { id: "r1", kind: "command", createdAt: "2026-11-22T00:00:00.000Z" },
          }),
        });
        const waiting = Option.getOrThrow(await made.run(evaluate(new Tracker(), 110)));
        assert.deepStrictEqual([waiting.running, waiting.phase], [1, "needsApproval"]);
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );

  // Provider records enter the same projection without dispatching any model work.
  it(
    "saved_work_counts_all_owned_providers_once_each",
    async () => {
      const made = await handoffFixture();
      try {
        for (const id of ["claude-chat", "opencode-chat", "cursor-chat"]) {
          made.chats.conversation(id);
          made.chats.ownedTurn(id, "turn");
          made.chats.question(id, Number.MAX_SAFE_INTEGER);
        }
        let observed = await inputsOf(made);
        assert.deepStrictEqual(
          [...observed.owned].sort(),
          ["project-chat", "claude-chat", "opencode-chat", "cursor-chat"].sort(),
        );
        const aggregate = new Tracker().step(observed, 100, () => "done");
        assert.deepStrictEqual([aggregate.running, aggregate.needsInput], [4, 3]);
        made.chats.levels.set("claude-chat", "mute");
        observed = await inputsOf(made);
        assert.isFalse(observed.owned.has("claude-chat"));
        assert.isFalse(observed.questions.has("claude-chat"));
        const evaluated = Option.getOrThrow(await made.run(evaluate(new Tracker(), 110)));
        assert.deepStrictEqual([evaluated.running, evaluated.needsInput], [3, 2], "other chats still update");
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );

  // Child-task questions share the same verified parent as running turns, so
  // the Chats visibility projection keeps their attention phase and counts once.
  it(
    "child_questions_follow_the_visible_parent_conversation",
    async () => {
      const made = await handoffFixture();
      try {
        for (const child of ["child-a", "child-b"]) {
          made.chats.parents.set(child, "project-chat");
          made.chats.question(child, Number.MAX_SAFE_INTEGER);
        }
        // Only child questions are pending; neither has a top-level chat row.
        const observed = await inputsOf(made);
        assert.deepStrictEqual([...observed.questions], ["project-chat"]);
        assert.deepStrictEqual([...observed.owned], ["project-chat"]);
        const aggregate = new Tracker().step(observed, 100, () => "done");
        assert.strictEqual(aggregate.phase, "needsInput");
        assert.strictEqual(aggregate.running, 1);
        assert.strictEqual(aggregate.needsInput, 1);
        assert.strictEqual(aggregate.target, "project-chat");
        made.chats.conversations.get("project-chat")!.archived = true;
        const hidden = await inputsOf(made);
        assert.strictEqual(hidden.owned.size, 0);
        assert.strictEqual(hidden.questions.size, 0, "a hidden parent cannot contribute child questions");
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );

  it(
    "host_reports_each_owned_transition_as_its_chat_row",
    async () => {
      const made = await fixture();
      const { worker, chats } = made;
      const host = made.host.state.hostInstallationId;
      try {
        await paired(made);
        const tracker = new Tracker();

        // Running: one Wonder-owned turn is one row.
        const message = chats.ownedTurn(CHAT, "turn");
        await step(made, tracker, 100);
        let sent = take(worker) as Array<{ rows: Array<Record<string, unknown>> }>;
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(statuses(sent[0]), ["running"]);
        assert.strictEqual(sent[0]!.rows[0]!.startedAt, 100);
        assert.deepStrictEqual(worker.registrations, [REGISTRATION]);
        // A tap resolves the route through the existing device-scoped lookup.
        const route = sent[0]!.rows[0]!.routeId as string;
        assert.deepStrictEqual(await pushRoute(made, "owner", route), Option.some(CHAT));
        assertPrivate(sent[0], host);

        // No change, no report; a quiet step re-reports before the Worker's rows lapse.
        await step(made, tracker, 110);
        assert.strictEqual(take(worker).length, 0);
        await step(made, tracker, 100 + HEARTBEAT_SECONDS);
        sent = take(worker) as typeof sent;
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0]!.rows[0]!.routeId, route, "same chat keeps its route");

        // Needs approval: the approval routes to this chat.
        chats.approvals.set("approval-1", { conversation: CHAT, pending: true });
        await step(made, tracker, 400);
        sent = take(worker) as typeof sent;
        assert.deepStrictEqual(statuses(sent[0]), ["needsApproval"]);
        assertPrivate(sent[0], host);
        chats.approvals.get("approval-1")!.pending = false;
        await step(made, tracker, 410);
        assert.deepStrictEqual(statuses(take(worker)[0]), ["running"]);

        // Done only when the harness confirmed the turn; its row says when it ended.
        await finish(made, message, "completed");
        await step(made, tracker, 420);
        sent = take(worker) as typeof sent;
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(statuses(sent[0]), ["done"]);
        assert.strictEqual(sent[0]!.rows[0]!.startedAt, 420);
        assertPrivate(sent[0], host);
        await step(made, tracker, 430);
        assert.strictEqual(take(worker).length, 0);

        // Interrupted reads stopped, a failure failed.
        for (const [receipt, outcome, status] of [
          ["receipt-2", "interrupted", "stopped"],
          ["receipt-3", "failed", "failed"],
        ] as const) {
          const next = chats.ownedTurn(CHAT, receipt);
          await step(made, tracker, 500);
          assert.deepStrictEqual(statuses(take(worker)[0]), ["running"]);
          await finish(made, next, outcome);
          await step(made, tracker, 510);
          assert.deepStrictEqual(statuses(take(worker)[0]), [status]);
        }

        // A question waits for input.
        const asking = chats.ownedTurn(CHAT, "turn-4");
        chats.question(CHAT, (await nowMs(made)) + 60_000);
        await step(made, tracker, 600);
        sent = take(worker) as typeof sent;
        assert.deepStrictEqual(statuses(sent.at(-1)), ["needsInput"]);
        assertPrivate(sent.at(-1), host);
        await finish(made, asking, "completed");
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );

  // Contract: mute removes the chat from the rows (the Worker drops what this Mac
  // stops reporting as working), and a new tracker after host restart stays silent.
  it(
    "chat_notification_levels_gate_live_activity_without_losing_requests",
    async () => {
      for (const level of ["default", "follow", "mute"] as const) {
        for (const event of ["completed", "failed", "question", "approval"] as const) {
          const made = await fixture();
          const { worker, chats } = made;
          try {
            await paired(made);
            const message = chats.ownedTurn(CHAT, "turn");
            let tracker = new Tracker();
            // Also exercise switching a running chat to Mute.
            await step(made, tracker, 100);
            assert.deepStrictEqual(statuses(take(worker)[0]), ["running"]);
            chats.levels.set(CHAT, level);
            if (event === "question") chats.question(CHAT, Number.MAX_SAFE_INTEGER);
            else if (event === "approval") chats.approvals.set("approval", { conversation: CHAT, pending: true });
            else await finish(made, message, event);
            for (const restarted of [false, true]) {
              if (restarted) {
                tracker = new Tracker();
                const newest = await made.run(
                  Effect.gen(function* () {
                    const activity = yield* ChatActivity;
                    return yield* activity.newestOwnedOutcome;
                  }),
                );
                tracker.initial = Option.getOrUndefined(
                  Option.map(newest, ([, outcome]) => fromMessageState(outcome)),
                );
              }
              const aggregate = await made.run(evaluate(tracker, 200));
              if (level === "mute") {
                assert.isTrue(Option.isNone(aggregate), `${event}: restarted=${restarted}`);
                assert.isUndefined(made.hub.current);
              } else {
                const found = Option.getOrThrow(aggregate);
                const phase =
                  event === "completed"
                    ? "done"
                    : event === "failed"
                      ? "failed"
                      : event === "question"
                        ? "needsInput"
                        : "needsApproval";
                assert.strictEqual(found.phase, phase, `${level} ${event}`);
                await made.run(deliver(found, 200));
              }
            }
            const sent = take(worker);
            if (level === "mute") {
              // The chat shown before the mute is dropped once, then silence.
              assert.strictEqual(sent.length, 1, event);
              assert.strictEqual(statuses(sent[0]).length, 0, event);
              assertPrivate(sent[0], made.host.state.hostInstallationId);
            } else {
              assert.isAbove(sent.length, 0, `${level} ${event}`);
            }
            if (event === "approval") {
              assert.strictEqual([...chats.approvals.values()].filter((a) => a.pending).length, 1);
            }
            if (event === "question") {
              const now = await nowMs(made);
              assert.strictEqual(chats.questions.filter((q) => q.pending && q.expiresAtMs > now).length, 1);
            }
          } finally {
            await made.close();
          }
        }
      }
    },
    60_000,
  );

  it(
    "desktop_work_is_a_row_and_the_worker_can_ask_for_another_report",
    async () => {
      const made = await fixture();
      const { worker, hub } = made;
      try {
        await paired(made);
        const tracker = new Tracker();
        // The Worker holds a push-to-start back while the phone starts its own card.
        worker.reply = { stored: true, revisit: 11 };

        // Work in the Codex app is a running row.
        hub.desktopReading(new Map([[CHAT, "working"]]), []);
        await step(made, tracker, 1_000);
        const sent = take(worker);
        assert.deepStrictEqual(statuses(sent[0]), ["running"]);
        assertPrivate(sent[0], made.host.state.hostInstallationId);
        worker.reply = { stored: true };
        await step(made, tracker, 1_005);
        assert.strictEqual(take(worker).length, 0);
        await step(made, tracker, 1_011);
        assert.deepStrictEqual(statuses(take(worker)[0]), ["running"], "asked to report again");
        await step(made, tracker, 1_020);
        assert.strictEqual(take(worker).length, 0);

        // Waiting at the Mac, then the turn fails: the row says so without the phone.
        hub.desktopReading(new Map([[CHAT, "waiting"]]), []);
        await step(made, tracker, 1_040);
        assert.deepStrictEqual(statuses(take(worker)[0]), ["needsInput"]);
        hub.desktopReading(new Map(), [[CHAT, "failed"]]);
        await step(made, tracker, 1_050);
        assert.deepStrictEqual(statuses(take(worker)[0]), ["failed"]);
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );

  it(
    "failed_reports_back_off_and_a_phone_without_a_card_is_asked_again_later",
    async () => {
      const made = await fixture();
      const { worker } = made;
      try {
        await paired(made);
        const tracker = new Tracker();
        made.chats.ownedTurn(CHAT, "turn");
        worker.status = 503;
        await step(made, tracker, 100);
        assert.strictEqual(take(worker).length, 1);
        await step(made, tracker, 101);
        assert.strictEqual(take(worker).length, 0, "a failed report waits before retrying");
        // A refused report (the registration is gone) backs off too.
        worker.status = 410;
        await step(made, tracker, 200);
        assert.strictEqual(take(worker).length, 1);
        await step(made, tracker, 201);
        assert.strictEqual(take(worker).length, 0);
        // A phone that has asked for no card stores nothing: ask again in a minute.
        worker.status = 200;
        worker.reply = { stored: false };
        await step(made, tracker, 400);
        assert.strictEqual(take(worker).length, 1);
        await step(made, tracker, 430);
        assert.strictEqual(take(worker).length, 0);
        worker.reply = { stored: true };
        await step(made, tracker, 461);
        assert.deepStrictEqual(statuses(take(worker)[0]), ["running"]);
        await step(made, tracker, 470);
        assert.strictEqual(take(worker).length, 0);
        // Turning notifications off ends reports to that registration.
        await made.run(
          Effect.gen(function* () {
            const push = yield* Push.PushStore;
            yield* push.revokePush("owner");
          }),
        );
        await step(made, tracker, 1_000);
        assert.strictEqual(take(worker).length, 0);
        assert.strictEqual(made.hub.reported.size, 0);
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );

  // Two phones paired to this Mac each get their own routes; a computer reports to
  // every registration, and no phone can resolve another's route.
  it(
    "every_phone_registration_gets_its_own_routes",
    async () => {
      const made = await fixture();
      const { worker } = made;
      const other = "22222222-2222-4222-8222-222222222222";
      try {
        await paired(made);
        await made.host.run(
          Effect.gen(function* () {
            const devices = yield* Devices.DeviceStore;
            yield* devices.upsertOwnerDevice("phone-b", "phone-b", "{}", "now");
          }),
        );
        await paired(made, "phone-b", other);
        const tracker = new Tracker();
        made.chats.ownedTurn(CHAT, "turn");
        await step(made, tracker, 100);
        const sent = take(worker) as Array<{ rows: Array<{ routeId: string }> }>;
        assert.strictEqual(sent.length, 2);
        assert.deepStrictEqual(worker.registrations, [REGISTRATION, other]);
        const ownerRoute = sent[0]!.rows[0]!.routeId;
        const otherRoute = sent[1]!.rows[0]!.routeId;
        assert.notStrictEqual(ownerRoute, otherRoute);
        assert.isTrue(Option.isSome(await pushRoute(made, "owner", ownerRoute)));
        assert.isTrue(Option.isNone(await pushRoute(made, "owner", otherRoute)));
        assert.isTrue(Option.isSome(await pushRoute(made, "phone-b", otherRoute)));
      } finally {
        await made.close();
      }
    },
    TIMEOUT,
  );
});
