/**
 * Stands in for upstream's `state/use-atom-command.ts` on the new tab page. The only command the
 * picker could run is "refresh providers", which this page never offers (shims/server.ts says no).
 */
export function useAtomCommand(): () => Promise<never> {
  return () => Promise.reject(new Error("Not available on the new tab page."));
}
