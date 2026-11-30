/**
 * The control interface: what Cupola's own pages (pairing, new tab) and the address bar keyword ask
 * the service worker for. Pages send these with `chrome.runtime.sendMessage`; CONTROL.md describes
 * them in prose. host/runtime.ts answers from the paired computer.
 */
import { isBesideUrl, openBeside, type OpenBesideResult } from "./openBeside.ts";
import type { Installation } from "./host/native.ts";

// ---------------------------------------------------------------------------------------------
// Messages

/**
 * The `cupola.pair.*`, `cupola.devices.*` and `cupola.host.settings` messages (and `cupola.update.install`) name the computer
 * they are about: none is this computer; another paired computer by its key (`cupola.computers.add`
 * makes one, host/computers.ts).
 */
export type ControlRequest =
  | { readonly t: "cupola.pair.start"; readonly link: string; readonly port?: number; readonly computer?: string }
  /** Connect without a link: the computer's owner allows this browser in an alert there. */
  | { readonly t: "cupola.pair.local"; readonly port?: number; readonly computer?: string }
  | { readonly t: "cupola.pair.status"; readonly computer?: string }
  | { readonly t: "cupola.pair.forget"; readonly computer?: string }
  /** Every paired computer with its connection (Settings → Connections). */
  | { readonly t: "cupola.computers.list" }
  /** A new computer to pair; the answer's key goes in the `cupola.pair.*` messages that pair it. */
  | { readonly t: "cupola.computers.add" }
  | { readonly t: "cupola.chats.recent"; readonly query: string; readonly limit: number }
  | { readonly t: "cupola.chat.start"; readonly prompt: string; readonly choice?: ChatChoice }
  | { readonly t: "cupola.composer.options" }
  | { readonly t: "cupola.computer.view" }
  | { readonly t: "cupola.computer.permissions" }
  | { readonly t: "cupola.computer.permissions.open"; readonly permission: ComputerPermission }
  /** One call of a live computer view (the phone's routes): see `parseComputerCall`. */
  | ComputerSessionCall
  | { readonly t: "cupola.upgrade.status" }
  | { readonly t: "cupola.t3import.status" }
  | { readonly t: "cupola.t3import.start" }
  /** `fresh` skips the worker's minute-long answer (Settings → About's Check again, a reconnect). */
  | { readonly t: "cupola.update.status"; readonly fresh?: boolean }
  | { readonly t: "cupola.tab.openBeside"; readonly url: string }
  /** Settings → Connections → Phones and browsers (host/devices.ts). */
  | { readonly t: "cupola.devices.list"; readonly computer?: string }
  | { readonly t: "cupola.devices.offer"; readonly computer?: string }
  | { readonly t: "cupola.devices.cancel"; readonly offerId: string; readonly computer?: string }
  | { readonly t: "cupola.devices.waiting"; readonly computer?: string }
  | { readonly t: "cupola.devices.approve"; readonly deviceId: string; readonly code: string; readonly computer?: string }
  | { readonly t: "cupola.devices.decline"; readonly deviceId: string; readonly computer?: string }
  | { readonly t: "cupola.devices.allow"; readonly code: string; readonly computer?: string }
  | { readonly t: "cupola.devices.remove"; readonly deviceId: string; readonly computer?: string }
  /** What Cupola on this computer says now (host/native.ts): asked when Start Cupola brought nothing up. */
  | { readonly t: "cupola.computer.installed" }
  /** This computer's settings, checks and relay (Settings, app/hostSettings.tsx; host/hostSettings.ts names the routes). */
  | { readonly t: "cupola.host.settings"; readonly route: HostSettingsRoute; readonly body?: Readonly<Record<string, unknown>>; readonly computer?: string };

/** The computer's Settings routes a page may call (host/hostSettings.ts `HOST_SETTINGS_ROUTES`). */
export type HostSettingsRoute =
  | "settings"
  | "settings.save"
  | "checks"
  | "checks.fix"
  | "relay"
  | "relay.set"
  | "cloudflared"
  | "cloudflared.answer";

export const HOST_SETTINGS_ROUTE_NAMES: ReadonlyArray<HostSettingsRoute> = [
  "settings",
  "settings.save",
  "checks",
  "checks.fix",
  "relay",
  "relay.set",
  "cloudflared",
  "cloudflared.answer",
];

/**
 * The computer's answer as it sent it, or why there is none in plain words (app/hostCall.ts shows it).
 * `lasting`: asking again will not help (an older Cupola, or one started without its settings tool),
 * so a page offers no Try again.
 */
export type HostSettingsAnswer =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string; readonly lasting?: true };

/**
 * What the new tab's pickers chose for a chat: the Project, the agent (upstream's provider
 * instance id, e.g. "claudeAgent"), its model, and the access mode (upstream's runtime mode, e.g.
 * "auto-accept-edits"). Without a choice (the address bar keyword) the computer's own defaults
 * apply: the last used Project, its last agent, that agent's default model.
 */
export interface ChatChoice {
  readonly projectId: string;
  readonly instanceId: string;
  readonly model: string;
  readonly runtimeMode: string;
  /** The model's options the picker's effort column chose (upstream's `ProviderOptionSelection`s, e.g. effort "high"). */
  readonly options?: ReadonlyArray<ChoiceOption>;
}

/** One model option: its id and a non-empty text or a switch. */
export interface ChoiceOption {
  readonly id: string;
  readonly value: string | boolean;
}

/** A Project as the new tab's picker lists it, with the agent and models it last used. */
export interface ComposerProject {
  readonly id: string;
  readonly title: string;
  /** The agent family the Project last used ("claude"), when the computer says. */
  readonly lastFamily: string | null;
  /** The model last used with each agent family in this Project. */
  readonly lastModels: Readonly<Record<string, string>>;
  /** For T3's Project icon (`ProjectFavicon`): the folder, its favicon and the icon the person set. */
  readonly workspaceRoot: string;
  readonly faviconPath: string | null;
  readonly projectIcon: unknown;
}

/**
 * What the new tab's composer offers: the computer's agents with their models (upstream's
 * `ServerProvider` shape, as the app's model picker gets it from `server.refreshProviders`) and its
 * Projects, the last used first.
 */
export type ComposerOptions =
  | {
      readonly ok: true;
      readonly environmentId: string;
      readonly providers: ReadonlyArray<unknown>;
      readonly projects: ReadonlyArray<ComposerProject>;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      /**
       * The computer could not be asked (not connected in time, or it did not answer): a page shows
       * no line for it, since the reconnect banner speaks about an outage, and asks again once the
       * connection is "connected".
       */
      readonly unreachable?: true;
    };

export type PairStartResult =
  | {
      readonly ok: true;
      /** After a pasted link, or while Cupola.app's alert asks: the text the computer checks. */
      readonly verification?: string;
      readonly computer: string;
      /** The id the computer gave this browser; `cupola pair --approve` names it. */
      readonly deviceId?: string;
      /** Waiting for the owner to run this on the computer: `cupola allow 123 456`. */
      readonly command?: string;
      /** With `command`: this browser's key fingerprint, which the computer prints when it allows it. */
      readonly fingerprint?: string;
      /** With `command`: when its code stops working (ms since the epoch). */
      readonly expiresAtMs?: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      /** The computer cannot connect a browser without a link (an older Cupola): the page offers the link form. */
      readonly linkOnly?: boolean;
    };

/** The connection to a paired computer, as a person sees it. */
export type ConnectionPhase = "connecting" | "connected" | "reconnecting" | "differentComputer" | "stopped";

export type PairState = "none" | "waiting" | "connected" | "failed";

/**
 * The one thing a person can do about a paired computer that is not connected:
 * - `startCupola`: nothing answers; open `cupola://start`, which Cupola.app answers by starting the
 *   host as at login (distribution/macos/app/Launcher.swift).
 * - `pairAgain`: a different Cupola answers (phase `differentComputer`, or the `hostProof` stop), or
 *   the computer stopped this browser; the pairing page forgets it and pairs again.
 */
export type ConnectionAction = "startCupola" | "pairAgain";

export interface PairStatus {
  readonly state: PairState;
  readonly computer?: string;
  /** Once paired: where this browser dials the computer, `http://127.0.0.1:<port>` (Settings → About → This computer). */
  readonly address?: string;
  /** Why pairing failed, or why a paired computer is not connected, with what to do. */
  readonly reason?: string;
  /** While waiting: what the person confirms on the computer. */
  readonly verification?: string;
  /** While waiting: the owner answers Cupola's "Allow" alert on the computer instead of typing the text. */
  readonly local?: boolean;
  /** While waiting for the owner to run `cupola allow <code>` on the computer: that command. */
  readonly command?: string;
  /** With `command`: this browser's key fingerprint, as the computer prints it. */
  readonly fingerprint?: string;
  /** With `command`: when its code stops working (ms since the epoch). */
  readonly expiresAtMs?: number;
  readonly deviceId?: string;
  /** Once paired (`state: "connected"`): whether the computer is reachable right now. */
  readonly connection?: ConnectionPhase;
  /** With `reason` on a paired computer that is not connected: the one action that helps. */
  readonly action?: ConnectionAction;
  /** With `connection: "stopped"`: why (host/connection.ts `StopReason`). */
  readonly stop?: "hostProof" | "notAllowed" | "signedOut";
}

/**
 * One chat. `environmentId` names the computer it lives on; with `id` it makes the chat's address
 * (`chatPagePath`). It is the one field added to the brief's shape, because upstream's route for a
 * thread needs both.
 */
export interface RecentChat {
  readonly id: string;
  readonly environmentId: string;
  readonly title: string;
  readonly project: string;
  /** The name of the computer the chat lives on, as pairing showed it. */
  readonly computer: string;
  readonly updatedAt: string;
}

export type ChatStartResult =
  | { readonly ok: true; readonly chatId: string; readonly environmentId: string }
  /** `unreachable`: the computer could not be asked; the page's line for it clears once connected. */
  | { readonly ok: false; readonly reason: string; readonly unreachable?: true };

/** A window or screen the paired computer can show, as its helper lists it. */
export interface ComputerSource {
  readonly id: string;
  readonly name: string;
  readonly appName?: string;
  readonly windowTitle?: string;
}

/**
 * One call of a live computer view, as the phone makes it: open a view of one window, poll its
 * signaling (the helper's WebRTC offer and candidates), answer, send candidates, take, keep and give
 * back control, send input, and end it. Only these routes of the host's computer view are carried
 * (`COMPUTER_SESSION_PATH`); the worker adds which computer and which view to the bodies that name
 * them (`hostInstallationId`, `conversationId`), so a page never names another computer.
 */
export interface ComputerSessionCall {
  readonly t: "cupola.computer.session";
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly body?: Readonly<Record<string, unknown>>;
}

/** The host's answer to a `cupola.computer.session` call (its status and body), or why there is none. */
export type ComputerSessionAnswer =
  | { readonly ok: true; readonly status: number; readonly json: unknown }
  | { readonly ok: false; readonly reason: string };

/**
 * The computer-view routes a page may ask for: `POST /api/v1/computer/sessions` (open), a session's
 * `GET`/`DELETE` (with `?generation=`), its signaling poll, answer, candidate and close, and its
 * control acquire, heartbeat, input and release. Nothing else under the host is reachable this way.
 */
export const COMPUTER_SESSION_PATH =
  /^\/api\/v1\/computer\/sessions(?:\/[A-Za-z0-9-]{1,64}(?:\?generation=[0-9]{1,20}|\/signaling(?:\/(?:answer|candidate|close))?|\/control\/(?:acquire|heartbeat|input|release))?)?$/;

/** Which method each kind of computer-view path takes. */
export function computerSessionMethodFits(method: string, path: string): boolean {
  if (path === "/api/v1/computer/sessions") return method === "POST";
  if (/\/(?:signaling|control)(?:\/|$)/.test(path)) return method === "POST";
  return method === "GET" || method === "DELETE";
}

/**
 * What the Computer panel shows: the paired computer, whether it can show its screen here, and
 * what it would show. `available: false` carries the sentence that says why.
 */
export type ComputerView =
  | {
      readonly ok: true;
      readonly computer: string;
      readonly connection: ConnectionPhase;
      readonly available: boolean;
      readonly sources: ReadonlyArray<ComputerSource>;
      readonly reason?: string;
      /** The computer's own sentence for why it refuses input, when it says so; never set while control works. */
      readonly controlReason?: string;
    }
  | { readonly ok: false; readonly reason: string };

/** The two Mac permissions computer sharing needs, as the host names them. */
export type ComputerPermission = "screenRecording" | "accessibility";

/**
 * Screen Recording and Accessibility on the paired computer (host/permissions.ts): `applies: false`
 * on a computer that is not a Mac; each grant `true`, `false`, or `null` when the computer could not
 * say (`reason` says why), for `checkedFor`, the program macOS answered for.
 */
export type ComputerPermissions =
  | { readonly ok: true; readonly applies: false }
  | {
      readonly ok: true;
      readonly applies: true;
      readonly checkedFor: string | null;
      readonly screenRecording: boolean | null;
      readonly accessibility: boolean | null;
      readonly reason?: string;
    }
  | { readonly ok: false; readonly reason: string };

/** Opening one permission's System Settings pane on the computer. */
export type PermissionOpenResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * How far the computer is with moving the previous host's chats (host/upgrade.ts). `none`: nothing
 * to move, or the computer does not say. `running` carries the counts when the computer knows them.
 */
export type UpgradeStatus =
  | { readonly state: "none" }
  | { readonly state: "running"; readonly done?: number; readonly total?: number }
  | { readonly state: "done" }
  | { readonly state: "failed"; readonly reason: string };

/**
 * Importing chats from T3 Code on the computer (host/upgrade.ts). `ready` with `newChats` is the
 * offer "Import N chats from T3 Code"; `done` means nothing new is waiting (with the last run's counts).
 */
export type T3ImportStatus =
  | { readonly state: "unavailable"; readonly reason: string }
  | {
      readonly state: "ready";
      /** Chats not in Cupola yet. */
      readonly newChats?: number;
      /** Chats an earlier import brought that have new messages since. */
      readonly updatedChats?: number;
    }
  | { readonly state: "running"; readonly done?: number; readonly total?: number }
  | { readonly state: "done"; readonly imported: number; readonly updated?: number; readonly skipped: number }
  | { readonly state: "failed"; readonly reason: string; readonly imported?: number; readonly skipped?: number };

/**
 * Cupola on the paired computer and the newest release its feed offers (host/update.ts). `unknown`:
 * nothing is paired, the computer is not connected, or it does not say. `development`: the computer
 * runs Cupola from a source checkout, which has no release version and is offered no update. An
 * update restarts Cupola, so it runs on the computer: `command` is what to run there.
 */
export type CupolaUpdate =
  | { readonly state: "unknown" }
  | { readonly state: "development" }
  | { readonly state: "current"; readonly version: string; readonly latestVersion: string | null }
  | { readonly state: "available"; readonly version: string; readonly latestVersion: string; readonly command: string };

export type DeviceKind = "phone" | "tablet" | "browser";

/** A device paired with the computer, as `GET /api/v1/devices` lists it (removed ones left out). */
export interface PairedDevice {
  readonly id: string;
  readonly label: string;
  readonly kind: DeviceKind;
  /** When the computer last heard from it (RFC 3339 text), if ever. */
  readonly lastSeenAt: string | null;
  readonly createdAt: string | null;
  /** This browser itself. */
  readonly thisBrowser: boolean;
}

export type DeviceList =
  | { readonly ok: true; readonly devices: ReadonlyArray<PairedDevice> }
  | { readonly ok: false; readonly reason: string };

/**
 * A pairing offer (`cupola pair`): the link the phone opens (its QR code) and the six-digit code
 * typed instead. `network: "home"`: the link works only on the computer's Wi-Fi.
 */
export type PairingOfferResult =
  | {
      readonly ok: true;
      readonly offerId: string;
      readonly url: string;
      readonly code: string;
      readonly expiresAtMs: number;
      readonly network: "main" | "home";
    }
  | { readonly ok: false; readonly reason: string };

/** A phone that claimed an offer and waits for Approve or Decline. */
export interface WaitingDevice {
  readonly deviceId: string;
  readonly offerId: string;
  readonly label: string;
  readonly kind: DeviceKind;
  readonly expiresAtMs: number;
}

export type WaitingDevices =
  | { readonly ok: true; readonly waiting: ReadonlyArray<WaitingDevice> }
  | { readonly ok: false; readonly reason: string };

/** Approve, Decline, Cancel, Allow or Remove. `ended`: the request is gone; pair again. `label`: who Allow connected. */
export type DeviceAction =
  | { readonly ok: true; readonly label?: string }
  | { readonly ok: false; readonly reason: string; readonly ended?: true };

/**
 * A paired computer as Settings → Connections lists it. `environmentId` is the environment T3's app
 * knows it by (its descriptor), once it has been read; another computer becomes one of T3's saved
 * environments then (src/app/otherComputers.ts).
 */
export interface ComputerSummary {
  readonly key: string;
  readonly primary: boolean;
  readonly state: PairState;
  readonly name?: string;
  readonly address?: string;
  readonly connection?: ConnectionPhase;
  readonly reason?: string;
  readonly environmentId?: string;
}

export interface ControlResponses {
  readonly "cupola.computers.list": { readonly computers: ReadonlyArray<ComputerSummary> };
  readonly "cupola.computers.add": { readonly key: string };
  readonly "cupola.pair.start": PairStartResult;
  readonly "cupola.pair.local": PairStartResult;
  readonly "cupola.pair.status": PairStatus;
  readonly "cupola.pair.forget": { readonly ok: true };
  readonly "cupola.chats.recent": { readonly chats: ReadonlyArray<RecentChat> };
  readonly "cupola.chat.start": ChatStartResult;
  readonly "cupola.composer.options": ComposerOptions;
  readonly "cupola.computer.view": ComputerView;
  readonly "cupola.computer.permissions": ComputerPermissions;
  readonly "cupola.computer.permissions.open": PermissionOpenResult;
  readonly "cupola.computer.session": ComputerSessionAnswer;
  readonly "cupola.upgrade.status": UpgradeStatus;
  readonly "cupola.t3import.status": T3ImportStatus;
  readonly "cupola.t3import.start": T3ImportStatus;
  readonly "cupola.update.status": CupolaUpdate;
  readonly "cupola.tab.openBeside": OpenBesideResult;
  readonly "cupola.host.settings": HostSettingsAnswer;
  readonly "cupola.devices.list": DeviceList;
  readonly "cupola.devices.offer": PairingOfferResult;
  readonly "cupola.devices.cancel": DeviceAction;
  readonly "cupola.devices.waiting": WaitingDevices;
  readonly "cupola.devices.approve": DeviceAction;
  readonly "cupola.devices.decline": DeviceAction;
  readonly "cupola.devices.allow": DeviceAction;
  readonly "cupola.devices.remove": DeviceAction;
  readonly "cupola.computer.installed": Installation;
}

export type ControlResponse<T extends ControlRequest["t"]> = ControlResponses[T];

/** What answers the control messages: host/runtime.ts, from the paired computer. */
export interface Control {
  readonly pairStart: (link: string, port?: number) => Promise<PairStartResult>;
  readonly pairLocal: (port?: number) => Promise<PairStartResult>;
  readonly pairStatus: () => Promise<PairStatus>;
  readonly pairForget: () => Promise<{ readonly ok: true }>;
  readonly recentChats: (
    query: string,
    limit: number,
  ) => Promise<{ readonly chats: ReadonlyArray<RecentChat> }>;
  readonly startChat: (prompt: string, choice?: ChatChoice) => Promise<ChatStartResult>;
  readonly composerOptions: () => Promise<ComposerOptions>;
  readonly computerView: () => Promise<ComputerView>;
  readonly computerPermissions: () => Promise<ComputerPermissions>;
  readonly openComputerPermission: (permission: ComputerPermission) => Promise<PermissionOpenResult>;
  readonly computerSession: (call: ComputerSessionCall) => Promise<ComputerSessionAnswer>;
  readonly upgradeStatus: () => Promise<UpgradeStatus>;
  readonly t3ImportStatus: () => Promise<T3ImportStatus>;
  readonly t3ImportStart: () => Promise<T3ImportStatus>;
  readonly cupolaUpdate: (fresh?: boolean) => Promise<CupolaUpdate>;
  readonly hostSettings: (route: HostSettingsRoute, body?: Readonly<Record<string, unknown>>) => Promise<HostSettingsAnswer>;
  /** Phones and browsers: one entry for every `cupola.devices.*` message (host/devices.ts). */
  readonly devices: (request: DevicesRequest) => Promise<unknown>;
  readonly computerInstalled: () => Promise<Installation>;
}

export type DevicesRequest = Extract<ControlRequest, { readonly t: `cupola.devices.${string}` }>;

/** The app page's address for a chat: upstream's thread route `/$environmentId/$threadId`. */
export function chatPagePath(environmentId: string, chatId: string): string {
  return `index.html#/${encodeURIComponent(environmentId)}/${encodeURIComponent(chatId)}`;
}

/** The pairing page. The toolbar button and the new tab page lead here when nothing is paired. */
export const PAIR_PAGE = "pair.html";

// ---------------------------------------------------------------------------------------------
// Who may ask

export interface ControlSender {
  readonly id?: string;
  readonly origin?: string;
  readonly url?: string;
}

/**
 * Only Cupola's own pages may use the control interface. A web page cannot reach `onMessage` at
 * all (there is no `externally_connectable` and no content script), so this is a second lock: a
 * message that is not from an extension page of this extension is ignored.
 */
export function isOwnPage(sender: ControlSender, extensionId: string): boolean {
  const own = `chrome-extension://${extensionId}`;
  if (sender.id !== extensionId) return false;
  if (sender.origin !== undefined) return sender.origin === own;
  return sender.url !== undefined && sender.url.startsWith(`${own}/`);
}

const isString = (value: unknown): value is string => typeof value === "string";
/** A device or offer id as the computer gives them (UUIDs): it goes into a path. */
const isId = (value: unknown): value is string => isString(value) && /^[A-Za-z0-9_-]{1,128}$/.test(value);
/** What a person types for a code: short, one line. */
const isCode = (value: unknown): value is string => isString(value) && value.length <= 64 && !/[\r\n]/.test(value);

/** Another computer's key as `cupola.computers.add` made it (seam/protocol.ts `COMPUTER_KEY`). */
const isComputerKey = (value: unknown): value is string => isString(value) && /^computer-[0-9a-f]{12}$/.test(value);

/** The messages that may name another computer: pairing, its Phones and browsers, its Settings routes. */
const namesComputer = (type: unknown): boolean =>
  typeof type === "string" && (type.startsWith("cupola.pair.") || type.startsWith("cupola.devices.") || type === "cupola.host.settings");

/** Checks a message's shape. Anything else is not a control message and gets no answer. */
export function parseControlRequest(message: unknown): ControlRequest | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const value = message as Record<string, unknown>;
  if (namesComputer(value.t) && value.computer !== undefined) {
    if (!isComputerKey(value.computer)) return undefined;
    const rest = parseControlRequest({ ...value, computer: undefined });
    return rest === undefined ? undefined : { ...rest, computer: value.computer } as ControlRequest;
  }
  switch (value.t) {
    case "cupola.pair.start":
      if (!isString(value.link)) return undefined;
      if (value.port === undefined) return { t: value.t, link: value.link };
      return typeof value.port === "number" ? { t: value.t, link: value.link, port: value.port } : undefined;
    case "cupola.pair.local":
      if (value.port === undefined) return { t: value.t };
      return typeof value.port === "number" ? { t: value.t, port: value.port } : undefined;
    case "cupola.pair.status":
    case "cupola.pair.forget":
    case "cupola.computers.list":
    case "cupola.computers.add":
      return { t: value.t };
    case "cupola.chats.recent":
      return isString(value.query) && typeof value.limit === "number"
        ? { t: value.t, query: value.query, limit: value.limit }
        : undefined;
    case "cupola.chat.start": {
      if (!isString(value.prompt)) return undefined;
      if (value.choice === undefined) return { t: value.t, prompt: value.prompt };
      const choice = parseChoice(value.choice);
      return choice === undefined ? undefined : { t: value.t, prompt: value.prompt, choice };
    }
    case "cupola.composer.options":
    case "cupola.computer.view":
    case "cupola.upgrade.status":
    case "cupola.t3import.status":
    case "cupola.t3import.start":
    case "cupola.computer.installed":
      return { t: value.t };
    case "cupola.computer.permissions":
      return { t: value.t };
    case "cupola.computer.permissions.open":
      return value.permission === "screenRecording" || value.permission === "accessibility" ? { t: value.t, permission: value.permission } : undefined;
    case "cupola.computer.session": {
      const { method, path, body } = value;
      if (method !== "GET" && method !== "POST" && method !== "DELETE") return undefined;
      if (!isString(path) || !COMPUTER_SESSION_PATH.test(path) || !computerSessionMethodFits(method, path)) return undefined;
      if (body === undefined) return { t: value.t, method, path };
      if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
      return { t: value.t, method, path, body: body as Record<string, unknown> };
    }
    case "cupola.update.status":
      return value.fresh === true ? { t: value.t, fresh: true } : { t: value.t };
    case "cupola.tab.openBeside":
      return isString(value.url) && isBesideUrl(value.url) ? { t: value.t, url: value.url } : undefined;
    case "cupola.host.settings": {
      if (!HOST_SETTINGS_ROUTE_NAMES.includes(value.route as HostSettingsRoute)) return undefined;
      const route = value.route as HostSettingsRoute;
      if (value.body === undefined) return { t: value.t, route };
      const body = value.body;
      return typeof body === "object" && body !== null && !Array.isArray(body) ? { t: value.t, route, body: body as Record<string, unknown> } : undefined;
    }
    case "cupola.devices.list":
    case "cupola.devices.offer":
    case "cupola.devices.waiting":
      return { t: value.t };
    case "cupola.devices.cancel":
      return isId(value.offerId) ? { t: value.t, offerId: value.offerId } : undefined;
    case "cupola.devices.decline":
    case "cupola.devices.remove":
      return isId(value.deviceId) ? { t: value.t, deviceId: value.deviceId } : undefined;
    case "cupola.devices.approve":
      return isId(value.deviceId) && isCode(value.code) ? { t: value.t, deviceId: value.deviceId, code: value.code } : undefined;
    case "cupola.devices.allow":
      return isCode(value.code) ? { t: value.t, code: value.code } : undefined;
    default:
      return undefined;
  }
}

function parseChoice(value: unknown): ChatChoice | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { projectId, instanceId, model, runtimeMode, options } = value as Record<string, unknown>;
  if (![projectId, instanceId, model, runtimeMode].every((field) => isString(field) && field !== "")) {
    return undefined;
  }
  const choice: ChatChoice = {
    projectId: projectId as string,
    instanceId: instanceId as string,
    model: model as string,
    runtimeMode: runtimeMode as string,
  };
  if (options === undefined) return choice;
  const parsed = parseOptions(options);
  return parsed === undefined ? undefined : { ...choice, options: parsed };
}

/** At most 16 options, each an id and a non-empty text or a switch; anything else refuses the choice. */
function parseOptions(value: unknown): ReadonlyArray<ChoiceOption> | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const options: Array<ChoiceOption> = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return undefined;
    const { id, value: setting } = item as Record<string, unknown>;
    if (!isString(id) || id.trim() === "") return undefined;
    if (!(typeof setting === "boolean" || (isString(setting) && setting.trim() !== ""))) return undefined;
    options.push({ id, value: setting });
  }
  return options;
}

/**
 * Runs one control request. `from` is the tab that asked: `cupola.tab.openBeside` opens beside it
 * (openBeside.ts) and needs no computer.
 */
export function answerControl(
  control: Control,
  request: ControlRequest,
  from?: chrome.tabs.Tab,
): Promise<unknown> {
  switch (request.t) {
    case "cupola.computers.list":
    case "cupola.computers.add":
      // Answered by the worker's computers (serveControl's `computers`), never by one computer's control.
      return Promise.resolve({ ok: false, reason: "Cupola in Chrome didn't answer. Reload this page and try again." });
    case "cupola.pair.start":
      return control.pairStart(request.link, request.port);
    case "cupola.pair.local":
      return control.pairLocal(request.port);
    case "cupola.pair.status":
      return control.pairStatus();
    case "cupola.pair.forget":
      return control.pairForget();
    case "cupola.chats.recent":
      return control.recentChats(request.query, request.limit);
    case "cupola.chat.start":
      return control.startChat(request.prompt, request.choice);
    case "cupola.composer.options":
      return control.composerOptions();
    case "cupola.computer.view":
      return control.computerView();
    case "cupola.computer.permissions":
      return control.computerPermissions();
    case "cupola.computer.permissions.open":
      return control.openComputerPermission(request.permission);
    case "cupola.computer.session":
      return control.computerSession(request);
    case "cupola.upgrade.status":
      return control.upgradeStatus();
    case "cupola.t3import.status":
      return control.t3ImportStatus();
    case "cupola.t3import.start":
      return control.t3ImportStart();
    case "cupola.update.status":
      return control.cupolaUpdate(request.fresh === true);
    case "cupola.tab.openBeside":
      return openBeside(request.url, from);
    case "cupola.host.settings":
      return control.hostSettings(request.route, request.body);
    case "cupola.devices.list":
    case "cupola.devices.offer":
    case "cupola.devices.cancel":
    case "cupola.devices.waiting":
    case "cupola.devices.approve":
    case "cupola.devices.decline":
    case "cupola.devices.allow":
    case "cupola.devices.remove":
      return control.devices(request);
    case "cupola.computer.installed":
      return control.computerInstalled();
  }
}

// ---------------------------------------------------------------------------------------------
// Registration

/** Every paired computer, for the messages that name one (host/computers.ts). */
export interface ControlComputers {
  /** One computer's control: this computer for `undefined`. */
  readonly control: (computer?: string) => Control | undefined;
  readonly list: () => Promise<ControlResponses["cupola.computers.list"]>;
  readonly add: () => Promise<ControlResponses["cupola.computers.add"]>;
  /** Forgets another computer for good (its runtime goes too); this computer's forget is its control's. */
  readonly forget: (computer: string) => Promise<void>;
}

const NO_SUCH_COMPUTER = "This browser isn't paired with that computer any more. Open Settings → Connections to pair it again.";

/** Runs a control request against the computer it names. */
export function answerFor(computers: ControlComputers, request: ControlRequest, from?: chrome.tabs.Tab): Promise<unknown> {
  if (request.t === "cupola.computers.list") return computers.list();
  if (request.t === "cupola.computers.add") return computers.add();
  const computer = "computer" in request ? request.computer : undefined;
  if (request.t === "cupola.pair.forget" && computer !== undefined) return computers.forget(computer).then(() => ({ ok: true }));
  const control = computers.control(computer);
  if (control === undefined) {
    return Promise.resolve(request.t === "cupola.pair.status" ? { state: "failed", reason: NO_SUCH_COMPUTER } : { ok: false, reason: NO_SUCH_COMPUTER });
  }
  return answerControl(control, request, from);
}

/**
 * Answers control messages from Cupola's own pages. `extra` answers additional message types (Install
 * update), each for the computer the message names (`computer`, a key as above; none is this
 * computer); they get the same sender check.
 */
export function serveControl(
  computers: ControlComputers,
  extra: Readonly<Record<string, (computer?: string) => Promise<unknown>>> = {},
): void {
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!isOwnPage(sender, chrome.runtime.id)) return false;
    const request = parseControlRequest(message);
    const type = typeof message === "object" && message !== null ? (message as { t?: unknown }).t : undefined;
    const hook = typeof type === "string" && Object.hasOwn(extra, type) ? extra[type] : undefined;
    const named = typeof message === "object" && message !== null ? (message as { computer?: unknown }).computer : undefined;
    const answer =
      request !== undefined
        ? answerFor(computers, request, sender.tab)
        : hook === undefined || (named !== undefined && !isComputerKey(named))
          ? undefined
          : hook(named);
    if (answer === undefined) return false;
    answer.then(respond, (error: unknown) => {
      console.error("Cupola control:", error);
      respond({ ok: false, reason: "Something went wrong in Cupola. Try again." });
    });
    return true;
  });
}
