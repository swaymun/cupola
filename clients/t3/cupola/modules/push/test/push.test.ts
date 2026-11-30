// @effect-diagnostics globalDate:off -- a phone reports presence with its own wall clock.
// @effect-diagnostics nodeBuiltinImport:off -- the fixture files, and AES-256-GCM as the phone opens a preview.
/**
 * crates/wonderd/src/push.rs `mod tests`, each test under its Rust name.
 * `presence_requires_a_device_signature_and_rejects_replay_and_tampering` is in the presence
 * module's tests, where its route is.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeRegistration } from "../src/delivery.ts";
import { encryptPreview, type PushPreview, previewPlaintext } from "../src/preview.ts";
import { layerFetch } from "../src/transport.ts";
import {
  claimNext,
  CONVERSATION,
  disconnectingService,
  fakeSendService,
  fakeStatusService,
  fixture,
  nextIsNone,
  queuedPush,
} from "./helpers.ts";
import { validateHttpContract } from "./httpContract.ts";

const REPOSITORY = NodePath.resolve(import.meta.dirname, "../../../../../..");
const readFixture = (name: string): Record<string, unknown> =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(REPOSITORY, "packages/protocol/fixtures", name), "utf8"));

interface Stored {
  readonly attempts: number;
  readonly state: string;
}

describe("crates/wonderd/src/push.rs mod tests", () => {
  it("mute_rechecks_a_prepared_push_before_transport", async () => {
    const made = await queuedPush("https://push.invalid");
    try {
      const delivery = await claimNext(made);
      assert.isTrue(Option.isSome(await made.host.run(made.delivery.deliveryPreview(delivery))));
      made.sources.muted.add(delivery.conversationId);
      assert.isTrue(Option.isNone(await made.host.run(made.delivery.deliveryPreview(delivery))));
      assert.isTrue(Option.isNone(await made.host.run(made.delivery.beginPushAttempt(delivery))));
    } finally {
      await made.host.close();
    }
  });

  // A missing/invalid Worker registration ends the capability, including other queued
  // notifications, rather than failing just this delivery.
  it("gone_push_registration_retires_all_queued_deliveries", async () => {
    const service = await fakeSendService(410);
    const made = await queuedPush(service.endpoint);
    try {
      await made.host.run(
        Effect.gen(function* () {
          yield* made.store.enqueueExternalPush(
            "codex:another:completed",
            CONVERSATION,
            "completed",
            Option.some("Another private reply"),
          );
          yield* made.store.distributePush;
        }),
      );
      await made.host.run(made.delivery.deliverPush(await claimNext(made)));
      const registrations = await made.rows<{ readonly revoked: number }>(
        "SELECT revoked FROM cupola_push_registrations WHERE id='local'",
      );
      assert.strictEqual(registrations[0]?.revoked, 1, "HTTP 410 must retire the registration, not just the delivery");
      assert.isFalse(await made.host.run(made.store.pushEnabled));
      assert.isTrue(await nextIsNone(made));
      const revocation = await made.host.run(made.store.nextPushRevocation);
      assert.strictEqual(Option.getOrUndefined(revocation)?.id, "local");
      const outcomes = await made.rows<Stored>("SELECT attempts,state FROM cupola_push_outbox ORDER BY attempts DESC");
      assert.deepStrictEqual(
        outcomes.map((row) => [row.attempts, row.state]),
        [
          [1, "failed"],
          [0, "cancelled"],
        ],
      );
      assert.strictEqual(service.requests(), 1);
      assert.deepStrictEqual(service.problems, []);
    } finally {
      await made.host.close();
      await service.close();
    }
  });

  it("other_push_errors_preserve_the_registration_and_retry_policy", async () => {
    for (const [status, expected] of [
      [400, "failed"],
      [401, "failed"],
      [403, "failed"],
      [404, "failed"],
      [409, "failed"],
      [429, "pending"],
      [503, "pending"],
    ] as const) {
      const service = await fakeSendService(status);
      const made = await queuedPush(service.endpoint);
      try {
        await made.host.run(made.delivery.deliverPush(await claimNext(made)));
        const stored = await made.rows<Stored>("SELECT attempts,state FROM cupola_push_outbox");
        assert.deepStrictEqual([stored[0]?.attempts, stored[0]?.state], [1, expected], `HTTP ${status}`);
        assert.strictEqual(service.requests(), 1);
        assert.deepStrictEqual(service.problems, []);
        assert.isTrue(await made.host.run(made.store.pushEnabled), `HTTP ${status}`);
        assert.isTrue(await nextIsNone(made));
        assert.isTrue(Option.isNone(await made.host.run(made.store.nextPushRevocation)));
      } finally {
        await made.host.close();
        await service.close();
      }
    }
  });

  // Contract: local preparation failures must leave the five HTTP attempts available. This
  // exercises the real preview lookup and local HTTP boundary.
  it("pre_send_storage_failures_preserve_transport_budget", async () => {
    const service = await fakeSendService(503);
    const made = await queuedPush(service.endpoint);
    try {
      made.sources.unavailable = true;
      for (let round = 0; round < 5; round += 1) {
        await made.host.run(made.delivery.deliverPush(await claimNext(made)));
        assert.isTrue(await nextIsNone(made), "preparation failures must back off");
        await made.execute("UPDATE cupola_push_outbox SET next_attempt=0");
      }
      const before = await made.rows<Stored>("SELECT attempts,state FROM cupola_push_outbox");
      assert.strictEqual(service.requests(), 0);
      assert.deepStrictEqual([before[0]?.attempts, before[0]?.state], [0, "pending"]);
      made.sources.unavailable = false;
      for (let expected = 1; expected <= 5; expected += 1) {
        const claims = await made.host.run(
          Effect.all([made.store.nextPush, made.store.nextPush], { concurrency: 2 }),
        );
        const deliveries = claims.flatMap((claim) => (Option.isSome(claim) ? [claim.value] : []));
        assert.strictEqual(deliveries.length, 1, "concurrent workers must not duplicate a send");
        const delivery = deliveries[0]!;
        assert.strictEqual(delivery.attempts, expected - 1);
        await made.host.run(made.delivery.deliverPush(delivery));
        const stored = await made.rows<Stored & { readonly backoff: number }>(
          "SELECT attempts,state,next_attempt-unixepoch() AS backoff FROM cupola_push_outbox",
        );
        assert.strictEqual(service.requests(), expected);
        assert.strictEqual(stored[0]?.attempts, expected);
        assert.strictEqual(stored[0]?.state, expected === 5 ? "failed" : "pending");
        const backoff = stored[0]?.backoff ?? -1;
        assert.isTrue(backoff >= 60 * (1 << expected) - 1 && backoff <= 60 * (1 << expected), `backoff ${backoff}`);
        assert.isTrue(await nextIsNone(made));
        await made.execute("UPDATE cupola_push_outbox SET next_attempt=0");
      }
      assert.isTrue(await nextIsNone(made));
      assert.strictEqual(service.requests(), 5);
      assert.deepStrictEqual(service.problems, []);
    } finally {
      await made.host.close();
      await service.close();
    }
  });

  it("disconnected_http_requests_spend_exactly_five_attempts", async () => {
    const service = await disconnectingService();
    const made = await queuedPush(service.endpoint);
    try {
      for (let expected = 1; expected <= 5; expected += 1) {
        await made.host.run(made.delivery.deliverPush(await claimNext(made)));
        const stored = await made.rows<Stored>("SELECT attempts,state FROM cupola_push_outbox");
        assert.strictEqual(service.requests(), expected);
        assert.strictEqual(stored[0]?.attempts, expected);
        assert.strictEqual(stored[0]?.state, expected === 5 ? "failed" : "pending");
        assert.isTrue(await nextIsNone(made));
        await made.execute("UPDATE cupola_push_outbox SET next_attempt=0");
      }
      assert.isTrue(await nextIsNone(made));
      assert.strictEqual(service.requests(), 5);
      assert.deepStrictEqual(service.problems, []);
    } finally {
      await made.host.close();
      await service.close();
    }
  });

  it("post_claim_eligibility_controls_http_and_terminal_state", async () => {
    for (const scenario of ["foreground", "registration", "device", "withdrawn", "success"] as const) {
      const service = await fakeSendService(scenario === "success" ? 200 : 503);
      const made = await queuedPush(service.endpoint);
      try {
        const delivery = await claimNext(made);
        assert.isTrue(Option.isSome(await made.host.run(made.delivery.pushPreview(delivery))));
        const now = Date.now();
        if (scenario === "foreground") {
          await made.host.run(made.store.pushPresence("owner", true, Option.none(), now, now));
        } else if (scenario === "registration") {
          await made.host.run(made.store.revokePush("owner"));
        } else if (scenario === "device") {
          assert.isTrue(await made.host.run(made.devices.revokeOwnerDevice("owner", "later")));
        } else if (scenario === "withdrawn") {
          await made.host.run(made.store.withdrawExternalPush("codex:retry:completed"));
        }
        await made.host.run(made.delivery.deliverPush(delivery));
        const stored = await made.rows<Stored>("SELECT attempts,state FROM cupola_push_outbox");
        const expectedAttempts = scenario === "success" ? 1 : 0;
        assert.strictEqual(service.requests(), expectedAttempts, scenario);
        assert.strictEqual(stored[0]?.attempts, expectedAttempts, scenario);
        assert.strictEqual(
          stored[0]?.state,
          scenario === "foreground" ? "suppressed" : scenario === "success" ? "delivered" : "cancelled",
          scenario,
        );
        assert.isTrue(await nextIsNone(made));
        assert.deepStrictEqual(service.problems, []);
      } finally {
        await made.host.close();
        await service.close();
      }
    }
  });

  it("registers_pushes_only_under_an_account_bound_registration", async () => {
    const made = await fixture();
    const id = "11111111-1111-4111-8111-111111111111";
    const secret = "s".repeat(43);
    const reply: { status: number; body: unknown } = { status: 200, body: { id } };
    const service = await fakeStatusService(reply, secret);
    try {
      const registration = await made.host.run(makeRegistration.pipe(Effect.provide(layerFetch)));
      const register = () =>
        made.host.run(registration.storeVerifiedRegistration("owner", service.endpoint, id, secret, Option.none()));
      // Refused: a service without accounts, another registration's reply, an explicit
      // non-account answer, and a gone (signed-out) registration.
      for (const [status, body] of [
        [200, { id }],
        [200, { id: "22222222-2222-4222-8222-222222222222", account: true }],
        [200, { id, account: false }],
        [410, { error: "registration_gone" }],
        [401, { error: "sign_in_required" }],
      ] as const) {
        reply.status = status;
        reply.body = body;
        assert.strictEqual((await register()).status, 503);
        assert.isFalse(await made.host.run(made.store.pushEnabled));
      }
      reply.status = 200;
      reply.body = { id, account: true };
      assert.strictEqual((await register()).status, 200);
      assert.isTrue(await made.host.run(made.store.pushEnabled));
      assert.deepStrictEqual(service.problems, []);
    } finally {
      await made.host.close();
      await service.close();
    }
  });

  it("previews_interoperate_with_cryptokit_and_bind_the_recipient_and_route", () => {
    const fixtureFile = readFixture("push-preview-v1.json");
    const key = String(fixtureFile["key"]);
    const rawKey = Buffer.from(key, "base64url");
    const payload = fixtureFile["payload"] as Record<string, string>;
    const open = (sealed: string, aad: string): string => {
      const combined = Buffer.from(sealed, "base64url");
      const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", rawKey, combined.subarray(0, 12));
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(combined.subarray(combined.length - 16));
      return Buffer.concat([decipher.update(combined.subarray(12, combined.length - 16)), decipher.final()]).toString("utf8");
    };
    const aad = `wonder-push-v1\n${payload["registrationId"]}\n${payload["routeId"]}\n${payload["eventId"]}`;
    assert.strictEqual(open(String(payload["preview"]), aad), String(fixtureFile["plaintext"]));
    assert.throws(() => open(String(payload["preview"]), `${aad}other`));
    const preview: PushPreview = {
      title: "Chat",
      body: "Question?",
      conversationId: "thread",
      approval: Option.none(),
      question: Option.none(),
      readThrough: Option.none(),
      open: Option.none(),
    };
    const seal = (withKey: string) => encryptPreview(withKey, "registration", "route", "event", preview, "host");
    const first = Option.getOrThrow(seal(key));
    const second = Option.getOrThrow(seal(key));
    assert.notStrictEqual(first, second, "Each delivery attempt needs a fresh nonce");
    assert.isFalse(first.includes("Question"));
    assert.isTrue(Option.isNone(seal("bad-key")));
    // Not in the Rust test: what was sealed opens as the same JSON the Rust host writes.
    assert.strictEqual(open(first, "wonder-push-v1\nregistration\nroute\nevent"), previewPlaintext(preview, "host"));
    assert.strictEqual(
      previewPlaintext(preview, "host"),
      '{"body":"Question?","conversationId":"thread","hostInstallationId":"host","title":"Chat"}',
    );
  });

  it("push_fixture_matches_http_contract", () => {
    const fixtureFile = readFixture("push-v1.json");
    for (const definition of [
      "pushConfiguration",
      "pushRoute",
      "pushRegistration",
      "pushPresence",
      "pushLiveActivity",
      "pushLiveActivityReply",
    ]) {
      assert.deepStrictEqual(validateHttpContract(definition, fixtureFile[definition]), [], definition);
    }
    // Not in the Rust test: the check is not vacuous.
    assert.isNotEmpty(validateHttpContract("pushRoute", { conversationId: "" }));
    assert.isNotEmpty(validateHttpContract("pushPresence", { state: "asleep" }));
  });
});
