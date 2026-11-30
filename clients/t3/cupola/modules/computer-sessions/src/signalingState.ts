/**
 * The signaling state of one computer view: the helper's offer and candidates, the phone's answer
 * and candidates, and the facts (capture, peer, frame, failure) the view's phase is read from.
 *
 * Ported from crates/wonderd/src/computer_sessions.rs: SignalingState, ViewPhase,
 * desired_media_state, shows_live_view and signaling_snapshot. Rust guards the state with a tokio
 * mutex; every critical section there is a few synchronous statements, which a single-threaded
 * host runs whole, so there is no lock here.
 */
import type { ComputerSessions } from "@cupola/store";
import * as Result from "effect/Result";

import {
  type ClipboardResponse,
  failureWords,
  MAX_SIGNALING_CANDIDATE_BATCH,
  MAX_SIGNALING_CANDIDATES,
  sameCandidate,
  type SignalingCandidate,
  type SignalingDescription,
  tailscaleLast,
  tailscaleLastInSdp,
} from "./wire.ts";

export type { SignalingCandidate, SignalingDescription } from "./wire.ts";

/**
 * crates/wonderd/src/computer_sessions.rs ViewPhase. Where one computer view is on its way to
 * showing pictures: `publicState`, the durable state and the opening deadline all follow it.
 */
export type ViewPhase =
  | "Closed"
  | "Failed"
  | "Reconnecting"
  | "Live"
  /** The helper answered the offer; the phone's link is coming up. */
  | "Connecting"
  | "OfferReady"
  /** Waiting for the person to choose what to share, which has no deadline. */
  | "AwaitingSource"
  /** The helper is starting capture or no frame has arrived yet. */
  | "Preparing";

const PUBLIC_NAMES: Readonly<Record<ViewPhase, string>> = {
  Closed: "closed",
  Failed: "failed",
  Reconnecting: "reconnecting",
  Live: "live",
  Connecting: "connecting",
  OfferReady: "offerReady",
  AwaitingSource: "awaitingSource",
  Preparing: "preparing",
};

/** crates/wonderd/src/computer_sessions.rs ViewPhase::public_name */
export const publicName = (phase: ViewPhase): string => PUBLIC_NAMES[phase];

/**
 * crates/wonderd/src/computer_sessions.rs ViewPhase::is_opening. The view was asked for and no
 * picture is showing yet; the opening deadline runs in exactly these phases.
 */
export const isOpening = (phase: ViewPhase): boolean =>
  phase === "Preparing" || phase === "OfferReady" || phase === "Connecting";

/** crates/wonderd/src/computer_sessions.rs SignalingState */
export class SignalingState {
  /** Undefined until the helper answers capability negotiation. */
  clipboardCapable: boolean | undefined = undefined;
  /** The helper may hold a clipboard subscription for this session. */
  clipboardSubscribed = false;
  peerRevision: string | undefined = undefined;
  offer: SignalingDescription | undefined = undefined;
  answer: string | undefined = undefined;
  answerPending: string | undefined = undefined;
  localCandidates: SignalingCandidate[] = [];
  remoteCandidates = new Map<number, SignalingCandidate>();
  remoteCandidatesPending = new Map<number, SignalingCandidate>();
  peerState = "new";
  /**
   * When (milliseconds on the host's clock) the connection to the phone dropped and has not come
   * back. The view is not live meanwhile (no input), and ends after the grace.
   */
  peerInterruptedSince: number | undefined = undefined;
  captureState = "preparing";
  sourceRebinding = false;
  sourceBindingRevision = 0;
  firstFrameObserved = false;
  frameGeometryRevision: number | undefined = undefined;
  /** The first terminal cause; later failures never replace it. */
  failureReason: string | undefined = undefined;
  closed = false;
  /** The view went live at least once, so a failure stopped sharing rather than starting it. */
  shared = false;
  /** The helper's latest report for the active control lease and view. */
  textInputFocused: boolean | undefined = undefined;
  /** The lease the computer last ended and why, so the next refused input can say which. */
  revokedLease: readonly [leaseId: string, reason: string] | undefined = undefined;

  /** crates/wonderd/src/computer_sessions.rs SignalingState::phase */
  phase(): ViewPhase {
    if (this.closed) return "Closed";
    if (
      this.failureReason !== undefined ||
      this.peerState === "failed" ||
      this.peerState === "closed" ||
      ["permissionDenied", "sourceRemoved", "failed", "stopped", "helperRestarted"].includes(this.captureState)
    ) {
      return "Failed";
    }
    // A dropped connection that may still come back is not live (input is refused) but not
    // failed either, so signaling keeps answering.
    if (this.peerInterruptedSince !== undefined) return "Reconnecting";
    if (showsLiveView(this)) return "Live";
    if (this.answer !== undefined) return "Connecting";
    if (this.offer !== undefined) return "OfferReady";
    if (this.captureState === "awaitingSource") return "AwaitingSource";
    return "Preparing";
  }

  /** crates/wonderd/src/computer_sessions.rs SignalingState::public_state */
  publicState(): string {
    return publicName(this.phase());
  }

  /** crates/wonderd/src/computer_sessions.rs SignalingState::clear_ephemeral */
  clearEphemeral(reason?: string): void {
    this.peerRevision = undefined;
    this.offer = undefined;
    this.answer = undefined;
    this.answerPending = undefined;
    this.localCandidates = [];
    this.remoteCandidates.clear();
    this.remoteCandidatesPending.clear();
    this.firstFrameObserved = false;
    this.frameGeometryRevision = undefined;
    if (reason === undefined) this.failureReason = undefined;
    else this.fail(reason);
    this.textInputFocused = undefined;
    this.peerInterruptedSince = undefined;
  }

  /** crates/wonderd/src/computer_sessions.rs SignalingState::fail: the first cause is kept. */
  fail(reason: string): void {
    this.failureReason ??= reason;
  }

  /**
   * crates/wonderd/src/computer_sessions.rs SignalingState::desired_state. The durable state this
   * signaling state asks for, noting that the view went live.
   */
  desiredState(): readonly [ComputerSessions.ComputerSessionState, string | undefined] {
    const desired = desiredMediaState(this);
    if (desired[0] === "live") this.shared = true;
    return desired;
  }

  /**
   * crates/wonderd/src/computer_sessions.rs SignalingState::reserve_answer. True when a new
   * command must be sent, false for an identical one already applied.
   */
  reserveAnswer(sdp: string): Result.Result<boolean, string> {
    if (this.offer === undefined) return Result.fail("computer offer is not ready");
    if (this.answer === sdp) return Result.succeed(false);
    if (this.answerPending === sdp) return Result.fail("computer answer is still being applied");
    if (this.answer !== undefined || this.answerPending !== undefined) {
      return Result.fail("computer answer is already bound");
    }
    this.answerPending = sdp;
    return Result.succeed(true);
  }

  /** crates/wonderd/src/computer_sessions.rs SignalingState::commit_answer */
  commitAnswer(sdp: string): void {
    if (this.answerPending === sdp) {
      this.answer = this.answerPending;
      this.answerPending = undefined;
    }
  }

  /** crates/wonderd/src/computer_sessions.rs SignalingState::rollback_answer */
  rollbackAnswer(sdp: string): void {
    if (this.answerPending === sdp) this.answerPending = undefined;
  }

  /** crates/wonderd/src/computer_sessions.rs SignalingState::reserve_candidate */
  reserveCandidate(candidate: SignalingCandidate): Result.Result<boolean, string> {
    const sequence = candidate.sequence;
    const applied = this.remoteCandidates.get(sequence);
    if (applied !== undefined) {
      return sameCandidate(applied, candidate)
        ? Result.succeed(false)
        : Result.fail("computer ICE sequence is already bound");
    }
    const pending = this.remoteCandidatesPending.get(sequence);
    if (pending !== undefined) {
      return Result.fail(
        sameCandidate(pending, candidate)
          ? "computer ICE candidate is still being applied"
          : "computer ICE sequence is already bound",
      );
    }
    if (this.remoteCandidates.size + this.remoteCandidatesPending.size >= MAX_SIGNALING_CANDIDATES) {
      return Result.fail("computer ICE candidate limit reached");
    }
    this.remoteCandidatesPending.set(sequence, candidate);
    return Result.succeed(true);
  }

  /** crates/wonderd/src/computer_sessions.rs SignalingState::commit_candidate */
  commitCandidate(sequence: number): void {
    const candidate = this.remoteCandidatesPending.get(sequence);
    if (candidate !== undefined) {
      this.remoteCandidatesPending.delete(sequence);
      this.remoteCandidates.set(sequence, candidate);
    }
  }

  /** crates/wonderd/src/computer_sessions.rs SignalingState::rollback_candidate */
  rollbackCandidate(sequence: number): void {
    this.remoteCandidatesPending.delete(sequence);
  }
}

/**
 * crates/wonderd/src/computer_sessions.rs shows_live_view. A shared window that is closed,
 * minimized or hidden suspends capture but keeps its stream, so the view stays live.
 */
export function showsLiveView(signaling: SignalingState): boolean {
  return (
    (signaling.captureState === "capturing" || signaling.captureState === "suspended") &&
    signaling.firstFrameObserved &&
    (signaling.peerState === "connected" || signaling.peerState === "completed")
  );
}

/** crates/wonderd/src/computer_sessions.rs desired_media_state */
export function desiredMediaState(
  signaling: SignalingState,
): readonly [ComputerSessions.ComputerSessionState, string | undefined] {
  switch (signaling.phase()) {
    case "Failed":
    case "Closed":
      return ["failed", signaling.failureReason ?? "computer_media_unavailable"];
    case "AwaitingSource":
      return ["awaitingSource", undefined];
    case "Live":
      return ["live", undefined];
    // A dropped connection that may come back is not live (input is refused) but not failed.
    case "Reconnecting":
    case "Connecting":
    case "OfferReady":
    case "Preparing":
      return ["preparing", undefined];
  }
}

/** crates/wonderd/src/computer_sessions.rs SignalingResponse, in the struct's order. */
export type SignalingResponse = {
  readonly sessionId: string;
  readonly generation: number;
  readonly peerRevision: string | null;
  readonly state: string;
  readonly captureState: string;
  readonly peerState: string;
  readonly offer: SignalingDescription | null;
  readonly candidates: ReadonlyArray<{
    readonly sequence: number;
    readonly candidate: string;
    readonly sdpMid: string | null;
    readonly sdpMLineIndex: number;
    readonly usernameFragment: string | null;
  }>;
  readonly cursor: bigint;
  readonly nextCursor: bigint;
  readonly failureReason: string | null;
  readonly iceServers: ReadonlyArray<never>;
  /** Left out when there is none (`skip_serializing_if`). */
  clipboard?: ClipboardResponse;
  /**
   * While the phone controls the Mac: whether typing focus is in a text field. Left out when the
   * computer does not report focus.
   */
  readonly textInputFocused?: boolean;
};

/** crates/wonderd/src/computer_sessions.rs signaling_snapshot */
export function signalingSnapshot(
  sessionId: string,
  generation: number,
  sourceKind: string | undefined,
  signaling: SignalingState,
  cursor: bigint,
  tailscaleRoute = false,
): SignalingResponse {
  // The helper's offer and candidates are stored as it sent them. A phone on the home network (or
  // the relay) gets Tailscale candidates ranked last; one on the Tailscale route gets them as sent.
  const ranked = (candidate: string): string => (tailscaleRoute ? candidate : tailscaleLast(candidate));
  const rankedSdp = (sdp: string): string => (tailscaleRoute ? sdp : tailscaleLastInSdp(sdp));
  const candidates = signaling.localCandidates
    .filter((candidate) => BigInt(candidate.sequence) > cursor)
    .slice(0, MAX_SIGNALING_CANDIDATE_BATCH);
  const last = candidates.at(-1);
  const nextCursor = last !== undefined && BigInt(last.sequence) > cursor ? BigInt(last.sequence) : cursor;
  return {
    sessionId,
    generation,
    peerRevision: signaling.peerRevision ?? null,
    state: signaling.publicState(),
    captureState: signaling.captureState,
    peerState: signaling.peerState,
    offer: signaling.offer === undefined ? null : { type: signaling.offer.type, sdp: rankedSdp(signaling.offer.sdp) },
    candidates: candidates.map((candidate) => ({
      sequence: candidate.sequence,
      candidate: ranked(candidate.candidate),
      sdpMid: candidate.sdpMid ?? null,
      sdpMLineIndex: candidate.sdpMLineIndex,
      usernameFragment: candidate.usernameFragment ?? null,
    })),
    cursor,
    nextCursor,
    failureReason: signaling.failureReason === undefined ? null : failureWords(signaling.failureReason, sourceKind),
    iceServers: [],
    ...(signaling.textInputFocused === undefined ? {} : { textInputFocused: signaling.textInputFocused }),
  };
}
