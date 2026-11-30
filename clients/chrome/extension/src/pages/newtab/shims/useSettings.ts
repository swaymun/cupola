/**
 * Stands in for upstream's `hooks/useSettings.ts` on the new tab page. The model picker reads
 * favorites and per-agent model preferences; Cupola hides favorites everywhere
 * (`CUPOLA_MODEL_FAVORITES`, CONTROLS.md) and the computer keeps no model preferences, so both
 * are upstream's empty values.
 */
export function useEnvironmentModelPreferences() {
  return { favorites: [] as ReadonlyArray<never>, providerModelPreferences: {} };
}

export function useToggleEnvironmentModelFavorite() {
  return async () => {};
}

/** The send button's stage artwork setting: upstream's default. */
export function useEnvironmentIdentificationMode() {
  return "artwork" as const;
}
