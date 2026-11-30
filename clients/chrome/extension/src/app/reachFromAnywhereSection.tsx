/**
 * Settings → Connections → "Reach from anywhere" (registered in prelude.ts; docs/cupola-settings-map.md):
 * how phones reach this computer away from home.
 *
 * - **Cupola relay**: on or off with what it is doing and why (`GET /api/v1/relay`; `PUT
 *   /api/v1/host/relay` runs `cupola relay on|off`; on, off, starting, unavailable and why),
 *   and the one question before Cupola downloads Cloudflare's cloudflared for it (`/api/v1/relay/cloudflared`,
 *   what `cupola setup --cloudflared yes|no` answers).
 * - **Tailscale** or **your own address**: `cupola setup --tunnel tailscale|none`, `--https-port`
 *   and `--origin`, saved through the computer's `setup` (hostSettings.tsx).
 */
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";

import { useHostCall } from "./hostCall.ts";
import { portOf, RowNote, saveSettings, SettingFieldRow, settingsCall, SettingsUnavailableRow, useHostSettings } from "./hostSettings.tsx";

interface RelayView {
  readonly allowed: boolean;
  readonly enabled: boolean;
  readonly state: "off" | "starting" | "ready" | "unavailable" | "stopped";
  readonly origin: string | null;
  readonly detail: string | null;
}

interface CloudflaredView {
  readonly state: "ready" | "installing" | "failed" | "needed" | "declined" | "manual";
  readonly source: string | null;
  readonly version: string | null;
  readonly detail: string | null;
}

const RELAY_STATES = ["off", "starting", "ready", "unavailable", "stopped"] as const;
const CLOUDFLARED_STATES = ["ready", "installing", "failed", "needed", "declined", "manual"] as const;

function relayOf(value: unknown): RelayView | undefined {
  const body = value as Record<string, unknown> | null;
  if (typeof body !== "object" || body === null || typeof body.allowed !== "boolean" || !RELAY_STATES.includes(body.state as RelayView["state"])) return undefined;
  return {
    allowed: body.allowed,
    enabled: body.enabled === true,
    state: body.state as RelayView["state"],
    origin: typeof body.origin === "string" ? body.origin : null,
    detail: typeof body.detail === "string" ? body.detail : null,
  };
}

function cloudflaredOf(value: unknown): CloudflaredView | undefined {
  const body = value as Record<string, unknown> | null;
  if (typeof body !== "object" || body === null || !CLOUDFLARED_STATES.includes(body.state as CloudflaredView["state"])) return undefined;
  return {
    state: body.state as CloudflaredView["state"],
    source: typeof body.source === "string" ? body.source : null,
    version: typeof body.version === "string" ? body.version : null,
    detail: typeof body.detail === "string" ? body.detail : null,
  };
}

/** The relay's state as a word, then why. */
function relayTitle(relay: RelayView): string {
  if (!relay.allowed) return "Off";
  switch (relay.state) {
    case "ready":
      return "On";
    case "starting":
      return "Starting";
    case "unavailable":
      return "Unavailable";
    case "stopped":
      return "Stopped";
    case "off":
      return "Waiting for your iPhone";
  }
}

function relayDescription(relay: RelayView, cloudflared: CloudflaredView | undefined): string {
  if (!relay.allowed) return "Turn this on so your iPhone can reach this computer away from home without Tailscale.";
  // The question has its own row below.
  if (relay.state === "unavailable" && cloudflared !== undefined && cloudflared.state !== "ready") return "It needs Cloudflare's cloudflared on this computer (below).";
  switch (relay.state) {
    case "ready":
      return "Your iPhone reaches this computer through Cupola's relay when it is away from home.";
    case "stopped":
      return `It reconnects when Cupola starts.${relay.detail === null ? "" : ` ${relay.detail}`}`;
    default:
      return relay.detail ?? "";
  }
}

function RelayRows() {
  const relay = useHostCall({ t: "cupola.host.settings", route: "relay" }, { load: true });
  const cloudflared = useHostCall({ t: "cupola.host.settings", route: "cloudflared" }, { load: true });
  const [busy, setBusy] = useState<"relay" | "cloudflared" | null>(null);
  const [failure, setFailure] = useState<{ readonly on: "relay" | "cloudflared"; readonly reason: string } | null>(null);

  const answer = relay.status.state === "ready" ? relay.status.value : undefined;
  const view = answer?.ok === true ? relayOf(answer.value) : undefined;
  const tool = cloudflared.status.state === "ready" && cloudflared.status.value.ok ? cloudflaredOf(cloudflared.status.value.value) : undefined;
  const readFailure = relay.status.state === "failed" ? relay.status.reason : answer?.ok === false ? answer.reason : answer !== undefined && view === undefined ? "Cupola on the computer gave an answer this page can't read." : undefined;

  const act = async (on: "relay" | "cloudflared", route: "relay.set" | "cloudflared.answer", body: Record<string, unknown>) => {
    setBusy(on);
    setFailure(null);
    const done = await settingsCall(route, body);
    if (!done.ok) setFailure({ on, reason: done.reason });
    await Promise.all([relay.run(), cloudflared.run()]);
    setBusy(null);
  };

  if (view === undefined) {
    return (
      <SettingsRow
        data-testid="relay"
        data-state={readFailure === undefined ? "loading" : "failed"}
        title="Cupola relay"
        description={
          readFailure === undefined ? (
            <span className="inline-flex items-center gap-1.5" role="status">
              <Spinner size="sm" aria-hidden="true" role="presentation" />
              Reading the relay…
            </span>
          ) : (
            <span role="alert">{readFailure}</span>
          )
        }
        control={
          readFailure !== undefined ? (
            <Button size="sm" variant="outline" onClick={() => void relay.run()}>
              Try again
            </Button>
          ) : undefined
        }
      />
    );
  }

  const showTool = view.allowed && tool !== undefined && tool.state !== "ready";
  return (
    <>
      <SettingsRow
        data-testid="relay"
        data-state={view.allowed ? view.state : "disallowed"}
        title={
          <span>
            Cupola relay: <span data-testid="relay-state">{relayTitle(view)}</span>
          </span>
        }
        description={
          <RowNote id="relay" saving={busy === "relay"} failure={failure?.on === "relay" ? failure.reason : undefined}>
            <span data-testid="relay-detail">{relayDescription(view, tool)}</span>
          </RowNote>
        }
        control={
          <Switch
            data-testid="relay-switch"
            aria-label="Cupola relay"
            checked={view.allowed}
            disabled={busy !== null}
            onCheckedChange={(next) => void act("relay", "relay.set", { allowed: Boolean(next) })}
          />
        }
      />
      {showTool ? (
        <SettingsRow
          data-testid="relay-cloudflared"
          data-state={tool.state}
          title="Cloudflare's cloudflared"
          description={
            <RowNote id="relay-cloudflared" saving={busy === "cloudflared"} failure={failure?.on === "cloudflared" ? failure.reason : undefined}>
              {tool.state === "manual"
                ? "The relay needs Cloudflare's cloudflared, which Cupola can't download for this computer. Install it (for example with Homebrew), then turn the relay off and on."
                : tool.state === "installing"
                  ? "Downloading…"
                  : `${tool.state === "failed" && tool.detail !== null ? `${tool.detail} ` : tool.state === "declined" ? "You said no to the download. " : ""}Cupola can download version ${tool.version ?? "the pinned version"} from Cloudflare, check it against a known checksum and keep it in its own folder.`}
            </RowNote>
          }
          control={
            tool.state === "manual" ? undefined : tool.state === "installing" ? (
              <Spinner size="sm" aria-label="Downloading" />
            ) : (
              <div className="flex items-center gap-2">
                <Button size="sm" data-testid="relay-cloudflared-download" disabled={busy !== null} onClick={() => void act("cloudflared", "cloudflared.answer", { install: true })}>
                  Download
                </Button>
                {tool.state === "needed" ? (
                  <Button size="sm" variant="outline" data-testid="relay-cloudflared-decline" disabled={busy !== null} onClick={() => void act("cloudflared", "cloudflared.answer", { install: false })}>
                    Not now
                  </Button>
                ) : null}
              </div>
            )
          }
        />
      ) : null}
    </>
  );
}

/** `cupola setup --tunnel tailscale|none`, with `--https-port` or `--origin`. */
function RouteRows() {
  const shown = useHostSettings();
  const [ownAddress, setOwnAddress] = useState(false);
  const settings = shown.settings;
  if (settings === null) return <SettingsUnavailableRow shown={shown} id="tailscale" title="Tailscale" />;
  const tailscale = settings.tunnel === "tailscale" && !ownAddress;
  const saving = shown.saving.has("tunnel");
  return (
    <>
      <SettingsRow
        data-testid="tailscale"
        data-checked={tailscale ? "true" : "false"}
        title="Tailscale"
        description={
          <RowNote id="tailscale" saving={saving} failure={shown.failures.tunnel}>
            {tailscale
              ? "Phones signed in to your tailnet reach this computer through Tailscale."
              : "Off: phones use your own https address below."}
          </RowNote>
        }
        control={
          <Switch
            data-testid="tailscale-switch"
            aria-label="Tailscale"
            checked={tailscale}
            disabled={saving}
            onCheckedChange={(next) => {
              if (next) {
                setOwnAddress(false);
                if (settings.tunnel !== "tailscale") void saveSettings({ tunnel: "tailscale" });
              } else if (settings.origin !== null) void saveSettings({ tunnel: "none", origin: settings.origin });
              // No address saved yet: type one first; nothing changes until it is saved.
              else setOwnAddress(true);
            }}
          />
        }
      />
      {tailscale ? (
        <SettingFieldRow
          id="tailscale-https-port"
          title="Tailscale HTTPS port"
          description="The port Tailscale serves Cupola on."
          value={String(settings.httpsPort)}
          inputMode="numeric"
          setting="httpsPort"
          shown={shown}
          change={(text) => {
            const port = portOf(text);
            return typeof port === "string" ? port : { httpsPort: port };
          }}
        />
      ) : (
        <SettingFieldRow
          id="own-address"
          title="Your own address"
          description="The https address phones use to reach this computer, such as one your router or tunnel forwards here."
          value={settings.tunnel === "none" ? (settings.origin ?? "") : ""}
          placeholder="https://cupola.example.com"
          inputMode="url"
          setting="origin"
          shown={shown}
          change={(origin) => (/^https:\/\/[^\s/]+\/?$/.test(origin) ? { tunnel: "none", origin } : "Enter the address as https://name.example.com.")}
          onDone={settings.tunnel === "tailscale" ? () => setOwnAddress(false) : undefined}
        />
      )}
    </>
  );
}

export default function ReachFromAnywhereSection() {
  return (
    <SettingsSection id="reach-from-anywhere" title="Reach from anywhere">
      <RelayRows />
      <RouteRows />
    </SettingsSection>
  );
}
