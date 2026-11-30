/**
 * Old chats as T3 events: a thread, a run per turn, and one turn item per old item.
 *
 * Every id is derived from the old ids (`migration:cupola:…`), so writing the same chat twice
 * writes the same events and a resumed run can tell what is already there. A thread keeps its old
 * conversation id and a Project its old id, so what the phone remembers by id still points at them.
 *
 * A turn becomes a T3 run when it has a user message (a run names the message that started it).
 * A turn with none (a hook, a wake-up, a helper's first step) joins the run before it; with no run
 * before it, its items stand before the first run.
 *
 * Nothing here is running any more, so no migrated run or item is left in a live state: work that
 * was still going when the old host stopped is `interrupted`.
 */
import {
  type ChatAttachment,
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { AgentFamily, OldAttachment, OldChat } from "./OldStore.ts";
import {
  type Json,
  parseMs,
  type SourceItem,
  type SourceTimeline,
  type SourceTurn,
  userMessageText,
} from "./Timeline.ts";

export const ID_PREFIX = "migration:cupola";

type TurnItemStatus = OrchestrationV2TurnItem["status"];
type TurnItemOf<Type extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: Type }
>;

const part = (value: string): string => encodeURIComponent(value);
const joinId = (kind: string, ...parts: ReadonlyArray<string>): string =>
  [ID_PREFIX, kind, ...parts.map(part)].join(":");

export const threadIdOf = (conversationId: string): ThreadId => ThreadId.make(conversationId);
export const projectIdOf = (projectId: string): ProjectId => ProjectId.make(projectId);
export const runIdOf = (conversationId: string, turnId: string): RunId =>
  RunId.make(joinId("run", conversationId, turnId));
export const turnItemIdOf = (conversationId: string, turnId: string, itemId: string): TurnItemId =>
  TurnItemId.make(joinId("turn-item", conversationId, turnId, itemId));
export const messageIdOf = (conversationId: string, turnId: string, itemId: string): MessageId =>
  MessageId.make(joinId("message", conversationId, turnId, itemId));
export const eventIdOf = (kind: string, ...parts: ReadonlyArray<string>): EventId =>
  EventId.make(joinId(`event:${kind}`, ...parts));

const DRIVERS: Record<AgentFamily, string> = {
  codex: "codex",
  claude: "claudeAgent",
  opencode: "opencode",
  cursor: "cursor",
  t3agent: "acpRegistry",
};

/** The model option each harness reads its effort from (CodexAdapterV2, claudeModelOptions). */
const EFFORT_OPTION: Partial<Record<AgentFamily, string>> = {
  codex: "reasoningEffort",
  claude: "effort",
};

const DRIVER_SLUG = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/** The T3 harness that runs what the old chat's provider ran. */
export function driverOf(chat: Pick<OldChat, "agentFamily" | "t3Driver">): ProviderDriverKind {
  const named = chat.agentFamily === "t3agent" ? chat.t3Driver : null;
  return ProviderDriverKind.make(
    named !== null && DRIVER_SLUG.test(named) ? named : DRIVERS[chat.agentFamily],
  );
}

export function runtimeModeOf(
  chat: Pick<OldChat, "agentFamily" | "accessMode" | "claudeApproval">,
): OrchestrationV2AppThread["runtimeMode"] {
  if (chat.accessMode === "full_access") return "full-access";
  if (chat.accessMode === "read_only") return "approval-required";
  if (chat.agentFamily !== "claude") return "auto-accept-edits";
  switch (chat.claudeApproval) {
    case "auto":
      return "auto";
    case "accept_edits":
      return "auto-accept-edits";
    default:
      return "approval-required";
  }
}

const utc = (ms: number): DateTime.Utc => DateTime.makeUnsafe(ms);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const trimmed = (value: unknown): string | null => {
  const text = str(value)?.trim();
  return text === undefined || text.length === 0 ? null : text;
};
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

export interface ThreadPlan {
  readonly thread: OrchestrationV2AppThread;
  readonly driver: ProviderDriverKind;
}

export function mapThread(input: {
  readonly chat: OldChat;
  readonly projectId: ProjectId;
  readonly parentThreadId: ThreadId | null;
  readonly rootThreadId: ThreadId | null;
  readonly projectRoot: string | null;
  readonly activeProviderThreadId: ProviderThreadId | null;
}): ThreadPlan {
  const { chat } = input;
  const id = threadIdOf(chat.conversationId);
  const driver = driverOf(chat);
  const providerInstanceId = ProviderInstanceId.make(driver);
  const createdMs = parseMs(chat.createdAt) ?? 0;
  const updatedMs = Math.max(
    createdMs,
    parseMs(chat.lastActivityAt) ?? 0,
    parseMs(chat.updatedAt) ?? 0,
  );
  const archivedMs = chat.archivedAt === null ? null : (parseMs(chat.archivedAt) ?? updatedMs);
  const settledMs = chat.settledAt === null ? null : (parseMs(chat.settledAt) ?? updatedMs);
  const cwd = chat.cwd.trim();
  const isChild = input.parentThreadId !== null;
  const effort = trimmed(chat.effort);
  const effortOption = EFFORT_OPTION[chat.agentFamily];
  return {
    driver,
    thread: {
      createdBy: isChild ? "agent" : "user",
      // A runtime helper is the provider's own child; T3 does not offer it a composer.
      creationSource: chat.kind === "subagent" ? "provider" : "server",
      id,
      projectId: input.projectId,
      title: chat.title.trim() === "" ? "Untitled thread" : chat.title.trim(),
      providerInstanceId,
      modelSelection: {
        instanceId: providerInstanceId,
        model: trimmed(chat.model) ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL,
        ...(effort === null || effortOption === undefined
          ? {}
          : { options: [{ id: effortOption, value: effort }] }),
      },
      runtimeMode: runtimeModeOf(chat),
      interactionMode: chat.planMode ? "plan" : "default",
      branch: null,
      // The chat ran somewhere other than the Project's folder: one of its worktrees.
      worktreePath: cwd !== "" && cwd !== input.projectRoot ? cwd : null,
      linkedPullRequest: null,
      branchPullRequest: null,
      activeProviderThreadId: input.activeProviderThreadId,
      lineage: {
        parentThreadId: input.parentThreadId,
        relationshipToParent: isChild ? "subagent" : null,
        rootThreadId: input.rootThreadId ?? id,
      },
      forkedFrom: null,
      createdAt: utc(createdMs),
      updatedAt: utc(updatedMs),
      archivedAt: archivedMs === null ? null : utc(archivedMs),
      settledOverride: settledMs === null ? null : "settled",
      settledAt: settledMs === null ? null : utc(settledMs),
      unsettledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: chat.isPinned ? utc(updatedMs) : null,
      pinOrderKey: null,
      activeOrderKey: null,
      // Read chats stay read; an unread one has never been visited as far as T3 can tell.
      lastVisitedAt: chat.hasUnread ? null : utc(updatedMs),
      deletedAt: null,
    },
  };
}

/** A stored file an attachment's bytes come from, for the copy into T3's attachment folder. */
export interface AttachmentSource {
  readonly attachment: ChatAttachment;
  readonly file: OldAttachment | null;
  /** A file the provider's item names by path (a `localImage` the store never saw). */
  readonly path: string | null;
}

export interface MappingContext {
  readonly chat: OldChat;
  readonly driver: ProviderDriverKind;
  readonly thread: OrchestrationV2AppThread;
  /** Migrated helper chats, by the provider's id of their thread. */
  readonly childThreadIds: ReadonlyMap<string, ThreadId>;
  readonly files: ReadonlyMap<string, OldAttachment>;
  /** Names an attachment for this thread (T3's `createDeterministicAttachmentId`). */
  readonly attachmentId: (stableKey: string) => string | null;
}

export interface TimelinePlan {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly itemCount: number;
  readonly runCount: number;
  readonly attachments: ReadonlyArray<AttachmentSource>;
}

const IMAGE_LIMIT = 10 * 1024 * 1024;
const FILE_LIMIT = 50 * 1024 * 1024;

function attachmentFrom(
  context: MappingContext,
  stableKey: string,
  input: {
    readonly name: string | null;
    readonly mimeType: string | null;
    readonly byteSize: number | null;
  },
): ChatAttachment | null {
  const id = context.attachmentId(stableKey);
  if (id === null) return null;
  const name = (trimmed(input.name) ?? "Attachment").slice(0, 255);
  const mimeType = (trimmed(input.mimeType) ?? "application/octet-stream").slice(0, 100);
  const sizeBytes = input.byteSize ?? 0;
  if (/^image\//i.test(mimeType) && sizeBytes <= IMAGE_LIMIT) {
    return { type: "image", id, name, mimeType, sizeBytes };
  }
  if (sizeBytes >= 1 && sizeBytes <= FILE_LIMIT) {
    return { type: "file", id, name, mimeType, sizeBytes };
  }
  // T3 cannot serve it (empty or over its limits); the message still says the file was there.
  return { type: "unavailable", id, name, mimeType, sizeBytes };
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function userAttachments(context: MappingContext, item: SourceItem): Array<AttachmentSource> {
  const result: Array<AttachmentSource> = [];
  const seen = new Set<string>();
  const add = (key: string, file: OldAttachment) => {
    if (seen.has(file.fileId)) return;
    seen.add(file.fileId);
    const attachment = attachmentFrom(context, key, file);
    if (attachment !== null) result.push({ attachment, file, path: null });
  };
  for (const file of item.sent?.attachments ?? []) add(`file:${file.fileId}`, file);
  // The store's copy of the item names the files it kept for the provider's image blocks.
  const stored = item.stored?.["content"];
  let storedImages = 0;
  if (Array.isArray(stored)) {
    for (const block of stored) {
      if (!isObject(block) || block["type"] !== "wonderArtifact" || !isObject(block["file"])) continue;
      const fileId = str(block["file"]["id"]);
      if (fileId === null) continue;
      storedImages += 1;
      add(
        `file:${fileId}`,
        context.files.get(fileId) ?? {
          fileId,
          name: str(block["file"]["name"]) ?? "Image",
          mimeType: str(block["file"]["mimeType"]),
          byteSize: count(block["file"]["byteSize"]),
          sha256: str(block["file"]["sha256"]),
          relativePath: `.wonder/attachments/${fileId}`,
          sourcePath: null,
        },
      );
    }
  }
  // An image only the provider's item has (a turn made on the computer): its own file path.
  const content = item.item["content"];
  if (storedImages === 0 && item.origin === "provider" && Array.isArray(content)) {
    content.forEach((block, index) => {
      if (!isObject(block) || block["type"] !== "localImage") return;
      const path = trimmed(block["path"]);
      if (path === null) return;
      const name = path.split(/[\\/]/).pop() ?? "Image";
      const extension = /\.[a-z0-9]+$/i.exec(name)?.[0]?.toLowerCase() ?? "";
      const attachment = attachmentFrom(context, `path:${item.turnId}:${item.id}:${index}`, {
        name,
        mimeType: IMAGE_TYPES[extension] ?? "image/png",
        byteSize: null,
      });
      if (attachment !== null) result.push({ attachment, file: null, path });
    });
  }
  return result;
}

function joinText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts: Array<string> = [];
  for (const entry of value) {
    if (typeof entry === "string") parts.push(entry);
    else if (isObject(entry) && typeof entry["text"] === "string") parts.push(entry["text"]);
  }
  return parts.join("\n\n");
}

function itemStatus(state: string, turnCompleted: boolean): TurnItemStatus {
  switch (state) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    default:
      // Unknown or still live in the old store: settled the way its turn ended.
      return turnCompleted ? "completed" : "interrupted";
  }
}

function runStatus(turn: SourceTurn, opener: SourceItem | null): OrchestrationV2Run["status"] {
  if (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted") {
    return turn.status;
  }
  const delivery = opener?.sent?.deliveryState;
  if (delivery === "failed" || delivery === "safe_to_retry" || delivery === "uncertain") {
    return "failed";
  }
  // Never handed to the provider: a draft or a queued send the old host still held.
  if (turn.id.startsWith("local:")) return "cancelled";
  return "interrupted";
}

const FILE_OPERATIONS: ReadonlySet<string> = new Set(["add", "delete", "update", "move", "rename"]);

function fileChange(item: Json): Pick<
  TurnItemOf<"file_change">,
  "fileName" | "additions" | "deletions" | "diffStr" | "changes"
> {
  // The provider's `changes[]`, or the store's `diffs[]` of the same change.
  const source = Array.isArray(item["changes"])
    ? item["changes"]
    : Array.isArray(item["diffs"])
      ? item["diffs"]
      : [];
  const changes: Array<{ operation: string; path: string; oldPath?: string }> = [];
  const diffs: Array<string> = [];
  let additions = 0;
  let deletions = 0;
  for (const change of source) {
    if (!isObject(change)) continue;
    const path = trimmed(change["path"]);
    if (path === null) continue;
    const kind = change["kind"];
    const operation = (isObject(kind) ? trimmed(kind["type"]) : trimmed(kind)) ?? "update";
    const oldPath =
      trimmed(change["originalPath"]) ?? (isObject(kind) ? trimmed(kind["move_path"]) : null);
    changes.push({
      operation: FILE_OPERATIONS.has(operation) ? operation : operation.slice(0, 64),
      path,
      ...(oldPath === null ? {} : { oldPath }),
    });
    const diff = str(change["diff"]);
    if (diff !== null && diff !== "") {
      diffs.push(diff);
      if (count(change["additions"]) === null) {
        for (const line of diff.split("\n")) {
          if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
          else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
        }
      }
    }
    additions += count(change["additions"]) ?? 0;
    deletions += count(change["deletions"]) ?? 0;
  }
  const paths = Array.isArray(item["paths"]) ? item["paths"].map(trimmed) : [];
  return {
    fileName: changes[0]?.path ?? paths.find((path) => path !== null) ?? "(unnamed file)",
    additions: count(item["additions"]) ?? additions,
    deletions: count(item["deletions"]) ?? deletions,
    ...(diffs.length === 0 ? {} : { diffStr: diffs.join("\n") }),
    ...(changes.length === 0 ? {} : { changes }),
  };
}

function toolOutput(item: Json): unknown {
  for (const key of ["result", "contentItems", "output", "error"]) {
    const value = item[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

const CHECKLIST_STATUS: Record<string, "pending" | "running" | "completed"> = {
  pending: "pending",
  in_progress: "running",
  inProgress: "running",
  running: "running",
  completed: "completed",
  done: "completed",
};

export function mapTimeline(context: MappingContext, timeline: SourceTimeline): TimelinePlan {
  const { chat, driver, thread } = context;
  const conversationId = chat.conversationId;
  const threadId = thread.id;
  const providerInstanceId = thread.providerInstanceId;
  const createdMs = DateTime.toEpochMillis(thread.createdAt);
  const events: Array<OrchestrationV2DomainEvent> = [];
  const attachments: Array<AttachmentSource> = [];
  let clock = createdMs;
  let itemCount = 0;
  let runOrdinal = 0;
  let currentRun = null as OrchestrationV2Run | null;

  for (const turn of timeline.turns) {
    const opener = turn.items.find((item) => item.item["type"] === "userMessage") ?? null;
    const turnCompleted = turn.status === "completed";
    const turnStartMs = Math.max(clock, turn.startedMs ?? turn.items[0]?.atMs ?? clock);
    let lastMs = turnStartMs;
    const itemTimes = turn.items.map((item) => {
      const startedMs = Math.max(lastMs, item.atMs ?? lastMs);
      const completedMs = Math.max(startedMs, item.completedMs ?? startedMs);
      lastMs = startedMs;
      return { startedMs, completedMs };
    });
    const turnEndMs = Math.max(
      lastMs,
      turn.completedMs ?? 0,
      ...itemTimes.map((time) => time.completedMs),
    );
    clock = turnEndMs;

    if (opener !== null) {
      runOrdinal += 1;
      const runId = runIdOf(conversationId, turn.id);
      currentRun = {
        id: runId,
        threadId,
        ordinal: runOrdinal,
        providerInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: messageIdOf(conversationId, turn.id, opener.id),
        rootNodeId: null,
        activeAttemptId: null,
        status: runStatus(turn, opener),
        requestedAt: utc(turnStartMs),
        startedAt: utc(turnStartMs),
        completedAt: utc(turnEndMs),
        checkpointId: null,
        contextHandoffId: null,
      };
      events.push({
        id: eventIdOf("run", conversationId, turn.id),
        type: "run.created",
        threadId,
        runId,
        providerInstanceId,
        occurredAt: utc(turnStartMs),
        payload: currentRun,
      });
    } else if (currentRun !== null) {
      // The run it joined now ends when this turn did, the way this turn ended.
      const joined: OrchestrationV2Run = currentRun;
      const extended: OrchestrationV2Run = {
        ...joined,
        status: runStatus(turn, null),
        completedAt: utc(turnEndMs),
      };
      currentRun = extended;
      events.push({
        id: eventIdOf("run-extended", conversationId, turn.id),
        type: "run.updated",
        threadId,
        runId: extended.id,
        providerInstanceId,
        occurredAt: utc(turnEndMs),
        payload: extended,
      });
    }
    const runId = currentRun?.id ?? null;

    turn.items.forEach((source, index) => {
      const time = itemTimes[index] ?? { startedMs: turnStartMs, completedMs: turnStartMs };
      const item = source.item;
      const type = str(item["type"]) ?? "unknown";
      const id = turnItemIdOf(conversationId, turn.id, source.id);
      const status = itemStatus(source.state, turnCompleted);
      const base = {
        id,
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: { driver, nativeId: trimmed(source.id), strength: "strong" as const },
        parentItemId: null,
        // T3 assigns the position: the next free one of the item's run, in the order written.
        ordinal: 0,
        status,
        title: null,
        startedAt: utc(time.startedMs),
        completedAt: utc(time.completedMs),
        updatedAt: utc(time.completedMs),
      };
      const push = (payload: OrchestrationV2TurnItem) => {
        events.push({
          id: eventIdOf("turn-item", conversationId, turn.id, source.id),
          type: "turn-item.updated",
          threadId,
          ...(runId === null ? {} : { runId }),
          providerInstanceId,
          occurredAt: utc(time.completedMs),
          payload,
        });
        itemCount += 1;
      };
      const message = (
        role: "user" | "assistant",
        text: string,
        files: ReadonlyArray<ChatAttachment>,
      ): OrchestrationV2ConversationMessage => {
        const payload: OrchestrationV2ConversationMessage = {
          createdBy: role === "user" ? "user" : "agent",
          creationSource: role === "user" && source.sent !== null ? "mobile" : "provider",
          id: messageIdOf(conversationId, turn.id, source.id),
          threadId,
          runId,
          nodeId: null,
          role,
          text,
          attachments: files,
          streaming: false,
          createdAt: utc(time.startedMs),
          updatedAt: utc(time.completedMs),
        };
        events.push({
          id: eventIdOf("message", conversationId, turn.id, source.id),
          type: "message.updated",
          threadId,
          ...(runId === null ? {} : { runId }),
          providerInstanceId,
          occurredAt: utc(time.completedMs),
          payload,
        });
        return payload;
      };
      const tool = (toolName: string, input: unknown, output: unknown) =>
        push({
          ...base,
          type: "dynamic_tool",
          toolName,
          input,
          ...(output === undefined ? {} : { output }),
        });
      const notice = (text: string) =>
        push({ ...base, type: "system_notice", message: text });

      switch (type) {
        case "userMessage": {
          const files = userAttachments(context, source);
          attachments.push(...files);
          const text = userMessageText(item);
          const stored = message(
            "user",
            text,
            files.map((file) => file.attachment),
          );
          push({
            ...base,
            // The user's own message is whole however its turn ended.
            status: "completed",
            createdBy: "user",
            creationSource: stored.creationSource,
            type: "user_message",
            messageId: stored.id,
            inputIntent: source === opener ? "turn_start" : "steer",
            text,
            attachments: stored.attachments,
          });
          break;
        }
        case "agentMessage": {
          const text = str(item["text"]) ?? "";
          const stored = message("assistant", text, []);
          push({ ...base, type: "assistant_message", messageId: stored.id, text, streaming: false });
          break;
        }
        case "reasoning": {
          const text = [joinText(item["summary"]), joinText(item["content"]), str(item["text"]) ?? ""]
            .filter((value) => value !== "")
            .join("\n\n");
          push({ ...base, type: "reasoning", text, streaming: false });
          break;
        }
        case "plan":
          push({
            ...base,
            type: "proposed_plan",
            planId: PlanId.make(joinId("plan", conversationId, turn.id, source.id)),
            markdown: str(item["text"]) ?? "",
            streaming: false,
          });
          break;
        case "taskChecklist": {
          const entries = Array.isArray(item["entries"]) ? item["entries"] : [];
          const steps: Array<TurnItemOf<"todo_list">["steps"][number]> = [];
          entries.forEach((entry, position) => {
            const text = isObject(entry) ? trimmed(entry["text"]) : null;
            if (!isObject(entry) || text === null) return;
            steps.push({
              id: `step-${position + 1}`,
              text,
              status: CHECKLIST_STATUS[str(entry["status"]) ?? ""] ?? "pending",
            });
          });
          push({
            ...base,
            type: "todo_list",
            planId: PlanId.make(joinId("plan", conversationId, turn.id, source.id)),
            steps,
          });
          break;
        }
        case "commandExecution": {
          const command = item["command"];
          const output = str(item["aggregatedOutput"]) ?? str(item["output"]);
          const exitCode = item["exitCode"];
          push({
            ...base,
            type: "command_execution",
            input: Array.isArray(command) ? command.join(" ") : (str(command) ?? ""),
            ...(output === null ? {} : { output }),
            ...(typeof exitCode === "number" && Number.isSafeInteger(exitCode) ? { exitCode } : {}),
          });
          break;
        }
        case "fileChange":
          push({ ...base, type: "file_change", ...fileChange(item) });
          break;
        case "webSearch": {
          const query = trimmed(item["query"]);
          const results: Array<{ title?: string; url?: string; snippet?: string }> = [];
          for (const result of Array.isArray(item["results"]) ? item["results"] : []) {
            if (!isObject(result)) continue;
            const title = str(result["title"]);
            const url = trimmed(result["url"]);
            const snippet = str(result["snippet"]);
            results.push({
              ...(title === null ? {} : { title }),
              ...(url === null ? {} : { url }),
              ...(snippet === null ? {} : { snippet }),
            });
          }
          push({
            ...base,
            type: "web_search",
            ...(query === null ? {} : { patterns: [query] }),
            ...(results.length === 0 ? {} : { results }),
          });
          break;
        }
        case "mcpToolCall": {
          const name = trimmed(item["tool"]) ?? "tool";
          const server = trimmed(item["server"]);
          // The Claude bridge files its built-in tools under the server "Claude"; the tool name
          // is already whole there.
          tool(
            server === null || server === "Claude" || name.startsWith("mcp__")
              ? name
              : `mcp__${server}__${name}`,
            item["arguments"] ?? {},
            toolOutput(item),
          );
          break;
        }
        case "dynamicToolCall":
          tool(trimmed(item["tool"]) ?? "tool", item["arguments"] ?? {}, toolOutput(item));
          break;
        case "functionCallOutput":
          tool(trimmed(item["name"]) ?? "function", {}, item["output"]);
          break;
        case "imageView": {
          const path = trimmed(item["path"]) ?? trimmed(item["imageUrl"]);
          push({
            ...base,
            type: "dynamic_tool",
            toolName: "view_image",
            ...(path === null ? {} : { viewedImagePath: path }),
            input: path === null ? {} : { path },
            ...(item["result"] === undefined ? {} : { output: item["result"] }),
          });
          break;
        }
        case "collabAgentToolCall":
        case "subAgentActivity": {
          const receivers = Array.isArray(item["receiverThreadIds"])
            ? item["receiverThreadIds"].filter((value) => typeof value === "string")
            : [];
          const child = str(item["agentThreadId"]) ?? receivers[0] ?? null;
          const spawned = type === "subAgentActivity" || item["tool"] === "spawnAgent";
          if (!spawned || child === null) {
            // Talking to a helper that already exists (send, wait, close): a tool call.
            tool(`agents.${trimmed(item["tool"]) ?? "call"}`, { ...item }, undefined);
            break;
          }
          const states = item["agentsStates"];
          const state = isObject(states) && isObject(states[child]) ? states[child] : null;
          push({
            ...base,
            type: "subagent",
            title: trimmed(item["agentNickname"]) ?? trimmed(item["agentRole"]),
            subagentId: NodeId.make(joinId("subagent", conversationId, turn.id, source.id)),
            origin: "provider_native",
            driver,
            providerInstanceId,
            childThreadId: context.childThreadIds.get(child) ?? null,
            prompt: str(item["prompt"]) ?? "",
            result: (state === null ? null : str(state["message"])) ?? str(item["error"]),
          });
          break;
        }
        case "contextCompaction":
          push({
            ...base,
            type: "compaction",
            driver,
            ...(str(item["summary"]) === null ? {} : { summary: str(item["summary"]) ?? "" }),
          });
          break;
        case "approval": {
          const decision = str(item["decision"]);
          push({
            ...base,
            // An approval nobody answered is over with the old host; it cannot be answered now.
            status: source.state === "completed" ? "completed" : "cancelled",
            type: "approval_request",
            requestId: RuntimeRequestId.make(
              joinId("request", conversationId, str(item["requestId"]) ?? source.id),
            ),
            requestKind: "permission",
            ...(decision === null ? {} : { reason: `Answered: ${decision}` }),
          });
          break;
        }
        case "error":
          push({
            ...base,
            status: "failed",
            type: "error",
            failure: {
              class: "unknown",
              message: (trimmed(item["message"]) ?? trimmed(item["text"]) ?? "The turn failed.").slice(
                0,
                4096,
              ),
              code: null,
              retryable: null,
            },
          });
          break;
        case "hookPrompt":
          notice(joinText(item["fragments"]) || "A hook added instructions.");
          break;
        case "taskNotification":
          notice(str(item["text"]) ?? "A background task changed.");
          break;
        case "providerSwitch":
          notice(str(item["text"]) ?? "This chat switched to another agent.");
          break;
        case "enteredReviewMode":
        case "exitedReviewMode":
          notice(
            str(item["review"]) ??
              (type === "enteredReviewMode" ? "Review started." : "Review finished."),
          );
          break;
        default: {
          // A kind this build has no T3 shape for: kept whole as a tool row under its own name.
          const { id: _id, type: _type, ...rest } = item;
          tool(`cupola.${type}`, rest, undefined);
          break;
        }
      }
    });
  }
  return { events, itemCount, runCount: runOrdinal, attachments };
}
