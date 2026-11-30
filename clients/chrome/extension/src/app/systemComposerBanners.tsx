/**
 * Stands in for upstream's `components/chat/useSystemComposerBanners.tsx` (standIns.ts): the same
 * banners, plus Cupola's two notices about the computer, where T3 shows its own:
 * - why the computer is not connected and the one thing to do (reconnect.tsx), in place of T3's
 *   "<computer> is reconnecting", which says neither;
 * - Cupola's version notice when Cupola in Chrome and Cupola on the computer are different versions
 *   (versionSkew.tsx).
 */
import { useSystemComposerBanners as useUpstreamSystemComposerBanners } from "~/components/chat/useSystemComposerBanners";

import { useReconnectBanner } from "./reconnect.tsx";
import { useCupolaSkewBanner } from "./versionSkew.tsx";

export * from "~/components/chat/useSystemComposerBanners";

/** Upstream's card for a computer that is offline or reconnecting (`environment-unavailable:<id>`). */
const UNAVAILABLE = "environment-unavailable:";

export function useSystemComposerBanners(input: Parameters<typeof useUpstreamSystemComposerBanners>[0]) {
  const upstream = useUpstreamSystemComposerBanners(input);
  const reconnect = useReconnectBanner();
  const skew = useCupolaSkewBanner();
  const items = reconnect === null ? upstream : [reconnect, ...upstream.filter((item) => !item.id.startsWith(UNAVAILABLE))];
  return skew === null ? items : [skew, ...items];
}
