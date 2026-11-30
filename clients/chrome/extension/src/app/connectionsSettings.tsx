/**
 * Stands in for upstream's `components/settings/ConnectionsSettings.tsx` (standIns.ts): Settings →
 * Connections, at the place in the settings sidebar where T3 keeps its connections page. Upstream's
 * page lists other T3 servers, SSH and WSL backends, T3 Connect, linked environments, load
 * balancing and network access; Cupola in Chrome reaches only the computers it is paired with, so the
 * page shows the sections Cupola registers for it (settingsSections.ts: This computer,
 * thisComputerSection.tsx; Other computers, otherComputersSection.tsx; then phones, reach and screens).
 *
 * T3's Sharing & access page (`/settings/access`) uses the same upstream component; it is hidden
 * (HIDDEN_SETTINGS_PAGES), and an old link to it lands here.
 */
import { Navigate } from "@tanstack/react-router";

import { SettingsPageContainer } from "./settingsLayout.tsx";

export function ConnectionsSettings({ view }: { readonly view: "environments" | "access" }) {
  if (view === "access") return <Navigate to="/settings/connections" replace />;
  return <SettingsPageContainer>{null}</SettingsPageContainer>;
}
