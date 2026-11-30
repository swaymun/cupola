/**
 * What Cupola on this computer tells this browser through Chrome's native messaging
 * (W18-CHROME-FIND-MOVED-HOST): where each Cupola set up here listens, and whether its host runs.
 * The host is clients/t3/cupola/cli/src/chromeNative.ts, which `cupola setup` and every host start
 * register with the browsers for Cupola's extension IDs only.
 *
 * Two things follow from the answer:
 * - addresses to look at when the saved one is quiet (connection.ts `otherAddresses`): a computer
 *   whose `--listen` moved is found there; only a host that proves the pinned key is used;
 * - what is known about Cupola here when Start Cupola brings nothing up (app/reconnect.tsx):
 *   Chrome finds no such host (`absent`: not installed), it is installed and stopped, or it runs
 *   but does not answer.
 */

/** The native messaging host's name (chromeNative.ts CHROME_NATIVE_HOST). */
export const NATIVE_HOST = "com.saimun.cupola";
/** Starting Node and reading a few files takes well under a second; a host that takes longer says nothing. */
const NATIVE_MS = 10_000;

/**
 * - `running`: Cupola is installed and a host runs (it may still be starting, or not answering).
 * - `stopped`: Cupola is installed here; no host runs.
 * - `absent`: Chrome finds no Cupola registered on this computer.
 * - `unknown`: the question could not be asked or answered.
 */
export type Installation = "running" | "stopped" | "absent" | "unknown";

export interface NativeAnswer {
  readonly installation: Installation;
  /** Loopback addresses (`http://127.0.0.1:<port>`) where a Cupola set up here listens, newest set up first. */
  readonly addresses: ReadonlyArray<string>;
}

const LOOPBACK = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/;

/** The answer's shape, as chromeNative.ts writes it; anything else is `unknown`. */
export function readAnswer(reply: unknown): NativeAnswer {
  const hosts = (reply as { t?: unknown; hosts?: unknown } | null)?.hosts;
  if ((reply as { t?: unknown } | null)?.t !== "where" || !Array.isArray(hosts)) return { installation: "unknown", addresses: [] };
  const addresses: Array<string> = [];
  let running = false;
  for (const host of hosts as ReadonlyArray<unknown>) {
    const { address, running: runs } = (host ?? {}) as { address?: unknown; running?: unknown };
    // This build dials only 127.0.0.1 (manifest host_permissions).
    const port = typeof address === "string" ? Number(LOOPBACK.exec(address)?.[1]) : Number.NaN;
    if (!(port >= 1 && port <= 65535)) continue;
    if (!addresses.includes(address as string)) addresses.push(address as string);
    if (runs === true) running = true;
  }
  return { installation: running ? "running" : "stopped", addresses };
}

/** Chrome's error when no host of that name is registered for this browser. */
const NOT_FOUND = /native messaging host not found/i;

/** Asks Cupola on this computer. Never throws. */
export function askComputer(): Promise<NativeAnswer> {
  const send = globalThis.chrome?.runtime?.sendNativeMessage;
  if (typeof send !== "function") return Promise.resolve({ installation: "unknown", addresses: [] });
  return new Promise((resolve) => {
    let done = false;
    const finish = (answer: NativeAnswer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(answer);
    };
    const timer = setTimeout(() => finish({ installation: "unknown", addresses: [] }), NATIVE_MS);
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST, { t: "where" }, (reply: unknown) => {
        const error = chrome.runtime.lastError;
        if (error !== undefined) {
          finish({ installation: NOT_FOUND.test(error.message ?? "") ? "absent" : "unknown", addresses: [] });
          return;
        }
        finish(readAnswer(reply));
      });
    } catch {
      finish({ installation: "unknown", addresses: [] });
    }
  });
}
