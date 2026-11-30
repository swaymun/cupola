/**
 * `cupola relay [on|off|status]`: the owner's relay setting on this computer and what the relay
 * is doing (`GET /api/v1/relay`, `PUT /api/v1/relay/settings` with the loopback capability;
 * clients/t3/cupola/modules/relay). `cupola status` prints the same `Relay:` line.
 */
import { CliError } from "./paths.ts";

/** One owner request to the host: the status and JSON body of its answer. */
export type Requester = (
  method: "GET" | "PUT",
  path: string,
  body?: unknown,
) => Promise<{ readonly status: number; readonly json: unknown; readonly text?: string }>;

/** The host's `relay.status` (relay.ts `RelayView`), `null` where a field does not apply. */
export interface RelayStatus {
  readonly allowed: boolean;
  readonly enabled: boolean;
  readonly state: "off" | "starting" | "ready" | "unavailable" | "stopped";
  readonly origin: string | null;
  readonly detail: string | null;
}

const STATES = ["off", "starting", "ready", "unavailable", "stopped"] as const;

const field = (value: unknown, name: string): unknown =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The host's answer as a `RelayStatus`, or undefined when it is not one. */
export function relayStatusOf(json: unknown): RelayStatus | undefined {
  const state = field(json, "state");
  const allowed = field(json, "allowed");
  const enabled = field(json, "enabled");
  if (!STATES.includes(state as RelayStatus["state"]) || typeof allowed !== "boolean" || typeof enabled !== "boolean") return undefined;
  return {
    allowed,
    enabled,
    state: state as RelayStatus["state"],
    origin: textOrNull(field(json, "origin")),
    detail: textOrNull(field(json, "detail")),
  };
}

function parse(status: number, json: unknown, text: string | undefined): RelayStatus {
  // The settings route answers a failure (the address not released) as text, which is the owner's message.
  if (status === 503 && text !== undefined && text !== "" && json === undefined) throw new CliError(text);
  const shown = status === 200 ? relayStatusOf(json) : undefined;
  if (shown === undefined) {
    throw new CliError(`Cupola on this computer did not answer about the relay (HTTP ${status}). Try again, or check \`cupola status\`.`);
  }
  return shown;
}

/** `cupola relay status`: what the relay is doing now. */
export async function relayStatus(request: Requester): Promise<RelayStatus> {
  const answer = await request("GET", "/api/v1/relay");
  return parse(answer.status, answer.json, answer.text);
}

/** `cupola relay on|off`: the owner's setting; on also starts a relay that has an address and is not running. */
export async function relaySet(request: Requester, allowed: boolean): Promise<RelayStatus> {
  const answer = await request("PUT", "/api/v1/relay/settings", { allowed });
  return parse(answer.status, answer.json, answer.text);
}

/** The relay in one line: on, off, starting or unavailable, and why. */
export function relayLine(shown: RelayStatus): string {
  const why = shown.detail === null ? "" : `: ${shown.detail}`;
  if (!shown.allowed) return `off${why}`;
  switch (shown.state) {
    case "ready":
      return `on${shown.origin === null ? "" : ` (${shown.origin})`}`;
    case "starting":
      return `starting${why}`;
    case "unavailable":
      return `unavailable${why}`;
    case "stopped":
      return `stopped; it reconnects when Cupola starts${why}`;
    case "off":
      return `allowed, not on yet${why}`;
  }
}

/** What `cupola relay` prints. */
export const relayText = (shown: RelayStatus): string => `Relay:    ${relayLine(shown)}`;
