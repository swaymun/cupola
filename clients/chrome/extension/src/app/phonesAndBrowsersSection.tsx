/**
 * Settings → Connections → "Phones and browsers" (registered in prelude.ts; docs/cupola-settings-map.md).
 * What `cupola` did on the computer, from here, through the same host code (worker/host/devices.ts,
 * clients/t3/cupola/modules/devices/README.md):
 * - **Pair a phone** (`cupola pair`): the computer's pairing link as a QR code, and the address and
 *   code to type instead, counting down to expiry. When a phone claims it, its name shows with a
 *   field for the six-digit code the phone shows, Approve and Decline (`cupola pair --approve ID
 *   --code CODE`, `--deny ID`). The computer never says the phone's six digits itself (they are
 *   the check that the right phone claimed), so they are typed here, as in the terminal.
 * - **Paired devices**: each with its kind and when it was last seen, and Remove, confirmed.
 * - **Connect another browser** (`cupola allow CODE`): the code Cupola's connect page shows.
 * - **Same Wi-Fi connections** and their port (`cupola setup --lan on|off --lan-port`), saved through
 *   the computer's own `setup` (hostSettings.tsx, W18-UI-HOST-SETTINGS).
 * Every button shows that it is working and why it failed.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { QRCodeSvg } from "~/components/ui/qr-code";
import { Spinner } from "~/components/ui/spinner";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";

import { ask } from "../pages/control.ts";
import { relativeTime } from "../pages/relativeTime.ts";
import type {
  ControlRequest,
  ControlResponse,
  DeviceAction,
  DeviceKind,
  PairedDevice,
  PairingOfferResult,
  WaitingDevice,
} from "../worker/control.ts";
import { NO_WORKER, useHostCall } from "./hostCall.ts";
import { portOf, SettingFieldRow, SettingSwitchRow, SettingsUnavailableRow, type HostSettings, useHostSettings } from "./hostSettings.tsx";

/** Where phones on this Wi-Fi connect, or why they can't, in plain words. */
function sameWifiDescription(lan: HostSettings["lan"]): string {
  const at = lan.origins.map((origin) => origin.replace(/^https:\/\//, "")).join(", ");
  switch (lan.state) {
    case "ready":
      return `iPhones and iPads on this Wi-Fi connect at ${at}.`;
    case "starting":
      return `Starting at ${at}.`;
    case "off":
      return "Phones on the same Wi-Fi as this computer can connect without Tailscale or the relay.";
    default:
      return lan.detail ?? (lan.enabled ? "On." : "Off.");
  }
}

function SameWifiRows() {
  const shown = useHostSettings();
  const settings = shown.settings;
  if (settings === null) return <SettingsUnavailableRow shown={shown} id="same-wifi" title="Same Wi-Fi connections" />;
  return (
    <>
      <SettingSwitchRow
        id="same-wifi"
        title="Same Wi-Fi connections"
        description={sameWifiDescription(settings.lan)}
        checked={settings.lan.enabled}
        setting="lan"
        shown={shown}
        change={(on) => ({ lan: on ? "on" : "off" })}
      />
      {settings.lan.enabled ? (
        <SettingFieldRow
          id="same-wifi-port"
          title="Same Wi-Fi port"
          description="The port phones on this Wi-Fi connect to."
          value={String(settings.lan.port)}
          inputMode="numeric"
          setting="lanPort"
          shown={shown}
          change={(text) => {
            const port = portOf(text);
            return typeof port === "string" ? port : { lan: "on", lanPort: port };
          }}
        />
      ) : null}
    </>
  );
}

/** How often an open offer asks whether a phone claimed it. */
const WAITING_POLL_MS = 2_000;

type Offer = Extract<PairingOfferResult, { ok: true }>;

/** One control message, with a worker that does not answer said in plain words. */
async function send<R extends ControlRequest>(request: R): Promise<ControlResponse<R["t"]> | { readonly ok: false; readonly reason: string }> {
  try {
    return await ask(request);
  } catch {
    return { ok: false, reason: NO_WORKER };
  }
}

const KIND: Record<DeviceKind, string> = { phone: "Phone", tablet: "Tablet", browser: "Browser" };

/** The address the pairing link names, as `cupola pair` prints it: `https://studio.example.ts.net`. */
const linkAddress = (url: string): string => url.split("/pair")[0] ?? url;

function countdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

function Failure({ testId, children }: { readonly testId: string; readonly children: string | undefined }) {
  if (children === undefined) return null;
  return (
    <span className="block text-destructive" role="alert" data-testid={testId}>
      {children}
    </span>
  );
}

function Busy({ when }: { readonly when: boolean }) {
  return when ? <Spinner size="sm" aria-hidden="true" role="presentation" /> : null;
}

/** A phone that claimed the offer: its name, the code it shows typed here, Approve and Decline. */
function WaitingPhone({ device, onDone }: { readonly device: WaitingDevice; readonly onDone: (ended: boolean) => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"approve" | "decline" | undefined>();
  const [failure, setFailure] = useState<string | undefined>();
  const decide = async (approve: boolean) => {
    setBusy(approve ? "approve" : "decline");
    setFailure(undefined);
    const answer: DeviceAction = approve
      ? await send({ t: "cupola.devices.approve", deviceId: device.deviceId, code })
      : await send({ t: "cupola.devices.decline", deviceId: device.deviceId });
    setBusy(undefined);
    if (answer.ok) onDone(false);
    else if ("ended" in answer && answer.ended === true) {
      setFailure(answer.reason);
      onDone(true);
    } else setFailure(answer.reason);
  };
  return (
    <SettingsRow
      data-testid="pair-phone-waiting"
      title={<span data-testid="pair-phone-waiting-name">“{device.label}” wants to connect</span>}
      description={
        <>
          Type the six-digit code {device.label} shows to check it is your {KIND[device.kind].toLowerCase()}, then approve it.
          <Failure testId="pair-phone-waiting-failure">{failure}</Failure>
        </>
      }
      control={
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void decide(true);
          }}
        >
          <Input
            size="sm"
            font="mono"
            className="w-24"
            inputMode="numeric"
            autoComplete="off"
            aria-label={`Code ${device.label} shows`}
            placeholder="000 000"
            data-testid="pair-phone-code-input"
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              setFailure(undefined);
            }}
          />
          <Button size="sm" type="submit" data-testid="pair-phone-approve" disabled={busy !== undefined || code.replace(/\s/g, "").length !== 6}>
            <Busy when={busy === "approve"} />
            Approve
          </Button>
          <Button size="sm" variant="outline" type="button" data-testid="pair-phone-decline" disabled={busy !== undefined} onClick={() => void decide(false)}>
            <Busy when={busy === "decline"} />
            Decline
          </Button>
        </form>
      }
    />
  );
}

/**
 * Pair a phone: the offer, its countdown, and the phone that claims it. `devices` is the paired list
 * (undefined while it loads): the "is connected" line goes once that phone is no longer in it.
 */
function PairPhone({
  devices,
  onPaired,
}: {
  readonly devices: ReadonlyArray<PairedDevice> | undefined;
  readonly onPaired: () => void;
}) {
  const [offer, setOffer] = useState<Offer | undefined>();
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();
  const [paired, setPaired] = useState<{ readonly deviceId: string; readonly label: string } | undefined>();
  const notice =
    paired !== undefined && (devices === undefined || devices.some((device) => device.id === paired.deviceId))
      ? `“${paired.label}” is connected.`
      : undefined;
  const [waiting, setWaiting] = useState<WaitingDevice | undefined>();
  const now = useNow(offer !== undefined);
  const expired = offer !== undefined && now >= offer.expiresAtMs;
  const current = useRef<Offer | undefined>(undefined);
  current.current = offer;

  const start = async () => {
    setStarting(true);
    setFailure(undefined);
    setPaired(undefined);
    setWaiting(undefined);
    const answer = await send({ t: "cupola.devices.offer" });
    setStarting(false);
    if (answer.ok) setOffer(answer);
    else setFailure(answer.reason);
  };

  const cancel = async () => {
    if (offer === undefined) return;
    setCancelling(true);
    const answer = await send({ t: "cupola.devices.cancel", offerId: offer.offerId });
    setCancelling(false);
    if (answer.ok) {
      setOffer(undefined);
      setWaiting(undefined);
    } else setFailure(answer.reason);
  };

  // While the offer is open: has a phone claimed it?
  useEffect(() => {
    if (offer === undefined || expired || waiting !== undefined) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      const answer = await send({ t: "cupola.devices.waiting" });
      if (stopped) return;
      if (answer.ok) {
        const claimed = answer.waiting.find((device) => device.offerId === offer.offerId);
        if (claimed !== undefined) {
          setWaiting(claimed);
          return;
        }
      }
      timer = setTimeout(() => void look(), WAITING_POLL_MS);
    };
    void look();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [offer, expired, waiting]);

  // An offer left open when the section goes away is withdrawn, as `cupola pair` does on Ctrl-C.
  useEffect(
    () => () => {
      const open = current.current;
      if (open !== undefined) void send({ t: "cupola.devices.cancel", offerId: open.offerId });
    },
    [],
  );

  if (offer === undefined) {
    return (
      <SettingsRow
        data-testid="pair-phone"
        data-state="idle"
        title="Pair a phone"
        description={
          <>
            {notice ?? "Shows a code to scan in Cupola on your phone."}
            <Failure testId="pair-phone-failure">{failure}</Failure>
          </>
        }
        control={
          <Button size="sm" data-testid="pair-phone-start" disabled={starting} onClick={() => void start()}>
            <Busy when={starting} />
            Pair a phone
          </Button>
        }
      />
    );
  }

  return (
    <>
      <SettingsRow
        data-testid="pair-phone"
        data-state={expired ? "expired" : waiting !== undefined ? "claimed" : "offer"}
        title="Pair a phone"
        description={
          <>
            {expired
              ? "This code expired. Get a new one to pair a phone."
              : "In Cupola on your phone, choose Add computer and scan this QR code, or enter the address and code."}
            {offer.network === "home" && !expired ? " Your phone must be on the same Wi-Fi as this computer." : null}
            <Failure testId="pair-phone-failure">{failure}</Failure>
          </>
        }
        control={
          expired ? (
            <Button size="sm" data-testid="pair-phone-again" disabled={starting} onClick={() => void start()}>
              <Busy when={starting} />
              New code
            </Button>
          ) : (
            <Button size="sm" variant="outline" data-testid="pair-phone-cancel" disabled={cancelling} onClick={() => void cancel()}>
              <Busy when={cancelling} />
              Cancel
            </Button>
          )
        }
      >
        {!expired && waiting === undefined ? (
          <div className="mt-3 flex flex-wrap items-center gap-5" data-testid="pair-phone-offer">
            <div className="rounded-lg bg-white p-2">
              <QRCodeSvg value={offer.url} size={152} level="M" marginSize={1} title="Pairing code for Cupola on your phone" />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">Address</span>
              <span className="font-mono text-sm text-foreground select-all" data-testid="pair-phone-address">
                {linkAddress(offer.url)}
              </span>
              <span className="mt-2 text-xs text-muted-foreground">Code</span>
              <span className="font-mono text-2xl tracking-widest text-foreground select-all" data-testid="pair-phone-code">
                {offer.code}
              </span>
              <span className="text-xs text-muted-foreground" data-testid="pair-phone-expiry" aria-live="off">
                Expires in {countdown(offer.expiresAtMs - now)}
              </span>
            </div>
          </div>
        ) : null}
      </SettingsRow>
      {waiting !== undefined && !expired ? (
        <WaitingPhone
          device={waiting}
          onDone={(ended) => {
            if (ended) {
              setOffer(undefined);
              setWaiting(undefined);
              return;
            }
            setPaired({ deviceId: waiting.deviceId, label: waiting.label });
            current.current = undefined;
            setOffer(undefined);
            setWaiting(undefined);
            onPaired();
          }}
        />
      ) : null}
    </>
  );
}

/** One paired device, with Remove and its confirmation. */
function DeviceRow({ device, onRemoved }: { readonly device: PairedDevice; readonly onRemoved: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();
  const remove = async () => {
    setRemoving(true);
    setFailure(undefined);
    const answer = await send({ t: "cupola.devices.remove", deviceId: device.id });
    setRemoving(false);
    if (answer.ok) {
      setConfirming(false);
      onRemoved();
    } else setFailure(answer.reason);
  };
  const seen = device.lastSeenAt === null ? "Not seen yet" : `Last seen ${relativeTime(device.lastSeenAt)}`;
  return (
    <SettingsRow
      data-testid="paired-device"
      data-device-id={device.id}
      title={
        <span data-testid="paired-device-name">
          {device.label}
          {device.thisBrowser ? <span className="text-muted-foreground"> · This browser</span> : null}
        </span>
      }
      description={
        <>
          {confirming
            ? `Remove ${device.label}? It disconnects now and has to pair again to use Cupola on this computer.`
            : device.thisBrowser
              ? `${KIND[device.kind]} · Connected now. To disconnect it, use Forget this computer above.`
              : `${KIND[device.kind]} · ${seen}`}
          <Failure testId="paired-device-failure">{failure}</Failure>
        </>
      }
      control={
        device.thisBrowser ? undefined : confirming ? (
          <div className="flex items-center gap-2">
            <Button size="sm" variant="destructive" data-testid="paired-device-remove-confirm" disabled={removing} onClick={() => void remove()}>
              <Busy when={removing} />
              Remove
            </Button>
            <Button size="sm" variant="outline" data-testid="paired-device-remove-keep" disabled={removing} onClick={() => setConfirming(false)}>
              Keep
            </Button>
          </div>
        ) : (
          <Button size="sm" variant="destructive-outline" data-testid="paired-device-remove" onClick={() => setConfirming(true)}>
            Remove
          </Button>
        )
      }
    />
  );
}

/** `cupola allow CODE`: the code another browser's connect page shows. */
function AllowBrowser({ onAllowed }: { readonly onAllowed: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();
  const [allowed, setAllowed] = useState<string | undefined>();
  const allow = async () => {
    setBusy(true);
    setFailure(undefined);
    setAllowed(undefined);
    const answer = await send({ t: "cupola.devices.allow", code });
    setBusy(false);
    if (answer.ok) {
      setCode("");
      setAllowed(answer.label === undefined ? "The browser is connected." : `“${answer.label}” is connected.`);
      onAllowed();
    } else setFailure(answer.reason);
  };
  return (
    <SettingsRow
      data-testid="allow-browser"
      title="Connect another browser"
      description={
        <>
          {allowed ?? "Type the code Cupola's connect page shows in the other browser on this computer."}
          <Failure testId="allow-browser-failure">{failure}</Failure>
        </>
      }
      control={
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void allow();
          }}
        >
          <Input
            size="sm"
            font="mono"
            className="w-28"
            inputMode="numeric"
            autoComplete="off"
            aria-label="Connect code"
            placeholder="123 456"
            data-testid="allow-browser-input"
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
          <Button size="sm" type="submit" variant="outline" data-testid="allow-browser-submit" disabled={busy || code.trim() === ""}>
            <Busy when={busy} />
            Allow
          </Button>
        </form>
      }
    />
  );
}

export default function PhonesAndBrowsersSection() {
  const list = useHostCall({ t: "cupola.devices.list" }, { load: true });
  const refresh = useCallback(() => void list.run(), [list.run]);
  const status = list.status;

  if (status.state === "failed" || (status.state === "ready" && !status.value.ok)) {
    const reason = status.state === "failed" ? status.reason : status.value.ok ? "" : status.value.reason;
    return (
      <SettingsSection id="phones-and-browsers" title="Phones and browsers">
        <SettingsRow
          data-testid="phones-and-browsers-unavailable"
          title="Not available right now"
          description={<span role="status">{reason}</span>}
          control={
            <Button size="sm" variant="outline" data-testid="phones-and-browsers-retry" onClick={refresh}>
              Try again
            </Button>
          }
        />
        <SameWifiRows />
      </SettingsSection>
    );
  }

  const devices = status.state === "ready" && status.value.ok ? status.value.devices : undefined;
  return (
    <SettingsSection id="phones-and-browsers" title="Phones and browsers">
      <PairPhone devices={devices} onPaired={refresh} />
      {devices === undefined ? (
        <SettingsRow
          data-testid="paired-devices-loading"
          title="Paired devices"
          description={
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" aria-hidden="true" role="presentation" />
              Asking the computer…
            </span>
          }
        />
      ) : devices.length === 0 ? (
        <SettingsRow data-testid="paired-devices-none" title="Paired devices" description="No devices are paired with this computer." />
      ) : (
        devices.map((device) => <DeviceRow key={device.id} device={device} onRemoved={refresh} />)
      )}
      <AllowBrowser onAllowed={refresh} />
      <SameWifiRows />
    </SettingsSection>
  );
}
