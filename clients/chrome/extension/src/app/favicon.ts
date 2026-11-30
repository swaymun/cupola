/**
 * Stands in for `@t3tools/shared/favicon` in the extension build (build/plugins.ts
 * `cupolaModules`). Upstream decorates a link, a browser tab and an agent's web tool call with
 * the site's icon, fetched from Google's favicon service or the site itself: a request to a third
 * party naming every domain a chat mentions. A Cupola tab asks nothing outside the paired computer,
 * so there is no such picture and upstream shows its generic icon instead.
 */
export function toolActivityFaviconUrl(
  _icon: { readonly pageUrl: string; readonly faviconUrl?: string | undefined; readonly faviconUrlDark?: string | undefined },
  _appearance: "light" | "dark",
  _size = 32,
): string | null {
  return null;
}

export function faviconUrlForOrigin(_rawUrl: string | null | undefined, _size = 32): string | null {
  return null;
}
