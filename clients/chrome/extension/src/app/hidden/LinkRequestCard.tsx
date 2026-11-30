/**
 * Stands in for upstream's `components/chat/LinkRequestCard.tsx` (standIns.ts): an agent's request
 * to link another machine is not offered. Answering it is `peerLinks.answerRequest`, which the host
 * refuses to a browser, and links are never offered here (hidden/peerLinks.ts).
 */
import type { LinkRequestCard as UpstreamLinkRequestCard } from "~/components/chat/LinkRequestCard";

export function LinkRequestCard(_props: Parameters<typeof UpstreamLinkRequestCard>[0]) {
  return null;
}
