/**
 * Stands in for upstream's `state/server.ts` on the new tab page (vite.pages.config.ts: `PAGE_SHIMS`).
 * The real module opens the app's connection to the computer; the new tab has none. The model
 * picker reads three things from it, given empty values here: the computer's keybindings (none,
 * as the link reports), its config (none, so the picker does not ask to refresh the model
 * catalog) and whether providers may be refreshed (no).
 */
import { Atom } from "effect/reactivity";

export const primaryServerKeybindingsAtom = Atom.make([] as ReadonlyArray<never>);

const nothing = Atom.make(undefined);
const no = Atom.make(false);

export const serverEnvironment = {
  configValueAtom: () => nothing,
  settingsValueAtom: () => nothing,
  refreshProviders: { permissionAtom: () => no },
};
