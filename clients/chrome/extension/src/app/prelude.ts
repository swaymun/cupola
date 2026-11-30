/**
 * Runs before T3's web app (the build puts it ahead of upstream's `bootstrap.ts` in index.html).
 * It puts the link in the two places the app reaches a server, without changing an upstream file:
 *
 * - `WebSocket`: a session to a link address (`*.cupola.invalid`) is a port to the service
 *   worker, which carries it to T3 on the paired computer over the sealed channel. Any other
 *   address is refused: a Cupola tab talks to no server on its own.
 * - `fetch`: a request to a link address is answered by the worker; others go to the browser.
 * - An element's address and `XMLHttpRequest` (computerFiles.ts): a picture or file from the
 *   computer loads from the extension's own address, which the worker answers, and an attachment
 *   upload goes through the worker's port.
 *
 * Then it registers Cupola's additions: the right panel's surfaces (computerSurface.tsx), the
 * sections Cupola adds to T3's settings pages (settingsSections.ts: Import chats from T3 Code on
 * Threads; This computer, Phones and browsers, Reach from anywhere and Screen sharing on
 * Connections; and Updates on About), "Import your T3 Code chats" in
 * the welcome page's Projects step (t3Import.tsx, through upstream patch 002's slot), and the
 * "Moving your chats…" banner while the computer moves the previous host's chats
 * (pages/movingChats.tsx). It also sets how the chat list starts (sidebarDefaults.ts). What Cupola
 * hides from T3's app is listed in standIns.ts. Last, it holds T3's app back while the computer is not
 * connected and nothing is kept to start it from (startGate.tsx).
 */
import { createElement } from "react";
import { createRoot } from "react-dom/client";

import { openCommandPalette } from "~/commandPaletteBus";
import { isCommandPaletteMounted } from "~/commandPaletteStore";
import { registerWelcomeProjectsRow } from "~/onboarding/welcomeExtraRows";

import { OPEN_ADD_PROJECT_KEY } from "../pages/control.ts";

import { MovingChatsBanner } from "../pages/movingChats.tsx";
import { cupolaFetch } from "../seam/linkFetch.ts";
import { cupolaWebSocketConstructor } from "../seam/portSocket.ts";
import { installComputerFiles } from "./computerFiles.ts";
import "./computerSurface.tsx";
import { registerSettingsSection } from "./settingsSections.ts";
import { applySidebarDefaults } from "./sidebarDefaults.ts";
import { startWhenStartable } from "./startGate.tsx";
import { WelcomeImportRow } from "./t3Import.tsx";

const NativeWebSocket = globalThis.WebSocket;

function CupolaWebSocket(url: string | URL): unknown {
  return cupolaWebSocketConstructor(String(url));
}
Object.assign(CupolaWebSocket, {
  CONNECTING: NativeWebSocket.CONNECTING,
  OPEN: NativeWebSocket.OPEN,
  CLOSING: NativeWebSocket.CLOSING,
  CLOSED: NativeWebSocket.CLOSED,
});
globalThis.WebSocket = CupolaWebSocket as unknown as typeof WebSocket;
globalThis.fetch = cupolaFetch;
// Pictures from the computer and attachment uploads (computerFiles.ts).
installComputerFiles();
// The chat list starts grouped by Project, with the Settled shelf open (sidebarDefaults.ts).
applySidebarDefaults();
// Other paired computers as T3's saved environments, once the app's catalog is read (otherComputers.ts).
void import("./otherComputers.ts").then((module) => module.installOtherComputers());

registerSettingsSection({ page: "/settings/threads", id: "t3-import", load: () => import("./t3ImportSection.tsx") });
// Connections: everything about reaching this computer and what it allows, in this order
// (docs/cupola-settings-map.md says which `cupola` command each one covers and which unit fills it).
registerSettingsSection({ page: "/settings/connections", id: "this-computer", load: () => import("./thisComputerSection.tsx") });
registerSettingsSection({ page: "/settings/connections", id: "other-computers", load: () => import("./otherComputersSection.tsx") });
registerSettingsSection({ page: "/settings/connections", id: "phones-and-browsers", load: () => import("./phonesAndBrowsersSection.tsx") });
registerSettingsSection({ page: "/settings/connections", id: "reach-from-anywhere", load: () => import("./reachFromAnywhereSection.tsx") });
registerSettingsSection({ page: "/settings/connections", id: "screen-sharing", load: () => import("./screenSharingSection.tsx") });
registerSettingsSection({ page: "/settings/about", id: "cupola-update", load: () => import("./cupolaUpdateSection.tsx") });
registerWelcomeProjectsRow({ id: "cupola-t3-import", Row: WelcomeImportRow });

// The banner has its own root beside the app's, so it shows on every page of the app, settings included.
const bannerRoot = document.createElement("div");
bannerRoot.id = "cupola-banner";
document.body.append(bannerRoot);
createRoot(bannerRoot).render(createElement(MovingChatsBanner));

// Upstream's bootstrap runs after this module finishes. With the computer not connected and nothing kept
// to start from, the tab says why and waits for the computer (startGate.tsx) instead of starting T3's app
// into its error page or an empty Project list.
await startWhenStartable();

// The new tab's "Add project" opens this page in its own tab and asks for T3's Add project once the
// app's command palette is mounted (it drops a request made earlier).
if (sessionStorage.getItem(OPEN_ADD_PROJECT_KEY) !== null) {
  sessionStorage.removeItem(OPEN_ADD_PROJECT_KEY);
  const giveUpAt = Date.now() + 15_000;
  const openWhenMounted = () => {
    if (isCommandPaletteMounted()) openCommandPalette({ open: "add-project" });
    else if (Date.now() < giveUpAt) setTimeout(openWhenMounted, 100);
  };
  openWhenMounted();
}
