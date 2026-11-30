/**
 * How Cupola's chat list starts, once per browser profile: grouped by Project, with the Settled
 * shelf open.
 *
 * T3's own default is one list of the chats that are not settled, with every settled chat behind a
 * closed "Settled" shelf and no Project in sight. A person who has just brought their chats in
 * (the upgrade from the previous host, or Import chats from T3 Code, where most chats are settled)
 * then sees a handful of chats and none of their Projects. T3 has both views built in: Settings →
 * Labs → "Boring sidebar (group by project)" (`boringSidebarEnabled`), and the shelf's own toggle.
 * Cupola only starts with them on.
 *
 * Applied once (`APPLIED_KEY`), before the app reads its settings: afterwards the person's own
 * choice in Settings, or a click on the shelf, stands. Client settings go through T3's own reader
 * and writer; the shelf's key is T3's (`SETTLED_SHELF_EXPANDED_KEY` in upstream's
 * components/Sidebar.tsx, not exported). tests/browser/sidebar-projects.spec.ts fails when either
 * stops working after a T3 pull.
 */
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import { readBrowserClientSettings, writeBrowserClientSettings } from "~/clientPersistenceStorage";

const APPLIED_KEY = "cupola:sidebar-defaults:v1";
const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar:settled-expanded";

export function applySidebarDefaults(): void {
  try {
    if (localStorage.getItem(APPLIED_KEY) !== null) return;
    writeBrowserClientSettings({
      ...(readBrowserClientSettings() ?? DEFAULT_CLIENT_SETTINGS),
      boringSidebarEnabled: true,
    });
    if (localStorage.getItem(SETTLED_SHELF_EXPANDED_KEY) === null) {
      localStorage.setItem(SETTLED_SHELF_EXPANDED_KEY, "true");
    }
    localStorage.setItem(APPLIED_KEY, "1");
  } catch {
    // Storage that cannot be read or written leaves T3's own defaults; the list still works.
  }
}
