/**
 * Stands in for upstream's `state/managedPolicy.ts` on the new tab page. The permissions menu
 * (`ComposerContextPermissions`) asks whether an administrator limits the access modes; Cupola's
 * computer reports no managed policy, so every mode the agent supports is offered, as in the app.
 */
import type { ManagedPolicySummary } from "@t3tools/contracts";

export function useManagedPolicy(_environmentId: unknown): ManagedPolicySummary | undefined {
  return undefined;
}
