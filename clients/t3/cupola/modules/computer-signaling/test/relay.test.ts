/**
 * The signaling relay tests of the Rust host, each under its Rust name:
 * crates/wonderd/src/computer_sessions.rs `mod supervisor_tests`, the six whose subject is what
 * the host relays between the helper and the phone (the clipboard envelope, the stateless poll
 * cursor, helper signaling events, and Tailscale candidates ranked last). The other tests of that
 * module's second half are in cupola/modules/computer-sessions/test/supervisor.test.ts.
 */
import { Http, Serde } from "@cupola/module-rpc-core";
import { SignalingState, signalingSnapshot } from "@cupola/module-computer-sessions/signalingState";
import { applyHelperValueWithSignaling } from "@cupola/module-computer-sessions/supervisor";
import * as Wire from "@cupola/module-computer-sessions/wire";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  assertHttpContract,
  isValidContract,
} from "../../computer-sessions/test/httpContract.ts";
import {
  type Fixture,
  fixture,
  json,
  request,
  storedSession,
  tryRequest,
} from "../../computer-sessions/test/support.ts";

const fixtures: Array<Fixture> = [];

/** `crate::ingestion::tests::fixture()`; closed after the test. */
async function open(): Promise<Fixture> {
  const fx = await fixture();
  fixtures.push(fx);
  return fx;
}

afterEach(async () => {
  for (const fx of fixtures.splice(0)) await fx.close();
});

/** `serde_json::to_value(&snapshot)`: the response as the phone reads it. */
// oxlint-disable-next-line typescript/no-explicit-any -- test assertions index into arbitrary JSON, as `serde_json::Value` indexing does.
const wire = (value: Serde.Writable): any => JSON.parse(Serde.toStringOrdered(value));

/** supervisor_tests `candidate_priority` */
const candidatePriority = (candidate: string): number => Number(candidate.split(" ")[3]);

describe("computer_sessions.rs supervisor_tests: signaling relay", () => {
  it("clipboard_relay_accepts_only_bounded_text_for_the_current_subscription", () => {
    const value = { subscriptionID: "current", sequence: 3, status: "watching", text: "fixture" };
    const response = Wire.clipboardResponse(json(value), "current");
    assert.strictEqual(response?.text, "fixture");
    assert.isUndefined(Wire.clipboardResponse(json(value), "stale"));
    assert.isUndefined(Wire.clipboardResponse(json(value), undefined));
    // Two UTF-8 bytes each: one more than the byte limit allows.
    const tooManyBytes = { ...value, text: "é".repeat(Wire.MAX_SHARED_CLIPBOARD_BYTES / 2 + 1) };
    assert.isUndefined(Wire.clipboardResponse(json(tooManyBytes), "current"));
    const atLimit = { ...value, text: "a".repeat(Wire.MAX_SHARED_CLIPBOARD_BYTES) };
    assert.isDefined(Wire.clipboardResponse(json(atLimit), "current"));
    assert.isUndefined(Wire.clipboardResponse(json({ ...atLimit, status: "permissionRequired" }), "current"));
    const stopped = { sequence: 3, status: "off" };
    const off = Wire.clipboardResponse(json(stopped), undefined);
    assert.isDefined(off);
    assert.isUndefined(off?.text);
    // Preparing/paused capture can safely report off while the viewer asks to subscribe; this is
    // a wait state, not an unsupported host.
    assert.strictEqual(Wire.clipboardResponse(json(stopped), "current")?.status, "off");
  });

  it("clipboard_signaling_envelope_matches_the_http_contract", () => {
    const oldPoll = { generation: 1, conversationId: "conversation", hostInstallationId: "host", cursor: 0 };
    const poll = { ...oldPoll, clipboardSubscriptionId: "subscription", clipboardCursor: 3 };
    for (const sent of [oldPoll, poll]) {
      assertHttpContract("computerSignalingPollRequest", sent);
      const read = tryRequest(Wire.SignalingPollRequest, sent);
      assert.isTrue(read.ok, read.ok ? "decoded" : read.error);
    }
    const invalidPolls: ReadonlyArray<readonly [string, unknown]> = [
      ["clipboardSubscriptionId", ""],
      ["clipboardSubscriptionId", "x".repeat(129)],
      ["clipboardSubscriptionId", "bad\u001bid"],
      ["clipboardCursor", -1],
      ["clipboardText", "fixture"],
    ];
    for (const [field, value] of invalidPolls) {
      assert.isFalse(isValidContract("computerSignalingPollRequest", { ...poll, [field]: value }), field);
    }

    const snapshot = signalingSnapshot("session", 1, undefined, new SignalingState(), 0n);
    assertHttpContract("computerSignalingResponse", wire(snapshot));
    const hosts: ReadonlyArray<readonly [unknown, string | undefined]> = [
      [
        {
          subscriptionID: "subscription",
          sequence: 4,
          status: "watching",
          text: "a".repeat(Wire.MAX_SHARED_CLIPBOARD_BYTES),
        },
        "subscription",
      ],
      [{ subscriptionID: "subscription", sequence: 4, status: "permissionRequired" }, "subscription"],
      [{ sequence: 0, status: "off" }, undefined],
    ];
    for (const [host, subscription] of hosts) {
      const clipboard = Wire.clipboardResponse(json(host), subscription);
      assert.isDefined(clipboard);
      assertHttpContract("computerSignalingResponse", wire({ ...snapshot, clipboard }));
    }
    // `ClipboardResponse::unavailable(Some("subscription"), 4)`
    const unavailable = Wire.clipboardUnavailable("subscription", 4n);
    assertHttpContract("computerSignalingResponse", wire({ ...snapshot, clipboard: unavailable }));

    const base = wire({ ...snapshot, clipboard: unavailable });
    const invalidClipboards: ReadonlyArray<unknown> = [
      { subscriptionId: null, sequence: 1, status: "off", text: "fixture" },
      { subscriptionId: "subscription", sequence: 1, status: "permissionRequired", text: "fixture" },
      { subscriptionId: "subscription", sequence: 1, status: "unavailable", text: "fixture" },
      { subscriptionId: null, sequence: 1, status: "watching", text: "fixture" },
      { subscriptionId: "subscription", sequence: 1, status: "watching", text: "" },
      { subscriptionId: "subscription", sequence: 1, status: "paused" },
      { subscriptionId: "subscription", sequence: -1, status: "watching" },
      { subscriptionId: "subscription", status: "watching" },
      { subscriptionId: "subscription", sequence: 1, status: "watching", types: ["public.utf8-plain-text"] },
    ];
    for (const clipboard of invalidClipboards) {
      assert.isFalse(
        isValidContract("computerSignalingResponse", { ...base, clipboard }),
        JSON.stringify(clipboard),
      );
    }
  });

  it("signaling_poll_cursor_is_stateless_and_retries_lost_responses", () => {
    const signaling = new SignalingState();
    signaling.localCandidates.push({
      sequence: 1,
      candidate: "candidate:one",
      sdpMid: undefined,
      sdpMLineIndex: 0,
      usernameFragment: undefined,
    });
    const first = signalingSnapshot("session", 1, undefined, signaling, 0n);
    assert.strictEqual(first.nextCursor, 1n);
    const retry = signalingSnapshot("session", 1, undefined, signaling, 0n);
    assert.strictEqual(retry.cursor, 0n);
    assert.strictEqual(retry.nextCursor, 1n);
    assert.deepStrictEqual(retry.candidates, first.candidates);
    const ahead = signalingSnapshot("session", 1, undefined, signaling, 9n);
    assert.strictEqual(ahead.cursor, 9n);
    assert.strictEqual(ahead.nextCursor, 9n);
    assert.strictEqual(ahead.candidates.length, 0);
  });

  it("helper_signaling_events_reject_malformed_or_unknown_and_ignore_stale_peers", async () => {
    const fx = await open();
    const stored = storedSession();
    const signaling = new SignalingState();
    signaling.peerRevision = "current-peer";
    const apply = (value: unknown) =>
      fx.run(applyHelperValueWithSignaling(fx.state, stored, json(value), signaling));

    const missingRevision = {
      event: "signal.offer",
      sessionID: stored.id,
      generation: stored.generation,
      type: "offer",
      sdp: "v=0\na=sendonly",
    };
    assert.deepStrictEqual(await apply(missingRevision), { _tag: "ProtocolError" });

    const unknown = {
      event: "signal.unrecognized",
      sessionID: stored.id,
      generation: stored.generation,
      peerRevision: "current-peer",
    };
    assert.deepStrictEqual(await apply(unknown), { _tag: "ProtocolError" });

    const stale = { ...missingRevision, peerRevision: "stale-peer" };
    assert.deepStrictEqual(await apply(stale), { _tag: "None" });
    assert.isUndefined(signaling.offer);
  });

  // Candidates as gathered on a Mac (libwebrtc M153) and by aiortc, which gives every host
  // candidate one priority.
  it("tailscale_candidates_rank_below_every_home_network_candidate", () => {
    const home = [
      "candidate:2192625468 1 udp 2122129151 192.168.1.102 50290 typ host generation 0 ufrag QnII network-id 3 network-cost 50",
      "candidate:1908505262 1 udp 2122265343 fdc9:fcb3:e634:848d:ca5:264:7a:b690 63906 typ host generation 0 ufrag QnII network-id 2 network-cost 50",
      "candidate:5 1 udp 2130706431 10.0.0.8 41000 typ host",
    ] as const;
    const tailscale = [
      "candidate:3603418031 1 udp 2121998079 100.102.158.89 52869 typ host generation 0 ufrag QnII network-id 6 network-cost 50",
      "candidate:1359260457 1 udp 2122068735 fd7a:115c:a1e0::f32c:9e5a 50412 typ host generation 0 ufrag QnII network-id 7 network-cost 50",
      "candidate:6 2 udp 2130706430 100.64.0.9 41001 typ host",
    ] as const;
    for (const candidate of home) assert.strictEqual(Wire.tailscaleLast(candidate), candidate);
    const lowestHome = Math.min(...home.map(candidatePriority));
    const unchanged = (candidate: string): ReadonlyArray<string> =>
      candidate.split(" ").filter((_field, index) => index !== 3);
    for (const candidate of tailscale) {
      const lowered = Wire.tailscaleLast(candidate);
      const priority = candidatePriority(lowered);
      assert.isBelow(priority, lowestHome, lowered);
      // Same type preference (host) and component; only the local preference drops.
      assert.strictEqual(priority >>> 24, candidatePriority(candidate) >>> 24);
      assert.strictEqual(priority & 0xff, candidatePriority(candidate) & 0xff);
      assert.deepStrictEqual(unchanged(lowered), unchanged(candidate));
      assert.strictEqual(Wire.tailscaleLast(lowered), lowered, "lowering is idempotent");
    }
    // `Cow::Borrowed`: the candidate comes back as it was.
    for (const untouched of [
      "candidate:7 1 udp 2122129151 3f1c2a9e-1.local 50290 typ host",
      "candidate:8 1 udp notanumber 100.102.158.89 1 typ host",
      "candidate:9 1 udp 2122129151",
    ]) {
      assert.strictEqual(Wire.tailscaleLast(untouched), untouched);
    }

    const offer = `v=0\r\na=group:BUNDLE 0\r\na=${home[2]}\r\na=${tailscale[0]}\r\na=end-of-candidates\r\n`;
    const lowered = Wire.tailscaleLastInSdp(offer);
    assert.strictEqual(
      lowered,
      `v=0\r\na=group:BUNDLE 0\r\na=${home[2]}\r\na=${Wire.tailscaleLast(tailscale[0])}\r\na=end-of-candidates\r\n`,
    );
    assert.notStrictEqual(lowered, offer);
    const lfOnly = offer.replaceAll("\r\n", "\n");
    assert.strictEqual(Wire.tailscaleLastInSdp(lfOnly), lowered.replaceAll("\r\n", "\n"));
    assert.strictEqual(Wire.tailscaleLastInSdp("v=0\na=sendonly"), "v=0\na=sendonly");
  });

  it("only_a_request_on_a_tailnet_origin_counts_as_the_tailscale_route", () => {
    const request = (homeRoute?: string): Http.HostRequest => ({
      method: "POST",
      path: "/api/v1/computer/sessions/s/signaling",
      query: undefined,
      headers: {},
      body: new Uint8Array(),
      ...(homeRoute === undefined ? {} : { homeRoute: { origin: homeRoute } }),
    });
    const matched = (matchedOrigin: string | undefined): Http.Authority => ({ ...Http.NO_AUTHORITY, matchedOrigin });
    const rows: ReadonlyArray<readonly [string | undefined, string | undefined, boolean]> = [
      ["https://host.example.ts.net:8444", undefined, true],
      ["https://host.example.ts.net", undefined, true],
      ["https://192.168.1.102:3778", "https://192.168.1.102:3778", false],
      // A home network listener is never the Tailscale route, whatever origin it matched.
      ["https://host.example.ts.net:8444", "https://192.168.1.102:3778", false],
      ["https://relay.example.com", undefined, false],
      ["https://ts.net.example.com", undefined, false],
      ["http://host.example.ts.net", undefined, false],
      [undefined, undefined, false],
    ];
    for (const [origin, home, expected] of rows) {
      assert.strictEqual(Wire.arrivedOverTailscale(request(home), matched(origin)), expected, `${origin} home=${home}`);
    }
  });

  it("relayed_candidates_offer_the_home_network_before_tailscale", async () => {
    const fx = await open();
    const stored = storedSession();
    const signaling = new SignalingState();
    signaling.peerRevision = "peer";
    const home = "candidate:1 1 udp 2130706431 192.168.1.102 50290 typ host";
    const tailscale = "candidate:2 1 udp 2130706431 100.102.158.89 52869 typ host";
    const event = (name: string, extra: { readonly [key: string]: unknown }) =>
      json({
        event: name,
        sessionID: stored.id,
        generation: stored.generation,
        peerRevision: "peer",
        ...extra,
      });

    // aiortc puts its candidates in the offer and also sends each one.
    const sdp = `v=0\r\na=mid:0\r\na=${home}\r\na=${tailscale}\r\n`;
    const offer = event("signal.offer", { type: "offer", sdp });
    for (let round = 0; round < 2; round += 1) {
      assert.deepStrictEqual(
        await fx.run(applyHelperValueWithSignaling(fx.state, stored, offer, signaling)),
        { _tag: "None" },
        "a repeated offer is the same offer after lowering",
      );
    }
    for (const candidate of [home, tailscale, tailscale]) {
      const value = event("signal.candidate", { candidate, sdpMid: "0", sdpMLineIndex: 0 });
      assert.deepStrictEqual(await fx.run(applyHelperValueWithSignaling(fx.state, stored, value, signaling)), {
        _tag: "None",
      });
    }
    const snapshot = signalingSnapshot(stored.id, stored.generation, undefined, signaling, 0n);
    const offered = snapshot.offer?.sdp ?? "";
    assert.isTrue(offered.includes(`a=${home}\r\n`));
    assert.isTrue(offered.includes(`a=${Wire.tailscaleLast(tailscale)}\r\n`));
    const relayed = snapshot.candidates.map((candidate) => candidate.candidate);
    assert.deepStrictEqual(relayed, [home, Wire.tailscaleLast(tailscale)]);
    assert.isBelow(candidatePriority(relayed[1] ?? ""), candidatePriority(relayed[0] ?? ""));
    // A phone on the Tailscale route has no home network path: the same state reads as the helper sent it.
    const overTailscale = signalingSnapshot(stored.id, stored.generation, undefined, signaling, 0n, true);
    assert.strictEqual(overTailscale.offer?.sdp, sdp);
    assert.deepStrictEqual(overTailscale.candidates.map((candidate) => candidate.candidate), [home, tailscale]);

    // The phone's own candidates reach the helper the same way.
    const phoneRequest = (candidate: string) =>
      request(Wire.SignalingCandidateRequest, {
        hostInstallationId: stored.hostInstallationId,
        conversationId: stored.conversationId,
        generation: stored.generation,
        peerRevision: "peer",
        sequence: 1,
        candidate,
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment: null,
      });
    const phoneHome = "candidate:3 1 udp 2122260223 192.168.1.40 60000 typ host generation 0 network-cost 10";
    const phoneTailscale = "candidate:4 1 udp 2122194687 100.80.1.2 60001 typ host generation 0 network-cost 50";
    assert.strictEqual(Wire.forwardedCandidate(phoneRequest(phoneHome)).candidate, phoneHome);
    const forwarded = Wire.forwardedCandidate(phoneRequest(phoneTailscale));
    assert.strictEqual(forwarded.candidate, Wire.tailscaleLast(phoneTailscale));
    assert.isBelow(candidatePriority(forwarded.candidate), candidatePriority(phoneHome));
    assert.strictEqual(Wire.forwardedCandidate(phoneRequest(phoneTailscale), true).candidate, phoneTailscale);
    const phone = new SignalingState();
    assert.deepStrictEqual(phone.reserveCandidate(forwarded), Result.succeed(true));
    phone.commitCandidate(1);
    assert.deepStrictEqual(
      phone.reserveCandidate(Wire.forwardedCandidate(phoneRequest(phoneTailscale))),
      Result.succeed(false),
      "a retried phone candidate matches what the helper received",
    );
  });
});
