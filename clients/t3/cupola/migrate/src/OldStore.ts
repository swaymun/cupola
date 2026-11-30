/**
 * The old store (`crates/wonder-store`, `<data dir>/wonder.sqlite3`), read only.
 *
 * Opened with SQLite's read-only flag and `query_only`, so no statement here can change it. Reads
 * are synchronous (`node:sqlite`): one chat at a time, each a handful of indexed queries.
 *
 * What a chat is there (tests/fixtures/rust-host/store-migrations):
 * - `conversations`: every chat. A Project thread also has a `project_conversations` row;
 * - `subagent_ownership`: a runtime child of another chat (no `project_conversations` row);
 * - `thread_delegations`: a Project thread another Project thread started;
 * - `history_entries`: the timeline. `source` is `message` (a `messages` row), `assistant` (an
 *   `assistant_messages` row) or `event` (a host event envelope in `payload_json`).
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import * as Schema from "effect/Schema";

export class OldStoreError extends Schema.TaggedError<OldStoreError>()("OldStoreError", {
  operation: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The old Cupola database could not be read (${this.operation}).`;
  }
}

export type AgentFamily = "codex" | "claude" | "opencode" | "cursor" | "t3agent";

export interface OldProject {
  readonly id: string;
  readonly name: string;
  /** The primary folder; the other folders follow in their stored order. */
  readonly roots: ReadonlyArray<string>;
  readonly pinOrder: number | null;
  readonly isIncluded: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A provider session a chat used before it switched provider (`project_runtime_history`). */
export interface OldLeftSession {
  readonly agentFamily: AgentFamily;
  readonly providerStore: string;
  readonly nativeSessionId: string | null;
  readonly runtimeThreadId: string | null;
  readonly model: string | null;
  readonly switchedAt: string;
  /**
   * Set while the old host still owed this session's history a read from its provider
   * (`history_import_before_ms`): the items belong before this time.
   */
  readonly importBeforeMs: number | null;
}

export interface OldChat {
  readonly conversationId: string;
  readonly projectId: string;
  readonly kind: "thread" | "delegation" | "subagent";
  readonly parentConversationId: string | null;
  readonly agentFamily: AgentFamily;
  readonly providerStore: string;
  readonly nativeSessionId: string | null;
  /** The provider runtime's id of the thread: `thread/items/list` takes it. */
  readonly runtimeThreadId: string | null;
  /** T3 Code's own driver for a chat T3 Code ran (`t3_code_threads.agent_driver`). */
  readonly t3Driver: string | null;
  readonly cwd: string;
  readonly title: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly accessMode: string;
  readonly claudeApproval: string;
  readonly planMode: boolean;
  readonly isPinned: boolean;
  readonly hasUnread: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastActivityAt: string;
  readonly archivedAt: string | null;
  readonly settledAt: string | null;
  readonly forkedFrom: string | null;
  readonly subagent: {
    readonly nickname: string | null;
    readonly role: string | null;
    readonly status: string;
  } | null;
  readonly leftSessions: ReadonlyArray<OldLeftSession>;
}

export interface OldAttachment {
  readonly fileId: string;
  readonly name: string;
  readonly mimeType: string | null;
  readonly byteSize: number | null;
  readonly sha256: string | null;
  /** Relative to the chat's media folder, or null when the file is kept by reference. */
  readonly relativePath: string | null;
  /** A whole file kept by reference (`conversation_file_sources.kind = 'file'`). */
  readonly sourcePath: string | null;
}

export type OldEntry =
  | {
      readonly source: "message";
      readonly sequence: number;
      readonly sortMs: number;
      readonly id: string;
      readonly clientMessageId: string;
      readonly body: string;
      readonly state: string;
      readonly turnId: string | null;
      readonly createdAt: string;
      readonly attachments: ReadonlyArray<OldAttachment>;
    }
  | {
      readonly source: "assistant";
      readonly sequence: number;
      readonly sortMs: number;
      readonly id: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly text: string;
      readonly state: string;
      readonly createdAt: string;
      readonly updatedAt: string;
    }
  | {
      readonly source: "event";
      readonly sequence: number;
      readonly sortMs: number;
      /** The host event envelope (`crates/wonder-api` HostEventEnvelope), parsed. */
      readonly envelope: Readonly<Record<string, unknown>>;
    };

export interface OldStore {
  readonly path: string;
  readonly projects: () => ReadonlyArray<OldProject>;
  /** Every chat that belongs to a Project, parents before their children. */
  readonly chats: () => ReadonlyArray<OldChat>;
  /** The visible timeline rows of one chat, oldest first. */
  readonly entries: (conversationId: string) => ReadonlyArray<OldEntry>;
  /** Stored files of a chat, by id (`wonderArtifact` blocks name them). */
  readonly files: (conversationId: string) => ReadonlyMap<string, OldAttachment>;
  readonly close: () => void;
}

type Cell = string | number | bigint | null | Uint8Array | undefined;
type Row = Record<string, Cell>;

const text = (value: Cell): string | null => (typeof value === "string" ? value : null);
const requiredText = (value: Cell): string => (typeof value === "string" ? value : "");
const integer = (value: Cell): number | null =>
  typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : null;
const flag = (value: Cell): boolean => integer(value) === 1;

const FAMILIES: ReadonlySet<string> = new Set(["codex", "claude", "opencode", "cursor", "t3agent"]);
const family = (value: Cell): AgentFamily =>
  typeof value === "string" && FAMILIES.has(value) ? (value as AgentFamily) : "codex";

function parseObject(json: string | null): Record<string, unknown> | null {
  if (json === null) return null;
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A provider's helper thread as a chat: it lives in its parent's Project, folder and provider. */
export function helperChat(
  parent: OldChat,
  helper: {
    readonly conversationId: string;
    readonly runtimeThreadId: string;
    readonly nickname: string | null;
    readonly role: string | null;
    readonly status: string;
  },
): OldChat {
  return {
    ...parent,
    conversationId: helper.conversationId,
    kind: "subagent",
    parentConversationId: parent.conversationId,
    nativeSessionId: null,
    runtimeThreadId: helper.runtimeThreadId,
    title: helper.nickname ?? helper.role ?? "Helper",
    isPinned: false,
    hasUnread: false,
    archivedAt: null,
    settledAt: null,
    forkedFrom: null,
    subagent: { nickname: helper.nickname, role: helper.role, status: helper.status },
    leftSessions: [],
  };
}

/** crates/wonderd/src/subagents.rs child_conversation_id */
export function childConversationId(parentConversationId: string, childThreadId: string): string {
  const bytes = NodeCrypto.createHash("sha256")
    .update(`wonder-subagent-conversation:${parentConversationId}:${childThreadId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Opens the old database read only. Throws `OldStoreError` when it is not that database. */
export function openOldStore(path: string): OldStore {
  let database: NodeSqlite.DatabaseSync;
  try {
    database = new NodeSqlite.DatabaseSync(path, { readOnly: true });
    database.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
    // The Project era's tables: a store from before them has no chat this build can place.
    database.prepare("SELECT 1 FROM project_conversations LIMIT 1").all();
    database.prepare("SELECT 1 FROM history_entries LIMIT 1").all();
  } catch (cause) {
    throw new OldStoreError({ operation: "open", cause });
  }

  const all = (operation: string, sql: string, ...params: Array<string | number>): Array<Row> => {
    try {
      return database.prepare(sql).all(...params) as Array<Row>;
    } catch (cause) {
      throw new OldStoreError({ operation, cause });
    }
  };

  const tables = new Set(
    all("tables", "SELECT name FROM sqlite_master WHERE type = 'table'").map((row) =>
      requiredText(row["name"]),
    ),
  );

  // An owner can upgrade from an older Cupola whose store lacks the newest tables and columns.
  // A missing column reads as NULL and a missing table as no rows, which is what both meant then.
  const columnCache = new Map<string, ReadonlySet<string>>();
  const columnsOf = (table: string): ReadonlySet<string> => {
    let columns = columnCache.get(table);
    if (columns === undefined) {
      columns = new Set(
        tables.has(table)
          ? all("columns", `PRAGMA table_info(${table})`).map((row) => requiredText(row["name"]))
          : [],
      );
      columnCache.set(table, columns);
    }
    return columns;
  };
  /** `alias.column`, or NULL under that name when this store has no such column. */
  const pick = (table: string, alias: string, columns: ReadonlyArray<string>, prefix = ""): string =>
    columns
      .map((column) =>
        columnsOf(table).has(column)
          ? `${alias}.${column} AS ${prefix}${column}`
          : `NULL AS ${prefix}${column}`,
      )
      .join(", ");
  /** A LEFT JOIN that is only there when the table is. */
  const join = (table: string, alias: string, on: string): string =>
    tables.has(table) ? `LEFT JOIN ${table} ${alias} ON ${on}` : "";

  const projects = (): ReadonlyArray<OldProject> => {
    const roots = new Map<string, Array<{ id: string; path: string }>>();
    for (const row of all(
      "project roots",
      "SELECT id, project_id, path FROM project_roots ORDER BY project_id, ordinal",
    )) {
      const list = roots.get(requiredText(row["project_id"])) ?? [];
      list.push({ id: requiredText(row["id"]), path: requiredText(row["path"]) });
      roots.set(requiredText(row["project_id"]), list);
    }
    return all(
      "projects",
      `SELECT ${pick("projects", "p", ["id", "name", "is_included", "pin_order", "primary_root_id", "created_at", "updated_at"])}
       FROM projects p ORDER BY p.created_at, p.id`,
    ).map((row) => {
      const mine = roots.get(requiredText(row["id"])) ?? [];
      const primary = mine.find((root) => root.id === row["primary_root_id"]);
      const ordered = primary === undefined ? mine : [primary, ...mine.filter((r) => r !== primary)];
      return {
        id: requiredText(row["id"]),
        name: requiredText(row["name"]),
        roots: ordered.map((root) => root.path),
        pinOrder: integer(row["pin_order"]),
        isIncluded: row["is_included"] === null || flag(row["is_included"]),
        createdAt: requiredText(row["created_at"]),
        updatedAt: requiredText(row["updated_at"]),
      };
    });
  };

  const leftSessions = (): Map<string, Array<OldLeftSession>> => {
    const result = new Map<string, Array<OldLeftSession>>();
    if (!tables.has("project_runtime_history")) return result;
    for (const row of all(
      "left sessions",
      `SELECT ${pick("project_runtime_history", "h", ["conversation_id", "agent_family", "provider_store", "native_session_id", "runtime_thread_id", "model", "switched_at", "history_import_before_ms"])}
       FROM project_runtime_history h ORDER BY h.conversation_id, h.id`,
    )) {
      const list = result.get(requiredText(row["conversation_id"])) ?? [];
      list.push({
        agentFamily: family(row["agent_family"]),
        providerStore: requiredText(row["provider_store"]),
        nativeSessionId: text(row["native_session_id"]),
        runtimeThreadId: text(row["runtime_thread_id"]),
        model: text(row["model"]),
        switchedAt: requiredText(row["switched_at"]),
        importBeforeMs: integer(row["history_import_before_ms"]),
      });
      result.set(requiredText(row["conversation_id"]), list);
    }
    return result;
  };

  const chats = (): ReadonlyArray<OldChat> => {
    const left = leftSessions();
    const delegations = new Map(
      (tables.has("thread_delegations")
        ? all(
            "delegations",
            "SELECT child_conversation_id, parent_conversation_id FROM thread_delegations",
          )
        : []
      ).map((row) => [
        requiredText(row["child_conversation_id"]),
        requiredText(row["parent_conversation_id"]),
      ]),
    );
    const threads: Array<OldChat> = all(
      "chats",
      `SELECT ${pick("project_conversations", "p", ["conversation_id", "project_id", "agent_family", "provider_store", "native_session_id", "cwd", "title", "model", "effort", "access_mode", "claude_approval", "plan_mode", "is_pinned", "has_unread", "created_at", "updated_at", "last_activity_at", "wonder_archived_at", "settled_at"])},
              ${tables.has("runtime_bindings") ? "b.runtime_thread_id" : "NULL AS runtime_thread_id"},
              c.codex_thread_id,
              ${tables.has("project_conversation_forks") ? "f.forked_from" : "NULL AS forked_from"},
              ${pick("t3_code_threads", "t", ["agent_driver"])}
       FROM project_conversations p
       JOIN conversations c ON c.id = p.conversation_id
       ${join("runtime_bindings", "b", "b.conversation_id = p.conversation_id")}
       ${join("project_conversation_forks", "f", "f.conversation_id = p.conversation_id")}
       ${join("t3_code_threads", "t", "t.conversation_id = p.conversation_id")}
       ORDER BY p.created_at, p.conversation_id`,
    ).map((row) => {
      const conversationId = requiredText(row["conversation_id"]);
      const parent = delegations.get(conversationId) ?? null;
      return {
        conversationId,
        projectId: requiredText(row["project_id"]),
        kind: parent === null ? "thread" : "delegation",
        parentConversationId: parent,
        agentFamily: family(row["agent_family"]),
        providerStore: requiredText(row["provider_store"]),
        nativeSessionId: text(row["native_session_id"]),
        runtimeThreadId: text(row["runtime_thread_id"]) ?? text(row["codex_thread_id"]),
        t3Driver: text(row["agent_driver"]),
        cwd: requiredText(row["cwd"]),
        title: requiredText(row["title"]),
        model: text(row["model"]),
        effort: text(row["effort"]),
        accessMode: text(row["access_mode"]) ?? "workspace",
        claudeApproval: text(row["claude_approval"]) ?? "ask",
        planMode: flag(row["plan_mode"]),
        isPinned: flag(row["is_pinned"]),
        hasUnread: flag(row["has_unread"]),
        createdAt: requiredText(row["created_at"]),
        updatedAt: requiredText(row["updated_at"]),
        lastActivityAt: text(row["last_activity_at"]) ?? requiredText(row["updated_at"]),
        archivedAt: text(row["wonder_archived_at"]),
        settledAt: text(row["settled_at"]),
        forkedFrom: text(row["forked_from"]),
        subagent: null,
        leftSessions: left.get(conversationId) ?? [],
      };
    });

    // A runtime child takes its Project, folder and provider from the Project thread above it.
    const byId = new Map(threads.map((chat) => [chat.conversationId, chat]));
    const children = tables.has("subagent_ownership")
      ? all(
          "subagents",
          `SELECT ${pick("subagent_ownership", "s", ["conversation_id", "parent_conversation_id", "thread_id", "agent_nickname", "agent_role", "status", "is_archived", "verified_at"])},
                  c.created_at
           FROM subagent_ownership s JOIN conversations c ON c.id = s.conversation_id
           ORDER BY c.created_at, s.conversation_id`,
        )
      : [];
    let pending = children;
    while (pending.length > 0) {
      const waiting: Array<Row> = [];
      for (const row of pending) {
        const parent = byId.get(requiredText(row["parent_conversation_id"]));
        const conversationId = requiredText(row["conversation_id"]);
        if (parent === undefined) {
          waiting.push(row);
          continue;
        }
        if (byId.has(conversationId)) continue;
        const createdAt = requiredText(row["created_at"]);
        const nickname = text(row["agent_nickname"]);
        const role = text(row["agent_role"]);
        const seenAt = text(row["verified_at"]) ?? createdAt;
        const chat: OldChat = {
          ...helperChat(parent, {
            conversationId,
            runtimeThreadId: requiredText(row["thread_id"]),
            nickname,
            role,
            status: text(row["status"]) ?? "active",
          }),
          createdAt,
          updatedAt: seenAt,
          lastActivityAt: seenAt,
          archivedAt: flag(row["is_archived"]) ? seenAt : null,
        };
        byId.set(conversationId, chat);
        threads.push(chat);
      }
      // A child whose parent is not a Project chat has no Project to live in; the old app hid it too.
      if (waiting.length === pending.length) break;
      pending = waiting;
    }

    // Parents first: a delegated thread can be older than the row order suggests.
    const ordered: Array<OldChat> = [];
    const placed = new Set<string>();
    const place = (chat: OldChat, depth: number): void => {
      if (placed.has(chat.conversationId)) return;
      const parent =
        chat.parentConversationId === null ? undefined : byId.get(chat.parentConversationId);
      if (parent !== undefined && depth < 64) place(parent, depth + 1);
      placed.add(chat.conversationId);
      ordered.push(chat);
    };
    for (const chat of threads) place(chat, 0);
    return ordered;
  };

  const attachmentOf = (row: Row): OldAttachment => ({
    fileId: requiredText(row["id"]),
    name: requiredText(row["name"]),
    mimeType: text(row["mime_type"]),
    byteSize: integer(row["byte_size"]),
    sha256: text(row["sha256"]),
    relativePath: text(row["relative_path"]),
    sourcePath: row["source_kind"] === "file" ? text(row["source_path"]) : null,
  });

  const fileColumns = () =>
    `${pick("conversation_files", "f", ["id", "name", "mime_type", "byte_size", "sha256", "relative_path"])},
     ${tables.has("conversation_file_sources") ? "s.kind AS source_kind, s.path AS source_path" : "NULL AS source_kind, NULL AS source_path"}`;
  const fileSources = () => join("conversation_file_sources", "s", "s.file_id = f.id");

  const files = (conversationId: string): ReadonlyMap<string, OldAttachment> =>
    new Map(
      (tables.has("conversation_files")
        ? all(
            "files",
            `SELECT ${fileColumns()} FROM conversation_files f ${fileSources()}
             WHERE f.conversation_id = ?`,
            conversationId,
          )
        : []
      ).map((row) => [requiredText(row["id"]), attachmentOf(row)]),
    );

  const entries = (conversationId: string): ReadonlyArray<OldEntry> => {
    const attachments = new Map<string, Array<OldAttachment>>();
    const attached =
      tables.has("message_attachments") && tables.has("conversation_files")
        ? all(
            "message attachments",
            `SELECT a.message_id, ${fileColumns()}
             FROM message_attachments a
             JOIN messages m ON m.id = a.message_id
             JOIN conversation_files f ON f.id = a.file_id
             ${fileSources()}
             WHERE m.conversation_id = ?
             ORDER BY a.message_id, a.created_at, a.file_id`,
            conversationId,
          )
        : [];
    for (const row of attached) {
      const list = attachments.get(requiredText(row["message_id"])) ?? [];
      list.push(attachmentOf(row));
      attachments.set(requiredText(row["message_id"]), list);
    }
    const result: Array<OldEntry> = [];
    for (const row of all(
      "timeline",
      `SELECT h.sequence, h.sort_ms, h.source, h.source_id, h.payload_json,
              m.client_message_id, m.body, m.state AS message_state, m.codex_turn_id,
              m.created_at AS message_created_at,
              a.codex_turn_id AS assistant_turn_id, a.item_id, a.text AS assistant_text,
              a.state AS assistant_state, a.created_at AS assistant_created_at,
              a.updated_at AS assistant_updated_at
       FROM history_entries h
       LEFT JOIN messages m ON h.source = 'message' AND m.id = h.source_id
       LEFT JOIN assistant_messages a ON h.source = 'assistant' AND a.id = h.source_id
       WHERE h.conversation_id = ?
         ${columnsOf("history_entries").has("hidden_by_reset") ? "AND h.hidden_by_reset = 0" : ""}
       ORDER BY h.sort_ms, h.sequence`,
      conversationId,
    )) {
      const sequence = integer(row["sequence"]) ?? 0;
      const sortMs = integer(row["sort_ms"]) ?? 0;
      const sourceId = requiredText(row["source_id"]);
      if (row["source"] === "message" && typeof row["client_message_id"] === "string") {
        result.push({
          source: "message",
          sequence,
          sortMs,
          id: sourceId,
          clientMessageId: row["client_message_id"],
          body: requiredText(row["body"]),
          state: requiredText(row["message_state"]),
          turnId: text(row["codex_turn_id"]),
          createdAt: requiredText(row["message_created_at"]),
          attachments: attachments.get(sourceId) ?? [],
        });
      } else if (row["source"] === "assistant" && typeof row["item_id"] === "string") {
        result.push({
          source: "assistant",
          sequence,
          sortMs,
          id: sourceId,
          turnId: requiredText(row["assistant_turn_id"]),
          itemId: row["item_id"],
          text: requiredText(row["assistant_text"]),
          state: requiredText(row["assistant_state"]),
          createdAt: requiredText(row["assistant_created_at"]),
          updatedAt: requiredText(row["assistant_updated_at"]),
        });
      } else if (row["source"] === "event") {
        const envelope = parseObject(text(row["payload_json"]));
        if (envelope !== null) result.push({ source: "event", sequence, sortMs, envelope });
      }
    }
    return result;
  };

  return { path, projects, chats, entries, files, close: () => database.close() };
}
