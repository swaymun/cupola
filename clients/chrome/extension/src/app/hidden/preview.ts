/**
 * Stands in for upstream's `state/preview.ts` (standIns.ts): T3's preview commands, except that
 * stopping a dev server (`preview.stopLocalServer`) reports no permission. The host refuses it to a
 * browser, so the stop button on a server in a chat's details panel (Servers) would only fail;
 * upstream hides it when the command is not permitted. Listing servers and opening one as a tab
 * (openDiscoveredPort.ts) are unchanged.
 */
import { previewEnvironment as upstream } from "~/state/preview";

/** Upstream's own permission atom for no environment: always false. */
const NOT_PERMITTED = upstream.stopLocalServer.permissionAtom(null);

export const previewEnvironment: typeof upstream = {
  ...upstream,
  stopLocalServer: { ...upstream.stopLocalServer, permissionAtom: () => NOT_PERMITTED },
};
