/**
 * Who may change this computer's own settings: the owner at the computer. That is the `cupola` CLI
 * (the loopback capability), or a paired device whose sealed channel arrived on this computer's
 * loopback listener: Cupola for Chrome on this computer. The router names a sealed call's route by
 * the address its socket was accepted on (rpc-core router.ts `authenticated`), so a phone on the same
 * Wi-Fi, Tailscale or the relay can never present the loopback route. A phone keeps what it may do
 * from away (`relay.enable` with its grant, renaming), never these settings.
 *
 * Used by Settings' routes (`settings.ts`) only. The relay's own `PUT /api/v1/relay/settings` keeps the
 * Rust host's rule (the loopback capability alone; tests/oracle/relay/settings-and-enable records a
 * paired device on loopback refused), so Settings turns the relay on and off through `cupola relay`.
 */
import { type Http, Origins } from "@cupola/module-rpc-core";

export function atComputer(authority: Http.Authority): boolean {
  if (authority.localOwner) return true;
  return (
    authority.owner &&
    authority.device !== undefined &&
    authority.matchedOrigin !== undefined &&
    Origins.isLoopbackRouteOrigin(authority.matchedOrigin)
  );
}

/** The refusal for anyone else, in the words the relay's own refusal used. */
export const NOT_AT_COMPUTER = "Change this on the computer: in Cupola for Chrome's Settings there, or with `cupola setup`.";
