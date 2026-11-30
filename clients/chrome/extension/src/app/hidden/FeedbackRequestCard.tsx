/**
 * Stands in for upstream's `components/chat/FeedbackRequestCard.tsx` (standIns.ts): an agent's
 * "Send this report to the T3 team?" card is not offered. Sending goes through T3's analytics,
 * which Cupola turns off, so the report would reach no one. Cupola never emulates it.
 */
import type { FeedbackRequestCard as UpstreamFeedbackRequestCard } from "~/components/chat/FeedbackRequestCard";

export function FeedbackRequestCard(_props: Parameters<typeof UpstreamFeedbackRequestCard>[0]) {
  return null;
}
