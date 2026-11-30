/**
 * Stands in for upstream's `components/chat/composerProviderState.tsx` on the new tab page.
 * `modelSelection.ts` imports it for a chat's traits (effort, speed), which bring the app's draft
 * store; the new tab uses only that module's model list (`getAppModelOptionsForInstance`), and a
 * call here says so instead of failing quietly.
 */
export function getComposerProviderState(): never {
  throw new Error("The new tab page has no composer traits.");
}
