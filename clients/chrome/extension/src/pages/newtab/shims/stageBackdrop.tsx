/**
 * Stands in for upstream's `components/SidebarStageBackdrop.tsx` on the new tab page. Upstream
 * paints "Dev" or "Nightly" artwork on the send button for its own pre-release servers; Cupola's
 * computer is neither, so there is no artwork (the app page's answer too).
 */
export function useSidebarStageBackdropVariant(): null {
  return null;
}

export function StageBackdropButtonArt(): null {
  return null;
}
