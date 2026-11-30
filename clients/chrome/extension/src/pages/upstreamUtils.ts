/**
 * Upstream's `lib/utils.ts` for Cupola's own pages: `cn` with the same tailwind-merge settings and
 * the platform helpers the new tab's composer components use. The pages build points every import
 * of upstream's module here (vite.pages.config.ts) because it also imports the composer draft
 * store, which brings the whole app (about 1.2 MB) into a new tab page.
 */
import { type CxOptions, cx } from "class-variance-authority";
import { extendTailwindMerge } from "tailwind-merge";

const twMerge = extendTailwindMerge({
  extend: {
    theme: { text: ["2xs", "3xs", "4xs", "5xs"] },
    classGroups: { "bg-image": [{ bg: ["composer-seam-below", "composer-seam-above"] }] },
  },
});

export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}

// From the effect-free module: `@t3tools/shared/keybindings` would bring Effect into every page.
export { isMacPlatform } from "@t3tools/shared/keybindingMatching";

export function isWindowsPlatform(platform: string): boolean {
  return /^win(dows)?/i.test(platform);
}

export function randomUUID(): string {
  return globalThis.crypto.randomUUID();
}
