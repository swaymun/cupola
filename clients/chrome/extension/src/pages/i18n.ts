/**
 * Since T3 Code v0.1.11 upstream's components take their text from GT (`useGT`, `<T>`, `msg`), and
 * reading it before GT is set up throws ("Cannot read I18nConfig before it has been initialized").
 * The app page sets GT up in upstream's own start (appInit.tsx, `startI18n`). Cupola's own pages
 * (new tab, pairing, "Cupola updated") render a few of those components without that start, so each
 * calls this before its first render.
 *
 * English only: Cupola's own text on these pages is English, and English is GT's source text, so no
 * catalog is loaded or bundled here. The language chosen in the app's settings changes the app page.
 */
import { initializeGTSPA } from "gt-react";

export function startPageText(): void {
  void initializeGTSPA({
    defaultLocale: "en",
    locales: ["en"],
    locale: "en",
    loadTranslations: () => Promise.resolve({}),
    // As upstream (i18n/initializeI18n.ts): text resolved at call time reads GT's cache.
    cacheExpiryTime: null,
  });
}
