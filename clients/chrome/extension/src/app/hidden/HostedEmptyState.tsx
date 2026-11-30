/**
 * Stands in for upstream's `components/HostedEmptyState.tsx` (standIns.ts): T3's hosted home page
 * offers T3 Connect's sign-in and its desktop app. A Cupola tab never runs as T3's hosted app (it
 * names the paired computer's link address), so this only keeps that page from coming back; with
 * nothing paired the worker sends the tab to Cupola's pairing page (SEAM.md).
 */
export function HostedEmptyState() {
  return null;
}
