/**
 * Stands in for upstream's `components/CommandPalette.logic.ts` (standIns.ts): the same module,
 * except that the palette's root and search leave out the actions in `HIDDEN_PALETTE_ACTIONS`:
 * Share with guest and Use Cupola in another app (MCP) both need T3 Connect, and Triage an issue
 * files a problem with T3 Code's repository.
 */
import { buildRootGroups as upstreamBuildRootGroups } from "~/components/CommandPalette.logic";

import { HIDDEN_PALETTE_ACTIONS } from "../standIns.ts";

export * from "~/components/CommandPalette.logic";

const hidden: ReadonlySet<string> = new Set(HIDDEN_PALETTE_ACTIONS);

export const buildRootGroups: typeof upstreamBuildRootGroups = (input) =>
  upstreamBuildRootGroups({
    ...input,
    actionItems: input.actionItems.filter((item) => !hidden.has(item.value)),
  });
