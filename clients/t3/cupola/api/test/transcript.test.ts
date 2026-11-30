/**
 * crates/wonder-api/src/pairing.rs `mod tests`. Each test carries its Rust name.
 */
import { assert, describe, it } from "@effect/vitest";

import {
  type ActionTranscript,
  actionTranscriptToBytes,
  canonicalActionTranscript,
  canonicalChallengeTranscript,
  type ChallengeTranscript,
  challengeTranscriptToBytes,
} from "../src/transcript.ts";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

// crates/wonder-api/src/pairing.rs tests::fixture
const fixture = (): ChallengeTranscript => ({
  deviceId: "device-01",
  challengeId: "challenge-01",
  nonce: "nonce-01",
  origin: "https://wonder.example.ts.net",
  hostInstallationId: "install-1",
  issuedAtMs: 1_000n,
  expiresAtMs: 61_000n,
});

describe("transcripts (crates/wonder-api/src/pairing.rs)", () => {
  it("transcript_bytes_are_deterministic_and_lf_delimited", () => {
    const transcript = fixture();
    const expected = utf8(
      "wonder-session-v1\n" +
        "device-01\n" +
        "challenge-01\n" +
        "nonce-01\n" +
        "https://wonder.example.ts.net\n" +
        "install-1\n" +
        "1000\n" +
        "61000",
    );

    assert.deepStrictEqual(canonicalChallengeTranscript(transcript), expected);
    assert.deepStrictEqual(challengeTranscriptToBytes(transcript), expected);
    assert.notStrictEqual(expected[expected.length - 1], 0x0a);
  });

  it("action_transcript_is_domain_separated_and_ordered", () => {
    const transcript: ActionTranscript = {
      action: "approval.resolve",
      target: "/api/v1/approvals/approval-1/resolve",
      bodySha256: "body-hash",
      actionNonce: "nonce-1",
      sessionBinding: "session-1",
      deviceId: "device-01",
      hostInstallationId: "install-1",
      issuedAtMs: 1_000n,
      expectedState: "pending",
    };
    const expected = utf8(
      "wonder-action-v1\napproval.resolve\n/api/v1/approvals/approval-1/resolve\nbody-hash\nnonce-1\nsession-1\ndevice-01\ninstall-1\n1000\npending",
    );
    assert.deepStrictEqual(canonicalActionTranscript(transcript), expected);
    assert.deepStrictEqual(actionTranscriptToBytes(transcript), expected);
  });
});
