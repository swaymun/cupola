/**
 * This computer's settings for Cupola's Settings sections (app/hostSettings.tsx,
 * docs/cupola-settings-map.md): the paired computer's own routes over the sealed channel's
 * `http.request`, the path every section uses. The computer runs the same code as `cupola setup`,
 * `cupola status --check` and `cupola relay` behind them (clients/t3/cupola/modules/host-status
 * `settings.ts`, modules/relay); this file only names the routes and turns a refusal into words.
 *
 * Only these routes are reachable from a page, each with its one method: a page cannot ask the
 * worker for any other path.
 */
import type { HostSettingsAnswer, HostSettingsRoute } from "../control.ts";
import type { HostRequest } from "./upgrade.ts";

export const HOST_SETTINGS_ROUTES: Readonly<Record<HostSettingsRoute, { readonly method: "GET" | "PUT" | "POST"; readonly path: string }>> = {
  settings: { method: "GET", path: "/api/v1/host/settings" },
  "settings.save": { method: "PUT", path: "/api/v1/host/settings" },
  checks: { method: "GET", path: "/api/v1/host/checks" },
  "checks.fix": { method: "POST", path: "/api/v1/host/checks/fix" },
  relay: { method: "GET", path: "/api/v1/relay" },
  // `cupola relay on|off` on the computer: the relay's own settings route answers only the CLI.
  "relay.set": { method: "PUT", path: "/api/v1/host/relay" },
  cloudflared: { method: "GET", path: "/api/v1/relay/cloudflared" },
  "cloudflared.answer": { method: "POST", path: "/api/v1/relay/cloudflared" },
};

/** An older Cupola on the computer answers 404: it has no Settings routes yet, and asking again will not change that. */
export const SETTINGS_NOT_SERVED = "Cupola on the computer is too old to change its settings from here. Update it, then try again.";
export const SETTINGS_NOT_ANSWERING = "The computer did not answer. Try again in a moment.";

/** One call: the answer's JSON, or why there is none (the computer's own sentence when it says one). */
export async function hostSettingsCall(request: HostRequest, route: HostSettingsRoute, body?: Readonly<Record<string, unknown>>): Promise<HostSettingsAnswer> {
  const { method, path } = HOST_SETTINGS_ROUTES[route];
  let answer;
  try {
    answer = await request(method, path, method === "GET" ? undefined : (body ?? {}));
  } catch {
    return { ok: false, reason: SETTINGS_NOT_ANSWERING };
  }
  if (answer.status >= 200 && answer.status < 300) return { ok: true, value: answer.json };
  if (answer.status === 404) return { ok: false, reason: SETTINGS_NOT_SERVED, lasting: true };
  const said = typeof answer.json === "string" ? answer.json.trim() : "";
  const reason = said !== "" && said.length <= 600 ? said : `The computer refused this (HTTP ${answer.status}). Try again.`;
  // 501: a Cupola started without its settings tool (host-status settings.ts `NO_CLI`).
  return answer.status === 501 ? { ok: false, reason, lasting: true } : { ok: false, reason };
}
