/**
 * Settings → About → Install update (`cupola.update.install`): asks the paired computer to run
 * `cupola update` (update.ts `installCupolaUpdate`) over the runtime's sealed connection.
 *
 * It sits beside the runtime, not in it: it needs only the runtime's public `ready`, `host` and
 * `connected`, and main.ts answers `cupola.update.install` with it through `serveControl`'s `extra`
 * hook (app/cupolaUpdateTypes.ts).
 */
import type { CupolaUpdateInstallResult } from "../../app/cupolaUpdateTypes.ts";
import { linkReason, type LinkState } from "./connection.ts";
import { NOT_ANSWERING, NOT_PAIRED, type Runtime } from "./runtime.ts";
import { installCupolaUpdate } from "./update.ts";

/** As long as the runtime's own questions wait for a computer being dialed (runtime.ts `DIAL_WAIT_MS`). */
const DIAL_WAIT_MS = 12_000;

/** Why the call failed, by the connection's phase now (runtime.ts `unreachableReason`). */
const unreachableReason = (state: LinkState): string => (state.phase === "connected" ? NOT_ANSWERING : linkReason(state));

export function cupolaUpdateInstaller(
  runtime: Pick<Runtime, "ready" | "host" | "connected">,
): () => Promise<CupolaUpdateInstallResult> {
  return async () => {
    const connection = await runtime.host();
    if (connection === undefined) return { ok: false, reason: NOT_PAIRED };
    // A question asked while dialing waits for it, as the runtime's own do; "reconnecting" answers at once.
    if (connection.state.phase === "connecting") await runtime.connected(DIAL_WAIT_MS);
    if (connection.state.phase !== "connected") return { ok: false, reason: linkReason(connection.state) };
    try {
      return await installCupolaUpdate((method, path, body) => connection.request(method, path, body));
    } catch (error) {
      console.warn("Cupola: the computer did not answer Install update.", error);
      return { ok: false, reason: unreachableReason(connection.state) };
    }
  };
}
