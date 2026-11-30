/**
 * T3 Code's own protocol inside the sealed channel: `t3.open`, `t3.send`, `t3.close` and the
 * `t3.frame` / `t3.closed` notifications (docs/protocol/RPC.md, "T3 socket"). The host passes
 * T3's frames on unread and forwards only what the browser's table allows; this file only moves
 * text. A tab's RPC session (tunnel.ts) and the worker's own calls (t3Client.ts) each get one
 * socket.
 */

import type { ApprovalSigner } from "./approval.ts";

/** What a T3 socket needs of the paired computer's sealed connection (host/connection.ts). */
export interface SealedHost {
  readonly call: (method: string, params: object) => Promise<Record<string, unknown>>;
  readonly onNotification: (listener: (method: string, params: Record<string, unknown>) => void) => () => void;
  /** Signs an approval's answer (approval.ts); undefined when nothing is paired. */
  readonly approvalSigner?: () => ApprovalSigner | undefined;
}

/**
 * Characters of one frame per `t3.send`. The host assembles parts up to 256 KiB of UTF-8; a part
 * of 32 Ki characters is at most 128 KiB, well inside the sealed request limit.
 */
const SEND_PART_CHARS = 32 * 1024;

export interface T3Socket {
  readonly id: string;
  /** Sends one T3 frame, split into parts when long. Rejects with the host's refusal sentence. */
  readonly send: (frame: string) => Promise<void>;
  /** Closes the socket (code 1000). No notification follows. */
  readonly close: () => void;
}

export interface T3SocketHandlers {
  readonly onFrame: (frame: string) => void;
  /** T3's socket ended without `close`: its close code and reason. The socket's last call. */
  readonly onClosed: (code: number, reason: string) => void;
}

let opened = 0;

/** T3 sockets this worker asked for since it started (`t3.open`), for diagnostics and the browser specs. */
export function t3SocketsOpened(): number {
  return opened;
}

/** Opens a T3 socket. Rejects when the host refuses or T3 is not answering (`-32103`). */
export async function openT3Socket(host: SealedHost, handlers: T3SocketHandlers): Promise<T3Socket> {
  opened += 1;
  let id: string | undefined;
  let open = true;
  let incoming = "";
  // Notifications for this socket can arrive before `t3.open`'s answer is read; keep them in order.
  const early: Array<[string, Record<string, unknown>]> = [];
  const heard = (method: string, params: Record<string, unknown>) => {
    if (!open) return;
    if (method === "t3.frame") {
      incoming += String(params.frame ?? "");
      if (params.more === true) return;
      const frame = incoming;
      incoming = "";
      handlers.onFrame(frame);
    } else if (method === "t3.closed") {
      open = false;
      unlisten();
      handlers.onClosed(Number(params.code ?? 1006), String(params.reason ?? ""));
    }
  };
  const unlisten = host.onNotification((method, params) => {
    if (!method.startsWith("t3.")) return;
    if (id === undefined) early.push([method, params]);
    else if (params.id === id) heard(method, params);
  });
  try {
    const result = await host.call("t3.open", {});
    id = String(result.id);
  } catch (error) {
    unlisten();
    throw error;
  }
  for (const [method, params] of early.splice(0)) if (params.id === id) heard(method, params);
  const socketId = id;

  let sending: Promise<void> = Promise.resolve();
  return {
    id: socketId,
    send: (frame) => {
      const next = sending.then(async () => {
        if (!open) throw new Error("The connection to the computer closed.");
        for (let at = 0; ; at += SEND_PART_CHARS) {
          const more = at + SEND_PART_CHARS < frame.length;
          await host.call("t3.send", {
            id: socketId,
            frame: frame.slice(at, at + SEND_PART_CHARS),
            ...(more ? { more: true } : {}),
          });
          if (!more) return;
        }
      });
      // A refused frame fails its own send only; later frames still go, in order.
      sending = next.catch(() => {});
      return next;
    },
    close: () => {
      if (!open) return;
      open = false;
      unlisten();
      void host.call("t3.close", { id: socketId }).catch(() => {});
    },
  };
}
