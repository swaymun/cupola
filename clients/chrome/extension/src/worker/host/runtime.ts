/**
 * What the worker holds for the paired computer: the saved pairing, the one connection, the link
 * tabs are answered from, and the control interface (CONTROL.md) answered for real.
 */
import { deleteDeviceIdentity, type DeviceIdentity, loadOrCreateDeviceIdentity, parsePairingLink } from "@cupola/link";

import type {
  ChatStartResult,
  ComposerOptions,
  ComputerPermissions,
  ComputerSessionAnswer,
  ComputerSessionCall,
  ComputerSource,
  ComputerView,
  Control,
  PermissionOpenResult,
  PairStartResult,
  PairStatus,
  HostSettingsAnswer,
  T3ImportStatus,
  UpgradeStatus,
  CupolaUpdate,
  DevicesRequest,
} from "../control.ts";
import {
  beginLocalPairing,
  beginPairing,
  finishPairing,
  HostConnection,
  loopbackAddress,
  linkReason,
  PairingFailed,
  type LinkState,
  type PendingPairing,
  awaitAllow,
  isCommandPairing,
  LINK_ONLY_CAUSE,
  type Waiting,
  type SavedPairing,
} from "./connection.ts";
import {
  allowBrowser,
  approveDevice,
  cancelOffer,
  createOffer,
  declineDevice,
  listDevices,
  removeDevice,
  waitingDevices,
} from "./devices.ts";
import { askComputer } from "./native.ts";
import { composerOptions, recentChats, startChat, type Shell } from "./newChat.ts";
import { ShellCache, type ShellCacheStats } from "./shellCache.ts";
import { AUTH_KEY, DESCRIPTOR_KEY } from "./sideChannels.ts";
import type { SealedHost } from "./t3Socket.ts";
import { openComputerPermission, readComputerPermissions } from "./permissions.ts";
import { hostSettingsCall } from "./hostSettings.ts";
import { readCupolaUpdate } from "./update.ts";
import { type HostRequest, IMPORT_NOT_ANSWERING, readT3Import, readUpgrade, startT3Import } from "./upgrade.ts";

/**
 * Where one paired computer's runtime keeps what it knows. "This computer" (the pairing the extension
 * was set up with) keeps the names it always had; another computer (computers.ts) keeps its own,
 * with its own device key, so forgetting one computer never signs this browser out of another.
 */
export interface RuntimeSlot {
  /** `this-computer`, or another computer's key (seam/protocol.ts `COMPUTER_KEY`). */
  readonly key: string;
  /** `chrome.storage.local`: the saved pairing. */
  readonly savedKey: string;
  /** `chrome.storage.local`: T3's descriptor and auth descriptor last read (sideChannels.ts). */
  readonly descriptorKey: string;
  readonly authKey: string;
  /** The device key's name in the link's key store; this computer's is the default. */
  readonly deviceKey?: string;
  /**
   * Another computer is reached at the https address its pairing link names; this computer always
   * on loopback.
   */
  readonly dialsLinkOrigin: boolean;
}

export const PRIMARY_SLOT: RuntimeSlot = {
  key: "this-computer",
  savedKey: "cupolaPairing",
  descriptorKey: DESCRIPTOR_KEY,
  authKey: AUTH_KEY,
  dialsLinkOrigin: false,
};

/** The slot of another paired computer. */
export function otherSlot(key: string): RuntimeSlot {
  return {
    key,
    savedKey: `cupolaPairing:${key}`,
    descriptorKey: `${DESCRIPTOR_KEY}:${key}`,
    authKey: `${AUTH_KEY}:${key}`,
    deviceKey: `device:${key}`,
    dialsLinkOrigin: true,
  };
}

/**
 * Where a pasted link is dialed: on this computer's loopback port, or, for another computer, the
 * origin the link names (with a port, that port on this computer: another Cupola running here).
 */
function linkAddress(slot: RuntimeSlot, link: string, port: number | undefined): string {
  if (!slot.dialsLinkOrigin || port !== undefined) return loopbackAddress(port);
  try {
    return parsePairingLink(link).origin;
  } catch {
    // beginPairing says what is wrong with the link.
    return loopbackAddress();
  }
}
const POLL_MS = 1_000;
/** Tabs ask for the upgrade's progress every few seconds; one answer serves all of them for this long. */
const UPGRADE_FRESH_MS = 1_500;
/** Every app tab asks for Cupola's update on load; the computer reads its feed at most hourly anyway. */
const UPDATE_FRESH_MS = 60_000;
export const NOT_PAIRED =
  "Cupola is not connected to a computer yet. Pair it first, then start the chat again.";

export const COMPUTER_VIEW_OFF =
  "This computer does not share its screen. Turn on computer use in Cupola on the computer, then open this panel again.";
const COMPUTER_NOT_ANSWERING = "The computer did not list its screens. Try again in a moment.";
/**
 * The conversation a computer view of the whole computer belongs to (computer-sessions: the host
 * view, which any paired device may open), the one the phone's Computer screen uses too.
 */
export const HOST_VIEW_CONVERSATION = "wonder-host-view";

/** How long a page's question waits for a computer that is being dialed (connection.ts waits as long). */
const DIAL_WAIT_MS = 12_000;

/** A call failed while the connection says "connected": the computer is running, it did not answer. */
export const NOT_ANSWERING = "Cupola on this computer did not answer. Try again in a moment.";

/** Why a call to the computer failed, by the connection's phase now: not running only when it is away. */
const unreachableReason = (state: LinkState): string => (state.phase === "connected" ? NOT_ANSWERING : linkReason(state));

const OS_NAMES: Readonly<Record<string, string>> = {
  mac: "Mac",
  win: "Windows",
  linux: "Linux",
  cros: "ChromeOS",
};

/** `Chrome on Mac`: what `cupola devices` lists this browser as. */
async function deviceLabel(): Promise<string> {
  const { os } = await chrome.runtime.getPlatformInfo();
  return `Chrome on ${OS_NAMES[os] ?? "this computer"}`;
}

interface Active {
  readonly connection: HostConnection;
  /** T3's shell and config for the address bar, the new tab and new chats, on one kept socket. */
  readonly shell: ShellCache;
}

export interface Runtime {
  readonly slot: RuntimeSlot;
  readonly control: Control;
  /** The paired computer's sealed connection, once the saved pairing is read; `undefined` when nothing is paired. */
  readonly host: () => Promise<HostConnection | undefined>;
  /** Resolves once the saved pairing has been read. */
  readonly ready: Promise<void>;
  /** Paired or not, and the connection's state when paired. */
  readonly state: () => LinkState | undefined;
  /** Sealed sockets that reached "connected" since the worker started (diagnostics). */
  readonly socketsConnected: () => number;
  /** The kept shell's sockets and downloads for the current connection (diagnostics). */
  readonly shellStats: () => ShellCacheStats | undefined;
  /** Liveness checks the computer answered on the current connection (diagnostics). */
  readonly pingsAnswered: () => number;
  /** Frames that arrived from the computer on the current connection (diagnostics). */
  readonly framesHeard: () => number;
  /** Resolves `true` once connected, `false` when that did not happen within `ms`. */
  readonly connected: (ms: number) => Promise<boolean>;
  /** The paired computer's connection, if any. */
  readonly connection: () => HostConnection | undefined;
  /**
   * Calls `listener` on every change of the connection's state, when a computer is paired (a new
   * connection object) and when one is forgotten; returns the unsubscribe.
   */
  readonly subscribe: (listener: (state: LinkState | undefined) => void) => () => void;
  /** Calls `listener` with T3's shell each time it changes, and `undefined` when there is none to follow. */
  readonly subscribeShell: (listener: (shell: Shell | undefined) => void) => () => void;
}

export function startRuntime(slot: RuntimeSlot = PRIMARY_SLOT): Runtime {
  const keyOptions = slot.deviceKey === undefined ? {} : { name: slot.deviceKey };
  const deviceIdentity = () => loadOrCreateDeviceIdentity(keyOptions);
  let active: Active | undefined;
  let pending: Waiting | undefined;
  let failure: string | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let upgradeAnswer: { readonly at: number; readonly status: Promise<UpgradeStatus> } | undefined;
  let updateAnswer: { readonly at: number; readonly status: Promise<CupolaUpdate> } | undefined;
  const waiters = new Set<() => void>();
  const listeners = new Set<(state: LinkState | undefined) => void>();
  const shellListeners = new Set<(shell: Shell | undefined) => void>();

  const runtime: Runtime = {
    slot,
    control: undefined as unknown as Control,
    host: undefined as unknown as Runtime["host"],
    ready: undefined as unknown as Promise<void>,
    state: () => active?.connection.state,
    connection: () => active?.connection,
    socketsConnected: () => active?.connection.connects ?? 0,
    shellStats: () => active?.shell.stats(),
    pingsAnswered: () => active?.connection.pingsAnswered ?? 0,
    framesHeard: () => active?.connection.framesHeard ?? 0,
    connected: async (ms) => {
      const deadline = Date.now() + ms;
      while (active?.connection.state.phase !== "connected") {
        const left = deadline - Date.now();
        if (left <= 0) return false;
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            waiters.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, left);
          waiters.add(wake);
        });
      }
      return true;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeShell: (listener) => {
      shellListeners.add(listener);
      listener(active?.shell.current());
      return () => shellListeners.delete(listener);
    },
  };
  /**
   * True once connected. A question asked while the connection is "connecting" waits for it, as
   * the connection's own calls do (connection.ts `#connected`), so a page does not keep an outage
   * line from a dial that succeeds a moment later; "reconnecting" is answered at once.
   */
  const dialed = async (connection: HostConnection): Promise<boolean> => {
    if (connection.state.phase === "connecting") await runtime.connected(DIAL_WAIT_MS);
    return connection.state.phase === "connected";
  };

  const changed = () => {
    for (const wake of [...waiters]) wake();
    const state = active?.connection.state;
    // The shell is followed while connected; a socket of a connection that went away is gone.
    if (state?.phase === "connected") active?.shell.follow();
    else active?.shell.reset();
    // A computer that comes back may have restarted on another version (`cupola update`).
    if (state?.phase !== "connected") updateAnswer = undefined;
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch (error) {
        console.warn("Cupola: a listener for the connection's state failed.", error);
      }
    }
  };

  const activate = async (saved: SavedPairing) => {
    const device = await deviceIdentity();
    const connection = new HostConnection(saved, device, {
      onState: () => changed(),
      onSaved: (next) => void chrome.storage.local.set({ [slot.savedKey]: next }),
      looksElsewhere: !slot.dialsLinkOrigin,
      // Native messaging reaches only this computer's Cupola; another computer is never asked.
      ...(slot.dialsLinkOrigin ? {} : { askComputer }),
    });
    const shell = new ShellCache(connection, (next) => {
      // A dropped shell is always told (the badge clears); a shell only from the current computer.
      if (next !== undefined && active?.connection !== connection) return;
      for (const listener of [...shellListeners]) listener(next);
    });
    active = { connection, shell };
    connection.start();
    changed();
  };

  const ready = chrome.storage.local.get(slot.savedKey).then(async (stored) => {
    const saved = stored[slot.savedKey] as SavedPairing | undefined;
    if (saved !== undefined) await activate(saved);
  });

  const forget = async () => {
    clearTimeout(pollTimer);
    pending = undefined;
    failure = undefined;
    const was = active;
    active = undefined;
    was?.shell.close();
    was?.connection.close();
    await chrome.storage.local.remove([slot.savedKey, slot.descriptorKey, slot.authKey]);
    // A new pairing gets a new key: the computer's entry for the old one can never sign in again.
    await deleteDeviceIdentity(keyOptions);
    changed();
  };

  const poll = (mine: Waiting) => {
    pollTimer = setTimeout(async () => {
      if (pending !== mine) return;
      try {
        const device = await deviceIdentity();
        if (isCommandPairing(mine)) {
          // Waiting for `cupola allow`: once it ran, sign in with the claim it made.
          const claimed = await awaitAllow(mine, device);
          if (pending !== mine) return;
          pending = claimed ?? mine;
          poll(pending);
          return;
        }
        const saved = await finishPairing(mine, device);
        if (pending !== mine) return;
        if (saved === null) {
          poll(mine);
          return;
        }
        await chrome.storage.local.set({ [slot.savedKey]: saved });
        await activate(saved);
        // Only now: a status asked in between still says "waiting", never "nothing paired".
        pending = undefined;
      } catch (error) {
        if (pending !== mine) return;
        pending = undefined;
        failure =
          error instanceof PairingFailed
            ? error.message
            : "Pairing did not finish. Try again.";
        if (!(error instanceof PairingFailed)) console.warn("Cupola: pairing stopped.", error);
      }
    }, POLL_MS);
  };

  const t3Import = async (what: "status" | "start"): Promise<T3ImportStatus> => {
    await ready;
    if (active === undefined) return { state: "unavailable", reason: NOT_PAIRED };
    const { connection } = active;
    if (!(await dialed(connection))) {
      return {
        state: "unavailable",
        reason: linkReason(connection.state),
      };
    }
    const request = (method: string, path: string, body?: unknown) => connection.request(method, path, body);
    try {
      return await (what === "start" ? startT3Import(request) : readT3Import(request));
    } catch (error) {
      console.warn(`Cupola: the import's ${what} could not be read.`, error);
      return { state: "failed", reason: IMPORT_NOT_ANSWERING };
    }
  };

  /** One question for Settings, or why the computer cannot be asked, as `{ ok: false, reason }`. */
  const onComputer = async <T,>(what: string, ask: (request: HostRequest) => Promise<T>): Promise<T | { readonly ok: false; readonly reason: string }> => {
    await ready;
    if (active === undefined) return { ok: false, reason: NOT_PAIRED };
    const { connection } = active;
    if (!(await dialed(connection))) return { ok: false, reason: linkReason(connection.state) };
    try {
      return await ask((method, path, body) => connection.request(method, path, body));
    } catch (error) {
      console.warn(`Cupola: the computer's ${what} could not be read.`, error);
      return { ok: false, reason: unreachableReason(connection.state) };
    }
  };

  /** Starts one pairing (a pasted link or the owner's click) and polls for the computer's answer. */
  const startPairing = async (begin: (device: DeviceIdentity) => Promise<Waiting>, fallback: string): Promise<PairStartResult> => {
    await ready;
    try {
      if (active !== undefined) await forget();
      clearTimeout(pollTimer);
      pending = undefined;
      failure = undefined;
      const started = await begin(await deviceIdentity());
      pending = started;
      poll(started);
      return isCommandPairing(started)
        ? { ok: true, computer: "this computer", command: started.command, fingerprint: started.fingerprint, expiresAtMs: started.expiresAtMs }
        : { ok: true, verification: started.verification, computer: "this computer", deviceId: started.deviceId };
    } catch (error) {
      if (error instanceof PairingFailed) {
        return { ok: false, reason: error.message, ...(error.cause === LINK_ONLY_CAUSE ? { linkOnly: true } : {}) };
      }
      console.warn("Cupola: pairing could not start.", error);
      return { ok: false, reason: fallback };
    }
  };

  const control: Control = {
    pairLocal: async (port) =>
      startPairing(
        async (device) => beginLocalPairing(loopbackAddress(port), device, { label: await deviceLabel(), model: "Chrome" }),
        "Pairing could not start. Try again in a moment.",
      ),
    pairStart: async (link, port): Promise<PairStartResult> => {
      await ready;
      try {
        if (active !== undefined) await forget();
        clearTimeout(pollTimer);
        pending = undefined;
        failure = undefined;
        const device = await deviceIdentity();
        const started = await beginPairing(link, linkAddress(slot, link, port), device, {
          label: await deviceLabel(),
          model: "Chrome",
        });
        pending = started;
        poll(started);
        return {
          ok: true,
          verification: started.verification,
          computer: "this computer",
          deviceId: started.deviceId,
        };
      } catch (error) {
        if (error instanceof PairingFailed) return { ok: false, reason: error.message };
        console.warn("Cupola: pairing could not start.", error);
        return { ok: false, reason: "Pairing could not start. Run cupola pair again and paste the new link." };
      }
    },
    pairStatus: async (): Promise<PairStatus> => {
      await ready;
      if (active !== undefined) {
        const { connection } = active;
        const state = connection.state;
        return {
          state: "connected",
          computer: await connection.currentName(),
          address: connection.address,
          connection: state.phase,
          ...(state.phase === "reconnecting" ? { reason: state.sentence, action: "startCupola" as const } : {}),
          ...(state.phase === "differentComputer" ? { reason: state.sentence, action: "pairAgain" as const } : {}),
          ...(state.phase === "stopped" ? { reason: state.sentence, action: "pairAgain" as const, stop: state.stop } : {}),
        };
      }
      if (pending !== undefined && isCommandPairing(pending)) {
        return {
          state: "waiting",
          computer: "this computer",
          command: pending.command,
          fingerprint: pending.fingerprint,
          expiresAtMs: pending.expiresAtMs,
        };
      }
      if (pending !== undefined) {
        return {
          state: "waiting",
          computer: "this computer",
          verification: pending.verification,
          deviceId: pending.deviceId,
          ...(pending.local === true ? { local: true } : {}),
        };
      }
      if (failure !== undefined) return { state: "failed", reason: failure };
      return { state: "none" };
    },
    pairForget: async () => {
      await ready;
      await forget();
      return { ok: true };
    },
    recentChats: async (query, limit) => {
      await ready;
      if (active === undefined || !(await dialed(active.connection))) return { chats: [] };
      const { connection, shell } = active;
      try {
        return { chats: await recentChats(shell, await connection.currentName(), query, limit) };
      } catch (error) {
        console.warn("Cupola: recent chats could not be read.", error);
        return { chats: [] };
      }
    },
    startChat: async (prompt, choice): Promise<ChatStartResult> => {
      await ready;
      if (prompt.trim() === "") return { ok: false, reason: "Type what you want the agent to do first." };
      if (active === undefined) return { ok: false, reason: NOT_PAIRED };
      const { connection, shell } = active;
      if (connection.state.phase === "stopped") return { ok: false, reason: connection.state.sentence };
      try {
        return await startChat(shell, prompt, choice);
      } catch (error) {
        console.warn("Cupola: the chat did not start.", error);
        return { ok: false, reason: unreachableReason(connection.state), unreachable: true };
      }
    },
    computerView: async (): Promise<ComputerView> => {
      await ready;
      if (active === undefined) return { ok: false, reason: NOT_PAIRED };
      const { connection } = active;
      await dialed(connection);
      const base = { ok: true as const, computer: await connection.currentName(), connection: connection.state.phase };
      if (connection.state.phase !== "connected") {
        return {
          ...base,
          available: false,
          sources: [],
          reason: linkReason(connection.state),
        };
      }
      try {
        const answer = await connection.request("GET", "/api/v1/computer/sources/windows");
        const body = answer.json as {
          readonly available?: unknown;
          readonly sources?: unknown;
          readonly control?: { readonly available?: unknown; readonly reason?: unknown } | null;
        } | null;
        if (answer.status !== 200 || body === null) {
          return { ...base, available: false, sources: [], reason: COMPUTER_NOT_ANSWERING };
        }
        const sources = (Array.isArray(body.sources) ? body.sources : []).flatMap((entry): Array<ComputerSource> => {
          const source = entry as Record<string, unknown>;
          if (typeof source.id !== "string" || typeof source.name !== "string") return [];
          return [
            {
              id: source.id,
              name: source.name,
              ...(typeof source.appName === "string" ? { appName: source.appName } : {}),
              ...(typeof source.windowTitle === "string" ? { windowTitle: source.windowTitle } : {}),
            },
          ];
        });
        // A Mac says why it refuses input in the same answer; a computer that does not say adds nothing.
        const control = body.control;
        const controlReason =
          typeof control === "object" && control !== null && control.available === false && typeof control.reason === "string"
            ? { controlReason: control.reason }
            : {};
        return body.available === true
          ? { ...base, available: true, sources, ...controlReason }
          : { ...base, available: false, sources: [], reason: COMPUTER_VIEW_OFF, ...controlReason };
      } catch (error) {
        console.warn("Cupola: the computer's screens could not be read.", error);
        return { ...base, available: false, sources: [], reason: COMPUTER_NOT_ANSWERING };
      }
    },
    computerPermissions: async (): Promise<ComputerPermissions> =>
      onComputer("permissions", (request) => readComputerPermissions(request)),
    openComputerPermission: async (permission): Promise<PermissionOpenResult> =>
      onComputer("open", (request) => openComputerPermission(request, permission)),
    computerSession: async (call: ComputerSessionCall): Promise<ComputerSessionAnswer> => {
      await ready;
      if (active === undefined) return { ok: false, reason: NOT_PAIRED };
      const { connection } = active;
      if (!(await dialed(connection))) return { ok: false, reason: linkReason(connection.state) };
      // The open and the signaling calls name the computer and the view; the worker says which,
      // so a page cannot point a view at another computer or another chat.
      const named = call.path === "/api/v1/computer/sessions" || call.path.includes("/signaling");
      const body =
        call.body === undefined && !named
          ? undefined
          : {
              ...call.body,
              ...(named ? { hostInstallationId: connection.computer.id, conversationId: HOST_VIEW_CONVERSATION } : {}),
            };
      try {
        const answer = await connection.request(call.method, call.path, body);
        return { ok: true, status: answer.status, json: answer.json };
      } catch (error) {
        console.warn("Cupola: a computer view call did not finish.", error);
        return { ok: false, reason: unreachableReason(connection.state) };
      }
    },
    upgradeStatus: async (): Promise<UpgradeStatus> => {
      await ready;
      if (active?.connection.state.phase !== "connected") return { state: "none" };
      const { connection } = active;
      if (upgradeAnswer === undefined || Date.now() - upgradeAnswer.at > UPGRADE_FRESH_MS) {
        upgradeAnswer = {
          at: Date.now(),
          status: readUpgrade((method, path, body) => connection.request(method, path, body)).catch((error: unknown) => {
            console.warn("Cupola: the upgrade's progress could not be read.", error);
            return { state: "none" } as const;
          }),
        };
      }
      return upgradeAnswer.status;
    },
    computerInstalled: async () => (await askComputer()).installation,
    cupolaUpdate: async (fresh = false): Promise<CupolaUpdate> => {
      await ready;
      if (active?.connection.state.phase !== "connected") return { state: "unknown" };
      const { connection } = active;
      if (fresh || updateAnswer === undefined || Date.now() - updateAnswer.at > UPDATE_FRESH_MS) {
        updateAnswer = {
          at: Date.now(),
          status: readCupolaUpdate((method, path, body) => connection.request(method, path, body)).catch((error: unknown) => {
            console.warn("Cupola: the computer's Cupola version could not be read.", error);
            return { state: "unknown" } as const;
          }),
        };
      }
      return updateAnswer.status;
    },
    hostSettings: async (route, body): Promise<HostSettingsAnswer> => {
      await ready;
      if (active === undefined) return { ok: false, reason: NOT_PAIRED };
      const { connection } = active;
      if (!(await dialed(connection))) return { ok: false, reason: linkReason(connection.state) };
      return hostSettingsCall((method, path, sent) => connection.request(method, path, sent), route, body);
    },
    devices: async (asked: DevicesRequest): Promise<unknown> => {
      await ready;
      if (active === undefined) return { ok: false, reason: NOT_PAIRED };
      const { connection } = active;
      if (!(await dialed(connection))) return { ok: false, reason: linkReason(connection.state) };
      const request = (method: string, path: string, body?: unknown) => connection.request(method, path, body);
      try {
        switch (asked.t) {
          case "cupola.devices.list":
            return await listDevices(request, connection.approvalSigner().deviceId);
          case "cupola.devices.offer":
            return await createOffer(request);
          case "cupola.devices.cancel":
            return await cancelOffer(request, asked.offerId);
          case "cupola.devices.waiting":
            return await waitingDevices(request);
          case "cupola.devices.approve":
            return await approveDevice(request, connection.approvalSigner(), asked.deviceId, asked.code);
          case "cupola.devices.decline":
            return await declineDevice(request, asked.deviceId);
          case "cupola.devices.allow":
            return await allowBrowser(request, connection.approvalSigner(), asked.code);
          case "cupola.devices.remove":
            return await removeDevice(request, connection.approvalSigner(), asked.deviceId);
        }
      } catch (error) {
        console.warn(`Cupola: ${asked.t} did not finish.`, error);
        return { ok: false, reason: unreachableReason(connection.state) };
      }
    },
    t3ImportStatus: async (): Promise<T3ImportStatus> => t3Import("status"),
    t3ImportStart: async (): Promise<T3ImportStatus> => t3Import("start"),
    composerOptions: async (): Promise<ComposerOptions> => {
      await ready;
      if (active === undefined) return { ok: false, reason: NOT_PAIRED };
      const { connection, shell } = active;
      if (connection.state.phase === "stopped") return { ok: false, reason: connection.state.sentence };
      try {
        return await composerOptions(shell);
      } catch (error) {
        console.warn("Cupola: the new tab's agents and Projects could not be read.", error);
        return { ok: false, reason: unreachableReason(connection.state), unreachable: true };
      }
    },
  };

  const host = async (): Promise<HostConnection | undefined> => {
    await ready.catch(() => {});
    return active?.connection;
  };

  return Object.assign(runtime, { control, host, ready });
}
