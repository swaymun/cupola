// @effect-diagnostics nodeBuiltinImport:off -- a local push Worker and P-256 signing for tests.
/**
 * What crates/wonderd/src/live_activity_tests.rs builds its tests from: a local push Worker that
 * records each request (`fake_worker`), a host with the owner paired to it (`paired`), and the chat
 * state the Rust fixtures keep in the store (Wonder-owned turns, approvals, questions, mute levels,
 * Projects). In the fork T3 owns chats, so that state is a fake `ChatActivity` (the seam the T3
 * shell subscriber feeds): `FakeChats` answers exactly what the Rust store's queries answered for
 * the same fixture. How a turn ended is the real store's (`cupola_events`, `LiveActivityStore`).
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { makeTestHost, type TestHost, type TestServices } from "@cupola/module-rpc-core/testing";
import { Devices, LiveActivity as LiveActivityStore, Push } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  ChatActivity,
  ChatActivityError,
  type ChatNotificationLevel,
  Hub,
  LiveActivityHub,
  layerWith,
  type OwnedActivity,
} from "../src/index.ts";

export const CHAT = "d19b0f7e-97bb-45d7-8206-324a62386dd9";
export const TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const START_TOKEN = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
export const PROMPT = "SECRET prompt about payroll.xlsx";
export const REGISTRATION = "11111111-1111-4111-8111-111111111111";
export const SENDER_SECRET = "s".repeat(43);

// ----- The chats (T3's in the fork) -----

interface Message {
  readonly id: string;
  readonly conversation: string;
  working: boolean;
  readonly turn: string;
}

/**
 * The chat state of a Rust test fixture, answered the way the Rust store's queries answered it
 * (`visible_conversations`, `owned_activity`, `muted_notification_conversations`,
 * `owning_project_conversation`, `chat_notification_level`, `live_activity_thread_label`).
 */
export class FakeChats {
  /** Conversations shown in Chats, with their Project label; `archived` hides one. */
  readonly conversations = new Map<string, { archived: boolean; title: string; project: string }>();
  readonly levels = new Map<string, ChatNotificationLevel>();
  readonly messages: Message[] = [];
  /** Child task → its verified parent Project conversation. */
  readonly parents = new Map<string, string>();
  /** Pending approvals: id → the conversation it routes to (`""` before one is routed). */
  readonly approvals = new Map<string, { conversation: string; pending: boolean }>();
  readonly questions: Array<{ conversation: string; expiresAtMs: number; pending: boolean }> = [];
  readonly listeners = new Set<() => void>();
  private seq = 0;

  /** `publish_event`: one host event, which wakes the loop. */
  publishEvent(): void {
    for (const listener of this.listeners) listener();
  }

  conversation(id: string, title = "Synthetic work", project = "project"): void {
    this.conversations.set(id, { archived: false, title, project });
  }

  /** `insert_message` + `update_message_delivery(.., "accepted_by_codex" | "streaming", ..)`. */
  ownedTurn(conversation: string, turn: string): Message {
    this.seq += 1;
    const message: Message = { id: `message-${this.seq}`, conversation, working: true, turn };
    this.messages.push(message);
    return message;
  }

  question(conversation: string, expiresAtMs: number): void {
    this.questions.push({ conversation, expiresAtMs, pending: true });
  }

  readonly layer: Layer.Layer<ChatActivity, never, LiveActivityStore.LiveActivityStore> = layerFor(this);
}

/** `FakeChats` as the `ChatActivity` seam. */
function layerFor(chats: FakeChats): Layer.Layer<ChatActivity, never, LiveActivityStore.LiveActivityStore> {
  return Layer.effect(
    ChatActivity,
    Effect.gen(function* () {
      const store = yield* LiveActivityStore.LiveActivityStore;
      const visible = (): ReadonlyArray<string> =>
        [...chats.conversations].filter(([, value]) => !value.archived).map(([id]) => id);
      return ChatActivity.of({
        visibleConversations: Effect.sync(visible),
        mutedNotificationConversations: Effect.sync(() =>
          [...chats.levels].filter(([, level]) => level === "mute").map(([id]) => id),
        ),
        chatNotificationLevel: Effect.fn("FakeChats.chatNotificationLevel")(function* (conversation: string) {
          return Option.fromNullishOr(chats.levels.get(conversation));
        }),
        ownedActivity: Effect.fn("FakeChats.ownedActivity")(function* (nowMs: number) {
          return yield* Effect.sync((): OwnedActivity => {
            const running: string[] = [];
            const working = [...new Set(chats.messages.filter((m) => m.working).map((m) => m.conversation))].sort();
            for (const conversation of working) {
              const top = chats.parents.get(conversation) ?? conversation;
              if (!running.includes(top)) running.push(top);
            }
            return {
              running,
              approvals: [...chats.approvals.values()].filter((a) => a.pending).map((a) => a.conversation),
              questions: [
                ...new Set(
                  chats.questions.filter((q) => q.pending && q.expiresAtMs > nowMs).map((q) => q.conversation),
                ),
              ],
            };
          });
        }),
        owningProjectConversation: Effect.fn("FakeChats.owningProjectConversation")(function* (conversation: string) {
          return Option.fromNullishOr(chats.parents.get(conversation));
        }),
        liveActivityThreadLabel: Effect.fn("FakeChats.liveActivityThreadLabel")(function* (conversation: string) {
          const found = chats.conversations.get(conversation);
          return found === undefined ? Option.none() : Option.some([found.title, found.project] as const);
        }),
        newestOwnedOutcome: store.newestOwnedOutcome.pipe(Effect.mapError(() => chatError)),
        latestOwnedOutcome: Effect.fn("FakeChats.latestOwnedOutcome")(function* (conversation: string) {
          return yield* store.latestOwnedOutcome(conversation).pipe(Effect.mapError(() => chatError));
        }),
        changes: Stream.callback<void>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const listener = () => void Queue.offerUnsafe(queue, undefined);
              chats.listeners.add(listener);
              return listener;
            }),
            (listener) => Effect.sync(() => chats.listeners.delete(listener)),
          ),
        ),
      });
    }),
  );
}

const chatError = new ChatActivityError({ operation: "outcome" });

// ----- The push Worker -----

interface Waiter {
  readonly test: (body: unknown) => boolean;
  readonly resolve: () => void;
}

/** crates/wonderd/src/live_activity_tests.rs FakeWorker: records each request, answers with `status`. */
export class FakeWorker {
  endpoint = "";
  /** Row reports (`.../activity`), as `{"rows":[...]}`. */
  requests: unknown[] = [];
  /** The registration each report came to, in order. */
  registrations: string[] = [];
  /** The phone's forwarded word (`.../activity-state`). */
  states: unknown[] = [];
  status = 200;
  /** The JSON a report is answered with. */
  reply: unknown = { stored: true };
  stateReply: unknown = { registered: true };
  /** When each report arrived (`performance.now()`). */
  received: number[] = [];
  /** A request whose bearer token was not the sender secret (the Rust handler asserts it). */
  wrongAuthorization = 0;
  private waiters: Waiter[] = [];
  private server: NodeHttp.Server | undefined;

  /** Resolves when a report matching `test` has arrived (at once if one has). */
  reportArrives(test: (body: unknown) => boolean): Promise<void> {
    if (this.requests.some(test)) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ test, resolve }));
  }

  async start(): Promise<void> {
    this.server = NodeHttp.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const match = /^\/v1\/registrations\/([^/]+)\/(activity|activity-state)$/.exec(request.url ?? "");
        if (request.method !== "POST" || match === null) {
          response.writeHead(404).end();
          return;
        }
        if (request.headers.authorization !== `Bearer ${SENDER_SECRET}`) this.wrongAuthorization += 1;
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        let answer: unknown;
        if (match[2] === "activity") {
          this.received.push(performance.now());
          this.requests.push(body);
          this.registrations.push(decodeURIComponent(match[1]!));
          answer = this.reply;
          const ready = this.waiters.filter((waiter) => waiter.test(body));
          this.waiters = this.waiters.filter((waiter) => !waiter.test(body));
          for (const waiter of ready) waiter.resolve();
        } else {
          this.states.push(body);
          answer = this.stateReply;
        }
        response.writeHead(this.status, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address() as { port: number };
    this.endpoint = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }
}

/** `take`: the reports since the last take. */
export function take(worker: FakeWorker): unknown[] {
  if (worker.wrongAuthorization > 0) throw new Error("a report did not carry the sender secret");
  const taken = worker.requests;
  worker.requests = [];
  return taken;
}

/** The statuses of a report's rows, in order. */
export function statuses(body: unknown): string[] {
  const rows = (body as { rows: Array<{ status: string }> }).rows;
  return rows.map((row) => row.status);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every key the Worker may receive; anything else could carry text. */
export function assertPrivate(body: unknown, hostInstallationId: string): void {
  const object = body as Record<string, unknown>;
  if (JSON.stringify(Object.keys(object).sort()) !== JSON.stringify(["rows"])) {
    throw new Error(`unexpected keys in ${JSON.stringify(body)}`);
  }
  for (const row of object.rows as Array<Record<string, unknown>>) {
    const fields = Object.keys(row).sort();
    if (JSON.stringify(fields) !== JSON.stringify(["project", "routeId", "startedAt", "status", "title"])) {
      throw new Error(`unexpected row fields in ${JSON.stringify(body)}`);
    }
    if (!UUID.test(row.routeId as string)) throw new Error(`route is not a UUID: ${JSON.stringify(row)}`);
  }
  const text = JSON.stringify(body);
  for (const secret of [CHAT, "SECRET", "payroll", hostInstallationId, "codex", "claude", "Codex", "Claude"]) {
    if (text.includes(secret)) throw new Error(`${secret} in ${text}`);
  }
}

// ----- The host -----

export interface Fixture {
  readonly host: TestHost;
  readonly chats: FakeChats;
  readonly hub: Hub;
  readonly worker: FakeWorker;
  /** Runs an effect with the host's services plus this module's hub and chats. */
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, TestServices | LiveActivityHub | ChatActivity | HttpClient.HttpClient>,
  ) => Promise<A>;
  readonly close: () => Promise<void>;
}

/**
 * `crate::ingestion::tests::fixture()` + `fake_worker()`: a host with the owner device and the
 * Project thread `CHAT`, and a local Worker (not registered until `paired`). `loop` starts the
 * module's loop (`spawn`) with the host.
 */
export async function fixture(
  options: {
    readonly loop?: boolean;
    /** Chat activity other than the `FakeChats` (which the fixture then still returns, unused). */
    readonly chats?: Layer.Layer<ChatActivity, never, LiveActivityStore.LiveActivityStore>;
  } = {},
): Promise<Fixture> {
  const chats = new FakeChats();
  chats.conversation(CHAT, "Fixture chat", "Project");
  const activity = options.chats ?? chats.layer;
  const hub = new Hub({ milestones: true });
  const host = await makeTestHost({
    modules: [layerWith({ chats: activity, hub, loop: options.loop ?? false })],
  });
  const worker = new FakeWorker();
  await worker.start();
  const services = Layer.mergeAll(
    Layer.succeed(LiveActivityHub, LiveActivityHub.of(hub)),
    activity,
    FetchHttpClient.layer,
  );
  const run: Fixture["run"] = (effect) => host.run(Effect.provide(effect, services));
  await run(
    Effect.gen(function* () {
      const devices = yield* Devices.DeviceStore;
      yield* devices.upsertOwnerDevice("owner", "Owner", "{}", "now");
    }),
  );
  return {
    host,
    chats,
    hub,
    worker,
    run,
    close: async () => {
      await host.close();
      await worker.close();
    },
  };
}

/** `crate::projects::tests::handoff_fixture()`: Project `project` with its running chat `project-chat`. */
export async function handoffFixture(): Promise<Fixture> {
  const made = await fixture();
  made.chats.conversation("project-chat", "Project chat", "project");
  made.chats.ownedTurn("project-chat", "turn");
  return made;
}

/** `paired`: the owner's phone registered for pushes with the Worker. */
export async function paired(made: Fixture, device = "owner", registration = REGISTRATION): Promise<void> {
  await made.run(
    Effect.gen(function* () {
      const push = yield* Push.PushStore;
      yield* push.registerPush(device, registration, made.worker.endpoint, SENDER_SECRET);
    }),
  );
}

/**
 * `finish`: the harness confirmed the turn (`update_message_delivery`) and its final
 * `message_state` event was published (`publish_message_state`), which wakes the loop.
 */
export async function finish(made: Fixture, message: Message, outcome: string): Promise<void> {
  message.working = false;
  const state = outcome === "completed" ? "completed" : outcome === "failed" ? "failed" : "interrupted";
  const id = NodeCrypto.randomUUID();
  const payload = JSON.stringify({
    conversationId: message.conversation,
    event: { type: "message_state", data: { messageId: message.id, state } },
  });
  await made.run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO cupola_events (event_id, host_epoch, sequence, occurred_at, payload_json) VALUES (${id}, 'epoch', (SELECT COALESCE(MAX(sequence),0)+1 FROM cupola_events), 'now', ${payload})`;
    }),
  );
  made.chats.publishEvent();
}

// ----- Signing (the `p256` crate in the Rust test) -----

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/** `SigningKey::from_slice(&[byte; 32])` and its public JWK. */
export function signingKey(byte: number): {
  readonly key: NodeCrypto.KeyObject;
  readonly jwk: { kty: string; crv: string; x: string; y: string };
} {
  const scalar = Buffer.alloc(32, byte);
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.setPrivateKey(scalar);
  const point = ecdh.getPublicKey();
  const jwk = { kty: "EC", crv: "P-256", x: base64url(point.subarray(1, 33)), y: base64url(point.subarray(33, 65)) };
  const key = NodeCrypto.createPrivateKey({ key: { ...jwk, d: base64url(scalar) }, format: "jwk" });
  return { key, jwk };
}

/** `key.sign(bytes)`: ECDSA P-256/SHA-256, raw `r || s`, URL-safe base64 without padding. */
export function sign(key: NodeCrypto.KeyObject, bytes: Uint8Array): string {
  return base64url(NodeCrypto.sign("sha256", bytes, { key, dsaEncoding: "ieee-p1363" }));
}
