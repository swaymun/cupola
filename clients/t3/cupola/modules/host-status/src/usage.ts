/**
 * Account usage: each provider's limits as its own harness reports them to T3.
 *
 * T3's providers carry `usageLimits` on their snapshot (upstream
 * packages/contracts/src/providerUsageLimits.ts `ServerProviderUsageLimits`): Claude's from the
 * Agent SDK's usage probe (`claudeUsageLimits.ts`), Codex's from `account/rateLimits/read`
 * (`codexUsageLimits.ts`), and any other driver that reads its own (Grok, OpenCode, Antigravity).
 * A provider whose harness offers none says so (`unavailable.reason: "unsupported"`) or has no
 * `usageLimits` at all; both are listed as unavailable, never as zero. Cupola makes no model call
 * and estimates nothing.
 *
 * `GET /api/v1/account/usage` answers every enabled provider (`allProviders`); with
 * `?agentFamily=codex|claude|opencode|cursor` it answers that family in the phone's original
 * shape (`familyUsage`, docs/protocol/RPC.md "Account usage").
 */
import { Serde } from "@cupola/module-rpc-core";
import type { ServerProvider, ServerProviderUsageWindow } from "@t3tools/contracts";

import { FAMILY_DRIVERS, type Family } from "./providers.ts";

export type UnavailableReason = "unsupported" | "probeFailed" | "signedOut";

const ms = (iso: string | undefined): number | undefined => {
  if (iso === undefined) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const clamp = (value: number): number => Math.min(Math.max(value, 0), 100);

/** A T3 window as the phone's `Window` (resets in epoch milliseconds), plus T3's `kind` and scope. */
export const windowWire = (window: ServerProviderUsageWindow): Serde.Writable => {
  const used = clamp(window.usedPercent);
  return {
    id: window.id,
    kind: window.kind,
    label: window.label,
    usedPercent: new Serde.Float(used),
    remainingPercent: new Serde.Float(100 - used),
    windowDurationMins: window.windowDurationMins,
    resetsAt: ms(window.resetsAt),
    modelIds: window.modelIds,
  };
};

/** Why a provider shows no limits, or undefined when it has some to show. */
export function unavailableReason(snapshot: ServerProvider): UnavailableReason | undefined {
  const limits = snapshot.usageLimits;
  if (limits?.unavailable !== undefined) return limits.unavailable.reason;
  if (snapshot.auth.status === "unauthenticated") return "signedOut";
  // A checked provider whose harness gave T3 no limits offers none (T3's other agents, a Codex
  // routed to another endpoint).
  if (limits === undefined) return "unsupported";
  return undefined;
}

const familyOf = (driver: string): Family | undefined => FAMILY_DRIVERS.find(([, held]) => held === driver)?.[0];

/** A connected provider: enabled and its program found (an uninstalled one has no account to read). */
const enabled = (snapshot: ServerProvider): boolean =>
  snapshot.enabled && snapshot.installed && snapshot.status !== "disabled";

/** Families first in the Rust host's order (each driver's default instance first), then the rest by id. */
const order = (snapshot: ServerProvider): readonly [number, number, string] => {
  const family = FAMILY_DRIVERS.findIndex(([, driver]) => driver === snapshot.driver);
  return [family === -1 ? FAMILY_DRIVERS.length : family, String(snapshot.instanceId) === String(snapshot.driver) ? 0 : 1, snapshot.instanceId];
};

const compare = (left: ServerProvider, right: ServerProvider): number => {
  const [a, b] = [order(left), order(right)];
  return a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]);
};

/** One provider's row. */
export const providerWire = (snapshot: ServerProvider): Serde.Writable => {
  const reason = unavailableReason(snapshot);
  const limits = snapshot.usageLimits;
  return {
    instanceId: snapshot.instanceId,
    driver: snapshot.driver,
    agentFamily: familyOf(snapshot.driver) ?? null,
    name: snapshot.displayName ?? snapshot.driver,
    available: reason === undefined,
    unavailableReason: reason ?? null,
    message: limits?.unavailable?.message,
    accountLabel: snapshot.auth.email ?? null,
    checkedAtMs: ms(limits?.checkedAt) ?? null,
    // Kept when a probe failed: T3 retains the last good bars, which the client may show as stale.
    windows: (limits?.windows ?? []).map(windowWire),
  };
};

/** Every enabled provider T3 reports, with its windows or why it has none. */
export const allProviders = (snapshots: ReadonlyArray<ServerProvider>, nowMs: number): Serde.Writable => ({
  checkedAtMs: nowMs,
  providers: snapshots.filter(enabled).toSorted(compare).map(providerWire),
});

/** A family's answer in the phone's original shape, or the status a provider without limits answers. */
export type FamilyAnswer =
  | { readonly status: 200; readonly body: Serde.Writable }
  | { readonly status: 501 | 503; readonly text: string };

export const UNSUPPORTED_TEXT = "This provider does not offer usage details in Cupola yet.";
export const UNAVAILABLE_TEXT = "Usage details are not available right now. Try again later.";

/** The family's provider: its default instance (named after the driver), else the first enabled by id. */
export function familySnapshot(snapshots: ReadonlyArray<ServerProvider>, family: Family): ServerProvider | undefined {
  const driver = FAMILY_DRIVERS.find(([held]) => held === family)?.[1];
  return snapshots.filter((snapshot) => snapshot.driver === driver && enabled(snapshot)).toSorted(compare)[0];
}

/** `?agentFamily=`: the original `{agentFamily, accountKey, accountLabel, checkedAtMs, windows}` body. */
export function familyUsage(snapshots: ReadonlyArray<ServerProvider>, family: Family, nowMs: number): FamilyAnswer {
  const snapshot = familySnapshot(snapshots, family);
  if (snapshot === undefined) return { status: 503, text: UNAVAILABLE_TEXT };
  const reason = unavailableReason(snapshot);
  if (reason === "unsupported") return { status: 501, text: UNSUPPORTED_TEXT };
  if (reason !== undefined) return { status: 503, text: UNAVAILABLE_TEXT };
  const email = snapshot.auth.email;
  return {
    status: 200,
    body: {
      agentFamily: family,
      accountKey: email === undefined ? null : `${family}:${email}`,
      accountLabel: email ?? null,
      checkedAtMs: ms(snapshot.usageLimits?.checkedAt) ?? nowMs,
      planType: null,
      windows: (snapshot.usageLimits?.windows ?? []).map(windowWire),
    },
  };
}
