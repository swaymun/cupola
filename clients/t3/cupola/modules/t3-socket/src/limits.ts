/**
 * The limits of `t3.socket` (docs/protocol/RPC.md, "T3 socket": "Limits") and the split of a T3
 * frame into `t3.frame` parts.
 */

/** An assembled frame from the client: 256 KiB of UTF-8. */
export const MAX_INBOUND_FRAME_BYTES = 256 * 1024;
/** A frame from T3: 16 MiB. A larger one ends that socket with `t3.closed` code 1009. */
export const MAX_OUTBOUND_FRAME_BYTES = 16 * 1024 * 1024;
/** A `t3.frame` part: 384 KiB of UTF-8, so each fits a sealed event frame. */
export const OUTBOUND_PART_BYTES = 384 * 1024;
/** T3 sockets one connection may have open. */
export const MAX_SOCKETS = 4;
/** How long `t3.open` waits for T3 to accept the upgrade. */
export const OPEN_LIMIT_MS = 10_000;
/** The protocol of T3's `/ws` the host dials. */
export const ORCHESTRATION_PROTOCOL = 2;

/**
 * One T3 frame as `t3.frame` parts of at most `partBytes` of UTF-8, split only between
 * characters. An empty frame is one empty part.
 */
export function splitOutbound(text: string, partBytes: number = OUTBOUND_PART_BYTES): ReadonlyArray<string> {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= partBytes) return [text];
  const parts: Array<string> = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + partBytes, bytes.length);
    // Back off a UTF-8 continuation byte (10xxxxxx) so no character is cut.
    while (end < bytes.length && end > start && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    parts.push(bytes.toString("utf8", start, end));
    start = end;
  }
  return parts;
}
