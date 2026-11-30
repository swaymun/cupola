/**
 * Builds an old Cupola store for tests: the real schema (every `crates/wonder-store` migration, in
 * order), rows shaped like the ones the Rust host writes, and the provider histories behind them.
 *
 * Content is the synthetic session-replay fixtures in `fixtures/sessions/` (see
 * `fixtures/build-session-fixtures.py`). Never the owner's data.
 *
 * What it models, because the migration must get each right:
 * - turns the phone saw: stored as event rows, cut down the way the host's sanitizer cuts them
 *   (no reasoning text, command output capped at 16 KiB, images turned into stored files);
 * - turns made on the computer: only in the provider's history;
 * - the owner's own sends (`messages` rows), with and without the provider echoing the client id;
 * - rows only the store has: approvals, a terminal error, a queued send, a session the chat left;
 * - helper chats, a delegated chat, a chat whose provider has no runtime, an empty chat.
 *
 * `expected` is written down here, from what was put in, not read back through the migration.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as DateTime from "effect/DateTime";

type Json = Record<string, unknown>;

interface SessionFixture {
  readonly provider: "codex" | "claude";
  readonly threadId: string;
  readonly childThreadId: string;
  readonly workspace: string;
  readonly assets: Record<string, string>;
  readonly turns: ReadonlyArray<Json & { id: string; status: string }>;
  readonly items: ReadonlyArray<{ turnId: string; item: Json & { id: string; type: string } }>;
  readonly child: {
    readonly turns: ReadonlyArray<Json>;
    readonly items: ReadonlyArray<{ turnId: string; item: Json & { id: string; type: string } }>;
  };
}

export interface ExpectedItem {
  readonly turnId: string;
  readonly itemId: string;
  /** The T3 turn item type this old item becomes. */
  readonly type: string;
  /** What a reader sees of the item; see `sourceText`. */
  readonly text: string;
  readonly attachments: number;
}

export interface ExpectedChat {
  readonly conversationId: string;
  readonly title: string;
  readonly projectId: string;
  readonly listed: boolean;
  readonly parent: string | null;
  readonly provider: string;
  readonly historySource: "provider" | "store";
  readonly items: ReadonlyArray<ExpectedItem>;
  readonly pinned: boolean;
  readonly unread: boolean;
  readonly archived: boolean;
  readonly settled: boolean;
  readonly planMode: boolean;
  readonly runtimeMode: string;
  readonly worktree: string | null;
  readonly resumable: boolean;
  /** Run statuses in order: one per turn that opens with a user message. */
  readonly runs: ReadonlyArray<string>;
}

export interface OldStoreFixture {
  readonly dir: string;
  readonly databasePath: string;
  readonly mediaDir: string;
  readonly workspace: string;
  /** `--data` files for `fixtures/runtime.mjs`, per provider. */
  readonly runtimeData: { readonly codex: string; readonly claude: string };
  readonly projects: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly root: string;
    readonly pinned: boolean;
    readonly archived: boolean;
  }>;
  readonly chats: ReadonlyArray<ExpectedChat>;
}

const here = import.meta.dirname;
const repositoryRoot = NodePath.resolve(here, "../../../../../..");
const migrationsDir = NodePath.join(repositoryRoot, "tests/fixtures/rust-host/store-migrations");

const T3_TYPES: Record<string, string> = {
  userMessage: "user_message",
  agentMessage: "assistant_message",
  reasoning: "reasoning",
  plan: "proposed_plan",
  commandExecution: "command_execution",
  fileChange: "file_change",
  mcpToolCall: "dynamic_tool",
  dynamicToolCall: "dynamic_tool",
  imageView: "dynamic_tool",
  collabAgentToolCall: "subagent",
  subAgentActivity: "subagent",
  approval: "approval_request",
  error: "error",
};

const joined = (value: unknown): string =>
  Array.isArray(value)
    ? value
        .map((entry) => (typeof entry === "string" ? entry : ((entry as Json)["text"] ?? "")))
        .join("\n\n")
    : "";

/** The readable content of an old item, written from the provider's item shapes. */
export function sourceText(item: Json): string {
  switch (item["type"]) {
    case "userMessage":
      return (item["content"] as Array<Json>)
        .filter((block) => block["type"] === "text")
        .map((block) => block["text"])
        .join("\n");
    case "agentMessage":
    case "plan":
      return String(item["text"] ?? "");
    case "reasoning":
      return [joined(item["summary"]), joined(item["content"])].filter((part) => part !== "").join("\n\n");
    case "commandExecution":
      return `${String(item["command"])}\u0000${String(item["aggregatedOutput"] ?? item["output"] ?? "")}`;
    case "fileChange": {
      const changes = (item["changes"] ?? item["diffs"]) as Array<Json>;
      return `${String(changes[0]?.["path"])}\u0000${changes.map((change) => change["diff"]).join("\n")}`;
    }
    case "mcpToolCall":
    case "dynamicToolCall":
      return JSON.stringify(item["arguments"] ?? {});
    case "imageView":
      return String(item["path"]);
    case "collabAgentToolCall":
    case "subAgentActivity":
      return String(item["prompt"] ?? "");
    case "approval":
      return String(item["requestId"]);
    case "error":
      return String(item["message"]);
    default:
      return "";
  }
}

const uuid = (seed: string, version = "5"): string => {
  const hex = NodeCrypto.createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${version}${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const iso = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** What the host's sanitizer leaves of a provider item in `history_entries`. */
function storedCopy(item: Json, files: Array<{ id: string; bytes: Buffer }>, key: string): Json {
  switch (item["type"]) {
    case "reasoning":
      return { id: item["id"], type: "reasoning" };
    case "commandExecution": {
      const { aggregatedOutput, ...rest } = item;
      return { ...rest, cwd: ".", output: String(aggregatedOutput ?? "").slice(0, 16 * 1024) };
    }
    case "fileChange": {
      const changes = item["changes"] as Array<Json>;
      return {
        id: item["id"],
        type: "fileChange",
        status: item["status"],
        fileChangeVersion: 2,
        paths: changes.map((change) => change["path"]),
        diffs: changes.map((change) => ({
          path: change["path"],
          diff: change["diff"],
          kind: (change["kind"] as Json)["type"],
        })),
      };
    }
    case "userMessage": {
      const attachmentIds: Array<string> = [];
      const content = (item["content"] as Array<Json>).map((block, index) => {
        if (block["type"] !== "localImage") return block;
        const id = uuid(`${key}:${index}`);
        const bytes = NodeFs.readFileSync(String(block["path"]));
        files.push({ id, bytes });
        attachmentIds.push(id);
        return {
          type: "wonderArtifact",
          file: {
            id,
            name: "Image.png",
            mimeType: "image/png",
            byteSize: bytes.length,
            sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
            state: "available",
            updatedAt: iso(0),
          },
        };
      });
      return { ...item, content, ...(attachmentIds.length === 0 ? {} : { attachmentIds }) };
    }
    default:
      return item;
  }
}

export interface OldStoreOptions {
  /** Listed chats to create. Default 24. */
  readonly chats?: number;
  /** Chats (by index) whose provider history cannot be read. */
  readonly failing?: ReadonlyArray<number>;
}

export function buildOldStore(dir: string, options: OldStoreOptions = {}): OldStoreFixture {
  const chatCount = options.chats ?? 24;
  const failing = new Set(options.failing ?? []);
  NodeFs.mkdirSync(dir, { recursive: true });
  const workspace = NodePath.join(dir, "workspace");
  const mediaDir = NodePath.join(dir, "project-media");
  NodeFs.mkdirSync(workspace, { recursive: true });
  const sessions = Object.fromEntries(
    (["codex", "claude"] as const).map((provider) => {
      const raw = NodeFs.readFileSync(
        NodePath.join(here, "../fixtures/sessions", `${provider}.json`),
        "utf8",
      );
      const placeholder = (JSON.parse(raw) as SessionFixture).workspace;
      return [provider, JSON.parse(raw.replaceAll(placeholder, workspace)) as SessionFixture];
    }),
  ) as Record<"codex" | "claude", SessionFixture>;
  for (const [name, bytes] of Object.entries(sessions.codex.assets)) {
    NodeFs.writeFileSync(NodePath.join(workspace, name), Buffer.from(bytes, "base64"));
  }

  const databasePath = NodePath.join(dir, "wonder.sqlite3");
  const database = new NodeSqlite.DatabaseSync(databasePath);
  // No fsync while a throwaway fixture is written (its bytes are the same): with one per statement,
  // the Rust migrations and rows alone took seconds on a loaded box.
  database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA foreign_keys = ON;");
  for (const file of NodeFs.readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    database.exec(NodeFs.readFileSync(NodePath.join(migrationsDir, file), "utf8"));
  }
  const run = (sql: string, ...params: Array<string | number | null>) => {
    database.prepare(sql).run(...params);
  };
  const hostEpoch = "f".repeat(64);
  run("INSERT INTO sync_state(singleton, host_epoch, start_sequence, last_sequence) VALUES (1, ?, 0, 0)", hostEpoch);
  const deviceId = uuid("device");
  run(
    "INSERT INTO devices(id, label, role, public_key_jwk, created_at) VALUES (?, 'Fixture phone', 'owner', '{}', ?)",
    deviceId,
    iso(Date.UTC(2026, 4, 1)),
  );

  const projects = [0, 1, 2].map((index) => {
    const root = index === 0 ? workspace : NodePath.join(dir, `project-${index}`);
    NodeFs.mkdirSync(root, { recursive: true });
    return {
      id: uuid(`project-${index}`),
      name: ["Todo list", "Pinned work", "Hidden experiments"][index] ?? "Project",
      root,
      pinned: index === 1,
      archived: index === 2,
    };
  });
  for (const [index, project] of projects.entries()) {
    const rootId = uuid(`root-${index}`);
    const at = iso(Date.UTC(2026, 4, 2 + index));
    run(
      `INSERT INTO projects(id, name, is_included, pin_order, primary_root_id, roots_revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      project.id,
      project.name,
      project.archived ? 0 : 1,
      project.pinned ? 0 : null,
      rootId,
      at,
      at,
    );
    run(
      "INSERT INTO project_roots(id, project_id, path, canonical_path, ordinal) VALUES (?, ?, ?, ?, 0)",
      rootId,
      project.id,
      project.root,
      project.root,
    );
  }

  let sequence = 0;
  const event = (
    conversationId: string,
    threadId: string,
    turnId: string | null,
    itemId: string | null,
    occurredMs: number,
    body: Json,
    sourceId?: string,
  ) => {
    sequence += 1;
    const eventId = uuid(`event-${sequence}`);
    run(
      "INSERT INTO history_entries(conversation_id, source, source_id, sort_ms, payload_json) VALUES (?, 'event', ?, ?, ?)",
      conversationId,
      sourceId ?? eventId,
      occurredMs,
      JSON.stringify({
        eventId,
        hostEpoch,
        sequence,
        occurredAt: iso(occurredMs),
        requestId: null,
        deviceId: null,
        conversationId,
        messageId: null,
        threadId,
        turnId,
        itemId,
        approvalId: null,
        event: body,
      }),
    );
  };
  const itemEvent = (
    conversationId: string,
    threadId: string,
    turnId: string,
    item: Json & { id: string },
    occurredMs: number,
    turn: { status: string; startedMs: number; completedMs: number },
  ) =>
    event(
      conversationId,
      threadId,
      turnId,
      item.id,
      occurredMs,
      {
        type: "activity",
        data: {
          category: "thread_item_upsert",
          state: "updated",
          detail: JSON.stringify({
            historyRefresh: true,
            item,
            itemId: item.id,
            itemType: item["type"],
            lifecycleAuthority: 1,
            state: "completed",
            turnId,
            turnStatus: turn.status,
            turnStatusObservedAtMs: occurredMs,
            turnStartedAtMs: turn.startedMs,
            turnCompletedAtMs: turn.completedMs,
          }),
        },
      },
      `${conversationId}:${threadId}:${turnId}:${item.id}`,
    );

  const runtimeThreads: Record<"codex" | "claude", Record<string, Json>> = { codex: {}, claude: {} };
  const chats: Array<ExpectedChat> = [];
  const expectedOf = (
    turnId: string,
    item: Json & { id: string; type: string },
    attachments = 0,
  ): ExpectedItem => ({
    turnId,
    itemId: item.id,
    type: T3_TYPES[item.type] ?? "dynamic_tool",
    text: sourceText(item),
    attachments,
  });
  const ACCESS = ["read_only", "workspace", "full_access"] as const;
  const APPROVAL = ["ask", "accept_edits", "auto"] as const;

  for (let index = 0; index < chatCount; index += 1) {
    const provider = index % 2 === 0 ? "codex" : "claude";
    const session = sessions[provider];
    const noRuntime = index === 9;
    const family = noRuntime ? "opencode" : provider;
    const project = projects[index % 3] ?? projects[0]!;
    const conversationId = uuid(`conversation-${index}`);
    const nativeSessionId = uuid(`session-${index}`, "4");
    const threadId = noRuntime
      ? `opencode-${nativeSessionId}`
      : provider === "codex"
        ? nativeSessionId
        : `claude-${nativeSessionId}`;
    const childThreadId = uuid(`child-thread-${index}`);
    const baseMs = Date.UTC(2026, 5, 1 + index, 9);
    const empty = index === 13;

    // A window of the fixture's turns, oldest first.
    const ascending = [...session.turns].reverse();
    const count = empty ? 0 : 2 + (index % 5);
    const picked = new Set<number>();
    for (let offset = 0; offset < count; offset += 1) picked.add((index * 3 + offset) % ascending.length);
    const turns = ascending.filter((_, position) => picked.has(position));
    const rebind = <A>(value: A): A =>
      JSON.parse(JSON.stringify(value).replaceAll(session.childThreadId, childThreadId)) as A;
    const itemsOf = (turnId: string) =>
      rebind(session.items.filter((entry) => entry.turnId === turnId));

    const accessMode = noRuntime ? "workspace" : (ACCESS[index % 3] ?? "workspace");
    const claudeApproval = APPROVAL[index % 3] ?? "ask";
    const pinned = index % 7 === 0;
    const unread = index % 5 === 0;
    const archived = index === 20;
    const settled = index === 21;
    const planMode = index % 8 === 3;
    const cwd = index === 4 ? NodePath.join(project.root, ".worktrees", "fix-dates") : project.root;
    const title = `Chat ${index}: ${provider} ${turns.length} turns`;
    const createdAt = iso(baseMs);
    const lastActivityAt = iso(baseMs + 6 * 3_600_000);
    run("INSERT INTO conversations(id, codex_thread_id, session_id, created_at) VALUES (?, ?, NULL, ?)", conversationId, threadId, createdAt);
    run(
      `INSERT INTO project_conversations(conversation_id, project_id, agent_family, provider_store, native_session_id,
         cwd, roots_revision, title, model, effort, access_mode, is_pinned, has_unread, created_at, updated_at,
         last_activity_at, claude_approval, plan_mode, wonder_archived_at, settled_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      conversationId,
      project.id,
      family,
      noRuntime ? "opencode" : `${provider}:fixture`,
      nativeSessionId,
      cwd,
      title,
      index % 4 === 0 ? null : "fixture-model",
      index % 2 === 0 ? "high" : null,
      accessMode,
      pinned ? 1 : 0,
      unread ? 1 : 0,
      createdAt,
      lastActivityAt,
      lastActivityAt,
      claudeApproval,
      planMode ? 1 : 0,
      archived ? lastActivityAt : null,
      settled ? lastActivityAt : null,
    );
    run(
      `INSERT INTO runtime_bindings(conversation_id, agent_family, runtime_thread_id, session_id, execution_scope, provider_store, updated_at)
       VALUES (?, ?, ?, NULL, 'projects', ?, ?)`,
      conversationId,
      family,
      threadId,
      noRuntime ? "opencode" : `${provider}:fixture`,
      createdAt,
    );

    const expected: Array<ExpectedItem> = [];
    const runs: Array<string> = [];
    const providerItems: Array<Json> = [];
    const storedTurns = noRuntime ? turns.length : Math.min(turns.length, 1 + (index % 3));
    const files: Array<{ id: string; bytes: Buffer }> = [];
    let hasChild = false;

    // A session the chat used before it switched provider: only the store still has its items.
    if (index === 5) {
      const leftThread = `claude-${uuid("left-session", "4")}`;
      const leftMs = baseMs - 3_600_000;
      const turn = { status: "completed", startedMs: leftMs, completedMs: leftMs + 2000 };
      const left: Array<Json & { id: string; type: string }> = [
        { id: "left-user", type: "userMessage", content: [{ type: "text", text: "Before the switch: list the open todos." }], createdAt: iso(leftMs) },
        { id: "left-reply", type: "agentMessage", text: "Three todos are open.", createdAt: iso(leftMs + 1000) },
      ];
      for (const [position, item] of left.entries()) {
        itemEvent(conversationId, leftThread, "left-turn-1", item, leftMs + position * 1000, turn);
        expected.push(expectedOf("left-turn-1", item));
      }
      runs.push("completed");
      run(
        `INSERT INTO project_runtime_history(conversation_id, agent_family, provider_store, native_session_id, runtime_thread_id, model, switched_at)
         VALUES (?, 'claude', 'claude:fixture', ?, ?, 'old-model', ?)`,
        conversationId,
        uuid("left-native", "4"),
        leftThread,
        iso(baseMs - 60_000),
      );
    }

    // A session the chat left whose history the old host had not read yet: the provider has it.
    if (index === 11) {
      const leftThread = `claude-${uuid("owed-session", "4")}`;
      const owed = [
        { turnId: "owed-turn", item: { id: "owed-user", type: "userMessage", content: [{ type: "text", text: "On the other agent: sort the todos." }] } },
        { turnId: "owed-turn", item: { id: "owed-reply", type: "agentMessage", text: "Sorted by due date." } },
      ];
      runtimeThreads.claude[leftThread] = { turns: [{ id: "owed-turn", status: "completed" }], items: owed };
      run(
        `INSERT INTO project_runtime_history(conversation_id, agent_family, provider_store, native_session_id, runtime_thread_id, model, switched_at, history_import_before_ms)
         VALUES (?, 'claude', 'claude:fixture', ?, ?, 'old-model', ?, ?)`,
        conversationId,
        uuid("owed-native", "4"),
        leftThread,
        iso(baseMs - 60_000),
        baseMs - 60_000,
      );
      for (const entry of owed) expected.push(expectedOf(entry.turnId, entry.item));
      runs.push("completed");
    }

    for (const [position, turn] of turns.entries()) {
      const turnMs = baseMs + position * 600_000;
      const timing = { status: turn.status, startedMs: turnMs, completedMs: turnMs + 300_000 };
      const entries = itemsOf(turn.id);
      const stored = position < storedTurns;
      // The first stored turn was sent from the phone; every fourth chat's provider keeps no client id.
      const sent = stored && position === 0;
      const clientMessageId = `client-${index}-${position}`;
      runs.push(turn.status);
      for (const [itemPosition, entry] of entries.entries()) {
        const item = { ...entry.item };
        if (item["type"] === "collabAgentToolCall" || item["type"] === "subAgentActivity") hasChild = true;
        const isOpener = item.type === "userMessage" && itemPosition === 0;
        if (sent && isOpener && index % 4 !== 3) item["clientId"] = clientMessageId;
        const images =
          item.type === "userMessage"
            ? (item["content"] as Array<Json>).filter((block) => block["type"] === "localImage").length
            : 0;
        if (!noRuntime) providerItems.push({ ...entry, item });
        const key = `${conversationId}:${turn.id}:${item.id}`;
        const copy = (stored ? storedCopy(item, files, key) : item) as Json & { id: string; type: string };
        let expectedId: string = item.id;
        if (stored) {
          if (sent && isOpener) {
            const messageId = uuid(`message-${index}-${position}`);
            run(
              `INSERT INTO messages(id, device_id, client_message_id, body_sha256, conversation_id, state, codex_thread_id, codex_turn_id, created_at, body)
               VALUES (?, ?, ?, '', ?, 'completed', ?, ?, ?, ?)`,
              messageId,
              deviceId,
              clientMessageId,
              conversationId,
              threadId,
              turn.id,
              iso(turnMs),
              sourceText(item),
            );
            // The host keeps the provider's echo only when it cannot tell it is the same message.
            if (noRuntime) expectedId = messageId;
            if (index % 4 === 3) itemEvent(conversationId, threadId, turn.id, copy, turnMs + itemPosition, timing);
          } else {
            itemEvent(conversationId, threadId, turn.id, copy, turnMs + itemPosition, timing);
          }
        }
        // Without a runtime the store's copy is all there is.
        expected.push({ ...expectedOf(turn.id, noRuntime ? copy : item, images), itemId: expectedId });
      }
      // Rows only the store has, after the turn's own items.
      if (stored && position === 0 && index % 6 === 1) {
        const requestId = `request-${index}`;
        const at = turnMs + 400_000;
        event(conversationId, threadId, turn.id, `approval-${index}`, at, { type: "approval_opened", data: { request_id: requestId } });
        event(conversationId, threadId, turn.id, `approval-${index}`, at + 1000, { type: "approval_resolved", data: { request_id: requestId, decision: "accept" } });
        expected.push(expectedOf(turn.id, { id: `approval-${index}`, type: "approval", requestId }));
        event(conversationId, threadId, turn.id, `error-${index}`, at + 2000, { type: "terminal_error", data: { message: "The connection to the provider dropped." } });
        expected.push(expectedOf(turn.id, { id: `error-${index}`, type: "error", message: "The connection to the provider dropped." }));
      }
    }

    // A send the old host still held in its queue: never reached the provider.
    if (index === 7) {
      const messageId = uuid(`queued-${index}`);
      const body = "Queued while the agent was busy: also check the weekend todos.";
      run(
        `INSERT INTO messages(id, device_id, client_message_id, body_sha256, conversation_id, state, created_at, body)
         VALUES (?, ?, ?, '', ?, 'accepted_by_wonder', ?, ?)`,
        messageId,
        deviceId,
        `client-queued-${index}`,
        conversationId,
        iso(baseMs + 86_400_000),
        body,
      );
      expected.push({ turnId: `local:${messageId}`, itemId: messageId, type: "user_message", text: body, attachments: 0 });
      runs.push("cancelled");
    }

    for (const file of files) {
      const relative = `.wonder/attachments/${file.id}`;
      const target = NodePath.join(mediaDir, conversationId, relative);
      NodeFs.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFs.writeFileSync(target, file.bytes);
      run(
        `INSERT INTO conversation_files(id, conversation_id, kind, name, relative_path, state, created_at, updated_at, mime_type, byte_size, sha256)
         VALUES (?, ?, 'attachment', 'Image.png', ?, 'available', ?, ?, 'image/png', ?, ?)`,
        file.id,
        conversationId,
        relative,
        createdAt,
        createdAt,
        file.bytes.length,
        NodeCrypto.createHash("sha256").update(file.bytes).digest("hex"),
      );
    }

    if (!noRuntime) {
      const kept = new Set(turns.map((turn) => turn.id));
      runtimeThreads[provider][threadId] = {
        turns: session.turns.filter((turn) => kept.has(turn.id)),
        items: providerItems,
        ...(failing.has(index) ? { fail: true } : {}),
      };
    }
    const runtimeMode =
      accessMode === "full_access"
        ? "full-access"
        : accessMode === "read_only"
          ? "approval-required"
          : family !== "claude"
            ? "auto-accept-edits"
            : claudeApproval === "auto"
              ? "auto"
              : claudeApproval === "accept_edits"
                ? "auto-accept-edits"
                : "approval-required";
    chats.push({
      conversationId,
      title,
      projectId: project.id,
      listed: true,
      parent: null,
      provider: family,
      historySource: noRuntime ? "store" : "provider",
      items: expected,
      pinned,
      unread,
      archived,
      settled,
      planMode,
      runtimeMode,
      worktree: cwd === project.root ? null : cwd,
      resumable: !noRuntime,
      runs,
    });

    // The helper the turn spawned: its own conversation, known to the provider under its own id.
    if (hasChild && !noRuntime) {
      // The old host records a helper only once the owner has opened it. Codex chats here have
      // theirs recorded; the Claude ones are known to the provider alone, under the id the host
      // would have given them (crates/wonderd/src/subagents.rs child_conversation_id).
      const recorded = provider === "codex";
      const digest = NodeCrypto.createHash("sha256")
        .update(`wonder-subagent-conversation:${conversationId}:${childThreadId}`)
        .digest("hex");
      const childConversationId = recorded
        ? uuid(`child-conversation-${index}`)
        : `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${((Number.parseInt(digest.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${digest.slice(18, 20)}-${digest.slice(20, 32)}`;
      if (recorded) {
        run("INSERT INTO conversations(id, codex_thread_id, session_id, created_at) VALUES (?, ?, NULL, ?)", childConversationId, childThreadId, createdAt);
        run(
          `INSERT INTO subagent_ownership(conversation_id, parent_conversation_id, thread_id, parent_thread_id, agent_nickname, agent_role, source_json, status, verified_at)
           VALUES (?, ?, ?, ?, 'Todo reviewer', 'Reviewer', '{}', 'active', ?)`,
          childConversationId,
          conversationId,
          childThreadId,
          threadId,
          lastActivityAt,
        );
      }
      runtimeThreads[provider][childThreadId] = { turns: session.child.turns, items: session.child.items };
      chats.push({
        conversationId: childConversationId,
        title: "Todo reviewer",
        projectId: project.id,
        listed: false,
        parent: conversationId,
        provider: family,
        historySource: "provider",
        items: session.child.items.map((entry) => expectedOf(entry.turnId, entry.item)),
        pinned: false,
        unread: false,
        archived: false,
        settled: false,
        planMode,
        runtimeMode,
        worktree: cwd === project.root ? null : cwd,
        resumable: false,
        runs: ["completed"],
      });
    }
  }

  // A chat another chat started: both are Project threads.
  const delegated = chats.filter((chat) => chat.listed)[15];
  const delegator = chats.filter((chat) => chat.listed)[14];
  if (delegated !== undefined && delegator !== undefined) {
    run(
      `INSERT INTO thread_delegations(child_conversation_id, parent_conversation_id, client_request_id, device_id, created_at)
       VALUES (?, ?, 'delegation-1', ?, ?)`,
      delegated.conversationId,
      delegator.conversationId,
      deviceId,
      iso(Date.UTC(2026, 5, 16)),
    );
    chats[chats.indexOf(delegated)] = { ...delegated, parent: delegator.conversationId };
  }
  database.close();

  const runtimeData = {
    codex: NodePath.join(dir, "runtime-codex.json"),
    claude: NodePath.join(dir, "runtime-claude.json"),
  };
  NodeFs.writeFileSync(runtimeData.codex, JSON.stringify(runtimeThreads.codex));
  NodeFs.writeFileSync(runtimeData.claude, JSON.stringify(runtimeThreads.claude));
  return { dir, databasePath, mediaDir, workspace, runtimeData, projects, chats };
}

/** SHA-256 of the old database's files, to prove a run left them as they were. */
export function oldStoreDigest(databasePath: string): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const suffix of ["", "-wal"]) {
    const path = `${databasePath}${suffix}`;
    hash.update(suffix);
    if (NodeFs.existsSync(path)) hash.update(NodeFs.readFileSync(path));
  }
  return hash.digest("hex");
}
