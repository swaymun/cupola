/**
 * The signaling tests of the Rust host, each under its Rust name: the tests of `supervisor_tests`
 * in crates/wonderd/src/computer_sessions.rs (up to
 * `identity_valid_frame_metadata_is_required_to_observe_the_first_frame`) whose subject is the
 * signaling relay: the poll's clipboard relay, the binding check, the bounds, and the signaling
 * state the answers are read from. The state itself lives in `computer-sessions`.
 */
import { desiredMediaState, type SignalingCandidate, SignalingState } from "@cupola/module-computer-sessions/signalingState";
import { frameMetadataMatchesSession } from "@cupola/module-computer-sessions/supervisor";
import * as Wire from "@cupola/module-computer-sessions/wire";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import {
  device,
  fakeHelper,
  fixture,
  type Fixture,
  type Reply,
  reply,
  request,
  session,
  type StoredComputerSession,
  storedSession,
} from "../../computer-sessions/test/support.ts";
import {
  answer,
  assertHttpContract,
  control,
  param,
  playHelper,
} from "../../computer-sessions/test/supportControl.ts";
import { signalPoll } from "../src/index.ts";

const TIMEOUT = 120_000;

/** supervisor_tests `poll_clipboard` */
async function pollClipboard(
  fx: Fixture,
  stored: StoredComputerSession,
  deviceId: string,
  subscription: string | null,
): Promise<Reply> {
  const answered = reply(
    await fx.run(
      signalPoll(
        fx.state,
        device(deviceId),
        stored.id,
        request(Wire.SignalingPollRequest, {
          generation: stored.generation,
          conversationId: stored.conversationId,
          hostInstallationId: stored.hostInstallationId,
          clipboardSubscriptionId: subscription,
          clipboardCursor: 0,
        }),
      ),
    ),
  );
  if (answered.status === 200) assertHttpContract("computerSignalingResponse", answered.json);
  return answered;
}

const binding = (
  generation: bigint,
  conversationId: string,
  hostInstallationId: string,
): Wire.SignalingBinding => ({ generation, conversationId, hostInstallationId, peerRevision: undefined });

describe("crates/wonderd/src/computer_sessions.rs supervisor_tests (signaling)", () => {
  it("clipboard_poll_is_ephemeral_owner_bound_and_forwards_stop", { timeout: TIMEOUT }, async () => {
    const fx = await fixture();
    try {
      const state = fx.state;
      const create = session({ hostInstallationId: state.hostInstallationId, state: "live" });
      const stored = await fx.run(state.store.insertComputerSession(create));
      const signaling = new SignalingState();
      signaling.clipboardCapable = true;
      const fake = fakeHelper(state, { sessionId: create.id, ownerDeviceId: create.ownerDeviceId }, { signaling });
      const owner = create.ownerDeviceId;
      const denied = await pollClipboard(fx, stored, "other", "device");
      assert.strictEqual(denied.status, 404);
      // Without any subscription, polls never wait on the helper.
      const idle = await pollClipboard(fx, stored, owner, null);
      assert.strictEqual(idle.status, 200);
      assert.isFalse(Object.hasOwn(idle.json, "clipboard"));
      assert.isUndefined(fake.requests.tryRecv());

      // Subscribe, stop, an idle poll (skipped), then a helper failure.
      const script: Array<readonly [subscription: string | null, fails: boolean]> = [
        ["device", false],
        [null, false],
        ["device", true],
      ];
      const worker = playHelper(fake.requests, (queued) => {
        const step = script.shift();
        if (step === undefined) return assert.fail("an unexpected clipboard poll");
        const [subscription, fails] = step;
        const command = control(queued, "missing clipboard poll");
        assert.strictEqual(command.method, "clipboard.poll");
        assert.strictEqual(param(command, "subscriptionID") ?? null, subscription);
        if (fails) {
          command.response.send(Result.fail("computer helper did not acknowledge the request"));
        } else {
          answer(command, {
            subscriptionID: subscription,
            sequence: 1,
            status: subscription === null ? "off" : "watching",
            ...(subscription === null ? {} : { text: "private relay fixture" }),
          });
        }
        return script.length === 0 ? true : undefined;
      });
      const watching = await pollClipboard(fx, stored, owner, "device");
      assert.strictEqual(watching.json.clipboard.text, "private relay fixture");
      const stopped = await pollClipboard(fx, stored, owner, null);
      assert.strictEqual(stopped.json.clipboard.status, "off");
      assert.isFalse(Object.hasOwn(stopped.json.clipboard, "text"));
      const skipped = await pollClipboard(fx, stored, owner, null);
      assert.isFalse(Object.hasOwn(skipped.json, "clipboard"));
      // A timeout is transient: the phone must not be told to update its Mac.
      const failed = await pollClipboard(fx, stored, owner, "device");
      assert.strictEqual(failed.json.clipboard.status, "unavailable");
      assert.strictEqual(failed.json.clipboard.subscriptionId, "device");
      assert.isFalse(Object.hasOwn(failed.json.clipboard, "text"));
      assert.isTrue(await worker.done);

      // Negotiation still pending is transient; a helper without the capability omits the field.
      // Neither calls the helper.
      const pending: ReadonlyArray<readonly [capable: boolean | undefined, expected: string | undefined]> = [
        [undefined, "unavailable"],
        [false, undefined],
      ];
      for (const [capable, expected] of pending) {
        signaling.clipboardCapable = capable;
        const value = await pollClipboard(fx, stored, owner, "device");
        assert.strictEqual(value.json.clipboard?.status, expected);
        assert.isUndefined(fake.requests.tryRecv());
      }

      // Clipboard contents never enter durable session storage.
      const after = Option.getOrThrow(await fx.run(state.store.computerSession(stored.id)));
      assert.strictEqual(after.updatedAt, stored.updatedAt);
      assert.isTrue(Option.isNone(after.failureReason));
      assert.deepStrictEqual(await fx.run(state.sync.eventsForConversation(stored.conversationId)), []);
    } finally {
      await fx.close();
    }
  });

  it("signaling_binding_hides_wrong_host_or_conversation_and_conflicts_stale_generation", () => {
    const stored = storedSession();
    const wrongHost = binding(3n, "conversation", "other-host");
    assert.strictEqual(Wire.signalBindingError(stored, wrongHost)?.status, 404);
    const wrongConversation = binding(3n, "other-conversation", "host");
    assert.strictEqual(Wire.signalBindingError(stored, wrongConversation)?.status, 404);
    const stale = binding(2n, "conversation", "host");
    assert.strictEqual(Wire.signalBindingError(stored, stale)?.status, 409);
    const current = binding(3n, "conversation", "host");
    assert.isUndefined(Wire.signalBindingError(stored, current));
  });

  it("signaling_bounds_reject_oversized_or_wrong_m_line_values", () => {
    const base: Wire.SignalingCandidateRequest = {
      binding: binding(1n, "conversation", "host"),
      sequence: 1n,
      candidate: "candidate:host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "ufrag",
    };
    assert.isTrue(Wire.validIceCandidate(base));
    assert.isFalse(Wire.validIceCandidate({ ...base, candidate: "candidate:host", sdpMLineIndex: 0x7fff_ffff + 1 }));
    const oversized = `v=0\na=${"x".repeat(Wire.MAX_SIGNALING_SDP_BYTES)} `;
    assert.isFalse(Wire.validSdp(oversized));
    assert.isFalse(Wire.validSignalingText("x".repeat(129), 128));
    assert.isFalse(Wire.validSignalingText("bad\ntext", 128));
  });

  it("signaling_answer_and_candidate_idempotency_is_reusable_after_rollback", () => {
    const signaling = new SignalingState();
    signaling.offer = { type: "offer", sdp: "v=0\na=x" };
    assert.deepStrictEqual(signaling.reserveAnswer("v=0\na=answer"), Result.succeed(true));
    assert.deepStrictEqual(
      signaling.reserveAnswer("v=0\na=answer"),
      Result.fail("computer answer is still being applied"),
    );
    assert.isTrue(Result.isFailure(signaling.reserveAnswer("v=0\na=other")));
    signaling.rollbackAnswer("v=0\na=answer");
    assert.deepStrictEqual(signaling.reserveAnswer("v=0\na=other"), Result.succeed(true));
    signaling.commitAnswer("v=0\na=other");
    assert.deepStrictEqual(signaling.reserveAnswer("v=0\na=other"), Result.succeed(false));

    const candidate: SignalingCandidate = {
      sequence: 1,
      candidate: "candidate:host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "ufrag",
    };
    assert.deepStrictEqual(signaling.reserveCandidate({ ...candidate }), Result.succeed(true));
    assert.deepStrictEqual(
      signaling.reserveCandidate({ ...candidate }),
      Result.fail("computer ICE candidate is still being applied"),
    );
    signaling.rollbackCandidate(1);
    assert.deepStrictEqual(signaling.reserveCandidate({ ...candidate }), Result.succeed(true));
    signaling.commitCandidate(1);
    assert.strictEqual(signaling.remoteCandidates.size, 1);
    assert.deepStrictEqual(signaling.reserveCandidate(candidate), Result.succeed(false));
  });

  it("signaling_state_requires_capture_and_encrypted_peer_for_live", () => {
    const signaling = new SignalingState();
    signaling.captureState = "ready";
    assert.strictEqual(signaling.publicState(), "preparing");
    signaling.captureState = "capturing";
    assert.strictEqual(desiredMediaState(signaling)[0], "preparing");
    signaling.peerState = "connected";
    assert.strictEqual(signaling.publicState(), "preparing");
    assert.strictEqual(desiredMediaState(signaling)[0], "preparing");
    signaling.firstFrameObserved = true;
    assert.strictEqual(signaling.publicState(), "live");
    assert.strictEqual(desiredMediaState(signaling)[0], "live");
    // A dropped connection may come back: not live, not failed.
    signaling.peerState = "disconnected";
    signaling.peerInterruptedSince = 1;
    assert.strictEqual(signaling.publicState(), "reconnecting");
    assert.deepStrictEqual([...desiredMediaState(signaling)], ["preparing", undefined]);
    // Only the supervisor's grace timer makes it final.
    signaling.failureReason = "peer_connection_disconnected";
    assert.strictEqual(signaling.publicState(), "failed");
    assert.strictEqual(desiredMediaState(signaling)[0], "failed");
    signaling.clearEphemeral("closed");
    assert.isUndefined(signaling.peerInterruptedSince);
    assert.isUndefined(signaling.offer);
    assert.strictEqual(signaling.localCandidates.length, 0);
    assert.strictEqual(signaling.remoteCandidates.size, 0);
    assert.strictEqual(signaling.remoteCandidatesPending.size, 0);
    assert.isFalse(signaling.firstFrameObserved);
  });

  it("identity_valid_frame_metadata_is_required_to_observe_the_first_frame", () => {
    const stored = storedSession();
    const wrong = {
      sessionId: "other-session",
      generation: stored.generation,
      sourceWidth: 3024,
      sourceHeight: 1964,
      scale: 2.0,
    };
    assert.isFalse(frameMetadataMatchesSession(wrong, stored));

    const valid = {
      sessionId: stored.id,
      generation: stored.generation,
      sourceWidth: 3024,
      sourceHeight: 1964,
      scale: 2.0,
    };
    assert.isTrue(frameMetadataMatchesSession(valid, stored));
  });
});
