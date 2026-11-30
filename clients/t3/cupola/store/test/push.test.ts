/**
 * crates/wonder-store/src/push.rs `mod tests`. Each test carries its Rust name.
 *
 * The Rust fixture also seeds two Project threads ("parent", "other"); chats are T3's, so here they
 * are only conversation ids. Rust's `append_event` belongs to the sync family: events are seeded
 * with its INSERT, as `HostEventEnvelope` serializes them.
 */
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { DeviceStore } from "../src/Devices.ts";
import {
  AGENT_NOTIFY_LIMIT,
  type PushDelivery,
  PushStore,
  excerpt,
  notificationCommand,
  notificationOptionQuestion,
  notificationQuestion,
  plainReply,
} from "../src/Push.ts";
import { layerFile, layerMemory } from "../src/testing.ts";
import { count, temporaryDatabase } from "./helpers.ts";

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Rust `store_at`: two phones, each with notifications on. */
const seed = Effect.gen(function* () {
  const devices = yield* DeviceStore;
  const store = yield* PushStore;
  for (const id of ["phone-a", "phone-b"]) {
    yield* devices.upsertOwnerDevice(id, id, "{}", "now");
  }
  yield* store.registerPush("phone-a", "a", "https://push.test", "secret-a");
  yield* store.registerPush("phone-b", "b", "https://push.test", "secret-b");
  return store;
});

/** Rust `event()`: a completed reply in "parent", as serde writes the envelope. */
const event = (overrides: Json = {}): Json => ({
  eventId: SecureRandom.uuidV4Unsafe(),
  hostEpoch: "epoch",
  sequence: 1,
  occurredAt: "now",
  requestId: null,
  deviceId: null,
  conversationId: "parent",
  messageId: null,
  threadId: null,
  turnId: null,
  itemId: null,
  approvalId: null,
  event: { type: "message_state", data: { state: "completed" } },
  ...overrides,
});

const messageState = (state: string): Json => ({ type: "message_state", data: { state } });

const serialize = (value: Json): string => JSON.stringify(value);

/** The INSERT of crates/wonder-store/src/lib.rs `append_event` (its replay pruning is not here). */
const appendEvent = Effect.fn("appendEvent")(function* (value: Json) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO cupola_events (event_id, host_epoch, sequence, occurred_at, payload_json) VALUES (${String(value.eventId)}, ${String(value.hostEpoch)}, ${Number(value.sequence)}, ${String(value.occurredAt)}, ${serialize(value)}) ON CONFLICT(event_id) DO NOTHING`;
});

/** The database's own clock in ms: presence is compared with `unixepoch('subsec')` in SQL. */
const nowMs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly now: number;
  }>`SELECT CAST(unixepoch('subsec')*1000 AS INTEGER) AS now`;
  return rows[0]!.now;
});

const some = <A>(value: Option.Option<A>): A => Option.getOrThrow(value);

const nextDelivery = Effect.gen(function* () {
  const store = yield* PushStore;
  return some(yield* store.nextPush);
});

/** Pending deliveries' conversations, oldest first (Rust `sent`). */
const sent = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly conversation_id: string;
  }>`SELECT conversation_id FROM cupola_push_outbox WHERE state='pending' ORDER BY rowid`;
  return rows.map((row) => row.conversation_id);
});

const fresh = () => Layer.fresh(layerMemory);

describe("push (crates/wonder-store/src/push.rs)", () => {
  it.effect("push_intent_is_atomic_and_routes_are_device_scoped", () =>
    Effect.gen(function* () {
      const store = yield* seed;
      const devices = yield* DeviceStore;
      const sql = yield* SqlClient.SqlClient;
      const first = event();
      const rolledBack = yield* Effect.exit(
        sql.withTransaction(appendEvent(first).pipe(Effect.andThen(Effect.fail("rollback")))),
      );
      assert.strictEqual(rolledBack._tag, "Failure");
      assert.strictEqual(yield* count("cupola_push_intents"), 0);
      yield* appendEvent(first);
      yield* appendEvent(first);
      yield* store.distributePush;
      yield* store.distributePush;
      assert.strictEqual(yield* count("cupola_push_outbox"), 2);
      const delivery = yield* nextDelivery;
      const owner = delivery.registrationId === "a" ? "phone-a" : "phone-b";
      const other = owner === "phone-a" ? "phone-b" : "phone-a";
      assert.deepStrictEqual(
        yield* store.pushRoute(owner, delivery.routeId),
        Option.some("parent"),
      );
      assert.isTrue(Option.isNone(yield* store.pushRoute(other, delivery.routeId)));
      yield* devices.revokeOwnerDevice(owner, "later");
      assert.isTrue(Option.isNone(yield* store.pushRoute(owner, delivery.routeId)));
      const refused = yield* Effect.exit(
        store.registerPush(owner, "new", "https://push.test", "secret"),
      );
      assert.strictEqual(refused._tag, "Failure");
      assert.strictEqual(some(yield* store.nextPushRevocation).id, delivery.registrationId);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Rust runs this for each chat notification level and adds a question, an approval and a child
  // task's completion. Levels, questions, approvals and child tasks are chat tables: what is kept
  // is the finished and failed replies of the default level reaching the outbox with their kinds.
  it.effect("chat_notification_levels_filter_finished_failed_question_and_approval", () =>
    Effect.gen(function* () {
      const store = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* store.revokePush("phone-b");
      for (const [index, state] of ["completed", "failed"].entries()) {
        yield* appendEvent(event({ sequence: index + 1, event: messageState(state) }));
      }
      yield* store.distributePush;
      const kinds = yield* sql<{
        readonly kind: string;
      }>`SELECT kind FROM cupola_push_outbox WHERE state='pending' ORDER BY rowid`;
      assert.deepStrictEqual(
        kinds.map((row) => row.kind),
        ["completed", "attention"],
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("turn_outcomes_choose_the_push_kind", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const cases: ReadonlyArray<readonly [string, string | null, string | null]> = [
        ["completed", "turn", "completed"],
        ["failed", "turn", "attention"],
        ["interrupted", "turn", null],
        // A turn that ended with an outcome Wonder cannot read.
        ["uncertain", "turn", "attention"],
        // A send whose delivery is unknown has no turn and stays quiet.
        ["uncertain", null, null],
      ];
      for (const [index, [state, turn, kind]] of cases.entries()) {
        const value = event({ sequence: index + 1, turnId: turn, event: messageState(state) });
        yield* appendEvent(value);
        const saved = yield* sql<{
          readonly kind: string;
        }>`SELECT kind FROM cupola_push_intents WHERE source_key=${String(value.eventId)}`;
        assert.strictEqual(saved[0]?.kind ?? null, kind, `${state} ${turn}`);
      }
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("push_rotation_keeps_routes_and_revokes_old_capability", () =>
    Effect.gen(function* () {
      const store = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* appendEvent(event());
      yield* store.distributePush;
      const routes = yield* sql<{
        readonly route_id: string;
      }>`SELECT route_id FROM cupola_push_outbox WHERE registration_id='a'`;
      const route = routes[0]!.route_id;
      yield* store.registerPush("phone-a", "new-a", "https://push.test", "new-secret");
      assert.strictEqual(some(yield* store.nextPushRevocation).id, "a");
      yield* store.finishPushRevocation("a");
      assert.deepStrictEqual(yield* store.pushRoute("phone-a", route), Option.some("parent"));
      const hijack = yield* Effect.exit(
        store.registerPush("phone-b", "new-a", "https://push.test", "hijack"),
      );
      assert.strictEqual(hijack._tag, "Failure");
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("revoked_registration_cannot_be_reactivated_or_replace_current_registration", () =>
    Effect.gen(function* () {
      const store = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* store.revokePush("phone-a");
      yield* store.registerPush("phone-a", "new", "https://push.test", "new-secret");
      const reactivated = yield* Effect.exit(
        store.registerPush("phone-a", "a", "https://push.test", "secret-a"),
      );
      assert.strictEqual(reactivated._tag, "Failure");
      const active = yield* sql<{
        readonly id: string;
      }>`SELECT id FROM cupola_push_registrations WHERE device_id='phone-a' AND revoked=0`;
      assert.deepStrictEqual(active, [{ id: "new" }]);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("push_registration_retirement_persists_and_cancels_only_its_deliveries", () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      const { attempt, registration } = yield* Effect.gen(function* () {
        const store = yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* appendEvent(event());
        yield* appendEvent(event({ sequence: 2 }));
        yield* store.distributePush;
        const delivery = yield* nextDelivery;
        const registration = delivery.registrationId;
        const attempt = some(yield* store.beginPushAttempt(delivery));
        yield* store.retirePushRegistration(attempt);
        yield* store.retirePushRegistration(attempt);
        const outcomes = yield* sql<{
          readonly attempts: number;
          readonly state: string;
        }>`SELECT attempts,state FROM cupola_push_outbox WHERE registration_id=${registration} ORDER BY attempts DESC`;
        assert.deepStrictEqual(outcomes, [
          { attempts: 1, state: "failed" },
          { attempts: 0, state: "cancelled" },
        ]);
        assert.strictEqual(
          yield* count(
            "cupola_push_outbox",
            `registration_id!='${registration}' AND state='pending' AND attempts=0`,
          ),
          2,
        );
        // A stale transient completion cannot resurrect the retired delivery.
        yield* store.finishPushAttempt(attempt, "pending");
        return { attempt, registration };
      }).pipe(Effect.provide(layerFile(filename)));
      assert.strictEqual(attempt.registrationId, registration);
      yield* Effect.gen(function* () {
        const store = yield* PushStore;
        const sql = yield* SqlClient.SqlClient;
        const retired = yield* sql<{
          readonly revoked: number;
        }>`SELECT revoked FROM cupola_push_registrations WHERE id=${registration}`;
        assert.deepStrictEqual(retired, [{ revoked: 1 }]);
        assert.notStrictEqual((yield* nextDelivery).registrationId, registration);
        yield* appendEvent(event({ sequence: 3 }));
        yield* store.distributePush;
        assert.strictEqual(
          yield* count(
            "cupola_push_outbox",
            `registration_id='${registration}' AND state='pending'`,
          ),
          0,
        );
        const device = registration === "a" ? "phone-a" : "phone-b";
        const old = yield* Effect.exit(
          store.registerPush(device, registration, "https://push.test", "old-secret"),
        );
        assert.strictEqual(old._tag, "Failure");
        yield* store.registerPush(device, "replacement", "https://push.test", "new-secret");
        const active = yield* sql<{
          readonly id: string;
        }>`SELECT id FROM cupola_push_registrations WHERE device_id=${device} AND revoked=0`;
        assert.deepStrictEqual(active, [{ id: "replacement" }]);
      }).pipe(Effect.provide(layerFile(filename)));
    }).pipe(Effect.scoped),
  );

  it.effect("push_registration_retirement_cannot_disable_a_replacement_capability", () =>
    Effect.gen(function* () {
      for (const changed of ["id", "endpoint", "secret"]) {
        yield* Effect.gen(function* () {
          const store = yield* seed;
          const sql = yield* SqlClient.SqlClient;
          yield* store.revokePush("phone-b");
          yield* appendEvent(event());
          yield* store.distributePush;
          const delivery = yield* nextDelivery;
          const attempt = some(yield* store.beginPushAttempt(delivery));
          const id = changed === "id" ? "new-a" : "a";
          const endpoint = changed === "endpoint" ? "https://new.push.test" : "https://push.test";
          const secret = changed === "secret" ? "new-secret" : "secret-a";
          yield* store.registerPush("phone-a", id, endpoint, secret);
          // This HTTP response belongs to the previous capability.
          yield* store.retirePushRegistration(attempt);
          const active = yield* sql<{
            readonly id: string;
            readonly endpoint: string;
            readonly sender_secret: string;
          }>`SELECT id,endpoint,sender_secret FROM cupola_push_registrations WHERE device_id='phone-a' AND revoked=0`;
          assert.deepStrictEqual(active, [{ id, endpoint, sender_secret: secret }], changed);
        }).pipe(Effect.provide(fresh()));
      }
    }),
  );

  it.effect("push_claims_have_a_lease_and_bounded_retries", () =>
    Effect.gen(function* () {
      const store = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* store.revokePush("phone-b");
      yield* appendEvent(event());
      yield* store.distributePush;
      for (let expected = 1; expected <= 5; expected++) {
        const delivery = yield* nextDelivery;
        assert.strictEqual(delivery.attempts, expected - 1);
        assert.isTrue(Option.isNone(yield* store.nextPush));
        const attempt = some(yield* store.beginPushAttempt(delivery));
        assert.strictEqual(attempt.attempts, expected);
        const stored = yield* sql<{
          readonly attempts: number;
          readonly remaining: number;
        }>`SELECT attempts,next_attempt-unixepoch() AS remaining FROM cupola_push_outbox WHERE id=${attempt.id}`;
        assert.strictEqual(stored[0]!.attempts, expected);
        const backoff = 60 * (1 << expected);
        assert.isTrue(stored[0]!.remaining >= backoff - 1 && stored[0]!.remaining <= backoff);
        assert.isTrue(Option.isNone(yield* store.nextPush));
        yield* store.finishPushAttempt(attempt, "pending");
        yield* sql`UPDATE cupola_push_outbox SET next_attempt=0`;
      }
      assert.isTrue(Option.isNone(yield* store.nextPush));
      const stored = yield* sql<{
        readonly attempts: number;
        readonly state: string;
      }>`SELECT attempts,state FROM cupola_push_outbox`;
      assert.deepStrictEqual(stored, [{ attempts: 5, state: "failed" }]);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("push_claims_recover_across_restart_without_reusing_stale_ownership", () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      const claimed = yield* Effect.gen(function* () {
        const store = yield* seed;
        yield* store.revokePush("phone-b");
        yield* appendEvent(event());
        yield* store.distributePush;
        const stale = yield* nextDelivery;
        assert.strictEqual(stale.attempts, 0);
        return stale;
      }).pipe(Effect.provide(layerFile(filename)));
      const attempt = yield* Effect.gen(function* () {
        const store = yield* PushStore;
        const sql = yield* SqlClient.SqlClient;
        assert.isTrue(Option.isNone(yield* store.nextPush), "restart preserves the lease");
        // Advance the persisted and observed deadline together to model elapsed
        // time without sleeping a minute. The replacement gets a later token.
        const advanced = yield* sql<{
          readonly next_attempt: number;
        }>`UPDATE cupola_push_outbox SET next_attempt=unixepoch()-1 RETURNING next_attempt`;
        const stale: PushDelivery = { ...claimed, claimUntil: advanced[0]!.next_attempt };
        const [first, second] = yield* Effect.all([store.nextPush, store.nextPush], {
          concurrency: "unbounded",
        });
        const candidates = [first, second].flatMap((candidate) => Option.toArray(candidate));
        assert.strictEqual(
          candidates.length,
          1,
          "only one concurrent worker owns the replacement",
        );
        const replacement = candidates[0]!;
        assert.strictEqual(replacement.attempts, 0);
        yield* store.finishPushClaim(stale, "cancelled");
        assert.isTrue(Option.isNone(yield* store.beginPushAttempt(stale)));
        const attempt = some(yield* store.beginPushAttempt(replacement));
        assert.strictEqual(attempt.attempts, 1);
        return attempt;
      }).pipe(Effect.provide(layerFile(filename)));
      yield* Effect.gen(function* () {
        const store = yield* PushStore;
        const sql = yield* SqlClient.SqlClient;
        assert.isTrue(
          Option.isNone(yield* store.nextPush),
          "an interrupted send retains backoff",
        );
        const stored = yield* sql<{
          readonly attempts: number;
          readonly state: string;
          readonly remaining: number;
        }>`SELECT attempts,state,next_attempt-unixepoch() AS remaining FROM cupola_push_outbox`;
        assert.strictEqual(stored[0]!.attempts, 1);
        assert.strictEqual(stored[0]!.state, "pending");
        assert.isTrue(stored[0]!.remaining >= 1 && stored[0]!.remaining <= 120);
        yield* sql`UPDATE cupola_push_outbox SET next_attempt=unixepoch()-1`;
        const replacement = yield* nextDelivery;
        yield* store.finishPushAttempt(attempt, "delivered");
        const second = some(yield* store.beginPushAttempt(replacement));
        assert.strictEqual(second.attempts, 2);
      }).pipe(Effect.provide(layerFile(filename)));
    }).pipe(Effect.scoped),
  );

  // Rust also checks that `push_preview` gives a preview after the claim, and has a "mute" case
  // (a chat's notification level cancels its pending deliveries). Previews and levels read chat
  // tables, so those two are left out.
  it.effect("push_admission_rechecks_claimed_registration_intent_and_row", () =>
    Effect.gen(function* () {
      for (const testCase of [
        "registration",
        "device",
        "rotation",
        "credentials",
        "withdrawn",
        "expired",
        "foreground",
        "lease",
      ]) {
        yield* Effect.gen(function* () {
          const store = yield* seed;
          const devices = yield* DeviceStore;
          const sql = yield* SqlClient.SqlClient;
          yield* store.revokePush("phone-b");
          yield* store.enqueueExternalPush(
            "codex:admission:completed",
            "parent",
            "completed",
            Option.some("Private reply"),
          );
          yield* store.distributePush;
          const delivery = yield* nextDelivery;
          switch (testCase) {
            case "registration":
              yield* store.revokePush("phone-a");
              break;
            case "device":
              assert.isTrue(yield* devices.revokeOwnerDevice("phone-a", "later"));
              break;
            case "rotation":
              yield* store.registerPush("phone-a", "new", "https://push.test", "new-secret");
              break;
            case "credentials":
              yield* store.registerPush("phone-a", "a", "https://push.test", "new-secret");
              break;
            case "withdrawn":
              yield* store.withdrawExternalPush("codex:admission:completed");
              break;
            case "expired":
              yield* sql`UPDATE cupola_push_outbox SET created_at=unixepoch()-86401`;
              break;
            case "foreground": {
              const now = yield* nowMs;
              yield* store.pushPresence("phone-a", true, Option.some("parent"), now, now);
              // Leaving the conversation must not revive its unsent push.
              yield* store.pushPresence("phone-a", false, Option.none(), now + 1, now + 1);
              break;
            }
            default:
              yield* sql`UPDATE cupola_push_outbox SET next_attempt=unixepoch()-1`;
          }
          assert.isTrue(Option.isNone(yield* store.beginPushAttempt(delivery)), testCase);
          const stored = yield* sql<{
            readonly attempts: number;
            readonly state: string;
          }>`SELECT attempts,state FROM cupola_push_outbox WHERE id=${delivery.id}`;
          assert.strictEqual(stored[0]!.attempts, 0, testCase);
          const expected = ["registration", "device", "rotation", "withdrawn"].includes(testCase)
            ? "cancelled"
            : testCase === "foreground"
              ? "suppressed"
              : "pending";
          assert.strictEqual(stored[0]!.state, expected, testCase);
        }).pipe(Effect.provide(fresh()));
      }
    }),
  );

  it.effect(
    "foreground_arrivals_stay_suppressed_after_background_and_other_devices_receive",
    () =>
      Effect.gen(function* () {
        const store = yield* seed;
        const now = yield* nowMs;
        yield* store.pushPresence("phone-a", true, Option.none(), now, now);
        yield* appendEvent(event());
        yield* store.pushPresence("phone-a", false, Option.none(), now + 1, now + 1);
        // A delayed heartbeat must not undo the newer background transition.
        yield* store.pushPresence("phone-a", true, Option.none(), now, now + 2);
        yield* store.distributePush;
        const delivery = yield* nextDelivery;
        assert.strictEqual(delivery.registrationId, "b");
        assert.isTrue(Option.isNone(yield* store.nextPush));
        yield* appendEvent(event({ sequence: 2 }));
        yield* store.distributePush;
        assert.strictEqual(yield* count("cupola_push_outbox", "registration_id='a'"), 1);
      }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("only_the_conversation_open_on_screen_stays_quiet", () =>
    Effect.gen(function* () {
      const store = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* store.revokePush("phone-b");
      const now = yield* nowMs;
      const completed = (sequence: number, conversation: string) =>
        event({ sequence, conversationId: conversation });
      // Reading "parent": its reply stays quiet, another chat's does not.
      yield* store.pushPresence("phone-a", true, Option.some("parent"), now, now);
      yield* appendEvent(completed(1, "parent"));
      yield* appendEvent(completed(2, "other"));
      yield* store.distributePush;
      assert.deepStrictEqual(yield* sent, ["other"]);
      const first = yield* nextDelivery;
      assert.strictEqual(first.conversationId, "other");
      assert.strictEqual(first.attempts, 0);
      // Opening "other" after the claim but before admission keeps it quiet too.
      yield* store.pushPresence("phone-a", true, Option.some("other"), now + 1, now + 1);
      assert.isTrue(Option.isNone(yield* store.beginPushAttempt(first)));
      const counters = yield* sql<{
        readonly attempts: number;
      }>`SELECT attempts FROM cupola_push_outbox`;
      assert.isTrue(counters.every((row) => row.attempts === 0));
      // On the chat list ("") nothing is quiet.
      yield* store.pushPresence("phone-a", true, Option.some(""), now + 2, now + 2);
      yield* appendEvent(completed(3, "parent"));
      yield* store.distributePush;
      assert.deepStrictEqual(yield* sent, ["parent"]);
      const second = yield* nextDelivery;
      const attempt = some(yield* store.beginPushAttempt(second));
      assert.strictEqual(attempt.attempts, 1);
      yield* store.finishPushAttempt(attempt, "delivered");
      // An older phone (no conversation) keeps everything quiet while in
      // front, as before, including what arrives after it leaves.
      yield* store.pushPresence("phone-a", true, Option.none(), now + 3, now + 3);
      assert.deepStrictEqual(yield* sent, []);
      yield* appendEvent(completed(4, "other"));
      yield* store.pushPresence("phone-a", false, Option.none(), now + 4, now + 4);
      yield* store.distributePush;
      assert.deepStrictEqual(yield* sent, []);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("foreground_cancels_inflight_claims_and_crashed_presence_expires", () =>
    Effect.gen(function* () {
      const store = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* store.revokePush("phone-b");
      yield* appendEvent(event());
      yield* store.distributePush;
      const delivery = yield* nextDelivery;
      assert.strictEqual(delivery.attempts, 0);
      const now = yield* nowMs;
      yield* store.pushPresence("phone-a", true, Option.none(), now, now);
      assert.isTrue(Option.isNone(yield* store.beginPushAttempt(delivery)));
      const counters = yield* sql<{
        readonly attempts: number;
      }>`SELECT attempts FROM cupola_push_outbox`;
      assert.isTrue(counters.every((row) => row.attempts === 0));
      yield* sql`UPDATE cupola_push_presence SET foreground_until_ms=0`;
      yield* appendEvent(event({ sequence: 2 }));
      yield* store.distributePush;
      const next = yield* nextDelivery;
      const attempt = some(yield* store.beginPushAttempt(next));
      assert.strictEqual(attempt.attempts, 1);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Formatting removes only well-formed markup: words, code contents and
  // stray symbols survive, and a reply made only of markup keeps its text.
  it("plain_reply_keeps_words_and_literal_symbols", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        "Use **bold**, __strong__, *it*, _em_ and ~~old~~.",
        "Use bold, strong, it, em and old.",
      ],
      ["A ``code with ` tick`` span", "A code with ` tick span"],
      ["Escaped \\*stars\\* and \\# hash", "Escaped *stars* and # hash"],
      ["![chart](a.png) and <https://example.com>", "chart and https://example.com"],
      ["Unclosed **bold and `tick and [link](", "Unclosed **bold and `tick and [link]("],
      // Literal text is never rewritten: indented code, a heading's
      // own # and a paragraph's indented continuation.
      ["## Learn C#\n### Done ###\n# F# #", "Learn C#\nDone\nF#"],
      [
        "Run this:\n\n    cargo test **all**\n\tmake *x*\n\nThen _check_.",
        "Run this:\n\ncargo test **all**\nmake *x*\n\nThen check.",
      ],
      [
        "A **long**\n    *continued* line\n- item\n\n    more **text**",
        "A long\ncontinued line\n• item\n\nmore text",
      ],
      ["1. First\n2. Second\n* * *\n+ Third", "1. First\n2. Second\n• Third"],
      ["| Name | Result |\n|---|:-:|\n| `a` | **ok** |", "Name · Result\na · ok"],
      ["~~~\n# not a heading\n~~~", "# not a heading"],
      ["Price is 5*3 and a_b_c", "Price is 5*3 and a_b_c"],
      ["---", "---"],
    ];
    for (const [markdown, plain] of cases) {
      assert.strictEqual(plainReply(markdown), plain, markdown);
    }
    // Bounded: very long input does constant-bounded work and stays text.
    assert.strictEqual(plainReply("*".repeat(100_000)), "*".repeat(4000));
  });

  // Rust reads every title and body through `push_preview`, which needs the chat's name and so is
  // not in this store. Kept: each outside turn or prompt is recorded once, with its reply text,
  // goes out once in order, and nothing is recorded while no phone has notifications on.
  it.effect("work_done_outside_wonder_notifies_once_with_its_reply", () =>
    Effect.gen(function* () {
      const store = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* store.revokePush("phone-b");
      for (let index = 0; index < 2; index++) {
        yield* store.enqueueExternalPush(
          "claude:s1:7:completed",
          "parent",
          "completed",
          Option.some("All done."),
        );
      }
      yield* store.enqueueExternalPush("claude:s1:9:attention", "parent", "attention", Option.none());
      yield* store.distributePush;
      const completed = yield* nextDelivery;
      assert.strictEqual(completed.kind, "completed");
      // The body Rust's preview shows is the stored reply.
      const body = yield* sql<{
        readonly preview_body: string | null;
      }>`SELECT preview_body FROM cupola_push_intents WHERE source_key=${completed.sourceKey}`;
      assert.deepStrictEqual(body, [{ preview_body: "All done." }]);
      const first = some(yield* store.beginPushAttempt(completed));
      yield* store.finishPushAttempt(first, "delivered");
      const attention = yield* nextDelivery;
      assert.strictEqual(attention.sourceKey, "external:claude:s1:9:attention");
      const second = some(yield* store.beginPushAttempt(attention));
      yield* store.finishPushAttempt(second, "delivered");
      assert.isTrue(Option.isNone(yield* store.nextPush));
      // A turn that failed or whose process quit on the Mac says so.
      for (const key of ["codex:t:u:failed", "claude:s1:10:ended"]) {
        yield* store.enqueueExternalPush(key, "parent", "attention", Option.none());
        yield* store.distributePush;
        const ended = yield* nextDelivery;
        assert.strictEqual(ended.sourceKey, `external:${key}`);
        const attempt = some(yield* store.beginPushAttempt(ended));
        yield* store.finishPushAttempt(attempt, "delivered");
      }
      // Nothing is recorded while no phone has notifications on.
      yield* store.revokePush("phone-a");
      assert.isFalse(
        yield* store.enqueueExternalPush("codex:t:u:completed", "parent", "completed", Option.none()),
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  // The Rust test goes on to store the question as a pending approval and read it back through
  // `push_preview`; approvals are a chat table, so the parser's own cases are what is kept.
  it("notification_question_preserves_complete_single_choice_form", () => {
    const question: Json = {
      id: "tone:0",
      header: "Tone",
      question: "  Which tone?  ",
      isOther: true,
      isSecret: false,
      options: [
        { label: "Brief", description: "One paragraph" },
        { label: "Detailed", description: null },
      ],
    };
    const params: Json = {
      _wonderSupportsQuestionReply: true,
      isBlocking: true,
      threadId: "thread",
      turnId: "turn",
      itemId: "question",
      questions: [question],
    };
    const parsed = some(notificationQuestion(params));
    assert.strictEqual(parsed.id, "tone:0");
    assert.strictEqual(parsed.body, "Tone\n  Which tone?  \nBrief: One paragraph\nDetailed");
    const fields: ReadonlyArray<readonly [string, unknown]> = [
      ["isOther", false],
      ["isOther", null],
      ["isSecret", true],
      ["isSecret", "false"],
      ["multiSelect", true],
      ["multiSelect", "false"],
      ["question", "x".repeat(301)],
      ["question", "First\nHidden"],
      ["question", "Text\u{202e}hidden"],
      ["header", "x".repeat(81)],
      ["id", ""],
      ["id", "a b"],
      ["id", "x".repeat(257)],
      ["futureConsent", "context"],
      ["options", [{ label: "A", description: "x".repeat(161) }]],
      ["options", [{ label: "A", image: "required" }]],
      [
        "options",
        [{ label: "x".repeat(120) }, { label: "y".repeat(120) }, { label: "z".repeat(120) }],
      ],
    ];
    for (const [field, value] of fields) {
      const changed = { ...params, questions: [{ ...question, [field]: value }] };
      assert.isTrue(Option.isNone(notificationQuestion(changed)), `${field}: ${String(value)}`);
    }
    const changes: ReadonlyArray<Json> = [
      { _wonderSupportsQuestionReply: false },
      { threadId: "" },
      { turnId: "a b" },
      { itemId: null },
      { isBlocking: "false" },
      { kind: "unknown" },
      { questions: [] },
      { futureForm: {} },
      { _wonderQuestionIncomplete: true },
      { questions: [question, question] },
    ];
    for (const change of changes) {
      assert.isTrue(
        Option.isNone(notificationQuestion({ ...params, ...change })),
        JSON.stringify(change),
      );
    }
  });

  it("notification_question_options_are_never_truncated", () => {
    const form = (question: Json): Json => ({
      _wonderSupportsQuestionReply: true,
      isBlocking: true,
      threadId: "thread",
      turnId: "turn",
      itemId: "question",
      questions: [question],
    });
    const base: Json = { id: "q", question: "Which option?", isOther: true };
    const unicode = form({
      ...base,
      options: [{ label: "👩‍👩‍👧 Family", description: "日本語の説明" }],
    });
    assert.strictEqual(some(notificationOptionQuestion(unicode)).options[0]!.label, "👩‍👩‍👧 Family");
    const duplicate = form({ ...base, options: [{ label: "Same" }, { label: "Same" }] });
    assert.isTrue(Option.isNone(notificationOptionQuestion(duplicate)));
    assert.isTrue(
      Option.isSome(notificationQuestion(duplicate)),
      "The legacy text-reply projection keeps its original contract",
    );
    for (const size of [1, 2, 3, 4, 5, 9, 32]) {
      const options = Array.from({ length: size }, (_, index) => ({
        label: `Option ${index}`,
        description: "Details",
      }));
      const params = form({ ...base, options });
      const question = some(notificationOptionQuestion(params));
      assert.strictEqual(question.options.length, size);
      assert.strictEqual(question.options.at(-1)!.label, `Option ${size - 1}`);
      assert.strictEqual(question.body, "Which option?");
      if (size > 4) {
        assert.isTrue(
          Option.isNone(notificationQuestion(params)),
          "The legacy API capability must not expand",
        );
      }
      const multi = form({ ...base, options, multiSelect: true });
      assert.isTrue(Option.isNone(notificationOptionQuestion(multi)));
    }
  });

  // Contract: notification actions keep their one-time authority even when
  // OpenCode offers remembered alternatives; incomplete consent stays in-app.
  // Rust stores each case as a pending approval and checks `push_preview` and `notification_command`
  // on it. Approvals and previews are chat tables: every case is kept for `notification_command`,
  // given the approval the store would have returned.
  it("notification_commands_require_complete_simple_consent", () => {
    const approval = (changed: Json, method = "item/commandExecution/requestApproval") => ({
      state: "pending",
      method,
      paramsJson: JSON.stringify(changed),
      actionNonce: "nonce",
    });
    const params: Json = {
      threadId: "opencode-thread",
      turnId: "turn",
      reason: "Install dependencies?",
      command: "npm ci",
      cwd: "/workspace/project",
      kind: "command",
    };
    const allow = { opencodePermission: { optionId: "allow-rule", kind: "allow_always" } };
    const deny = { opencodePermission: { optionId: "deny-rule", kind: "reject_always" } };
    const opencode: Json = {
      ...params,
      agentFamily: "opencode",
      availableDecisions: ["accept", "decline", allow, deny, "cancel"],
    };
    const cases: Array<readonly [string, Json, boolean]> = [
      ["default one-time choices", params, true],
      ["typed denial", { ...params, supportsDenyMessage: true }, true],
      ["OpenCode remembered alternatives", opencode, true],
    ];
    const accepted: ReadonlyArray<readonly [string, unknown]> = [
      ["session", ["accept", "acceptForSession", "decline", "cancel"]],
      ["allow rule", ["accept", "decline", allow, "cancel"]],
      ["deny rule", ["accept", "decline", deny]],
      [
        "same kind distinct IDs",
        [
          "accept",
          "decline",
          deny,
          { opencodePermission: { optionId: "other-deny", kind: "reject_always" } },
        ],
      ],
    ];
    for (const [label, choices] of accepted) {
      cases.push([label, { ...opencode, availableDecisions: choices }, true]);
    }
    // Exercise both old simple consent and the new structured alternatives
    // against the same content guards.
    const guards: ReadonlyArray<readonly [string, unknown]> = [
      ["command", "x".repeat(121)],
      ["command", "echo first\necho hidden"],
      ["command", "echo \u{202e}hidden"],
      ["cwd", null],
      ["cwd", "x".repeat(101)],
      ["reason", "x".repeat(161)],
      ["kind", "writeStdin"],
      ["kind", "tool"],
      ["kind", null],
      ["environmentId", "remote"],
      ["questions", [{ isSecret: true }]],
      ["changes", []],
      ["additionalPermissions", { network: { enabled: true } }],
      ["availableDecisions", ["accept", "cancel"]],
      ["availableDecisions", ["decline", "cancel"]],
      ["availableDecisions", ["accept", "decline", { unknown: {} }]],
      ["futureConsentDetail", "must be reviewed"],
    ];
    for (const [baseLabel, base] of [
      ["simple", params],
      ["OpenCode", opencode],
    ] as const) {
      for (const [field, value] of guards) {
        cases.push([`${baseLabel}: ${field}`, { ...base, [field]: value }, false]);
      }
    }
    const malformed: ReadonlyArray<unknown> = [
      { opencodePermission: { optionId: "", kind: "allow_always" } },
      { opencodePermission: { optionId: "  ", kind: "allow_always" } },
      { opencodePermission: { optionId: 42, kind: "allow_always" } },
      { opencodePermission: { kind: "allow_always" } },
      { opencodePermission: { optionId: "rule" } },
      { opencodePermission: { optionId: "rule", kind: null } },
      { opencodePermission: { optionId: "rule", kind: "unknown" } },
      { opencodePermission: { optionId: "rule", kind: "allow_once" } },
      { opencodePermission: { optionId: "rule", kind: "allow_always", permissions: true } },
      { opencodePermission: { optionId: "rule", kind: "reject_always" }, other: true },
      { opencodePermission: "rule" },
      { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["*"] } },
      { applyNetworkPolicyAmendment: { network_policy_amendment: {} } },
      null,
    ];
    for (const choice of malformed) {
      cases.push([
        `malformed or richer choice: ${JSON.stringify(choice)}`,
        { ...opencode, availableDecisions: ["accept", "decline", choice] },
        false,
      ]);
    }
    const ambiguous: ReadonlyArray<unknown> = [
      [allow, deny, "cancel"],
      ["accept", allow, deny],
      ["decline", allow, deny],
      ["accept", "decline", allow, allow],
      [
        "accept",
        "decline",
        allow,
        { opencodePermission: { optionId: "allow-rule", kind: "reject_always" } },
      ],
      { accept: true, decline: true },
    ];
    for (const choices of ambiguous) {
      cases.push([
        `missing or ambiguous choices: ${JSON.stringify(choices)}`,
        { ...opencode, availableDecisions: choices },
        false,
      ]);
    }
    for (const family of ["codex", "claude", null]) {
      cases.push([
        `foreign or missing provider: ${String(family)}`,
        { ...opencode, agentFamily: family },
        false,
      ]);
    }
    // Cursor uses the same one-time notification contract with its own
    // advertised remembered choices. Reuse every guard.
    const cursorCases = cases
      .filter(([, changed]) => changed.agentFamily === "opencode")
      .map(([label, changed, actionable]) => {
        const choices = changed.availableDecisions;
        const renamed = Array.isArray(choices)
          ? choices.map((choice: unknown) => {
              if (!isRecord(choice) || !Object.hasOwn(choice, "opencodePermission")) return choice;
              const { opencodePermission, ...rest } = choice;
              return { ...rest, acpPermission: opencodePermission };
            })
          : choices;
        const cursor: Json = { ...changed, agentFamily: "cursor", availableDecisions: renamed };
        return [`Cursor: ${label}`, cursor, actionable] as const;
      });
    cases.push(...cursorCases);
    cases.push(["Cursor rejects OpenCode choices", { ...opencode, agentFamily: "cursor" }, false]);
    cases.push([
      "OpenCode rejects Cursor choices",
      {
        ...opencode,
        availableDecisions: [
          "accept",
          "decline",
          { acpPermission: { optionId: "rule", kind: "allow_always" } },
        ],
      },
      false,
    ]);
    assert.strictEqual(cases.length, 108);
    for (const [label, changed, actionable] of cases) {
      const command = notificationCommand(approval(changed));
      assert.strictEqual(Option.isSome(command), actionable, label);
      if (Option.isSome(command)) {
        assert.strictEqual(
          command.value,
          "Install dependencies?\nnpm ci\n/workspace/project",
          label,
        );
      }
    }
    for (const method of [
      "item/fileChange/requestApproval",
      "item/tool/requestUserInput",
      "mcpServer/elicitation/request",
    ]) {
      assert.isTrue(Option.isNone(notificationCommand(approval(opencode, method))), method);
    }
    for (const state of ["resolving", "resolved"]) {
      assert.isTrue(Option.isNone(notificationCommand({ ...approval(params), state })), state);
    }
  });

  // Rust serializes a `PushPreview` holding `u64::MAX`; the preview type is not in this store, so
  // the same fields are written as JSON here, with the 20 digits of `u64::MAX` counted by hand.
  it("preview_excerpt_bounds_unicode_and_json_escaping", () => {
    const value = excerpt('🦀"\n'.repeat(1000), 1000);
    assert.isTrue(Buffer.byteLength(value) <= 1003);
    const serialized = JSON.stringify({
      title: excerpt('"'.repeat(200), 160),
      body: value,
      conversationId: "thread",
      readThrough: { hostEpoch: "e".repeat(64), sequence: 0 },
    });
    assert.isTrue(Buffer.byteLength(serialized) - 1 + "18446744073709551615".length < 2400);
  });

  // Not a Rust test: wonderd's notify tool covers these outcomes through its own tests.
  it.effect("an agent's notification is queued once, coalesced while unsent, then rate limited", () =>
    Effect.gen(function* () {
      const devices = yield* DeviceStore;
      const store = yield* PushStore;
      const sql = yield* SqlClient.SqlClient;
      const notify = (request: string, dedupeKey: string, body = "Body") =>
        store.enqueueAgentNotification({
          conversationId: "parent",
          clientRequestId: request,
          dedupeKey,
          title: "Title",
          body,
          open: { kind: "file", fileId: "file-1", conversationId: "parent" },
        });
      yield* devices.upsertOwnerDevice("phone-a", "phone-a", "{}", "now");
      assert.strictEqual(yield* notify("r0", "build"), "NoPhone");
      assert.strictEqual(yield* count("cupola_push_intents"), 0);
      yield* store.registerPush("phone-a", "a", "https://push.test", "secret-a");
      assert.strictEqual(yield* notify("r1", "build"), "Queued");
      // A retry of the same request answers as before and records nothing.
      assert.strictEqual(yield* notify("r1", "build", "Retried"), "Queued");
      assert.strictEqual(yield* count("cupola_push_intents"), 1);
      // The same key while the first still waits: its content is replaced, nothing new is sent.
      assert.strictEqual(yield* notify("r2", "build", "Newer"), "Coalesced");
      assert.strictEqual(yield* notify("r2", "build", "Newer"), "Coalesced");
      const stored = yield* sql<{
        readonly source_key: string;
        readonly preview_body: string;
        readonly distributed: number;
      }>`SELECT source_key,preview_body,distributed FROM cupola_push_intents ORDER BY id`;
      assert.deepStrictEqual(stored, [
        {
          source_key: "notify:parent:r1",
          preview_body:
            '{"title":"Title","body":"Newer","dedupeKey":"build","open":{"kind":"file","fileId":"file-1","conversationId":"parent"},"state":"queued"}',
          distributed: 0,
        },
        {
          source_key: "notify:parent:r2",
          preview_body:
            '{"title":"Title","body":"Newer","dedupeKey":"build","open":{"kind":"file","fileId":"file-1","conversationId":"parent"},"state":"coalesced"}',
          distributed: 1,
        },
      ]);
      // Once it has gone out, the same key is news again.
      yield* store.distributePush;
      const delivery = yield* nextDelivery;
      const attempt = some(yield* store.beginPushAttempt(delivery));
      yield* store.finishPushAttempt(attempt, "delivered");
      assert.strictEqual(yield* notify("r3", "build"), "Queued");
      assert.strictEqual(yield* notify("r4", "other"), "Queued");
      assert.strictEqual(AGENT_NOTIFY_LIMIT, 3);
      assert.strictEqual(yield* notify("r5", "third"), "RateLimited");
      assert.strictEqual(yield* count("cupola_push_intents"), 4);
      // Another chat has its own allowance.
      assert.strictEqual(
        yield* store.enqueueAgentNotification({
          conversationId: "other",
          clientRequestId: "r1",
          dedupeKey: "build",
          title: "Title",
          body: "Body",
          open: { kind: "thread" },
        }),
        "Queued",
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: the preview key belongs to an active registration of that device only.
  it.effect("a preview key is stored only for the device's active registration", () =>
    Effect.gen(function* () {
      const store = yield* seed;
      assert.isTrue(yield* store.pushEnabled);
      yield* store.registerPushPreview("phone-a", "a", "key-a");
      assert.deepStrictEqual(
        (yield* Effect.flip(store.registerPushPreview("phone-b", "a", "key")))._tag,
        "StoreRowNotFoundError",
      );
      yield* appendEvent(event());
      yield* store.distributePush;
      const keys = new Map<string, Option.Option<string>>();
      for (let index = 0; index < 2; index++) {
        const delivery = yield* nextDelivery;
        keys.set(delivery.registrationId, delivery.previewKey);
      }
      assert.deepStrictEqual(keys.get("a"), Option.some("key-a"));
      assert.deepStrictEqual(keys.get("b"), Option.none());
      yield* store.revokePush("phone-a");
      yield* store.revokePush("phone-b");
      assert.isFalse(yield* store.pushEnabled);
      assert.deepStrictEqual(
        (yield* Effect.flip(store.registerPushPreview("phone-a", "a", "key")))._tag,
        "StoreRowNotFoundError",
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: the schema's own refusals (0071's CHECK and unique indexes).
  it.effect("the push tables refuse an unknown kind and a second active registration", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const kind = yield* Effect.exit(
        sql`INSERT INTO cupola_push_intents(source_key,conversation_id,kind) VALUES('k','parent','other')`,
      );
      assert.strictEqual(kind._tag, "Failure");
      const second = yield* Effect.exit(
        sql`INSERT INTO cupola_push_registrations(id,device_id,endpoint,sender_secret) VALUES('a2','phone-a','e','s')`,
      );
      assert.strictEqual(second._tag, "Failure");
    }).pipe(Effect.provide(layerMemory)),
  );
});
