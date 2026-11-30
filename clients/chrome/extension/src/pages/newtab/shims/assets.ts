/**
 * Stands in for upstream's `state/assets.ts` on the new tab page. `ProjectFavicon` asks it for a
 * Project's favicon address; the new tab has no asset connection to the computer, so there is
 * none and T3's own fallback shows (the Project's monogram or folder icon).
 */
import { Atom } from "effect/reactivity";

const none = Atom.make(null as string | null);

export const projectFaviconUrlAtom = (_input: unknown) => none;

/** Upstream asks again when a favicon's signed address stops loading (v0.1.12); the new tab loads none. */
export function refreshProjectFaviconUrl(_target: unknown): void {}
