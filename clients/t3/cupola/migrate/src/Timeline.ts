/**
 * One chat's timeline: the old database's rows and the provider's own items, as ordered turns.
 *
 * The Rust host built the same picture in two steps. `refresh_runtime_history` copied the
 * provider's items into `history_entries` (keyed by thread, turn and item, so a provider item
 * replaces the stored one), and `conversation_thread_projection_with_items` then folded messages,
 * assistant rows and events into turns. Here both happen in memory, with one difference: a
 * provider item is kept as the provider gave it, not as the store's cut-down copy, so nothing a
 * session file still has is lost (the store drops reasoning text and caps tool output at 16 KiB).
 *
 * crates/wonderd/src/history.rs conversation_thread_projection_with_items, read_runtime_history
 */
import type { OldAttachment, OldEntry } from "./OldStore.ts";
import type { ProviderThreadHistory } from "./ProviderHistory.ts";

export type Json = Readonly<Record<string, unknown>>;

export interface SourceItem {
  readonly turnId: string;
  readonly id: string;
  /** The provider item (`type`, `id`, …), or the same shape made from a stored row. */
  readonly item: Json;
  /** The old database's copy of a provider item: it names the stored files of its images. */
  readonly stored: Json | null;
  /** started, streaming, completed, failed, interrupted, waiting or unknown. */
  readonly state: string;
  readonly origin: "provider" | "store";
  readonly atMs: number | null;
  readonly completedMs: number | null;
  /** The owner's own send (`messages` row) behind a user message. */
  readonly sent: {
    readonly messageId: string;
    readonly clientMessageId: string;
    readonly deliveryState: string;
    readonly attachments: ReadonlyArray<OldAttachment>;
    /** What the owner typed (`messages.body`). */
    readonly body: string;
  } | null;
}

export interface SourceTurn {
  readonly id: string;
  /** completed, failed, interrupted, inProgress or unknown. */
  readonly status: string;
  readonly startedMs: number | null;
  readonly completedMs: number | null;
  readonly items: ReadonlyArray<SourceItem>;
}

export interface SourceTimeline {
  readonly turns: ReadonlyArray<SourceTurn>;
  readonly itemCount: number;
  readonly providerItemCount: number;
  readonly storeOnlyItemCount: number;
}

/** Stored rows that are not timeline items: a turn's diff summary and the composer's suggestion. */
const NOT_ITEMS: ReadonlySet<string> = new Set(["turnDiff", "promptSuggestion"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

const nonNegative = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

export function parseMs(value: unknown): number | null {
  if (typeof value === "number") return nonNegative(value);
  if (typeof value !== "string" || value.length === 0) return null;
  // Older rows hold Unix milliseconds as digits (the store's own triggers read both forms).
  if (/^\d+$/.test(value)) return nonNegative(Number(value));
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** crates/wonderd/src/history.rs thread_item_state */
export function threadItemState(value: string): string {
  switch (value.toLowerCase()) {
    case "started":
      return "started";
    case "working":
    case "running":
    case "streaming":
    case "updated":
    case "inprogress":
    case "in_progress":
    case "in-progress":
      return "streaming";
    case "completed":
    case "complete":
    case "available":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "interrupted":
    case "aborted":
      return "interrupted";
    case "waiting":
    case "pending":
      return "waiting";
    default:
      return "unknown";
  }
}

/** crates/wonderd/src/history.rs item_state_from_value */
export function itemStateFromValue(item: Json): string {
  const value = item["status"] ?? item["state"];
  const named = str(value) ?? (isObject(value) ? str(value["type"]) : null);
  if (named !== null) return threadItemState(named);
  const type = str(item["type"]);
  if (type === null || type === "contextCompaction" || type === "reasoning") return "unknown";
  return "completed";
}

/**
 * crates/wonderd/src/history.rs history_item_lifecycle (the state; the authority only ranked
 * stored copies against each other). A compaction or thinking item with no outcome of its own
 * takes the one its clocks prove.
 */
export function historyItemLifecycle(
  entry: {
    readonly startedAtMs: number | null;
    readonly completedAtMs: number | null;
    readonly clocksValid: boolean;
  },
  item: Json,
): string {
  const state = itemStateFromValue(item);
  const timed = item["type"] === "contextCompaction" || item["type"] === "reasoning";
  if (!timed || state === "failed" || state === "interrupted" || !entry.clocksValid) return state;
  const { startedAtMs: start, completedAtMs: end } = entry;
  if (end !== null && (start === null || end >= start)) return "completed";
  if (start !== null && end === null) return "started";
  return state;
}

/** The text blocks of a user message's `content`, joined the way it was typed. */
export function userMessageText(item: Json): string {
  const direct = str(item["text"]);
  const content = item["content"];
  if (!Array.isArray(content)) return direct ?? "";
  const parts: Array<string> = [];
  for (const block of content) {
    if (isObject(block) && block["type"] === "text" && typeof block["text"] === "string") {
      parts.push(block["text"]);
    }
  }
  return parts.length === 0 ? (direct ?? "") : parts.join("\n");
}

/** The text of a stored user message, or null when the store has none. */
function storedUserText(stored: Json | null): string | null {
  if (stored === null || stored["type"] !== "userMessage") return null;
  const text = userMessageText(stored);
  return text.trim() === "" ? null : text;
}

/**
 * A provider's user message with the words the owner typed, when the old store has them. The
 * provider's copy can carry context its client added before or around those words (an XML-tagged
 * block, a note); the Rust host showed the provider's copy, and Cupola shows what the person typed.
 * Images and other blocks stay as the provider has them; agent and tool items are not changed.
 */
export function withOwnersText(item: Json, typed: string | null): Json {
  if (typed === null || typed.trim() === "" || userMessageText(item) === typed) return item;
  const content = item["content"];
  const others = Array.isArray(content)
    ? content.filter((block) => !(isObject(block) && block["type"] === "text"))
    : [];
  return {
    ...item,
    ...(typeof item["text"] === "string" ? { text: typed } : {}),
    ...(Array.isArray(content) || typeof item["text"] !== "string"
      ? { content: [{ type: "text", text: typed }, ...others] }
      : {}),
  };
}

interface WorkingItem {
  turnId: string;
  id: string;
  item: Json;
  stored: Json | null;
  state: string;
  origin: "provider" | "store";
  atMs: number | null;
  completedMs: number | null;
  sent: SourceItem["sent"];
}

interface WorkingTurn {
  id: string;
  status: string | null;
  statusRank: readonly [number, number];
  startedMs: number | null;
  completedMs: number | null;
  firstMs: number | null;
  inProvider: boolean;
  items: Map<string, WorkingItem>;
}

/** A host event's own fields, whichever case the old build wrote them in. */
const eventField = (data: Json, camel: string, snake: string): string | null =>
  str(data[camel]) ?? str(data[snake]);

export function buildTimeline(
  entries: ReadonlyArray<OldEntry>,
  provider: ProviderThreadHistory | null,
): SourceTimeline {
  const turns = new Map<string, WorkingTurn>();
  const turnOf = (id: string, atMs: number | null): WorkingTurn => {
    let turn = turns.get(id);
    if (turn === undefined) {
      turn = {
        id,
        status: null,
        statusRank: [-1, -1],
        startedMs: null,
        completedMs: null,
        firstMs: atMs,
        inProvider: false,
        items: new Map(),
      };
      turns.set(id, turn);
    } else if (atMs !== null && (turn.firstMs === null || atMs < turn.firstMs)) {
      turn.firstMs = atMs;
    }
    return turn;
  };

  // Events first, so a sent message finds the provider's echo of it (matched by client id).
  for (const entry of entries) {
    if (entry.source !== "event") continue;
    const envelope = entry.envelope;
    const event = envelope["event"];
    if (!isObject(event)) continue;
    const data: Json = isObject(event["data"]) ? event["data"] : {};
    const occurredMs = parseMs(envelope["occurredAt"]) ?? entry.sortMs;
    const envelopeTurn = str(envelope["turnId"]);
    const envelopeItem = str(envelope["itemId"]);
    const eventId = str(envelope["eventId"]) ?? `sequence-${entry.sequence}`;
    switch (event["type"]) {
      case "activity": {
        const category = str(data["category"]);
        if (category === "thread_item_upsert") {
          let detail: unknown;
          try {
            detail = JSON.parse(str(data["detail"]) ?? "null");
          } catch {
            detail = null;
          }
          if (!isObject(detail) || !isObject(detail["item"])) break;
          const item: Json = detail["item"];
          const turnId = str(detail["turnId"]) ?? envelopeTurn;
          const itemId = str(detail["itemId"]) ?? str(item["id"]) ?? envelopeItem;
          if (turnId === null || itemId === null) break;
          const atMs = parseMs(item["createdAt"]) ?? occurredMs;
          const turn = turnOf(turnId, atMs);
          const observed = nonNegative(detail["turnStatusObservedAtMs"]) ?? 0;
          const status = str(detail["turnStatus"]);
          if (
            status !== null &&
            (observed > turn.statusRank[0] ||
              (observed === turn.statusRank[0] && entry.sequence > turn.statusRank[1]))
          ) {
            turn.status = status;
            turn.statusRank = [observed, entry.sequence];
          }
          turn.startedMs = nonNegative(detail["turnStartedAtMs"]) ?? turn.startedMs;
          turn.completedMs = nonNegative(detail["turnCompletedAtMs"]) ?? turn.completedMs;
          if (NOT_ITEMS.has(str(item["type"]) ?? "")) break;
          turn.items.set(itemId, {
            turnId,
            id: itemId,
            item,
            stored: item,
            state: threadItemState(str(detail["state"]) ?? "unknown"),
            origin: "store",
            atMs,
            completedMs: null,
            sent: null,
          });
        } else if (envelopeTurn !== null && category !== null) {
          // An activity row from before typed items: kept as it was recorded.
          const id = envelopeItem ?? eventId;
          turnOf(envelopeTurn, occurredMs).items.set(id, {
            turnId: envelopeTurn,
            id,
            item: { type: "activity", id, category, detail: str(data["detail"]) },
            stored: null,
            state: threadItemState(str(data["state"]) ?? "completed"),
            origin: "store",
            atMs: occurredMs,
            completedMs: null,
            sent: null,
          });
        }
        break;
      }
      case "message_state": {
        if (envelopeTurn === null) break;
        const turn = turnOf(envelopeTurn, occurredMs);
        const state = str(data["state"]) ?? "";
        if (
          (state === "accepted_by_codex" || state === "streaming") &&
          (turn.startedMs === null || occurredMs < turn.startedMs)
        ) {
          turn.startedMs = occurredMs;
        }
        if (["completed", "failed", "interrupted", "uncertain"].includes(state)) {
          turn.completedMs = occurredMs;
        }
        // A Cupola turn receipt outranks what a later refresh guessed about the same turn.
        if (turn.statusRank[0] < Number.MAX_SAFE_INTEGER || entry.sequence > turn.statusRank[1]) {
          turn.status =
            state === "completed" || state === "failed" || state === "interrupted"
              ? state
              : ["streaming", "accepted_by_codex", "dispatching_to_codex"].includes(state)
                ? "inProgress"
                : "unknown";
          turn.statusRank = [Number.MAX_SAFE_INTEGER, entry.sequence];
        }
        break;
      }
      case "approval_opened":
      case "approval_resolved": {
        const requestId = eventField(data, "requestId", "request_id");
        if (envelopeTurn === null || requestId === null) break;
        const id = envelopeItem ?? requestId;
        const turn = turnOf(envelopeTurn, occurredMs);
        const previous = turn.items.get(id);
        const decision = str(data["decision"]);
        turn.items.set(id, {
          turnId: envelopeTurn,
          id,
          item: { type: "approval", id, requestId, ...(decision === null ? {} : { decision }) },
          stored: null,
          state: event["type"] === "approval_resolved" ? "completed" : "waiting",
          origin: "store",
          atMs: previous?.atMs ?? occurredMs,
          completedMs: event["type"] === "approval_resolved" ? occurredMs : null,
          sent: null,
        });
        break;
      }
      case "terminal_error": {
        if (envelopeTurn === null) break;
        const id = envelopeItem ?? eventId;
        turnOf(envelopeTurn, occurredMs).items.set(id, {
          turnId: envelopeTurn,
          id,
          item: { type: "error", id, message: str(data["message"]) ?? "" },
          stored: null,
          state: "failed",
          origin: "store",
          atMs: occurredMs,
          completedMs: occurredMs,
          sent: null,
        });
        break;
      }
      case "computer_use_screenshot": {
        if (envelopeTurn === null) break;
        const id = envelopeItem ?? eventId;
        turnOf(envelopeTurn, occurredMs).items.set(id, {
          turnId: envelopeTurn,
          id,
          item: {
            type: "imageView",
            id,
            imageUrl: eventField(data, "imageUrl", "image_url") ?? "",
          },
          stored: null,
          state: "completed",
          origin: "store",
          atMs: occurredMs,
          completedMs: occurredMs,
          sent: null,
        });
        break;
      }
      default:
        break;
    }
  }

  for (const entry of entries) {
    if (entry.source === "message") {
      const turnId = entry.turnId ?? `local:${entry.id}`;
      const atMs = parseMs(entry.createdAt) ?? entry.sortMs;
      const turn = turnOf(turnId, atMs);
      const sent = {
        messageId: entry.id,
        clientMessageId: entry.clientMessageId,
        deliveryState: entry.state,
        attachments: entry.attachments,
        body: entry.body,
      };
      const echo = [...turn.items.values()].find(
        (item) => item.item["type"] === "userMessage" && item.item["clientId"] === entry.clientMessageId,
      );
      if (echo !== undefined) {
        echo.sent = sent;
        continue;
      }
      turn.items.set(entry.id, {
        turnId,
        id: entry.id,
        item: {
          type: "userMessage",
          id: entry.id,
          clientId: entry.clientMessageId,
          content: [{ type: "text", text: entry.body }],
        },
        stored: null,
        state: threadItemState(entry.state),
        origin: "store",
        atMs,
        completedMs: null,
        sent,
      });
    } else if (entry.source === "assistant") {
      const atMs = parseMs(entry.createdAt) ?? entry.sortMs;
      const turn = turnOf(entry.turnId, atMs);
      const existing = turn.items.get(entry.itemId);
      if (existing !== undefined) {
        // The same reply as a typed item: the row keeps the streamed text if the item has none.
        if (typeof existing.item["text"] !== "string" || existing.item["text"] === "") {
          existing.item = { ...existing.item, text: entry.text };
        }
        continue;
      }
      turn.items.set(entry.itemId, {
        turnId: entry.turnId,
        id: entry.itemId,
        item: { type: "agentMessage", id: entry.itemId, text: entry.text },
        stored: null,
        state: threadItemState(entry.state),
        origin: "store",
        atMs,
        completedMs: parseMs(entry.updatedAt),
        sent: null,
      });
    }
  }

  // The provider's items replace their stored copies; its order is the order within a turn.
  const providerOrder = new Map<string, number>();
  const providerTurnOrder: Array<string> = [];
  let providerItemCount = 0;
  if (provider !== null) {
    let position = 0;
    for (const entry of provider.items) {
      const item = entry.item;
      const type = str(item["type"]) ?? "";
      const id = str(item["id"]);
      if (id === null || NOT_ITEMS.has(type)) continue;
      const atMs = entry.startedAtMs ?? parseMs(item["createdAt"]);
      const turn = turnOf(entry.turnId, atMs);
      if (!turn.inProvider) {
        turn.inProvider = true;
        providerTurnOrder.push(turn.id);
      }
      const previous = turn.items.get(id);
      let sent = previous?.sent ?? null;
      if (type === "userMessage" && sent === null) {
        // The owner's send is stored under its own id; the provider's echo carries the client id,
        // or failing that the same words in the same turn.
        // The provider's copy can wrap the words in context it added (a tagged block, or text around them).
        const text = userMessageText(item).trim();
        const twin = [...turn.items.values()].find((candidate) => {
          if (candidate.sent === null || candidate.origin !== "store" || candidate.id !== candidate.sent.messageId) {
            return false;
          }
          if (candidate.sent.clientMessageId === item["clientId"]) return true;
          const typed = userMessageText(candidate.item).trim();
          return item["clientId"] === undefined && typed !== "" && (typed === text || text.includes(typed));
        });
        if (twin !== undefined) {
          sent = twin.sent;
          turn.items.delete(twin.id);
        }
      }
      turn.items.set(id, {
        turnId: entry.turnId,
        id,
        item: type === "userMessage" ? withOwnersText(item, sent?.body ?? storedUserText(previous?.stored ?? null)) : item,
        stored: previous?.stored ?? null,
        state: historyItemLifecycle(entry, item),
        origin: "provider",
        atMs: atMs ?? previous?.atMs ?? null,
        completedMs: entry.completedAtMs,
        sent,
      });
      providerOrder.set(`${entry.turnId}\u0000${id}`, position);
      position += 1;
      providerItemCount += 1;
    }
    for (const turn of provider.turns) {
      const known = turns.get(turn.id);
      if (known === undefined) continue;
      // A Cupola receipt that the turn ended stands; anything less is what the provider says now.
      const receipt = known.statusRank[0] === Number.MAX_SAFE_INTEGER;
      const ended = ["completed", "failed", "interrupted"].includes(known.status ?? "");
      if (!(receipt && ended)) known.status = turn.status;
      known.startedMs = turn.startedMs ?? known.startedMs;
      known.completedMs = turn.completedMs ?? known.completedMs;
    }
  }

  const orderItems = (turn: WorkingTurn): Array<WorkingItem> => {
    const fromProvider: Array<WorkingItem> = [];
    const fromStore: Array<WorkingItem> = [];
    for (const item of turn.items.values()) {
      (item.origin === "provider" ? fromProvider : fromStore).push(item);
    }
    fromProvider.sort(
      (a, b) =>
        (providerOrder.get(`${a.turnId}\u0000${a.id}`) ?? 0) -
        (providerOrder.get(`${b.turnId}\u0000${b.id}`) ?? 0),
    );
    // Stored-only rows go by their time (a row without one stays with the row before it) and
    // take the place that time gives them among the provider's items.
    let carried = Number.NEGATIVE_INFINITY;
    const timed = fromStore.map((item, index) => {
      carried = item.atMs ?? carried;
      return { item, at: carried, index };
    });
    timed.sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1));
    fromStore.splice(0, fromStore.length, ...timed.map((entry) => entry.item));
    const result: Array<WorkingItem> = [];
    let floor = Number.NEGATIVE_INFINITY;
    let next = 0;
    for (const item of fromProvider) {
      const at = item.atMs === null ? floor : Math.max(floor, item.atMs);
      while (next < fromStore.length) {
        const candidate = fromStore[next];
        if (candidate === undefined || candidate.atMs === null || candidate.atMs >= at) break;
        result.push(candidate);
        next += 1;
      }
      result.push(item);
      floor = at;
    }
    return [...result, ...fromStore.slice(next)];
  };

  // Turns: the provider's order is kept; a turn only the store knows goes where its time puts it.
  const keyed: Array<{ turn: WorkingTurn; at: number; rank: number }> = [];
  let floor = Number.NEGATIVE_INFINITY;
  providerTurnOrder.forEach((id, index) => {
    const turn = turns.get(id);
    if (turn === undefined) return;
    const own = turn.startedMs ?? turn.firstMs;
    floor = own === null ? floor : Math.max(floor, own);
    keyed.push({ turn, at: floor, rank: index });
  });
  let storeRank = providerTurnOrder.length;
  for (const turn of turns.values()) {
    if (turn.inProvider) continue;
    keyed.push({
      turn,
      at: turn.startedMs ?? turn.firstMs ?? Number.NEGATIVE_INFINITY,
      rank: storeRank,
    });
    storeRank += 1;
  }
  keyed.sort((a, b) => (a.at === b.at ? a.rank - b.rank : a.at < b.at ? -1 : 1));

  const result: Array<SourceTurn> = [];
  let itemCount = 0;
  for (const { turn } of keyed) {
    const items = orderItems(turn);
    if (items.length === 0) continue;
    itemCount += items.length;
    result.push({
      id: turn.id,
      status: turn.status ?? "unknown",
      startedMs: turn.startedMs,
      completedMs: turn.completedMs,
      items,
    });
  }
  return {
    turns: result,
    itemCount,
    providerItemCount,
    storeOnlyItemCount: itemCount - providerItemCount,
  };
}
