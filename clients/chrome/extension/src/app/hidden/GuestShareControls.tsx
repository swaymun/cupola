/**
 * Stands in for upstream's `components/chat/GuestShareControls.tsx` (standIns.ts): no guest-share
 * dialog, shared-with-guest indicator or guests' pending messages. A chat brought in from T3 Code
 * may still carry a share; closing it (`thread.guest-share.close`) and dismissing a guest's message
 * (`thread.guest-message.dismiss`) are commands the host refuses to a browser.
 */
import type { ScopedThreadRef } from "@t3tools/contracts";

export function GuestShareDialogHost() {
  return null;
}

export function GuestShareIndicator(_props: { readonly threadRef: ScopedThreadRef }) {
  return null;
}

export function GuestPendingMessages(_props: {
  readonly threadRef: ScopedThreadRef;
  readonly onImageExpand?: unknown;
  readonly onFileOpen?: unknown;
}) {
  return null;
}
