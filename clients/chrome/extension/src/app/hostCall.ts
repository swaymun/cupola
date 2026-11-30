/**
 * One way for Cupola's settings sections to ask the paired computer something (docs/cupola-settings-map.md):
 * a control message to the service worker (`ask`, pages/control.ts), which carries it to the host's
 * authenticated device routes over the sealed channel, the path This computer, Updates and the T3
 * import already use. A section never dials the computer itself and never uses the loopback
 * capability the `cupola` CLI has.
 *
 * `useHostCall` keeps what a section shows honest: loading while the question is on its way, the
 * answer, or why there is none in plain words (not paired, not connected, the computer's own
 * refusal, or the background page not answering). A section that reads on show passes `load: true`;
 * it asks again when the computer reconnects. A button calls `run()` and shows `status`.
 *
 * Follow-up units add the control message their section needs (worker/control.ts) and call it here.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { ask, onLinkChange } from "../pages/control.ts";
import type { ControlRequest, ControlResponse } from "../worker/control.ts";

export type HostCallStatus<T> =
  | { readonly state: "idle" }
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly value: T }
  /** `lasting`: the computer said asking again will not help (worker/control.ts `HostSettingsAnswer`). */
  | { readonly state: "failed"; readonly reason: string; readonly lasting?: true };

export interface HostCall<T> {
  readonly status: HostCallStatus<T>;
  /** Asks now; resolves with the answer, or `undefined` when `status` says why there is none. */
  readonly run: () => Promise<T | undefined>;
}

export const NOT_PAIRED = "This browser isn't paired with a computer. Pair it under Connections → This computer.";
export const NOT_CONNECTED = "Cupola on the computer isn't connected right now.";
export const NO_WORKER = "Cupola in Chrome didn't answer. Reload this page and try again.";

/** Why a computer that is not reachable now cannot answer, in the words the pairing page uses. */
async function unreachableReason(): Promise<string | undefined> {
  const pair = await ask({ t: "cupola.pair.status" });
  if (pair.state !== "connected") return NOT_PAIRED;
  if (pair.connection !== undefined && pair.connection !== "connected") return pair.reason ?? NOT_CONNECTED;
  return undefined;
}

/** A worker answer of `{ ok: false, reason }` is a refusal, said in its own words. */
function refusal(answer: unknown): string | undefined {
  if (typeof answer !== "object" || answer === null) return undefined;
  const { ok, reason } = answer as { ok?: unknown; reason?: unknown };
  if (ok !== false) return undefined;
  return typeof reason === "string" && reason.trim() !== "" ? reason : "Cupola on the computer refused this. Try again.";
}

/**
 * One question without a hook, for state several sections share (hostSettings.tsx): the answer, or
 * why there is none, in the same words `useHostCall` shows.
 */
export async function askHost<R extends ControlRequest>(request: R): Promise<HostCallStatus<ControlResponse<R["t"]>>> {
  try {
    const unreachable = await unreachableReason();
    if (unreachable !== undefined) return { state: "failed", reason: unreachable };
    const answer = await ask(request);
    const refused = refusal(answer);
    if (refused !== undefined) {
      const lasting = (answer as { lasting?: unknown }).lasting === true;
      return lasting ? { state: "failed", reason: refused, lasting: true } : { state: "failed", reason: refused };
    }
    return { state: "ready", value: answer };
  } catch {
    return { state: "failed", reason: NO_WORKER };
  }
}

export function useHostCall<R extends ControlRequest>(request: R, options: { readonly load?: boolean } = {}): HostCall<ControlResponse<R["t"]>> {
  type Answer = ControlResponse<R["t"]>;
  const [status, setStatus] = useState<HostCallStatus<Answer>>(options.load === true ? { state: "loading" } : { state: "idle" });
  const latest = useRef(request);
  latest.current = request;
  const live = useRef(true);
  const sequence = useRef(0);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const run = useCallback(async (): Promise<Answer | undefined> => {
    const mine = ++sequence.current;
    const settle = (next: HostCallStatus<Answer>) => {
      // Only the newest question's answer shows, and none after the section has gone.
      if (live.current && mine === sequence.current) setStatus(next);
    };
    settle({ state: "loading" });
    const answered = await askHost(latest.current);
    settle(answered);
    return answered.state === "ready" ? answered.value : undefined;
  }, []);

  const key = JSON.stringify(request);
  useEffect(() => {
    if (options.load !== true) return;
    void run();
    return onLinkChange((phase) => {
      if (phase === "connected") void run();
    });
  }, [options.load, key, run]);

  return { status, run };
}
