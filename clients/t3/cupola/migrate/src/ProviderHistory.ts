/**
 * Reads a chat's history from its provider, the way the Rust host's history refresh does.
 *
 * Turns made on the computer are only in the provider's own session files. The Rust host never
 * parses those files: it asks the provider's runtime (`codex app-server --stdio`, or Cupola's
 * Claude and ACP bridges) for `thread/turns/list` and `thread/items/list`, and the runtime reads
 * the files. This is the same client: one JSON object per line on the child's stdin and stdout,
 * `initialize` then `initialized`, then pages of 100 in ascending order with the same refusals.
 *
 * crates/wonder-app-server/src/process.rs (transport, handshake)
 * crates/wonderd/src/history.rs read_runtime_history, native_turn_statuses
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type { AgentFamily } from "./OldStore.ts";

export class ProviderHistoryError extends Schema.TaggedError<ProviderHistoryError>()(
  "ProviderHistoryError",
  {
    agentFamily: Schema.String,
    threadId: Schema.optional(Schema.String),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `The ${this.agentFamily} history could not be read: ${this.reason}`;
  }
}

export interface ProviderTurn {
  readonly id: string;
  readonly status: string;
  readonly startedMs: number | null;
  readonly completedMs: number | null;
}

export interface ProviderItem {
  readonly turnId: string;
  readonly item: Readonly<Record<string, unknown>>;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  /** False when the entry carries a clock that is not a whole, non-negative number. */
  readonly clocksValid: boolean;
}

export interface ProviderThreadHistory {
  readonly turns: ReadonlyArray<ProviderTurn>;
  /** Oldest first, as the provider orders them. */
  readonly items: ReadonlyArray<ProviderItem>;
  /**
   * What the runtime read the chat from, when it says (`thread/turns/list` `historySource`): the
   * upgrade's Claude runtime answers `session` or `journal` (src/claudeHistoryRuntime.ts).
   */
  readonly source?: string;
}

/** How to start one provider's runtime. The upgrade runner knows where each one is installed. */
export interface RuntimeLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  /** The `provider_store` this runtime serves; chats of another store are not read from it. */
  readonly providerStore?: string;
}

export type RuntimeLaunches = Partial<Record<AgentFamily, RuntimeLaunch>>;

export class ProviderHistory extends Context.Service<
  ProviderHistory,
  {
    /**
     * The thread's turns and items, or `null` when no runtime serves that chat (the provider is
     * not installed, or the chat belongs to another provider home). A runtime that is there and
     * fails is an error: the caller decides whether the chat moves without it.
     */
    readonly read: (input: {
      readonly agentFamily: AgentFamily;
      readonly providerStore: string;
      readonly threadId: string;
    }) => Effect.Effect<ProviderThreadHistory | null, ProviderHistoryError>;
  }
>()("@cupola/migrate/ProviderHistory") {}

export const PAGE_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_TURN_PAGES = 100;
const MAX_ITEM_CURSORS = 10_000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const wholeNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** crates/wonderd/src/history.rs history_item_lifecycle (its check of the entry's clocks) */
export const clocksValid = (entry: Readonly<Record<string, unknown>>): boolean =>
  ["startedAtMs", "completedAtMs"].every((key) => {
    const value = entry[key];
    return value === undefined || value === null || wholeNumber(value) !== null;
  });

/** crates/wonderd/src/history.rs native_turn_timing */
export function nativeTurnTiming(turn: Readonly<Record<string, unknown>>): {
  readonly startedMs: number | null;
  readonly completedMs: number | null;
} {
  const startedAt = wholeNumber(turn["startedAt"]);
  const completedAt = wholeNumber(turn["completedAt"]);
  const durationMs = wholeNumber(turn["durationMs"]);
  const startedMs = startedAt === null ? null : startedAt * 1000;
  const completedMs =
    startedMs !== null && completedAt !== null && durationMs !== null
      ? startedMs + durationMs
      : completedAt === null
        ? null
        : completedAt * 1000;
  // A finish before the start is dropped; the start stands.
  return {
    startedMs,
    completedMs:
      completedMs !== null && startedMs !== null && completedMs < startedMs ? null : completedMs,
  };
}

interface RuntimeClient {
  readonly request: (method: string, params: unknown) => Promise<Record<string, unknown>>;
  readonly alive: () => boolean;
  readonly close: () => void;
}

/** crates/wonder-app-server/src/process.rs initialize_protocol */
async function startRuntime(agentFamily: AgentFamily, launch: RuntimeLaunch): Promise<RuntimeClient> {
  const child = NodeChildProcess.spawn(launch.command, [...launch.args], {
    env: launch.env === undefined ? process.env : { ...launch.env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let exited = false;
  let nextId = 1;
  const waiting = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (reason: Error) => void }
  >();
  const failAll = (reason: string) => {
    for (const entry of waiting.values()) entry.reject(new Error(reason));
    waiting.clear();
  };
  child.once("error", (cause) => {
    exited = true;
    failAll(`the runtime did not start (${cause.message})`);
  });
  child.once("exit", () => {
    exited = true;
    failAll("the runtime stopped");
  });
  // A write after the child is gone must not take the server down with EPIPE.
  child.stdin.on("error", () => undefined);
  const lines = NodeReadline.createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(frame) || typeof frame["id"] !== "number" || "method" in frame) return;
    const entry = waiting.get(frame["id"]);
    if (entry === undefined) return;
    waiting.delete(frame["id"]);
    entry.resolve(frame);
  });
  const send = (frame: unknown) => {
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  };
  const request = (method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (exited) {
        reject(new Error("the runtime stopped"));
        return;
      }
      const id = nextId++;
      // crates/wonder-app-server/src/process.rs APP_SERVER_REQUEST_TIMEOUT
      const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      deadline.addEventListener("abort", () => {
        if (waiting.delete(id)) reject(new Error(`${method} timed out`));
      });
      waiting.set(id, { resolve, reject });
      send({ method, id, params });
    });
  const close = () => {
    lines.close();
    if (!exited) child.kill("SIGKILL");
  };
  try {
    const initialized = await request("initialize", {
      clientInfo: { name: "wonder", title: "Cupola", version: "migration" },
      capabilities: {
        experimentalApi: true,
        mcpServerOpenaiFormElicitation: true,
        requestAttestation: false,
        optOutNotificationMethods: [],
      },
    });
    const result = initialized["result"];
    if (!isObject(result)) throw new Error("the runtime refused initialize");
    if (agentFamily === "codex") {
      const capabilities = result["capabilities"];
      if (isObject(capabilities) && capabilities["experimentalApi"] === false) {
        throw new Error("the Codex runtime has no experimental API");
      }
    } else {
      const bridge = result["wonderBridge"];
      if (!isObject(bridge) || bridge["protocolVersion"] !== 1 || bridge["family"] !== agentFamily) {
        throw new Error("the runtime is not this provider's Cupola bridge");
      }
    }
    send({ method: "initialized", params: {} });
  } catch (cause) {
    close();
    throw cause;
  }
  return { request, alive: () => !exited, close };
}

/** crates/wonderd/src/history.rs native_turn_statuses (the paging; Codex's file checks are not needed here) */
async function readTurns(
  client: RuntimeClient,
  threadId: string,
): Promise<{ turns: Array<ProviderTurn>; source: string | undefined }> {
  const turns: Array<ProviderTurn> = [];
  let source: string | undefined;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_TURN_PAGES; page += 1) {
    const response = await client.request("thread/turns/list", {
      threadId,
      limit: PAGE_LIMIT,
      itemsView: "notLoaded",
      cursor,
      includeHistoryRevision: true,
    });
    const result = response["result"];
    if (!isObject(result) || !Array.isArray(result["data"])) break;
    if (typeof result["historySource"] === "string") source = result["historySource"];
    for (const turn of result["data"]) {
      if (!isObject(turn) || typeof turn["id"] !== "string" || typeof turn["status"] !== "string") {
        continue;
      }
      turns.push({ id: turn["id"], status: turn["status"], ...nativeTurnTiming(turn) });
    }
    const next: unknown = result["nextCursor"];
    if (typeof next !== "string" || next.length === 0) break;
    cursor = next;
  }
  return { turns, source };
}

/** crates/wonderd/src/history.rs read_runtime_history (the item pages) */
async function readItems(client: RuntimeClient, threadId: string): Promise<Array<ProviderItem>> {
  const items: Array<ProviderItem> = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const response = await client.request("thread/items/list", {
      threadId,
      limit: PAGE_LIMIT,
      sortDirection: "asc",
      cursor,
    });
    if (response["error"] !== undefined || !client.alive()) {
      throw new Error("Runtime history is unavailable");
    }
    const result = response["result"];
    if (!isObject(result)) throw new Error("Missing history response");
    const entries = result["data"];
    if (!Array.isArray(entries)) throw new Error("Invalid history response");
    if (entries.length > PAGE_LIMIT) throw new Error("Oversized history page");
    for (const entry of entries) {
      if (!isObject(entry) || typeof entry["turnId"] !== "string") {
        throw new Error("Missing history turn");
      }
      const item = entry["item"];
      if (!isObject(item)) throw new Error("Missing history item");
      items.push({
        turnId: entry["turnId"],
        item,
        startedAtMs: wholeNumber(entry["startedAtMs"]),
        completedAtMs: wholeNumber(entry["completedAtMs"]),
        clocksValid: clocksValid(entry),
      });
    }
    const next: unknown = result["nextCursor"];
    if (next === undefined || next === null) return items;
    if (typeof next !== "string" || next.length === 0 || next.length > 4096 || seen.has(next)) {
      throw new Error("Invalid history continuation");
    }
    seen.add(next);
    if (seen.size > MAX_ITEM_CURSORS) throw new Error("History refresh page limit reached");
    cursor = next;
  }
}

const reasonOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : "the runtime failed";

/**
 * Starts each runtime on first use and stops it with the Layer's scope. A runtime that died is
 * started again for the next chat, so one crash costs one chat's provider read, not the rest.
 */
export const layer = (
  launches: RuntimeLaunches,
): Layer.Layer<ProviderHistory> =>
  Layer.effect(
    ProviderHistory,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const clients = new Map<AgentFamily, RuntimeClient>();
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          for (const client of clients.values()) client.close();
          clients.clear();
        }),
      );
      const clientFor = async (agentFamily: AgentFamily, launch: RuntimeLaunch) => {
        const existing = clients.get(agentFamily);
        if (existing !== undefined && existing.alive()) return existing;
        existing?.close();
        const started = await startRuntime(agentFamily, launch);
        clients.set(agentFamily, started);
        return started;
      };
      return ProviderHistory.of({
        read: Effect.fn("ProviderHistory.read")(function* ({ agentFamily, providerStore, threadId }) {
          const launch = launches[agentFamily];
          if (launch === undefined) return null;
          if (launch.providerStore !== undefined && launch.providerStore !== providerStore) {
            return null;
          }
          return yield* Effect.tryPromise({
            try: async () => {
              const client = await clientFor(agentFamily, launch);
              const { turns, source } = await readTurns(client, threadId);
              const items = await readItems(client, threadId);
              return { turns, items, ...(source === undefined ? {} : { source }) } satisfies ProviderThreadHistory;
            },
            catch: (cause) =>
              new ProviderHistoryError({ agentFamily, threadId, reason: reasonOf(cause) }),
          });
        }),
      });
    }),
  );

/** No provider runtimes: every chat moves from the old database alone. */
export const layerNone: Layer.Layer<ProviderHistory> = Layer.succeed(
  ProviderHistory,
  ProviderHistory.of({ read: Effect.fn("ProviderHistory.read")(() => Effect.succeed(null)) }),
);
