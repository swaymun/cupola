/**
 * Stands in for upstream's `state/runtimeModeLimits.ts` on the new tab page. The real module asks
 * the computer (`server.getProviderRuntimeModeLimits`) which access modes the agent's own settings
 * turn off in a folder; the new tab has no connection to ask over, so it reports none, which is
 * also what the app shows until the computer answers. The chat the send opens asks for real.
 */
import type { EnvironmentId, ProviderInstanceId, ProviderRuntimeModeLimit } from "@t3tools/contracts";
import { createContext } from "react";

export interface RuntimeModeLimitsTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}

const NO_LIMITS: ReadonlyArray<ProviderRuntimeModeLimit> = [];

export const RuntimeModeLimitsTargetContext = createContext<RuntimeModeLimitsTarget | null>(null);

export function runtimeModeLimitsTarget(
  environmentId: EnvironmentId | null,
  instanceId: ProviderInstanceId | undefined,
  cwd: string | null,
): RuntimeModeLimitsTarget | null {
  return environmentId && instanceId && cwd ? { environmentId, instanceId, cwd } : null;
}

export function useProviderRuntimeModeLimits(
  _target: RuntimeModeLimitsTarget | null,
  _mountScope?: "picker",
): ReadonlyArray<ProviderRuntimeModeLimit> {
  return NO_LIMITS;
}
