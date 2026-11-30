import { assert, it } from "@effect/vitest";

import { childConversationId, type OldEntry } from "../src/OldStore.ts";
import { clocksValid } from "../src/ProviderHistory.ts";
import { buildTimeline, historyItemLifecycle, parseMs, threadItemState } from "../src/Timeline.ts";

let sequence = 0;
const upsert = (
  turnId: string,
  item: Record<string, unknown>,
  at: string,
  detail: Record<string, unknown> = {},
): OldEntry => {
  sequence += 1;
  return {
    source: "event",
    sequence,
    sortMs: Date.parse(at),
    envelope: {
      eventId: `event-${sequence}`,
      occurredAt: at,
      turnId,
      itemId: item["id"],
      event: {
        type: "activity",
        data: {
          category: "thread_item_upsert",
          state: "updated",
          detail: JSON.stringify({ turnId, itemId: item["id"], state: "completed", item, ...detail }),
        },
      },
    },
  };
};
const sent = (id: string, turnId: string | null, body: string, at: string, state = "completed"): OldEntry => ({
  source: "message",
  sequence: (sequence += 1),
  sortMs: Date.parse(at),
  id,
  clientMessageId: `client-${id}`,
  body,
  state,
  turnId,
  createdAt: at,
  attachments: [],
});
const provided = (turnId: string, item: Record<string, unknown>, startedAtMs: number | null = null) => ({
  turnId,
  item,
  startedAtMs,
  completedAtMs: startedAtMs,
  clocksValid: true,
});
const ids = (timeline: ReturnType<typeof buildTimeline>) =>
  timeline.turns.map((turn) => `${turn.id}[${turn.status}]: ${turn.items.map((item) => item.id).join(" ")}`);

// crates/wonderd/src/history.rs thread_item_state
it("threadItemState", () => {
  const cases: Record<string, string> = {
    started: "started",
    Working: "streaming",
    inProgress: "streaming",
    in_progress: "streaming",
    "in-progress": "streaming",
    updated: "streaming",
    complete: "completed",
    available: "completed",
    error: "failed",
    aborted: "interrupted",
    pending: "waiting",
    declined: "unknown",
  };
  for (const [value, state] of Object.entries(cases)) assert.equal(threadItemState(value), state, value);
});

// crates/wonderd/src/history_tests.rs: a status-less compaction takes the lifecycle its clocks prove.
it("historyItemLifecycle", () => {
  const item = { id: "compact", type: "contextCompaction" };
  const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
    [{ startedAtMs: 10, completedAtMs: 20 }, "completed"],
    [{ completedAtMs: 20 }, "completed"],
    [{ startedAtMs: 10, completedAtMs: null }, "started"],
    [{}, "unknown"],
    [{ startedAtMs: -1, completedAtMs: 20 }, "unknown"],
    [{ completedAtMs: "20" }, "unknown"],
    [{ startedAtMs: 30, completedAtMs: 20 }, "unknown"],
  ];
  const whole = (value: unknown) => (typeof value === "number" && value >= 0 ? value : null);
  for (const [clocks, state] of cases) {
    const entry = {
      startedAtMs: whole(clocks["startedAtMs"]),
      completedAtMs: whole(clocks["completedAtMs"]),
      clocksValid: clocksValid(clocks),
    };
    assert.equal(historyItemLifecycle(entry, item), state, JSON.stringify(clocks));
  }
  const clocked = { startedAtMs: 10, completedAtMs: 20, clocksValid: true };
  // Its own failure stands whatever the clocks say; other kinds are finished unless they say otherwise.
  assert.equal(historyItemLifecycle(clocked, { ...item, status: "failed" }), "failed");
  assert.equal(historyItemLifecycle({ ...clocked, completedAtMs: null }, { type: "agentMessage" }), "completed");
  assert.equal(historyItemLifecycle(clocked, { type: "commandExecution", status: { type: "inProgress" } }), "streaming");
});

// crates/wonderd/src/subagents.rs child_conversation_id: SHA-256, first 16 bytes, version 5, RFC variant.
it("childConversationId", () => {
  const id = childConversationId("a943ea89-29b4-4035-adde-2b0ad23f3a3a", "ff3a3fec-ba25-5393-8955-745ec81cb0ea");
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(id, childConversationId("a943ea89-29b4-4035-adde-2b0ad23f3a3a", "ff3a3fec-ba25-5393-8955-745ec81cb0ea"));
  assert.notEqual(id, childConversationId("a943ea89-29b4-4035-adde-2b0ad23f3a3a", "another-thread"));
});

it("a provider item replaces the store's cut-down copy and keeps what only the store knows", () => {
  const timeline = buildTimeline(
    [
      upsert("turn-1", { id: "think", type: "reasoning" }, "2026-06-01T10:00:01Z", { turnStatus: "completed" }),
      upsert("turn-1", { id: "run", type: "commandExecution", command: "ls", output: "cut" }, "2026-06-01T10:00:02Z"),
      upsert("turn-1", { id: "diff", type: "turnDiff", diffs: [] }, "2026-06-01T10:00:03Z"),
      upsert("turn-1", { id: "hint", type: "promptSuggestion", text: "Try this" }, "2026-06-01T10:00:04Z"),
    ],
    {
      turns: [{ id: "turn-1", status: "failed", startedMs: null, completedMs: null }],
      items: [
        provided("turn-1", { id: "ask", type: "userMessage", content: [{ type: "text", text: "List" }] }),
        provided("turn-1", { id: "think", type: "reasoning", summary: ["Reading the folder"] }),
        provided("turn-1", { id: "run", type: "commandExecution", command: "ls", aggregatedOutput: "the whole output" }),
      ],
    },
  );
  assert.deepEqual(ids(timeline), ["turn-1[failed]: ask think run"]);
  const [, think, run] = timeline.turns[0]?.items ?? [];
  assert.deepEqual(think?.item["summary"], ["Reading the folder"]);
  assert.equal(run?.item["aggregatedOutput"], "the whole output");
  assert.equal(run?.stored?.["output"], "cut");
  assert.deepInclude(timeline, { itemCount: 3, providerItemCount: 3, storeOnlyItemCount: 0 });
});

it("the owner's send and the provider's echo of it are one message", () => {
  const byClientId = buildTimeline([sent("m1", "turn-1", "Hello", "2026-06-01T10:00:00Z")], {
    turns: [],
    items: [provided("turn-1", { id: "u1", type: "userMessage", clientId: "client-m1", content: [{ type: "text", text: "Hello" }] })],
  });
  assert.deepEqual(ids(byClientId), ["turn-1[unknown]: u1"]);
  assert.equal(byClientId.turns[0]?.items[0]?.sent?.messageId, "m1");

  // A provider that keeps no client id: the same words in the same turn.
  const byText = buildTimeline(
    [
      sent("m1", "turn-1", "Hello", "2026-06-01T10:00:00Z"),
      upsert("turn-1", { id: "u1", type: "userMessage", content: [{ type: "text", text: "Hello" }] }, "2026-06-01T10:00:01Z"),
    ],
    { turns: [], items: [provided("turn-1", { id: "u1", type: "userMessage", content: [{ type: "text", text: "Hello" }] })] },
  );
  assert.deepEqual(ids(byText), ["turn-1[unknown]: u1"]);

  // Different words are two messages: nothing the owner typed is merged away.
  const different = buildTimeline([sent("m1", "turn-1", "Hello", "2026-06-01T10:00:00Z")], {
    turns: [],
    items: [provided("turn-1", { id: "u1", type: "userMessage", content: [{ type: "text", text: "Something else" }] })],
  });
  assert.deepEqual(ids(different), ["turn-1[unknown]: u1 m1"]);
});

// Rehearsal 2026-11-17: the provider's copy of a user message can carry context its client added (a
// tagged block before the owner's words, or text around them). The person's own words win for user
// messages; agent and tool items stay the provider's.
it("a user message keeps what the person typed; agent and tool items keep the provider's copy", () => {
  const context = "<ide_selection>The user selected lines 1-9 of todo.ts</ide_selection>";
  const timeline = buildTimeline(
    [
      // Sent from the phone: the `messages` row holds what was typed.
      sent("m1", "turn-1", "Fix the date bug", "2026-06-01T10:00:00Z"),
      // Sent on the computer: only the store's copy of the item, from before the provider's refresh.
      upsert("turn-2", { id: "u2", type: "userMessage", content: [{ type: "text", text: "Now add a test" }] }, "2026-06-01T10:01:00Z"),
      upsert("turn-2", { id: "a2", type: "agentMessage", text: "Added" }, "2026-06-01T10:01:01Z"),
      upsert("turn-2", { id: "c2", type: "commandExecution", command: "pnpm test", output: "ok" }, "2026-06-01T10:01:02Z"),
    ],
    {
      turns: [],
      items: [
        provided("turn-1", {
          id: "u1",
          type: "userMessage",
          clientId: "client-m1",
          content: [
            { type: "text", text: context },
            { type: "text", text: "Fix the date bug" },
            { type: "image", url: "file:///shot.png" },
          ],
        }),
        provided("turn-2", {
          id: "u2",
          type: "userMessage",
          content: [{ type: "text", text: "Earlier in this session you edited todo.ts.\nNow add a test\n(sent from the terminal)" }],
        }),
        provided("turn-2", { id: "a2", type: "agentMessage", text: "Added a test for the date bug." }),
        provided("turn-2", { id: "c2", type: "commandExecution", command: "pnpm test", aggregatedOutput: "ok\n1 passed\n" }),
        // No stored copy at all: the provider's words are all there is.
        provided("turn-3", { id: "u3", type: "userMessage", content: [{ type: "text", text: `${context}\nAnd the weekend todos` }] }),
      ],
    },
  );
  assert.deepEqual(ids(timeline), ["turn-1[unknown]: u1", "turn-2[unknown]: u2 a2 c2", "turn-3[unknown]: u3"]);
  const [u1] = timeline.turns[0]?.items ?? [];
  const [u2, a2, c2] = timeline.turns[1]?.items ?? [];
  const [u3] = timeline.turns[2]?.items ?? [];
  assert.equal(u1?.sent?.messageId, "m1");
  assert.deepEqual(u1?.item["content"], [
    { type: "text", text: "Fix the date bug" },
    { type: "image", url: "file:///shot.png" },
  ]);
  assert.equal(u1?.item["clientId"], "client-m1");
  assert.deepEqual(u2?.item["content"], [{ type: "text", text: "Now add a test" }]);
  assert.equal(a2?.item["text"], "Added a test for the date bug.");
  assert.equal(c2?.item["aggregatedOutput"], "ok\n1 passed\n");
  assert.deepEqual(u3?.item["content"], [{ type: "text", text: `${context}\nAnd the weekend todos` }]);

  // A provider without client ids: the owner's send is found inside the provider's wrapped copy, so
  // the chat has one message with the typed words, not two.
  const wrapped = buildTimeline([sent("m1", "turn-1", "Fix the date bug", "2026-06-01T10:00:00Z")], {
    turns: [],
    items: [provided("turn-1", { id: "u1", type: "userMessage", content: [{ type: "text", text: `${context}\nFix the date bug` }] })],
  });
  assert.deepEqual(ids(wrapped), ["turn-1[unknown]: u1"]);
  assert.equal(wrapped.turns[0]?.items[0]?.sent?.messageId, "m1");
  assert.deepEqual(wrapped.turns[0]?.items[0]?.item["content"], [{ type: "text", text: "Fix the date bug" }]);
});

it("orders turns by the provider, and store-only turns by their time", () => {
  const timeline = buildTimeline(
    [
      upsert("left-1", { id: "old", type: "agentMessage", text: "Before the switch", createdAt: "2026-05-01T00:00:00Z" }, "2026-06-02T00:00:00Z", { turnStatus: "completed" }),
      sent("queued", null, "Later", "2026-06-03T00:00:00Z", "accepted_by_wonder"),
      upsert("turn-1", { id: "a1", type: "agentMessage", text: "One" }, "2026-06-01T10:00:00Z"),
      {
        source: "event",
        sequence: (sequence += 1),
        sortMs: Date.parse("2026-06-01T10:05:00Z"),
        envelope: { eventId: "receipt", occurredAt: "2026-06-01T10:05:00Z", turnId: "turn-1", event: { type: "message_state", data: { state: "interrupted" } } },
      },
      {
        source: "event",
        sequence: (sequence += 1),
        sortMs: Date.parse("2026-06-01T10:06:00Z"),
        envelope: { eventId: "failure", occurredAt: "2026-06-01T10:06:00Z", turnId: "turn-1", event: { type: "terminal_error", data: { message: "Dropped" } } },
      },
    ],
    {
      // Newest first, as the Claude bridge lists turns; a turn with no clock follows the one before.
      turns: [
        { id: "turn-2", status: "completed", startedMs: null, completedMs: null },
        { id: "turn-1", status: "completed", startedMs: null, completedMs: null },
      ],
      items: [
        provided("turn-1", { id: "a1", type: "agentMessage", text: "One" }),
        provided("turn-2", { id: "a2", type: "agentMessage", text: "Two" }),
      ],
    },
  );
  assert.deepEqual(ids(timeline), [
    "left-1[completed]: old",
    // Cupola's own receipt that the turn was interrupted outranks the provider's later summary.
    "turn-1[interrupted]: a1 failure",
    "turn-2[completed]: a2",
    "local:queued[unknown]: queued",
  ]);
  assert.deepInclude(timeline, { itemCount: 5, providerItemCount: 2, storeOnlyItemCount: 3 });
});

it("reads a stored time in either form the old store wrote", () => {
  assert.equal(parseMs("2026-06-01T09:00:00.000Z"), 1_780_304_400_000);
  assert.equal(parseMs("2026-06-01T09:00:00.123456789Z"), 1_780_304_400_123);
  assert.equal(parseMs("1780304400000"), 1_780_304_400_000);
  assert.equal(parseMs(1_780_304_400_000), 1_780_304_400_000);
  assert.isNull(parseMs("yesterday"));
  assert.isNull(parseMs(""));
  assert.isNull(parseMs(-5));
});
