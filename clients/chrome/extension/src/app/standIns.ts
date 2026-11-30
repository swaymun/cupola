/**
 * Every upstream module the extension build replaces with Cupola's (build/plugins.ts
 * `cupolaModules`), in one table: upstream's files stay byte-identical, and what Cupola changes or
 * hides in T3's app is listed here rather than patched in.
 *
 * - `upstream`: the path under the web app's `src/`.
 * - `standIn`: Cupola's module, under `src/app/`. It may import the real module through its usual
 *   `~/` path: a stand-in's own imports are never replaced.
 * - `hides`: what a person no longer sees, when the stand-in hides something (SEAM.md, "What
 *   Cupola hides"). `why` says why it does not belong in Chrome.
 *
 * The build fails when an `upstream` file is no longer imported by the app (a T3 pull moved or
 * removed it), so a hidden affordance cannot quietly come back under a new name.
 */
export interface StandIn {
  readonly upstream: string;
  readonly standIn: string;
  readonly hides?: string;
  readonly why: string;
}

export const STAND_INS: ReadonlyArray<StandIn> = [
  {
    upstream: "branding.ts",
    standIn: "branding.ts",
    why: "The name Cupola, with no stage suffix.",
  },
  {
    upstream: "components/T3Wordmark.tsx",
    standIn: "Wordmark.tsx",
    why: "Cupola's icon beside the name.",
  },
  {
    upstream: "components/settings/settingsLayout.tsx",
    standIn: "settingsLayout.tsx",
    hides: "The settings rows and sections in HIDDEN_SETTINGS_ITEMS (Labs → Guest links and Linked environments, Diagnostics → OpenTelemetry export)",
    why: "Settings pages show the sections Cupola registers (settingsSections.ts), such as Import chats from T3 Code, and not the rows that need T3 Connect, T3's relay or an outside collector.",
  },
  {
    upstream: "components/sidebar/SidebarUpdatePill.tsx",
    standIn: "updatePill.tsx",
    hides: "The sidebar's update pill and capsule (Check for updates, Update everything, release notes)",
    why: "The sidebar's update pill shows Cupola's own updates instead (the paired computer's release feed, cupolaUpdate.tsx); T3's desktop and server updater is not used.",
  },
  {
    upstream: "components/chat/useSystemComposerBanners.tsx",
    standIn: "systemComposerBanners.tsx",
    why: "The composer's notices about the computer say why it is not connected and the one thing to do (Start Cupola, Pair again; reconnect.tsx) in place of T3's \"is reconnecting\", and when Cupola in Chrome and Cupola on the computer are different versions, and which to update (versionSkew.tsx).",
  },
  {
    upstream: "components/NoProjectsHero.tsx",
    standIn: "NoProjectsHero.tsx",
    why: "An empty chat list offers the history to bring in (Import N chats from T3 Code, or the chats moving from the previous host) before upstream's own page.",
  },
  {
    upstream: "components/chat/OpenInPicker.tsx",
    standIn: "hidden/OpenInPicker.tsx",
    hides: "Open in VS Code (or another editor, or the file manager) in a chat's details panel and in the files panel",
    why: "It opens an app on the computer's desktop, not in Chrome; the files and diff panels show the code here.",
  },
  {
    upstream: "components/chat/OpenInPicker.logic.ts",
    standIn: "hidden/OpenInPicker.logic.ts",
    hides: "The details panel's room for Open in editor, and its keyboard shortcut",
    why: "The same desktop action as above.",
  },
  {
    upstream: "components/chat/threadDetailsItems.ts",
    standIn: "hidden/threadDetailsItems.ts",
    hides: "Open in editor in the details panel's list of items to show",
    why: "An item that never shows should not be offered.",
  },
  {
    upstream: "state/preview.ts",
    standIn: "hidden/preview.ts",
    hides: "The stop button on a server in a chat's details panel (Servers)",
    why: "It sends preview.stopLocalServer, which the host refuses to a browser, so it could only fail.",
  },
  {
    upstream: "components/preview/openDiscoveredPort.ts",
    standIn: "openDiscoveredPort.ts",
    why: "A dev server in the details panel's Servers opens as a Chrome tab on its localhost address: T3's browser panel is a Playwright preview the host refuses to a browser (preview.open), and Chrome runs on the paired computer.",
  },
  {
    upstream: "components/settings/settingsSearch.ts",
    standIn: "hidden/settingsSearch.ts",
    hides: "Settings → SnapShots, Browser and Sharing & access (the pages and their search results), T3's Environments search results, and the rows in HIDDEN_SETTINGS_ITEMS from search",
    why: "SnapShots and the built-in browser exist only in T3's desktop app (Chrome is the browser); Sharing & access is T3's network access, Tailscale HTTPS, pairing links, authorized clients and T3 Connect, which Cupola's own pairing and devices replace. T3's Environments page is Cupola's Connections page (connectionsSettings.tsx), named and searched as such.",
  },
  {
    upstream: "components/settings/ConnectionsSettings.tsx",
    standIn: "connectionsSettings.tsx",
    hides: "T3's Environments page: other T3 servers, SSH and WSL backends, T3 Connect, linked environments, load balancing and pull request sharing",
    why: "Cupola in Chrome reaches only the computer it is paired with; Settings → Connections shows that computer (This computer, thisComputerSection.tsx) where T3 keeps its connections page.",
  },
  {
    upstream: "components/settings/AboutVersionTitle.tsx",
    standIn: "AboutVersionTitle.tsx",
    hides: "The web app's own version in Settings → About → Version (it is under Developer details in Cupola's section of the page)",
    why: "The version a person installed is Cupola's (the extension manifest's); the web app's is the upstream release this build was made from.",
  },
  {
    upstream: "components/settings/MobileAppSettingsRow.tsx",
    standIn: "hidden/MobileAppSettingsRow.tsx",
    hides: "Settings → About → Mobile app (T3's own phone apps)",
    why: "Cupola's phone app pairs with Cupola on the computer, not with this page.",
  },
  {
    upstream: "cloud/publicConfig.ts",
    standIn: "hidden/publicConfig.ts",
    hides: "T3 Connect: its sign-in (Clerk) in Settings and on the welcome page, its account pages, and every control that needs it",
    why: "Cupola reaches the computer only through its own pairing and relay, which the computer view needs; T3's hosted sign-in and relay are not used.",
  },
  {
    upstream: "components/HostedEmptyState.tsx",
    standIn: "hidden/HostedEmptyState.tsx",
    hides: "T3's hosted home page (No computer connected, sign in to T3 Connect, download the desktop app)",
    why: "A Cupola tab always talks to the paired computer; with nothing paired the tab goes to Cupola's pairing page instead.",
  },
  {
    upstream: "components/chat/guestShareAvailability.ts",
    standIn: "hidden/guestShareAvailability.ts",
    hides: "Share with guest in the chat header, the chat list's menu and the command palette",
    why: "Guests arrive through T3 Connect's hosted relay; the host refuses guestShare.create to a browser.",
  },
  {
    upstream: "components/chat/GuestShareControls.tsx",
    standIn: "hidden/GuestShareControls.tsx",
    hides: "The guest-share dialog, the header's shared-with-guest indicator and guests' pending messages above the composer",
    why: "The same guest links; closing a share and dismissing a guest's message are commands the host refuses to a browser.",
  },
  {
    upstream: "state/peerLinks.ts",
    standIn: "hidden/peerLinks.ts",
    hides: "Linked environments: other machines in the composer's context and @-menu, and the Linked environments settings",
    why: "Links join other T3 servers through T3's relay; Cupola reaches only the computer it is paired with, and the host refuses peerLinks.* to a browser.",
  },
  {
    upstream: "components/chat/LinkRequestCard.tsx",
    standIn: "hidden/LinkRequestCard.tsx",
    hides: "An agent's request in a chat to link another machine",
    why: "Answering it is peerLinks.answerRequest, which the host refuses to a browser.",
  },
  {
    upstream: "components/chat/FeedbackRequestCard.tsx",
    standIn: "hidden/FeedbackRequestCard.tsx",
    hides: "An agent's \"Send this report to the T3 team?\" card in a chat",
    why: "Sending goes through T3's analytics, which Cupola turns off, so the report would reach no one.",
  },
  {
    upstream: "components/chat/LinkedThreadPane.tsx",
    standIn: "hidden/LinkedThreadPane.tsx",
    hides: "T3's read-only view of a chat on another computer",
    why: "It reads the chat through a peer link, which the host refuses to a browser; the stand-in says the chat lives on another computer.",
  },
  {
    upstream: "components/ServerUpdateAction.tsx",
    standIn: "hidden/ServerUpdateAction.tsx",
    hides: "Update server, Retry update and Update to <version> in Settings and the composer's banners",
    why: "They run server.updateServer, updateServerWithProgress or commitDesktopUpdate, which the host refuses to a browser; Cupola's own updater replaces them.",
  },
  {
    upstream: "components/settings/TelemetryExportSettings.tsx",
    standIn: "hidden/TelemetryExportSettings.tsx",
    hides: "Settings → Diagnostics → OpenTelemetry export",
    why: "It sends the computer's traces to an outside collector (server.checkOtlpEndpoint is refused to a browser); Cupola keeps diagnostics on the computer.",
  },
  {
    upstream: "legalLinks.ts",
    standIn: "legalLinks.ts",
    why: "Privacy policy (Settings → About, the welcome page) opens Cupola's policy, not T3 Code's.",
  },
  {
    upstream: "components/GitHubStarPrompt.tsx",
    standIn: "hidden/GitHubStarPrompt.tsx",
    hides: "The \"Enjoying Cupola?\" toast after a few messages, which stars T3 Code's repository on GitHub",
    why: "It names T3 Code's repository and stars it with the GitHub account on the computer; Cupola asks for no star.",
  },
  {
    upstream: "components/CommandPalette.logic.ts",
    standIn: "hidden/CommandPalette.logic.ts",
    hides: "The command palette's Share with guest, Use Cupola in another app (MCP) and Triage an issue",
    why: "The first two need T3 Connect (the MCP wizard says it is not available in this build); Triage an issue starts an agent that files the problem with T3 Code's repository, which is not where a Cupola problem goes.",
  },
];

/**
 * The settings pages Cupola hides (hidden/settingsSearch.ts): SnapShots and the built-in browser
 * are T3's desktop app's, and Sharing & access is T3's own network access, Tailscale HTTPS, pairing
 * links, authorized clients and T3 Connect, which Cupola's pairing and devices replace.
 * `/settings/connections` stays: it is Cupola's Connections page (connectionsSettings.tsx).
 */
export const HIDDEN_SETTINGS_PAGES = ["/settings/snap-shot", "/settings/browser", "/settings/access"] as const;

/**
 * Settings rows and sections Cupola hides on pages it shows, by their search id: they leave the
 * page (the settingsLayout.tsx stand-in) and settings search (hidden/settingsSearch.ts).
 */
export const HIDDEN_SETTINGS_ITEMS: ReadonlyArray<{ readonly id: string; readonly why: string }> = [
  { id: "guest-links", why: "Labs → Guest links: guests arrive through T3 Connect." },
  { id: "linked-environments-beta", why: "Labs → Linked environments: links join other T3 servers (peerLinks.*)." },
  { id: "telemetry-export", why: "Diagnostics → OpenTelemetry export: traces to an outside collector." },
];

/** Command palette actions Cupola hides (hidden/CommandPalette.logic.ts), by their `value`. */
export const HIDDEN_PALETTE_ACTIONS = ["action:share-thread-with-guest", "action:use-in-another-app", "action:triage"] as const;
