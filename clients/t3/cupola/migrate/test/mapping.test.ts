import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";

import { driverOf, mapThread, mapTimeline, runtimeModeOf } from "../src/Mapping.ts";
import type { OldChat } from "../src/OldStore.ts";
import type { SourceItem, SourceTimeline, SourceTurn } from "../src/Timeline.ts";

const chat: OldChat = {
  conversationId: "chat-1",
  projectId: "project-1",
  kind: "thread",
  parentConversationId: null,
  agentFamily: "codex",
  providerStore: "codex:home",
  nativeSessionId: "session-1",
  runtimeThreadId: "session-1",
  t3Driver: null,
  cwd: "/work/todo",
  title: "  Todo dates  ",
  model: null,
  effort: "high",
  accessMode: "workspace",
  claudeApproval: "ask",
  planMode: false,
  isPinned: false,
  hasUnread: false,
  createdAt: "2026-06-01T09:00:00Z",
  updatedAt: "2026-06-01T09:30:00Z",
  lastActivityAt: "2026-06-01T10:00:00Z",
  archivedAt: null,
  settledAt: null,
  forkedFrom: null,
  subagent: null,
  leftSessions: [],
};

const source = (turnId: string, item: Record<string, unknown>, state = "completed"): SourceItem => ({
  turnId,
  id: String(item["id"]),
  item,
  stored: null,
  state,
  origin: "provider",
  atMs: null,
  completedMs: null,
  sent: null,
});
const turn = (id: string, status: string, items: ReadonlyArray<Record<string, unknown>>, state?: string): SourceTurn => ({
  id,
  status,
  startedMs: null,
  completedMs: null,
  items: items.map((item) => source(id, item, state)),
});
const timelineOf = (turns: ReadonlyArray<SourceTurn>): SourceTimeline => {
  const itemCount = turns.reduce((total, each) => total + each.items.length, 0);
  return { turns, itemCount, providerItemCount: itemCount, storeOnlyItemCount: 0 };
};
const map = (turns: ReadonlyArray<SourceTurn>, from: OldChat = chat) => {
  const plan = mapThread({
    chat: from,
    projectId: ProjectId.make(from.projectId),
    parentThreadId: null,
    rootThreadId: null,
    projectRoot: "/work/todo",
    activeProviderThreadId: null,
  });
  return mapTimeline(
    {
      chat: from,
      driver: plan.driver,
      thread: plan.thread,
      childThreadIds: new Map([["helper-thread", ThreadId.make("helper-chat")]]),
      files: new Map(),
      attachmentId: (key) => `chat-1-${key.length}`,
    },
    timelineOf(turns),
  );
};
/** A value as its JSON, so branded ids compare with plain strings. */
const plain = (value: unknown): Record<string, unknown> =>
  JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
const user = (id: string, text: string) => ({ id, type: "userMessage", content: [{ type: "text", text }] });

it("maps the old permission settings onto T3's four modes", () => {
  const mode = (agentFamily: OldChat["agentFamily"], accessMode: string, claudeApproval = "ask") =>
    runtimeModeOf({ agentFamily, accessMode, claudeApproval });
  assert.equal(mode("codex", "full_access"), "full-access");
  assert.equal(mode("claude", "full_access", "ask"), "full-access");
  assert.equal(mode("codex", "read_only"), "approval-required");
  assert.equal(mode("codex", "workspace"), "auto-accept-edits");
  assert.equal(mode("claude", "workspace", "ask"), "approval-required");
  assert.equal(mode("claude", "workspace", "accept_edits"), "auto-accept-edits");
  assert.equal(mode("claude", "workspace", "auto"), "auto");
  assert.equal(mode("opencode", "workspace"), "auto-accept-edits");
});

it("names the T3 harness of each old provider", () => {
  const driver = (agentFamily: OldChat["agentFamily"], t3Driver: string | null = null) =>
    driverOf({ agentFamily, t3Driver });
  assert.equal<string>(driver("codex"), "codex");
  assert.equal<string>(driver("claude"), "claudeAgent");
  assert.equal<string>(driver("opencode"), "opencode");
  assert.equal<string>(driver("cursor"), "cursor");
  // A chat T3 Code ran keeps the harness T3 Code recorded for it.
  assert.equal<string>(driver("t3agent", "kiro"), "kiro");
  assert.equal<string>(driver("t3agent"), "acpRegistry");
  assert.equal<string>(driver("t3agent", "not a slug"), "acpRegistry");
});

it("a thread keeps its id, title, model, effort and times", () => {
  const { thread } = mapThread({
    chat: { ...chat, cwd: "/work/todo/.worktrees/dates", planMode: true },
    projectId: ProjectId.make("project-1"),
    parentThreadId: null,
    rootThreadId: null,
    projectRoot: "/work/todo",
    activeProviderThreadId: null,
  });
  assert.deepInclude(plain(thread), {
    id: "chat-1",
    projectId: "project-1",
    title: "Todo dates",
    providerInstanceId: "codex",
    interactionMode: "plan",
    worktreePath: "/work/todo/.worktrees/dates",
  });
  assert.deepEqual(plain(thread.modelSelection), {
    instanceId: "codex",
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "high" }],
  });
  assert.deepEqual(plain(thread.lineage), { parentThreadId: null, relationshipToParent: null, rootThreadId: "chat-1" });
});

it("a turn is a run; a turn with no user message joins the run before it", () => {
  const plan = map([
    turn("hook", "completed", [{ id: "h1", type: "hookPrompt", fragments: [{ text: "Session started" }] }]),
    turn("turn-1", "completed", [user("u1", "Fix the dates"), { id: "a1", type: "agentMessage", text: "Done" }]),
    turn("wake", "failed", [{ id: "n1", type: "taskNotification", text: "The build failed" }]),
    turn("turn-2", "inProgress", [user("u2", "Again"), { id: "c1", type: "commandExecution", command: "make", status: "inProgress" }], "streaming"),
  ]);
  const runs = plan.events.filter((event) => event.type === "run.created" || event.type === "run.updated");
  assert.deepEqual(
    runs.map((event) => [event.type, event.payload.ordinal, event.payload.status]),
    [
      ["run.created", 1, "completed"],
      // The wake-up extended run 1 and ended it the way the wake-up ended.
      ["run.updated", 1, "failed"],
      // Still running when the old host stopped: nothing is running now.
      ["run.created", 2, "interrupted"],
    ],
  );
  const items = plan.events.flatMap((event) => (event.type === "turn-item.updated" ? [event.payload] : []));
  assert.deepEqual(
    items.map((item) => [item.type, item.runId === null ? null : runs.find((run) => run.payload.id === item.runId)?.payload.ordinal, item.status]),
    [
      ["system_notice", null, "completed"],
      ["user_message", 1, "completed"],
      ["assistant_message", 1, "completed"],
      // It had finished by its own account; only work left open takes its turn's ending.
      ["system_notice", 1, "completed"],
      ["user_message", 2, "completed"],
      ["command_execution", 2, "interrupted"],
    ],
  );
  assert.deepInclude(plan, { itemCount: 6, runCount: 2 });
  // Every id comes from the old ids: the same chat maps to the same events again.
  assert.deepEqual(
    plan.events.map((event) => event.id),
    map([
      turn("hook", "completed", [{ id: "h1", type: "hookPrompt", fragments: [{ text: "Session started" }] }]),
      turn("turn-1", "completed", [user("u1", "Fix the dates"), { id: "a1", type: "agentMessage", text: "Done" }]),
      turn("wake", "failed", [{ id: "n1", type: "taskNotification", text: "The build failed" }]),
      turn("turn-2", "inProgress", [user("u2", "Again"), { id: "c1", type: "commandExecution", command: "make", status: "inProgress" }], "streaming"),
    ]).events.map((event) => event.id),
  );
  assert.equal(new Set(plan.events.map((event) => event.id)).size, plan.events.length);
});

it("every old item kind becomes one T3 item, and an unknown kind is kept whole", () => {
  const plan = map([
    turn("turn-1", "completed", [
      user("u1", "Go"),
      { id: "r1", type: "reasoning", summary: ["Plan"], content: ["Details"] },
      { id: "p1", type: "plan", text: "1. Fix" },
      { id: "t1", type: "taskChecklist", entries: [{ text: "Fix", status: "in_progress" }, { text: "Test", status: "completed" }] },
      { id: "f1", type: "fileChange", changes: [{ path: "a.ts", kind: { type: "update" }, diff: "@@\n-old\n+new\n+more" }] },
      { id: "w1", type: "webSearch", query: "iso dates" },
      { id: "m1", type: "mcpToolCall", server: "files", tool: "read", arguments: { path: "a" }, result: { content: [] } },
      { id: "m2", type: "mcpToolCall", server: "Claude", tool: "Read", arguments: {} },
      { id: "s1", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["helper-thread"], prompt: "Review", agentsStates: { "helper-thread": { message: "Looks right" } } },
      { id: "s2", type: "collabAgentToolCall", tool: "wait", receiverThreadIds: ["helper-thread"] },
      { id: "k1", type: "contextCompaction" },
      { id: "x1", type: "futureKind", detail: { kept: true } },
    ]),
  ]);
  const items = plan.events.flatMap((event) => (event.type === "turn-item.updated" ? [event.payload] : []));
  assert.deepEqual(
    items.map((item) => item.type),
    ["user_message", "reasoning", "proposed_plan", "todo_list", "file_change", "web_search", "dynamic_tool", "dynamic_tool", "subagent", "dynamic_tool", "compaction", "dynamic_tool"],
  );
  const byType = <Type extends (typeof items)[number]["type"]>(type: Type, index = 0) =>
    items.filter((item): item is Extract<(typeof items)[number], { type: Type }> => item.type === type)[index]!;
  assert.equal(byType("reasoning").text, "Plan\n\nDetails");
  assert.deepEqual(byType("todo_list").steps, [
    { id: "step-1", text: "Fix", status: "running" },
    { id: "step-2", text: "Test", status: "completed" },
  ]);
  assert.deepInclude(byType("file_change"), { fileName: "a.ts", additions: 2, deletions: 1 });
  assert.deepEqual(byType("web_search").patterns, ["iso dates"]);
  assert.equal(byType("dynamic_tool", 0).toolName, "mcp__files__read");
  assert.equal(byType("dynamic_tool", 1).toolName, "Read");
  assert.deepInclude(plain(byType("subagent")), { childThreadId: "helper-chat", prompt: "Review", result: "Looks right" });
  assert.equal(byType("dynamic_tool", 2).toolName, "agents.wait");
  assert.deepInclude(byType("dynamic_tool", 3), { toolName: "cupola.futureKind", input: { detail: { kept: true } } });
});
