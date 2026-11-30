/**
 * One live view of a window on the paired computer, as the phone opens it (apps/ios
 * ComputerSessionView, apps/native ComputerReceiver): the host's computer-view routes over the
 * worker's sealed channel (`cupola.computer.session`), and the picture over WebRTC in this page.
 *
 * - Open: `POST /api/v1/computer/sessions` with the chosen window.
 * - Picture: poll the view's signaling for the helper's offer and candidates, answer, send this
 *   page's candidates. The host has no WebRTC of its own and names no ICE servers (local network
 *   or Tailscale); Cupola adds none.
 * - Control: the same lease as the phone (`control/acquire`, a heartbeat at the interval the host
 *   names, `control/input` batches in order, `control/release`), behind the computer's own
 *   permission gate: when the computer says control is off, the view says why and offers no control.
 * - End: signaling close and `DELETE …?generation=`, also when the page goes away.
 *
 * Only the person's own view and control: nothing here is an agent's computer use.
 */
import { ask } from "../pages/control.ts";
import type { ComputerSessionAnswer } from "../worker/control.ts";

export type ViewPhase = "opening" | "connecting" | "live" | "failed" | "ended";
export type ControlPhase = "off" | "asking" | "on";

export interface ViewSnapshot {
  readonly phase: ViewPhase;
  /** Why the view failed or ended, in the computer's words or plain ones. */
  readonly reason?: string | undefined;
  readonly control: ControlPhase;
  /** Whether the computer allows control of this view now. */
  readonly controlAvailable: boolean;
  /** Why control is off or was refused: the computer's own sentence. */
  readonly controlReason?: string | undefined;
  readonly stream?: MediaStream | undefined;
}

/** An input action, as the host's `control/input` takes it (computer-sessions `InputAction`). */
export type InputAction =
  | { readonly type: "pointer"; readonly x: number; readonly y: number; readonly phase: "move" | "down" | "up"; readonly button?: "left" | "right" | "middle" }
  | { readonly type: "scroll"; readonly deltaX: number; readonly deltaY: number }
  | { readonly type: "key"; readonly key: string; readonly phase: "press"; readonly modifiers: number }
  | { readonly type: "text"; readonly text: string };

interface Session {
  readonly id: string;
  readonly generation: number;
  geometryRevision: number;
  sourceId: string | undefined;
  heartbeatSeconds: number;
}

interface Lease {
  readonly id: string;
}

const SESSIONS = "/api/v1/computer/sessions";
const OPEN_FAILED = "Cupola could not open this window. Try again.";
const NOT_REACHED = "The computer could not be reached. Check that Cupola is running on it, then try again.";
const STREAM_FAILED = "The picture could not start. Close this view and try again.";
const CONTROL_FAILED = "Control could not start. Try again.";
const CONTROL_LOST = "Control ended on the computer.";
/** How often signaling is asked while the picture connects, and once it is live (ComputerSignalingCadence). */
const POLL_CONNECTING_MS = 150;
const POLL_LIVE_MS = 500;
/** How often the view itself is read while live: control can be turned on or off on the computer. */
const READ_LIVE_MS = 3_000;
const POLL_RETRIES = 6;

const call = (method: "GET" | "POST" | "DELETE", path: string, body?: Record<string, unknown>): Promise<ComputerSessionAnswer> =>
  ask({ t: "cupola.computer.session", method, path, ...(body === undefined ? {} : { body }) });

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** The computer's own sentence in a refusal (`reason` or `message`), or the given words. */
function sentence(answer: ComputerSessionAnswer, fallback: string): string {
  if (!answer.ok) return answer.reason;
  const body = record(answer.json);
  for (const key of ["reason", "message"]) {
    const text = body?.[key];
    if (typeof text === "string" && /^[A-Z]/.test(text)) return text;
  }
  // A plain-text refusal that reads as a sentence is the computer's; a protocol note is not shown.
  if (typeof answer.json === "string" && /^[A-Z].*[.!]$/.test(answer.json.trim())) return answer.json.trim();
  return fallback;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const newId = () => crypto.randomUUID();

export class ComputerViewController {
  #snapshot: ViewSnapshot = { phase: "opening", control: "off", controlAvailable: false };
  readonly #listeners = new Set<(snapshot: ViewSnapshot) => void>();
  readonly #sourceId: string;
  #session: Session | undefined;
  #peer: RTCPeerConnection | undefined;
  #peerRevision: string | undefined;
  #offerSdp: string | undefined;
  #pendingAnswer: string | undefined;
  readonly #seenRemote = new Set<number>();
  readonly #pendingRemote: Array<RTCIceCandidateInit> = [];
  #remoteSet = false;
  readonly #localCandidates: Array<RTCIceCandidate> = [];
  #localSent = 0;
  #closed = false;
  #lease: Lease | undefined;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #inputSequence = 0;
  #inputQueue: Promise<void> = Promise.resolve();
  #lastRead = 0;

  constructor(sourceId: string) {
    this.#sourceId = sourceId;
  }

  get snapshot(): ViewSnapshot {
    return this.#snapshot;
  }

  subscribe(listener: (snapshot: ViewSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #set(next: Partial<ViewSnapshot>): void {
    if (this.#closed && next.phase !== "ended") return;
    this.#snapshot = { ...this.#snapshot, ...next };
    for (const listener of [...this.#listeners]) listener(this.#snapshot);
  }

  #fail(reason: string): void {
    this.#set({ phase: "failed", reason, control: "off" });
    void this.#teardown();
  }

  /** Opens the view and runs it until it ends or `close()` is called. */
  async start(): Promise<void> {
    const opened = await call("POST", SESSIONS, {
      clientRequestId: newId(),
      source: { id: this.#sourceId },
      videoQuality: "standard",
      videoMaxFramesPerSecond: 30,
    });
    if (this.#closed) {
      if (opened.ok && opened.status === 201) await this.#endOnHost(this.#parseSession(opened.json));
      return;
    }
    if (!opened.ok || opened.status !== 201) return this.#fail(sentence(opened, OPEN_FAILED));
    const session = this.#parseSession(opened.json);
    if (session === undefined) return this.#fail(OPEN_FAILED);
    this.#session = session;
    this.#applyControl(opened.json);
    this.#set({ phase: "connecting" });
    this.#makePeer();
    await this.#pollLoop(session);
  }

  #parseSession(value: unknown): Session | undefined {
    const body = record(value);
    if (typeof body?.id !== "string" || typeof body.generation !== "number") return undefined;
    const control = record(body.control);
    const source = record(body.source);
    return {
      id: body.id,
      generation: body.generation,
      geometryRevision: typeof body.geometryRevision === "number" ? body.geometryRevision : 0,
      sourceId: typeof source?.id === "string" ? source.id : undefined,
      heartbeatSeconds: typeof control?.heartbeatIntervalSeconds === "number" ? Math.max(1, control.heartbeatIntervalSeconds) : 3,
    };
  }

  /** The view's control capability, as the computer says it (`control.available` and its sentence). */
  #applyControl(value: unknown): void {
    const control = record(record(value)?.control);
    if (control === undefined) return;
    const available = control.available === true;
    const reason = typeof control.reason === "string" ? control.reason : undefined;
    if (!available && this.#snapshot.control === "on") this.#dropLease(reason ?? CONTROL_LOST);
    this.#set({
      controlAvailable: available,
      controlReason: available ? (this.#snapshot.control === "off" ? undefined : this.#snapshot.controlReason) : reason,
    });
  }

  #makePeer(): void {
    // No ICE servers: the computer is reached on the local network or over Tailscale, as the phone does.
    const peer = new RTCPeerConnection({ iceServers: [] });
    this.#peer = peer;
    peer.addTransceiver("video", { direction: "recvonly" });
    peer.addEventListener("icecandidate", (event) => {
      if (event.candidate !== null && event.candidate.candidate.startsWith("candidate:")) this.#localCandidates.push(event.candidate);
    });
    peer.addEventListener("track", (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      this.#set({ stream });
    });
    peer.addEventListener("connectionstatechange", () => {
      if (peer.connectionState === "failed") this.#fail(STREAM_FAILED);
    });
  }

  /** The picture is on screen (the page's video element played a frame). */
  markLive(): void {
    if (this.#snapshot.phase === "connecting") this.#set({ phase: "live" });
  }

  #binding(session: Session): Record<string, unknown> {
    return { generation: session.generation, ...(this.#peerRevision === undefined ? {} : { peerRevision: this.#peerRevision }) };
  }

  async #pollLoop(session: Session): Promise<void> {
    let cursor = 0;
    let failures = 0;
    while (!this.#closed && this.#snapshot.phase !== "failed") {
      const answer = await call("POST", `${SESSIONS}/${session.id}/signaling`, { ...this.#binding(session), cursor });
      if (this.#closed) return;
      if (!answer.ok || answer.status !== 200) {
        if (answer.ok && (answer.status === 404 || answer.status === 409)) return this.#fail(await this.#endedReason(session));
        failures += 1;
        if (failures > POLL_RETRIES) return this.#fail(answer.ok ? NOT_REACHED : answer.reason);
        await wait(Math.min(4_000, 250 * 2 ** (failures - 1)));
        continue;
      }
      failures = 0;
      const body = record(answer.json) ?? {};
      if (body.sessionId !== session.id || body.generation !== session.generation) {
        await wait(100);
        continue;
      }
      if (typeof body.peerRevision === "string") this.#peerRevision ??= body.peerRevision;
      if (body.peerRevision !== undefined && body.peerRevision !== null && body.peerRevision !== this.#peerRevision) {
        await wait(100);
        continue;
      }
      if (body.state === "failed") {
        return this.#fail(typeof body.failureReason === "string" ? body.failureReason : STREAM_FAILED);
      }
      if (body.state === "closed") {
        this.#set({ phase: "ended", reason: "The computer ended this view.", control: "off" });
        return void this.#teardown();
      }
      try {
        await this.#receiveOffer(record(body.offer));
        for (const candidate of Array.isArray(body.candidates) ? body.candidates : []) this.#receiveCandidate(record(candidate));
      } catch {
        // WebRTC's own errors describe SDP, not anything a person can act on.
        return this.#fail(STREAM_FAILED);
      }
      if (this.#pendingAnswer !== undefined) {
        const sent = await call("POST", `${SESSIONS}/${session.id}/signaling/answer`, {
          ...this.#binding(session),
          type: "answer",
          sdp: this.#pendingAnswer,
        });
        if (sent.ok && sent.status === 200) this.#pendingAnswer = undefined;
      }
      await this.#sendCandidates(session);
      if (typeof body.nextCursor === "number") cursor = Math.max(cursor, body.nextCursor);
      const live = this.#snapshot.phase === "live";
      if (live && Date.now() - this.#lastRead > READ_LIVE_MS) await this.#read(session);
      await wait(live ? POLL_LIVE_MS : POLL_CONNECTING_MS);
    }
  }

  async #receiveOffer(offer: Record<string, unknown> | undefined): Promise<void> {
    const peer = this.#peer;
    if (offer === undefined || peer === undefined || typeof offer.sdp !== "string") return;
    if (offer.type !== "offer" || this.#peerRevision === undefined) throw new Error("offer without a revision");
    if (this.#offerSdp !== undefined) {
      if (this.#offerSdp !== offer.sdp) throw new Error("the offer changed");
      return;
    }
    await peer.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    this.#offerSdp = offer.sdp;
    this.#pendingAnswer = peer.localDescription?.sdp ?? answer.sdp;
    this.#remoteSet = true;
    for (const candidate of this.#pendingRemote.splice(0)) void peer.addIceCandidate(candidate).catch(() => {});
  }

  #receiveCandidate(candidate: Record<string, unknown> | undefined): void {
    if (candidate === undefined || typeof candidate.sequence !== "number" || typeof candidate.candidate !== "string") return;
    if (this.#seenRemote.has(candidate.sequence) || !candidate.candidate.startsWith("candidate:")) return;
    this.#seenRemote.add(candidate.sequence);
    const init: RTCIceCandidateInit = {
      candidate: candidate.candidate,
      sdpMid: typeof candidate.sdpMid === "string" ? candidate.sdpMid : null,
      sdpMLineIndex: typeof candidate.sdpMLineIndex === "number" ? candidate.sdpMLineIndex : 0,
      ...(typeof candidate.usernameFragment === "string" ? { usernameFragment: candidate.usernameFragment } : {}),
    };
    if (this.#remoteSet && this.#peer !== undefined) void this.#peer.addIceCandidate(init).catch(() => {});
    else this.#pendingRemote.push(init);
  }

  async #sendCandidates(session: Session): Promise<void> {
    if (this.#peerRevision === undefined || this.#offerSdp === undefined) return;
    while (this.#localSent < this.#localCandidates.length && this.#localSent < 128) {
      const candidate = this.#localCandidates[this.#localSent]!;
      const sent = await call("POST", `${SESSIONS}/${session.id}/signaling/candidate`, {
        ...this.#binding(session),
        sequence: this.#localSent + 1,
        candidate: candidate.candidate,
        sdpMLineIndex: candidate.sdpMLineIndex ?? 0,
        ...(candidate.sdpMid === null ? {} : { sdpMid: candidate.sdpMid }),
        ...(candidate.usernameFragment === null ? {} : { usernameFragment: candidate.usernameFragment }),
      });
      // A candidate the computer refuses (an address form it does not take) is skipped, not retried.
      if (!sent.ok) return;
      this.#localSent += 1;
    }
  }

  /** Reads the view again: its source and geometry (control binds to them) and its control capability. */
  async #read(session: Session): Promise<void> {
    this.#lastRead = Date.now();
    const answer = await call("GET", `${SESSIONS}/${session.id}?generation=${session.generation}`);
    if (!answer.ok || answer.status !== 200 || this.#closed) return;
    const current = this.#parseSession(answer.json);
    if (current === undefined || current.id !== session.id) return;
    session.geometryRevision = current.geometryRevision;
    session.sourceId = current.sourceId;
    session.heartbeatSeconds = current.heartbeatSeconds;
    this.#applyControl(answer.json);
  }

  /** Why the computer stopped answering for this view: its own failure words when it says. */
  async #endedReason(session: Session): Promise<string> {
    const answer = await call("GET", `${SESSIONS}/${session.id}?generation=${session.generation}`);
    const body = answer.ok ? record(answer.json) : undefined;
    return typeof body?.failureReason === "string" && body.failureReason !== "" ? body.failureReason : "The computer ended this view.";
  }

  // ----- Control

  /** Asks the computer for control (its permission gate decides); says why when it refuses. */
  async takeControl(): Promise<void> {
    const session = this.#session;
    if (session === undefined || this.#snapshot.phase !== "live" || this.#snapshot.control !== "off") return;
    this.#set({ control: "asking", controlReason: undefined });
    await this.#read(session);
    if (!this.#snapshot.controlAvailable) {
      this.#set({ control: "off" });
      return;
    }
    const answer = await call("POST", `${SESSIONS}/${session.id}/control/acquire`, {
      clientRequestId: newId(),
      generation: session.generation,
      geometryRevision: session.geometryRevision,
      ...(session.sourceId === undefined ? {} : { sourceId: session.sourceId }),
    });
    if (this.#closed) return;
    const body = answer.ok ? record(answer.json) : undefined;
    const lease = record(body?.lease);
    if (!answer.ok || answer.status !== 200 || body?.granted !== true || typeof lease?.id !== "string") {
      this.#set({ control: "off", controlReason: sentence(answer, CONTROL_FAILED) });
      if (answer.ok) this.#applyControl(answer.json);
      return;
    }
    this.#lease = { id: lease.id };
    this.#inputSequence = 0;
    this.#set({ control: "on", controlReason: undefined });
    this.#heartbeat = setInterval(() => void this.#beat(), session.heartbeatSeconds * 1000);
  }

  #leaseBinding(session: Session, lease: Lease): Record<string, unknown> {
    return {
      leaseId: lease.id,
      generation: session.generation,
      geometryRevision: session.geometryRevision,
      ...(session.sourceId === undefined ? {} : { sourceId: session.sourceId }),
    };
  }

  async #beat(): Promise<void> {
    const session = this.#session;
    const lease = this.#lease;
    if (session === undefined || lease === undefined) return;
    const answer = await call("POST", `${SESSIONS}/${session.id}/control/heartbeat`, this.#leaseBinding(session, lease));
    if (this.#lease !== lease) return;
    if (answer.ok && answer.status !== 200) this.#dropLease(sentence(answer, CONTROL_LOST));
  }

  #dropLease(reason: string | undefined): void {
    if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    this.#lease = undefined;
    this.#set({ control: "off", ...(reason === undefined ? {} : { controlReason: reason }) });
  }

  /** Gives control back to the computer. */
  async releaseControl(): Promise<void> {
    const session = this.#session;
    const lease = this.#lease;
    this.#dropLease(undefined);
    if (session === undefined || lease === undefined) return;
    await this.#inputQueue;
    await call("POST", `${SESSIONS}/${session.id}/control/release`, this.#leaseBinding(session, lease));
  }

  /** Sends input actions in order, one batch at a time, while control is on. */
  send(actions: ReadonlyArray<InputAction>): void {
    const session = this.#session;
    const lease = this.#lease;
    if (session === undefined || lease === undefined || actions.length === 0) return;
    this.#inputQueue = this.#inputQueue.then(async () => {
      if (this.#lease !== lease) return;
      this.#inputSequence += 1;
      const answer = await call("POST", `${SESSIONS}/${session.id}/control/input`, {
        ...this.#leaseBinding(session, lease),
        sequence: this.#inputSequence,
        actions,
      });
      if (this.#lease !== lease) return;
      if (!answer.ok || answer.status !== 200) {
        console.warn("Cupola: the computer did not take this input.", answer.ok ? answer.status : answer.reason, answer.ok ? answer.json : "");
      }
      // A lease the computer no longer honours ends control here too, with its words.
      if (answer.ok && (answer.status === 401 || answer.status === 403 || answer.status === 409 || answer.status === 410)) {
        this.#dropLease(sentence(answer, CONTROL_LOST));
      }
    });
  }

  // ----- End

  /** Ends the view on the computer and here. */
  async close(): Promise<void> {
    if (this.#closed) return;
    if (this.#lease !== undefined) await this.releaseControl().catch(() => {});
    this.#closed = true;
    this.#snapshot = { ...this.#snapshot, phase: "ended", control: "off" };
    await this.#teardown();
  }

  async #teardown(): Promise<void> {
    this.#closed = true;
    if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    this.#lease = undefined;
    this.#peer?.close();
    this.#peer = undefined;
    const session = this.#session;
    this.#session = undefined;
    if (session !== undefined) await this.#endOnHost(session);
  }

  async #endOnHost(session: Session | undefined): Promise<void> {
    if (session === undefined) return;
    if (this.#peerRevision !== undefined) {
      await call("POST", `${SESSIONS}/${session.id}/signaling/close`, { ...this.#binding(session), reason: "viewer_left" }).catch(() => {});
    }
    await call("DELETE", `${SESSIONS}/${session.id}?generation=${session.generation}`).catch(() => {});
  }
}

// ----- Input mapping

/** Wonder's modifier bits (computer helpers' `MODIFIERS`): Shift, Control, Option/Alt, Command. */
export function modifierBits(event: { shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }): number {
  return (event.shiftKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.altKey ? 4 : 0) | (event.metaKey ? 8 : 0);
}

/** The helpers' key names for the browser's `KeyboardEvent.key` values that type no text. */
const KEY_NAMES: Readonly<Record<string, string>> = {
  Enter: "return",
  Tab: "tab",
  Backspace: "delete",
  Delete: "forwarddelete",
  Escape: "escape",
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  " ": "space",
};

/** What one key press sends: typed text, a named key, or a shortcut; nothing for a bare modifier. */
export function keyAction(event: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}): InputAction | undefined {
  const shortcut = event.ctrlKey || event.metaKey;
  if (/^F([1-9]|1[0-9])$/.test(event.key)) return { type: "key", key: event.key.toLowerCase(), phase: "press", modifiers: modifierBits(event) };
  const named = KEY_NAMES[event.key];
  if (named !== undefined && (named !== "space" || shortcut)) {
    return { type: "key", key: named, phase: "press", modifiers: modifierBits(event) };
  }
  if ([...event.key].length !== 1) return undefined;
  if (shortcut) return { type: "key", key: event.key.toLowerCase(), phase: "press", modifiers: modifierBits(event) };
  return { type: "text", text: event.key };
}

/** Where a point on the video element falls on the shared picture (0…1 each way), or nothing in the letterbox. */
export function pictureFraction(
  video: { readonly videoWidth: number; readonly videoHeight: number; getBoundingClientRect(): DOMRect },
  clientX: number,
  clientY: number,
): { readonly x: number; readonly y: number } | undefined {
  const box = video.getBoundingClientRect();
  if (video.videoWidth === 0 || video.videoHeight === 0 || box.width === 0 || box.height === 0) return undefined;
  const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  const left = box.left + (box.width - width) / 2;
  const top = box.top + (box.height - height) / 2;
  const x = (clientX - left) / width;
  const y = (clientY - top) / height;
  return x < 0 || x > 1 || y < 0 || y > 1 ? undefined : { x, y };
}
