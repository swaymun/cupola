/**
 * Stands in for upstream's `composerDraftStore.ts` on the new tab page. The model picker's effort
 * column (`ComposerModelEffort.tsx` → `TraitsPicker.tsx`) reads the draft store only to save a
 * change into the app's draft; the new tab passes `onModelOptionsChange` instead, so the store's
 * writer is never called (calling it says so instead of failing quietly).
 */
import * as Schema from "effect/Schema";

export const DraftId = Schema.String.pipe(Schema.brand("DraftId"));
export type DraftId = typeof DraftId.Type;

const store = {
  setProviderModelOptions: (): never => {
    throw new Error("The new tab page has no composer drafts.");
  },
};

export function useComposerDraftStore<T>(selector: (state: typeof store) => T): T {
  return selector(store);
}
