/**
 * Stands in for upstream's `components/settings/settingsSearch.ts` (standIns.ts): the same module,
 * without the settings pages that do not belong in Chrome (`HIDDEN_SETTINGS_PAGES`): SnapShots and
 * the built-in browser exist only in T3's desktop app, and Sharing & access is T3's own network
 * access, pairing and T3 Connect. They leave the settings sidebar and search, and so do the rows
 * Cupola hides on pages it shows (`HIDDEN_SETTINGS_ITEMS`).
 *
 * T3's Environments page (`/settings/connections`) is Cupola's Connections page
 * (connectionsSettings.tsx): it keeps its place in the sidebar under the name of the group T3 puts
 * it in, that group's heading goes (it would repeat the page's name), and search offers Cupola's
 * sections there (This computer, Phones and browsers, Reach from anywhere, Screen sharing) instead
 * of T3's environment rows.
 */
import { msg } from "gt-react";

import {
  searchSettings as upstreamSearchSettings,
  SETTINGS_NAV_LABELS as UPSTREAM_NAV_LABELS,
  SETTINGS_SEARCH_ITEMS,
  SETTINGS_SECTION_LABELS as UPSTREAM_SECTION_LABELS,
  settingsForThisPlatform as upstreamSettingsForThisPlatform,
  settingsNavGroups as upstreamSettingsNavGroups,
  type SettingsPath,
  type SettingsSearchItem,
} from "~/components/settings/settingsSearch";

import { HIDDEN_SETTINGS_ITEMS, HIDDEN_SETTINGS_PAGES } from "../standIns.ts";

export * from "~/components/settings/settingsSearch";

const CONNECTIONS: SettingsPath = "/settings/connections";
/** Upstream's own "Connections" (the heading of the group its connections page is in), so it is translated as upstream's. */
const CONNECTIONS_LABEL =
  upstreamSettingsNavGroups(false).find((group) => group.paths.includes(CONNECTIONS))?.heading ?? msg("Connections");

/** What search finds on Cupola's Connections page; `targetId` is the section's id (prelude.ts registers them). */
const CUPOLA_SEARCH_ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "cupola-this-computer",
    title: msg("This computer"),
    to: CONNECTIONS,
    targetId: "this-computer",
    searchTerms: [msg("connection paired computer name address port version connected reconnecting pair again forget")],
  },
  {
    id: "cupola-phones-and-browsers",
    title: msg("Phones and browsers"),
    to: CONNECTIONS,
    targetId: "phones-and-browsers",
    searchTerms: [msg("pair phone iphone ipad browser devices code allow remove same wi-fi lan")],
  },
  {
    id: "cupola-reach-from-anywhere",
    title: msg("Reach from anywhere"),
    to: CONNECTIONS,
    targetId: "reach-from-anywhere",
    searchTerms: [msg("relay away from home tailscale tunnel address remote")],
  },
  {
    id: "cupola-screen-sharing",
    title: msg("Screen sharing"),
    to: CONNECTIONS,
    targetId: "screen-sharing",
    searchTerms: [msg("computer view control screen recording accessibility permissions system settings mac")],
  },
];
const cupolaIds: ReadonlySet<string> = new Set(CUPOLA_SEARCH_ITEMS.map((item) => item.id));

const hidden: ReadonlySet<SettingsPath> = new Set(HIDDEN_SETTINGS_PAGES);
const hiddenItems: ReadonlySet<string> = new Set(HIDDEN_SETTINGS_ITEMS.map((item) => item.id));
const shown = (items: ReadonlyArray<SettingsSearchItem>): ReadonlyArray<SettingsSearchItem> => [
  ...items.filter(
    (item) => !hidden.has(item.to) && !hiddenItems.has(item.id) && item.to !== CONNECTIONS && !cupolaIds.has(item.id),
  ),
  ...CUPOLA_SEARCH_ITEMS,
];

export const SETTINGS_SECTION_LABELS: typeof UPSTREAM_SECTION_LABELS = {
  ...UPSTREAM_SECTION_LABELS,
  [CONNECTIONS]: CONNECTIONS_LABEL,
};

export const SETTINGS_NAV_LABELS: typeof UPSTREAM_NAV_LABELS = {
  ...UPSTREAM_NAV_LABELS,
  [CONNECTIONS]: CONNECTIONS_LABEL,
};

/** Upstream's sidebar groups (v0.1.12: a function; Secrets shows only where a server enables secret providers). */
export const settingsNavGroups: typeof upstreamSettingsNavGroups = (hasSecretProvidersEnvironment) =>
  upstreamSettingsNavGroups(hasSecretProvidersEnvironment)
    .map((group) => {
      const paths = group.paths.filter((path) => !hidden.has(path));
      const repeatsPage = paths.length === 1 && paths[0] === CONNECTIONS;
      return repeatsPage ? { ...group, headingHidden: true as const, paths } : { ...group, paths };
    })
    .filter((group) => group.paths.length > 0);

export const settingsForThisPlatform: typeof upstreamSettingsForThisPlatform = (items) =>
  upstreamSettingsForThisPlatform(shown(items));

export const searchSettings: typeof upstreamSearchSettings = (query, items = SETTINGS_SEARCH_ITEMS, translate) =>
  upstreamSearchSettings(query, shown(items), translate);
