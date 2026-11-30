// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
// @effect-diagnostics globalTimers:off -- pairing polls the daemon and waits on the person.
/**
 * `cupola pair`: asks the daemon for a pairing offer, shows its link and code in this terminal
 * only, and connects the phone once the person types the six-digit verification code it shows
 * (crates/wonderd/src/headless/main.rs `pair`, `pairing_offer`, `pair_with_local`, `pair_offer`,
 * `decide_with_local`, `cancel_offer`). The link carries the pairing secret: it is written to
 * stdout and nowhere else, never to a log.
 */
import * as NodeReadline from "node:readline";

import { apiStatus, codeMismatch, codeWithdrawn, methodMissing, notFound } from "./local.ts";
import { CliError } from "./paths.ts";
import { Stopper } from "./supervisor.ts";

/** What pairing needs of the daemon connection (`Local`): one call at a time. */
export interface Caller {
  readonly call: (method: string, params?: unknown) => Promise<unknown>;
}

/** crates/wonderd/src/headless/main.rs PairVia */
export type PairVia =
  /** `--route tailscale`: the main route only. */
  | { readonly kind: "main" }
  /** `--route home`: a home network address. */
  | { readonly kind: "home" }
  /** No `--route`: the main route, or same Wi-Fi while the main route is not ready and `home` is on. */
  | { readonly kind: "any"; readonly home: boolean }
  /** `--route loopback`: a browser on this computer, which uses the link only for its key and secret. */
  | { readonly kind: "loopback" };

const PAIR_TIMEOUT = { code: "pair_timeout", fix: "cupola pair", retryable: true } as const;

/** Marks an offer whose link works only on this computer's home network (HOME_OFFER). */
const HOME_OFFER = "cupolaHomeNetwork";

/** The host's 503 to a same Wi-Fi offer, in words the person can act on (its own text names a restart `cupola setup --lan on` now does). */
export const HOME_NOT_SERVED = "Same Wi-Fi connections are not running on this computer. Run `cupola status` to see why.";

type Offer = Record<string, unknown>;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);

/**
 * crates/wonderd/src/headless/main.rs pairing_offer. A 503 means the connection address is still
 * coming up, or there is no Tailscale yet; a phone on the same Wi-Fi can still pair then. A browser
 * on this computer (`--route loopback`) pairs whatever the routes are.
 */
export async function pairingOffer(local: Caller, via: PairVia): Promise<Offer> {
  const home = async (): Promise<Offer> => {
    try {
      return { ...record(await local.call("pairing.offer", { route: "home" })), [HOME_OFFER]: true };
    } catch (error) {
      // Same Wi-Fi connections are on in the settings, yet the host serves no home address: `status` says why.
      if (apiStatus(error) === 503) throw new CliError(HOME_NOT_SERVED);
      throw error;
    }
  };
  if (via.kind === "home") return home();
  // The browser dials the host on loopback, so it needs neither the main route nor a home address.
  if (via.kind === "loopback") return record(await local.call("pairing.offer", { route: "loopback" }));
  try {
    return record(await local.call("pairing.offer"));
  } catch (error) {
    if (apiStatus(error) !== 503) throw error;
    if (via.kind === "main") throw new CliError("This computer's connection address isn't ready yet. Check `cupola status`.");
    if (!via.home) {
      throw new CliError(
        "Tailscale is not ready yet, and same Wi-Fi connections are turned off. Turn them on with `cupola setup --lan on`, or check `cupola status`.",
      );
    }
    try {
      return await home();
    } catch (homeError) {
      throw new CliError(
        `Tailscale is not ready yet, and same Wi-Fi pairing failed: ${homeError instanceof Error ? homeError.message : String(homeError)}`,
      );
    }
  }
}

/** crates/wonderd/src/headless/main.rs cancel_offer: an offer already gone is fine. */
export async function cancelOffer(local: Caller, offerId: string): Promise<void> {
  try {
    await local.call("pairing.cancel", { offerId });
  } catch (error) {
    if (!notFound(error)) throw error;
  }
}

/** One line a script reads (cli.rs PairEvent): `offer`, `verification`, `connected`, `rejected`. */
export type PairEvent =
  | { readonly event: "offer"; readonly offerId: string; readonly url: string; readonly origin: string; readonly code: string; readonly expiresAtMs: number; readonly hostKeyPin?: string }
  | { readonly event: "verification"; readonly deviceId: string; readonly label: string; readonly hostInstallationId: string }
  | { readonly event: "connected"; readonly deviceId: string; readonly label: string }
  | { readonly event: "rejected"; readonly deviceId: string; readonly label: string };

export interface PairOutput {
  readonly write: (line: string) => void;
  /** The person's next line, or undefined at end of input; undefined when nobody can answer here. */
  readonly ask: ((prompt: string) => Promise<string | undefined>) | undefined;
}

/** crates/wonderd/src/headless/main.rs pairing_device_noun */
const deviceNoun = (device: Record<string, unknown>, via: PairVia): "phone" | "device" =>
  via.kind === "loopback" || device["kind"] === "browser" || device["kind"] === "tablet" ? "device" : "phone";

/** The offer as the person sees it (pair_offer's text, without the QR image). */
export function offerText(offer: Offer, via: PairVia): string {
  const url = text(offer["url"]);
  const origin = url.split("/pair")[0] ?? url;
  const code = text(offer["humanCode"]).toUpperCase();
  if (via.kind === "loopback") {
    return `Paste this pairing link in Cupola in your browser on this computer: ${url}\nWaiting for the device… (Ctrl-C to cancel)`;
  }
  if (offer[HOME_OFFER] === true) {
    return (
      `Paste this pairing link in Cupola > Add computer: ${url}\n` +
      "Your iPhone must be on the same Wi-Fi as this computer.\nWaiting for the phone… (Ctrl-C to cancel)"
    );
  }
  return (
    `In Cupola > Add computer, enter:\n\n    Address: ${origin}\n    Code:    ${code}\n\n` +
    `Or paste this pairing link in Add computer: ${url}\nWaiting for the phone… (Ctrl-C to cancel)`
  );
}

const pause = (ms: number, stopper: Stopper): Promise<void> => stopper.sleep(ms);

/**
 * crates/wonderd/src/headless/main.rs pair_with_local and pair_offer. Every way out after the
 * offer exists (connected, refused, timed out, interrupted) cancels that exact offer.
 */
export async function pairWithLocal(
  local: Caller,
  via: PairVia,
  options: { readonly json: boolean; readonly deadline: number | undefined; readonly stopper: Stopper; readonly output: PairOutput },
): Promise<void> {
  const { json, stopper, output } = options;
  const emit = (event: PairEvent): void => output.write(`${JSON.stringify(event)}\n`);
  const offer = await pairingOffer(local, via);
  const offerId = text(offer["offerId"]);
  if (offerId === "") throw new CliError("offer has no ID");
  let result: unknown;
  try {
    const url = text(offer["url"]);
    if (url === "") throw new CliError("offer has no URL");
    const expiresAtMs = typeof offer["expiresAtMs"] === "number" ? offer["expiresAtMs"] : 0;
    if (json) {
      emit({
        event: "offer",
        offerId,
        url,
        origin: url.split("/pair")[0] ?? url,
        code: text(offer["humanCode"]).toUpperCase(),
        expiresAtMs,
        ...(typeof offer["hostKeyPin"] === "string" ? { hostKeyPin: offer["hostKeyPin"] } : {}),
      });
    } else output.write(`${offerText(offer, via)}\n`);
    const deadline = options.deadline ?? Date.now() + Math.max(0, expiresAtMs - Date.now()) + 60_000;
    const asked = new Set<string>();
    while (Date.now() < deadline) {
      if (stopper.stopping) throw new CliError("pairing cancelled");
      const pending = await local.call("pairing.pending");
      for (const entry of Array.isArray(pending) ? pending : []) {
        const device = record(entry);
        if (device["offerId"] !== offerId) continue;
        const deviceId = text(device["deviceId"]);
        if (deviceId === "" || asked.has(deviceId)) continue;
        asked.add(deviceId);
        const label = text(device["label"], "A phone");
        const noun = deviceNoun(device, via);
        if (json) emit({ event: "verification", deviceId, label, hostInstallationId: text(device["hostInstallationId"]) });
        const ask = json ? undefined : output.ask;
        if (ask === undefined) {
          if (!json) {
            output.write(
              `“${label}” is waiting. Ask the person to read the six-digit verification code from their ${noun}, then use ` +
                `\`cupola pair --approve ${deviceId} --code <CODE>\` or --deny.\n`,
            );
          }
          // Another `cupola pair --approve/--deny` answers; the device then leaves the pending list.
          for (;;) {
            if (stopper.stopping) throw new CliError("pairing cancelled");
            if (Date.now() >= deadline) throw new CliError("pairing timed out; run `cupola pair` again", 1, PAIR_TIMEOUT);
            await pause(500, stopper);
            const still = await local.call("pairing.pending");
            if (!(Array.isArray(still) ? still : []).some((other) => record(other)["deviceId"] === deviceId)) break;
          }
          const devices = await local.call("devices.list");
          const connected = (Array.isArray(devices) ? devices : []).some(
            (other) => record(other)["id"] === deviceId && (record(other)["revokedAt"] ?? null) === null,
          );
          if (json) emit({ event: connected ? "connected" : "rejected", deviceId, label });
          else output.write(`${connected ? "Connected" : "Rejected"} “${label}”.\n`);
          if (connected) return;
          continue;
        }
        output.write(`“${label}” is waiting. Read the six-digit verification code on your ${noun} to connect it.\n`);
        let prompt = `Verification code from your ${noun} (blank to reject): `;
        let approved: string | undefined;
        for (;;) {
          const typed = (await ask(prompt))?.trim();
          if (stopper.stopping) throw new CliError("pairing cancelled");
          // End of input is no decision: wait for --approve or --deny from elsewhere.
          if (typed === undefined) throw new CliError("pairing cancelled");
          const approve = !["", "n", "N", "no", "No"].includes(typed);
          try {
            await local.call(approve ? "pairing.confirm" : "pairing.reject", approve ? { deviceId, code: typed } : { deviceId });
          } catch (error) {
            if (approve && codeWithdrawn(error)) throw withdrawn(label);
            if (approve && codeMismatch(error)) {
              output.write(`That code does not match “${label}”.\n`);
              prompt = `Read the verification code from your ${noun} again (blank to reject): `;
              continue;
            }
            throw error;
          }
          approved = approve ? typed : undefined;
          break;
        }
        if (approved !== undefined) {
          output.write(`Verification code: ${approved}\nMatched the code on “${label}”.\nConnected “${label}”.\n`);
          return;
        }
        output.write(`Rejected “${label}”.\n`);
      }
      await pause(250, stopper);
    }
    throw new CliError("pairing timed out; run `cupola pair` again", 1, PAIR_TIMEOUT);
  } catch (error) {
    result = error;
  } finally {
    try {
      await cancelOffer(local, offerId);
    } catch (cleanup) {
      const reason = result instanceof Error ? result.message : "Phone approved";
      result = new CliError(`${reason}; could not cancel pairing offer ${offerId}: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`);
    }
  }
  if (result !== undefined) throw result;
}

/** The host withdrew a request after its last wrong code. */
const withdrawn = (label: string): CliError =>
  new CliError(`The code did not match “${label}” three times, so its request was withdrawn. Run \`cupola pair\` again.`, 1, {
    code: "verification_withdrawn",
  });

/** crates/wonderd/src/headless/main.rs decide_with_local: `--approve ID --code TEXT` or `--deny ID`. */
export async function decide(local: Caller, deviceId: string, approve: boolean, code: string | undefined): Promise<PairEvent> {
  if (approve && (code === undefined || code === "")) {
    throw new CliError("approval requires --code <CODE>: ask the person to read the six-digit verification code from their phone");
  }
  const pending = await local.call("pairing.pending");
  const device = (Array.isArray(pending) ? pending : []).map(record).find((entry) => entry["deviceId"] === deviceId);
  if (device === undefined) throw new CliError(`no phone is waiting as ${deviceId}; run \`cupola pair\` again if it timed out`);
  const label = text(device["label"], "A phone");
  try {
    await local.call(approve ? "pairing.confirm" : "pairing.reject", approve ? { deviceId, code } : { deviceId });
  } catch (error) {
    if (approve && codeWithdrawn(error)) throw withdrawn(label);
    if (approve && codeMismatch(error)) {
      throw new CliError(`That code does not match “${label}”. Check the six-digit code it shows and try again.`, 1, { code: "verification_mismatch" });
    }
    throw error;
  }
  return { event: approve ? "connected" : "rejected", deviceId, label };
}

/** crates/wonderd/src/headless/main.rs wait_for_starting_host: right after `start`, the daemon may not answer yet. */
export async function waitForStartingHost(local: Caller, starting: () => Promise<boolean>, limitMs = 30_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    try {
      await local.call("host.name");
      return;
    } catch (error) {
      if (methodMissing(error)) return;
    }
    if (!(await starting()) || Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** A terminal reader shared by every prompt, so a prompt that is abandoned does not lose the next line. */
export function terminalAsker(): { readonly ask: (prompt: string) => Promise<string | undefined>; readonly close: () => void } {
  const reader = NodeReadline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const lines: Array<string> = [];
  const waiting: Array<(line: string | undefined) => void> = [];
  let ended = false;
  reader.on("line", (line) => {
    const next = waiting.shift();
    if (next === undefined) lines.push(line);
    else next(line);
  });
  reader.on("close", () => {
    ended = true;
    for (const next of waiting.splice(0)) next(undefined);
  });
  return {
    ask: (prompt) => {
      process.stdout.write(prompt);
      const line = lines.shift();
      if (line !== undefined) return Promise.resolve(line);
      if (ended) return Promise.resolve(undefined);
      return new Promise((resolve) => waiting.push(resolve));
    },
    close: () => reader.close(),
  };
}
