/**
 * A tab's RPC session (`cupola.rpc` port, seam/portSocket.ts) carried to T3 on the paired
 * computer: one `t3.socket` per session, frames passed through unread in both directions. No
 * adapter reads them; the tab's Effect RPC JSON is T3's own protocol.
 *
 * The call log counts what crossed: each `Request` tag (commands by their type), and whether T3's
 * `Exit` was a success ("answered") or a failure ("refused"); a stream that sent chunks counts as
 * answered. A call the tab interrupted before any answer (T3's app drops a subscription it no
 * longer needs) has no outcome from the computer and is not counted.
 */
import type { RpcPortToTab, RpcPortToWorker } from "../../seam/protocol.ts";
import { recordCall } from "../callLog.ts";
import { respondPayload, signRespond } from "./approval.ts";
import { openT3Socket, type SealedHost, type T3Socket } from "./t3Socket.ts";

interface FrameShape {
  readonly _tag?: string;
  readonly id?: string | number;
  readonly tag?: string;
  readonly payload?: unknown;
  readonly requestId?: string | number;
  readonly exit?: { readonly _tag?: string };
}

const parse = (text: string): FrameShape | undefined => {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null ? (value as FrameShape) : undefined;
  } catch {
    return undefined;
  }
};

/** Counts calls from frames, for the call log. */
class FrameLog {
  readonly #open = new Map<string, { tag: string; chunked: boolean; interrupted: boolean }>();

  fromTab(frame: FrameShape | undefined) {
    if (frame?._tag === "Interrupt" && frame.requestId !== undefined) {
      const open = this.#open.get(String(frame.requestId));
      if (open !== undefined) open.interrupted = true;
      return;
    }
    if (frame?._tag !== "Request" || frame.id === undefined || typeof frame.tag !== "string") return;
    // Commands share one method; their entry is named with the command type.
    const command =
      frame.tag === "orchestration.dispatchCommand" ? (frame.payload as { type?: unknown } | null)?.type : undefined;
    this.#open.set(String(frame.id), { tag: typeof command === "string" ? command : frame.tag, chunked: false, interrupted: false });
  }

  fromServer(frame: FrameShape | undefined) {
    if (frame?.requestId === undefined) return;
    const requestId = String(frame.requestId);
    const open = this.#open.get(requestId);
    if (open === undefined) return;
    if (frame._tag === "Chunk" && !open.chunked) {
      open.chunked = true;
      recordCall("rpc", open.tag, "answered");
    } else if (frame._tag === "Exit") {
      this.#open.delete(requestId);
      if (!open.chunked && !open.interrupted) recordCall("rpc", open.tag, frame.exit?._tag === "Success" ? "answered" : "refused");
    }
  }

  refused(requestId: string) {
    const open = this.#open.get(requestId);
    if (open === undefined) return;
    this.#open.delete(requestId);
    recordCall("rpc", open.tag, "refused");
  }
}

/**
 * T3's web client numbers its requests (Effect RPC's `RequestId` is a string or a number; T3's
 * client sends `0`, `1`, …), while the T3 socket contract takes a Request `id` as a string only
 * (RPC.md "Frames the client sends"; a numeric id is `malformed_frame`). T3's server keys a request
 * by the id exactly as sent, and so does the client. So the tunnel sends each numeric id as its
 * decimal string, also in the tab's `Ack` and `Interrupt`, and turns T3's `requestId` back into the
 * number for the tab. Nothing else in a frame changes.
 */
export class RequestIds {
  readonly #numeric = new Set<string>();

  /** The tab's frame as the host takes it. */
  toT3(data: string, frame: FrameShape | undefined): string {
    if (frame === undefined) return data;
    if (frame._tag === "Request" && typeof frame.id === "number") {
      const id = String(frame.id);
      this.#numeric.add(id);
      return JSON.stringify({ ...frame, id });
    }
    if ((frame._tag === "Ack" || frame._tag === "Interrupt") && typeof frame.requestId === "number") {
      return JSON.stringify({ ...frame, requestId: String(frame.requestId) });
    }
    return data;
  }

  /** T3's frame as the tab's client expects it. */
  toTab(text: string, frame: FrameShape | undefined): string {
    const id = frame?.requestId;
    if (typeof id !== "string" || !this.#numeric.has(id)) return text;
    if (frame?._tag === "Exit") this.#numeric.delete(id);
    // The frame's own `requestId` comes before its values (Effect's encoding order); only it changes.
    const quoted = `"requestId":${JSON.stringify(id)}`;
    const at = text.indexOf(quoted);
    if (at < 0) return JSON.stringify({ ...frame, requestId: Number(id) });
    return `${text.slice(0, at)}"requestId":${id}${text.slice(at + quoted.length)}`;
  }
}

/**
 * T3's browser panel (a Playwright preview on the computer) is off in Cupola: the host refuses
 * `preview.*` to a browser, and links and dev servers open as Chrome tabs. The list of dev servers
 * (`subscribeDiscoveredLocalServers`) goes to the computer. T3's app still asks these at start;
 * the worker answers them itself, as a computer with no preview would, instead of letting each
 * fail with an error in the tab. Streams stay open and empty until the tab interrupts them.
 */
const NO_PREVIEW: Readonly<Record<string, { readonly value: unknown } | "stream">> = {
  "preview.list": { value: { sessions: [], serverEpoch: "cupola-no-preview", revision: 0 } },
  "preview.reportProfiles": { value: null },
  subscribePreviewEvents: "stream",
};

export interface TunnelSession {
  readonly close: (code: number, reason: string) => void;
}

/** The computer a session's address names, and when it is ready for the session. */
export interface TunnelTarget {
  readonly host: SealedHost;
  /** Resolves `true` once the computer is connected (the tab's `open` waits for it), `false` when the tab should try again. */
  readonly ready: () => Promise<boolean>;
}

/**
 * Serves one tab RPC session. `route` picks the computer from the address the tab opens
 * (`ws://<computer>.cupola.invalid/ws…`); `undefined` closes the session as a computer that is not
 * connected.
 */
export function serveTunnelSession(
  port: chrome.runtime.Port,
  route: (url: string) => TunnelTarget | undefined,
): TunnelSession {
  let host: SealedHost | undefined;
  let socket: T3Socket | undefined;
  let open = true;
  const log = new FrameLog();
  const ids = new RequestIds();
  const post = (message: RpcPortToTab) => {
    try {
      port.postMessage(message);
    } catch {
      // The tab went away.
    }
  };
  const finish = (code: number, reason: string, tellTab: boolean) => {
    if (!open) return;
    open = false;
    socket?.close();
    if (tellTab) {
      post({ t: "close", code, reason });
      try {
        port.disconnect();
      } catch {
        // Already gone.
      }
    }
  };
  // Frames the tab sends before T3's socket opens wait here, in order.
  let opened: Promise<T3Socket | undefined> = Promise.resolve(undefined);
  let sending: Promise<void> = Promise.resolve();
  /** Streams the worker holds open for NO_PREVIEW, by request id as the tab sent it. */
  const held = new Set<string>();
  const answerLocally = (frame: FrameShape | undefined): boolean => {
    if (frame?._tag === "Interrupt" && frame.requestId !== undefined && held.delete(String(frame.requestId))) {
      post({ t: "frame", data: JSON.stringify({ _tag: "Exit", requestId: frame.requestId, exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] } }) });
      return true;
    }
    if (frame?._tag === "Ack" && frame.requestId !== undefined && held.has(String(frame.requestId))) return true;
    if (frame?._tag !== "Request" || frame.id === undefined || typeof frame.tag !== "string") return false;
    const local = NO_PREVIEW[frame.tag];
    if (local === undefined) return false;
    if (local === "stream") held.add(String(frame.id));
    else post({ t: "frame", data: JSON.stringify({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: local.value } }) });
    return true;
  };
  const forward = (data: string) => {
    const frame = parse(data);
    if (answerLocally(frame)) return;
    log.fromTab(frame);
    const unsigned = ids.toT3(data, frame);
    // One at a time, so a frame that waits for its signature keeps its place.
    sending = sending.then(() => opened).then(async (current) => {
      if (current === undefined || !open) return;
      try {
        // An approval or a question's answer goes with this browser's signature; the host refuses
        // one without it. With nothing to sign with it goes as it is, and the host says why.
        const signer = respondPayload(frame) === undefined ? undefined : host?.approvalSigner?.();
        const signed = signer === undefined ? undefined : await signRespond(parse(unsigned), signer);
        await current.send(signed ?? unsigned);
      } catch (error) {
        // The host refused this frame (RPC.md "Refusals"): nothing of it reached T3. The request
        // fails in the tab with the host's sentence; the session stays open.
        if (frame?._tag !== "Request" || frame.id === undefined) return;
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`Cupola: the computer refused ${frame.tag ?? "a request"}: ${message}`);
        log.refused(String(frame.id));
        post({
          t: "frame",
          data: JSON.stringify({
            _tag: "Exit",
            requestId: frame.id,
            exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: { _tag: "CupolaRefused", message } }] },
          }),
        });
      }
    });
  };
  port.onDisconnect.addListener(() => finish(1006, "", false));
  port.onMessage.addListener((message: RpcPortToWorker) => {
    switch (message.t) {
      case "open":
        opened = (async () => {
          const target = route(message.url);
          if (target === undefined || !(await target.ready())) {
            finish(1013, "The computer is not connected.", true);
            return undefined;
          }
          try {
            host = target.host;
            socket = await openT3Socket(host, {
              onFrame: (text) => {
                const frame = parse(text);
                log.fromServer(frame);
                post({ t: "frame", data: ids.toTab(text, frame) });
              },
              onClosed: (code, reason) => {
                socket = undefined;
                finish(code, reason, true);
              },
            });
          } catch (error) {
            console.warn("Cupola: the computer did not open a chat connection.", error);
            finish(1013, "The computer is not answering.", true);
            return undefined;
          }
          if (!open) {
            socket.close();
            return undefined;
          }
          post({ t: "open" });
          return socket;
        })();
        return;
      case "frame":
        forward(message.data);
        return;
      case "close":
        finish(message.code, message.reason, false);
        return;
    }
  });
  return { close: (code, reason) => finish(code, reason, true) };
}
