/**
 * Every computer this browser is paired with. "This computer" is the pairing the extension was set
 * up with (runtime.ts `PRIMARY_SLOT`, on loopback); other computers are paired from Settings →
 * Connections → Other computers and dialed at the https address their pairing link names (the
 * address that computer publishes, e.g. its Tailscale name) or on another loopback port. Cupola's
 * relay is not dialed yet; T3's hosted relay never is. Each has its own
 * runtime: its own saved pairing, device key, sealed connection and kept descriptor.
 *
 * A tab reaches a computer through its link address: `this-computer.cupola.invalid`, or
 * `<key>.cupola.invalid` for another computer, which T3's app keeps as a saved environment
 * (src/app/otherComputers.ts). The worker routes each session and side channel by that address.
 */
import { COMPUTER_KEY, PRIMARY_COMPUTER, linkComputer } from "../../seam/protocol.ts";
import type { ComputerSummary } from "../control.ts";
import { otherSlot, startRuntime, type Runtime } from "./runtime.ts";
import { readDescriptor } from "./sideChannels.ts";
import type { SealedHost } from "./t3Socket.ts";

/** `chrome.storage.local`: the keys of the other computers that finished pairing, in the order they were added. */
export const COMPUTERS_KEY = "cupolaComputers";

export interface Computers {
  readonly primary: Runtime;
  /** Resolves once every saved computer's pairing has been read. */
  readonly ready: Promise<void>;
  /** This computer for `undefined` or `this-computer`; another computer by its key. */
  readonly get: (key?: string) => Runtime | undefined;
  /** The computer a link address names, if this browser has it. */
  readonly forUrl: (url: string | URL) => Runtime | undefined;
  /** Every runtime: this computer first, then the others in the order they were added. */
  readonly all: () => ReadonlyArray<Runtime>;
  /** A new runtime for a computer to pair; it is kept once its pairing finishes. */
  readonly add: () => Promise<string>;
  /** Forgets another computer: its pairing, device key and kept answers. */
  readonly forget: (key: string) => Promise<void>;
  readonly list: () => Promise<ReadonlyArray<ComputerSummary>>;
  /** Calls `listener` when any computer's connection changes or one is added or forgotten. */
  readonly subscribe: (listener: () => void) => () => void;
}

/** A runtime's sealed connection, followed across a new pairing of that computer. */
export function sealedHostOf(runtime: Runtime): SealedHost {
  return {
    call: async (method, params) => {
      const connection = runtime.connection();
      if (connection === undefined) throw new Error("Cupola is not connected to that computer.");
      return connection.call(method, params);
    },
    approvalSigner: () => runtime.connection()?.approvalSigner(),
    onNotification: (listener) => {
      let unlisten = () => {};
      let current: unknown;
      // The connection object changes when a computer is paired again; follow it.
      const attach = () => {
        const connection = runtime.connection();
        if (connection === current) return;
        unlisten();
        current = connection;
        unlisten = connection?.onNotification(listener) ?? (() => {});
      };
      attach();
      const unsubscribe = runtime.subscribe(attach);
      return () => {
        unsubscribe();
        unlisten();
      };
    },
  };
}

function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `computer-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function startComputers(primary: Runtime = startRuntime()): Computers {
  const others = new Map<string, Runtime>();
  /** Keys whose pairing finished: what is saved in COMPUTERS_KEY. */
  let saved: Array<string> = [];
  const listeners = new Set<() => void>();
  const tell = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.warn("Cupola: a listener for the computers failed.", error);
      }
    }
  };
  const save = () => chrome.storage.local.set({ [COMPUTERS_KEY]: saved });

  const open = (key: string): Runtime => {
    const runtime = startRuntime(otherSlot(key));
    others.set(key, runtime);
    runtime.subscribe((state) => {
      // Kept from the moment its pairing finishes; until then a worker restart drops it.
      if (state !== undefined && others.get(key) === runtime && !saved.includes(key)) {
        saved = [...saved, key];
        void save();
      }
      tell();
    });
    return runtime;
  };

  primary.subscribe(() => tell());

  const ready = chrome.storage.local.get(COMPUTERS_KEY).then(async (stored) => {
    const keys = stored[COMPUTERS_KEY];
    saved = Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string" && COMPUTER_KEY.test(key)) : [];
    await Promise.all(saved.map((key) => open(key).ready));
    await primary.ready;
  });

  const get = (key?: string): Runtime | undefined =>
    key === undefined || key === PRIMARY_COMPUTER ? primary : others.get(key);

  const summary = async (runtime: Runtime): Promise<ComputerSummary> => {
    const status = await runtime.control.pairStatus();
    const primaryOne = runtime === primary;
    const base = { key: runtime.slot.key, primary: primaryOne };
    if (status.state !== "connected") return { ...base, state: status.state };
    // The environment T3 knows the computer by: from the kept descriptor, or read once while connected.
    const kept = (await chrome.storage.local.get(runtime.slot.descriptorKey))[runtime.slot.descriptorKey] as
      | { readonly environmentId?: unknown }
      | undefined;
    let environmentId = typeof kept?.environmentId === "string" ? kept.environmentId : undefined;
    if (environmentId === undefined && status.connection === "connected") {
      try {
        const descriptor = await readDescriptor(runtime);
        if (typeof descriptor?.environmentId === "string") environmentId = descriptor.environmentId;
      } catch (error) {
        console.warn("Cupola: a computer's descriptor could not be read.", error);
      }
    }
    return {
      ...base,
      state: "connected",
      name: status.computer ?? "Computer",
      ...(status.address !== undefined ? { address: status.address } : {}),
      connection: status.connection ?? "connecting",
      ...(status.reason !== undefined ? { reason: status.reason } : {}),
      ...(environmentId !== undefined ? { environmentId } : {}),
    };
  };

  return {
    primary,
    ready,
    get,
    forUrl: (url) => {
      const key = linkComputer(url);
      return key === undefined ? undefined : get(key);
    },
    all: () => [primary, ...saved.flatMap((key) => others.get(key) ?? [])],
    add: async () => {
      await ready;
      const key = newKey();
      open(key);
      return key;
    },
    forget: async (key) => {
      await ready;
      const runtime = others.get(key);
      if (runtime === undefined) return;
      await runtime.control.pairForget();
      others.delete(key);
      saved = saved.filter((entry) => entry !== key);
      await save();
      tell();
    },
    list: async () => {
      await ready;
      return Promise.all([primary, ...saved.flatMap((key) => others.get(key) ?? [])].map(summary));
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
