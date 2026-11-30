/**
 * Stands in for upstream's `components/chat/threadDetailsItems.ts` (standIns.ts): the same module,
 * except that the details panel's list of items to show leaves out Open in editor, which Chrome
 * never shows (hidden/OpenInPicker.tsx). Servers stays: the computer lists a chat's dev servers to
 * the browser (`subscribeDiscoveredLocalServers`) and one opens as a Chrome tab
 * (openDiscoveredPort.ts). Stored choices keep their ids; upstream's own functions still read the
 * whole list.
 */
import { THREAD_DETAILS_ITEMS as UPSTREAM_ITEMS } from "~/components/chat/threadDetailsItems";

export * from "~/components/chat/threadDetailsItems";

export const THREAD_DETAILS_ITEMS: ReadonlyArray<(typeof UPSTREAM_ITEMS)[number]> = UPSTREAM_ITEMS.filter(
  (item) => item.id !== "openIn",
);
