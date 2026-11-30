import {
  CALL_LOG_REQUEST,
  HTTP_PORT_NAME,
  CHATS_KEY,
  COMPUTERS_STATE_KEY,
  LINK_PHASE_KEY,
  LINK_STATE_REQUEST,
  RPC_PORT_NAME,
  type LinkStateReport,
} from "../seam/protocol.ts";
import { pendingApprovals, showApprovalBadge } from "./badge.ts";
import { callLog } from "./callLog.ts";
import { serveComputerFiles } from "./computerFiles.ts";
import { isOwnPage, PAIR_PAGE, serveControl } from "./control.ts";
import { recentChatsKey } from "./host/newChat.ts";
import { sealedHostOf, startComputers } from "./host/computers.ts";
import { NOT_PAIRED, type Runtime } from "./host/runtime.ts";
import { serveSideChannels } from "./host/sideChannels.ts";
import { t3SocketsOpened } from "./host/t3Socket.ts";
import { serveTunnelSession, type TunnelSession } from "./host/tunnel.ts";
import { cupolaUpdateInstaller } from "./host/updateInstall.ts";
import { UPDATE_INSTALL_MESSAGE } from "../app/cupolaUpdateTypes.ts";
import { serveOmnibox } from "./omnibox.ts";
import { presenceReport, servePresence } from "./presence.ts";
import { serveUpdatedPage } from "./updated.ts";

/**
 * The service worker of Cupola for Chrome. It holds a sealed connection to each paired computer
 * (host/computers.ts: this computer, and any other computer paired in Settings → Connections) and
 * carries every Cupola tab's T3 sessions over them (host/tunnel.ts), each to the computer its link
 * address names. With this computer not paired, every way in leads to the pairing page; no made-up
 * data is ever shown.
 */
const APP_PAGE = "index.html";
/** How long a tab's new session waits for the computer before the tab is told to try again. */
const SESSION_WAIT_MS = 8_000;

const computers = startComputers();
/** This computer: the new tab, the address bar keyword, the badge and presence follow it. */
const runtime = computers.primary;
serveControl(
  {
    control: (computer) => computers.get(computer)?.control,
    list: async () => ({ computers: await computers.list() }),
    add: async () => ({ key: await computers.add() }),
    forget: (computer) => computers.forget(computer),
  },
  {
    // Install update: this computer unless the page names another one.
    [UPDATE_INSTALL_MESSAGE]: async (computer) => {
      await computers.ready;
      const target = computers.get(computer);
      return target === undefined ? { ok: false, reason: NOT_PAIRED } : cupolaUpdateInstaller(target)();
    },
  },
);
serveOmnibox(runtime.control);
// Registered at the top level, so the event that started this worker reaches it.
serveUpdatedPage();
// Pictures and files from the computer, on the extension's own /computer-file/ addresses.
serveComputerFiles(async (computer) => {
  await computers.ready;
  const connection = await computers.get(computer)?.host();
  return connection === undefined ? undefined : (method, path, body, options) => connection.request(method, path, body, options);
});

/** Each computer's open tab sessions, closed together when that computer goes away. */
const sessions = new Map<Runtime, Set<TunnelSession>>();
const sessionsOf = (computer: Runtime): Set<TunnelSession> => {
  let open = sessions.get(computer);
  if (open === undefined) sessions.set(computer, (open = new Set()));
  return open;
};

// The toolbar button counts the chats waiting for an answer, from the live shell.
let approvalsWaiting = 0;
runtime.subscribeShell((shell) => {
  approvalsWaiting = pendingApprovals(shell);
  showApprovalBadge(approvalsWaiting);
});

// Pages with recent chats (the new tab) follow the chat list from session storage
// (pages/control.ts `onChatsChange`): a chat started on the phone shows on a new tab already open.
let chatsTold: string | undefined;
runtime.subscribeShell((shell) => {
  if (shell === undefined) return;
  const key = recentChatsKey(shell);
  if (key === chatsTold) return;
  chatsTold = key;
  void chrome.storage.session.set({ [CHATS_KEY]: key }).catch(() => {});
});

// Pages follow the connection's phase from session storage (pages/control.ts `onLinkChange`).
let phaseTold: string | undefined;
runtime.subscribe((state) => {
  const phase = state?.phase ?? "none";
  if (phase === phaseTold) return;
  phaseTold = phase;
  void chrome.storage.session.set({ [LINK_PHASE_KEY]: phase }).catch(() => {});
});

// Pages follow every paired computer and its phase the same way (pages/control.ts `onComputersChange`).
let computersTold: string | undefined;
computers.subscribe(() => {
  const told = computers
    .all()
    .map((computer) => `${computer.slot.key}:${computer.state()?.phase ?? "none"}`)
    .join(" ");
  if (told === computersTold) return;
  computersTold = told;
  void chrome.storage.session.set({ [COMPUTERS_STATE_KEY]: told }).catch(() => {});
});

// While a Cupola tab is focused the computer hears that this browser is looking.
servePresence({ connection: () => runtime.connection(), subscribe: (listener) => runtime.subscribe(() => listener()) });

/** Each computer's sealed connection as a tab session uses it, followed across a new pairing. */
const sealedHosts = new Map<Runtime, ReturnType<typeof sealedHostOf>>();
const sealedHostFor = (computer: Runtime) => {
  let host = sealedHosts.get(computer);
  if (host === undefined) sealedHosts.set(computer, (host = sealedHostOf(computer)));
  return host;
};

/** Shows the pairing page in a tab that has no computer to show. */
function leadToPairing(port: chrome.runtime.Port) {
  const tabId = port.sender?.tab?.id;
  if (tabId !== undefined) void chrome.tabs.update(tabId, { url: chrome.runtime.getURL(PAIR_PAGE) });
}

// When a computer goes away every tab's session with it closes, as a server's socket would: each
// tab shows that computer as reconnecting and opens a new session, which waits in `ready` below.
// Sessions with the other computers stay open.
computers.subscribe(() => {
  for (const [computer, open] of sessions) {
    if (computer.state()?.phase === "connected" && computers.all().includes(computer)) continue;
    for (const session of [...open]) session.close(1012, "The computer is not connected.");
    open.clear();
  }
});

chrome.runtime.onConnect.addListener((port) => {
  switch (port.name) {
    case RPC_PORT_NAME: {
      let mine: Set<TunnelSession> | undefined;
      const session = serveTunnelSession(port, (url) => {
        const computer = computers.forUrl(url);
        if (computer === undefined) return undefined;
        return {
          host: sealedHostFor(computer),
          ready: async () => {
            await computers.ready;
            const state = computer.state();
            // This computer not paired, or it will not have this browser: the pairing page says why.
            // Another computer that stopped this browser says so in Settings → Connections instead.
            if (state === undefined || state.phase === "stopped") {
              if (computer === runtime) leadToPairing(port);
              return false;
            }
            if (!(await computer.connected(SESSION_WAIT_MS))) return false;
            mine = sessionsOf(computer);
            mine.add(session);
            return true;
          },
        };
      });
      port.onDisconnect.addListener(() => mine?.delete(session));
      return;
    }
    case HTTP_PORT_NAME:
      serveSideChannels(port, (url) => computers.forUrl(url));
      // A tab asks its side channels first. With no computer to ask, it goes to the pairing page.
      void runtime.ready.then(() => {
        const state = runtime.state();
        if (state === undefined || state.phase === "stopped") leadToPairing(port);
      });
      return;
    default:
      console.warn(`Cupola link: unknown port ${port.name}; disconnected.`);
      port.disconnect();
  }
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!isOwnPage(sender, chrome.runtime.id)) return false;
  if (message === CALL_LOG_REQUEST) respond(callLog());
  else if (message === LINK_STATE_REQUEST) {
    const state = runtime.state();
    const report: LinkStateReport = {
      paired: state !== undefined,
      phase: state?.phase ?? null,
      socketsConnected: runtime.socketsConnected(),
      t3SocketsOpened: t3SocketsOpened(),
      shell: runtime.shellStats() ?? null,
      pingsAnswered: runtime.pingsAnswered(),
      framesHeard: runtime.framesHeard(),
      pendingApprovals: approvalsWaiting,
      presence: presenceReport() ?? null,
    };
    respond(report);
  }
  return false;
});

// The toolbar button shows Cupola: the tab that is already open, or a new one. With nothing
// paired it shows the pairing page instead.
chrome.action.onClicked.addListener(async () => {
  const paired = (await runtime.control.pairStatus()).state === "connected";
  const url = chrome.runtime.getURL(paired ? APP_PAGE : PAIR_PAGE);
  const [existing] = await chrome.tabs.query({ url: `${url}*` });
  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId !== undefined) await chrome.windows.update(existing.windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url });
});

// How many times Chrome has started this worker since the browser launched (diagnostics).
void chrome.storage.session.get({ linkStarts: 0 }).then(({ linkStarts }) =>
  chrome.storage.session.set({ linkStarts: Number(linkStarts) + 1 }),
);
