/**
 * Stands in for upstream's `state/peerLinks.ts` (standIns.ts): the same module, except that no
 * environment offers links to other machines. Links join other T3 servers through T3's relay;
 * Cupola reaches only the computer it is paired with, and the host refuses `peerLinks.*` to a
 * browser. With nothing offered, the composer's context and @-menu name no other machine and
 * nothing lists links or their names (each would be a refused `peerLinks.list` or, since v0.1.12,
 * `peerLinks.names`).
 */
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type {
  useLinkableMachines as upstreamUseLinkableMachines,
  usePeerLinkHosts as upstreamUsePeerLinkHosts,
} from "~/state/peerLinks";

export * from "~/state/peerLinks";

const never = Atom.make(false).pipe(Atom.withLabel("peer-links:offered:cupola"));

export const offersLinkedEnvironmentsAtom = Atom.family((_environmentId: EnvironmentId) => never);

const NO_LINKS: ReadonlyMap<EnvironmentId, string> = new Map();

export function useLinkedEnvironments(_environmentId: EnvironmentId | null): ReadonlyMap<EnvironmentId, string> {
  return NO_LINKS;
}

export const usePeerLinkHosts: typeof upstreamUsePeerLinkHosts = () => [];

export const useLinkableMachines: typeof upstreamUseLinkableMachines = () => [];
