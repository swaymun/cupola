/**
 * Settings → Connections → "Screen sharing" (registered in prelude.ts; docs/cupola-settings-map.md):
 * whether paired devices may view this computer (`cupola setup --computer|--no-computer`, saved
 * through the computer's `setup`, hostSettings.tsx) and, on a Mac, the Screen Recording and
 * Accessibility permissions computer sharing needs, each allowed, not allowed or unknown, for the program macOS answers for (Cupola.app, or the program that started
 * Cupola there), with a button that opens that permission in System Settings on the Mac. The host
 * runs the same code as `cupola permissions status|grant` (worker/host/permissions.ts names the
 * routes). On another computer it says these settings do not apply.
 *
 * The section asks again whenever this page comes back into focus, so turning Cupola on in System
 * Settings shows here without a reload; while it asks again, the last answer stays on screen.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";

import { ask } from "../pages/control.ts";
import type { ComputerPermission, ComputerPermissions } from "../worker/control.ts";
import { NO_WORKER, useHostCall } from "./hostCall.ts";
import { SettingSwitchRow, SettingsUnavailableRow, useHostSettings } from "./hostSettings.tsx";

function ViewThisComputerRow() {
  const shown = useHostSettings();
  const settings = shown.settings;
  if (settings === null) return <SettingsUnavailableRow shown={shown} id="screen-sharing-computer" title="Let paired devices view this computer" />;
  return (
    <SettingSwitchRow
      id="screen-sharing-computer"
      title="Let paired devices view this computer"
      description="Your paired phone and browsers can see this computer's screen when you open it there."
      checked={settings.computer}
      setting="computer"
      shown={shown}
      change={(computer) => ({ computer })}
    />
  );
}

type MacPermissions = Extract<ComputerPermissions, { readonly ok: true; readonly applies: true }>;

export const NOT_A_MAC = "Screen Recording and Accessibility are Mac settings. They don't apply to this computer.";
export const STALE_ENTRY =
  "If Cupola is already on there, that entry is an earlier copy of Cupola: remove it with −, then press Open System Settings again.";

const PERMISSIONS: ReadonlyArray<{ readonly id: ComputerPermission; readonly title: string; readonly use: string; readonly without: string }> = [
  {
    id: "screenRecording",
    title: "Screen Recording",
    use: "Lets your paired devices see this computer's screen.",
    without: "Your devices can't see this computer.",
  },
  {
    id: "accessibility",
    title: "Accessibility",
    use: "Lets your paired devices use this computer's mouse and keyboard.",
    without: "Your devices can see this computer but can't control it.",
  },
];

function GrantBadge({ granted }: { readonly granted: boolean | null }) {
  if (granted === true) return <Badge variant="success">Allowed</Badge>;
  if (granted === false) return <Badge variant="warning">Not allowed</Badge>;
  return <Badge variant="outline">Unknown</Badge>;
}

const grantState = (granted: boolean | null): string => (granted === true ? "granted" : granted === false ? "missing" : "unknown");

/** Opens one permission's pane on the Mac; says so while it asks and why when it could not. */
function OpenSettings({ permission, onOpened }: { readonly permission: (typeof PERMISSIONS)[number]; readonly onOpened: () => void }) {
  const [state, setState] = useState<{ readonly phase: "idle" | "opening" | "opened" } | { readonly phase: "failed"; readonly reason: string }>({ phase: "idle" });
  const open = async () => {
    setState({ phase: "opening" });
    try {
      const answer = await ask({ t: "cupola.computer.permissions.open", permission: permission.id });
      if (answer.ok) {
        setState({ phase: "opened" });
        onOpened();
      } else {
        setState({ phase: "failed", reason: answer.reason });
      }
    } catch {
      setState({ phase: "failed", reason: NO_WORKER });
    }
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        size="sm"
        variant="outline"
        data-testid={`screen-sharing-open-${permission.id}`}
        aria-label={`Open System Settings for ${permission.title}`}
        disabled={state.phase === "opening"}
        onClick={() => void open()}
      >
        {state.phase === "opening" ? "Opening…" : "Open System Settings"}
      </Button>
      {state.phase === "failed" ? (
        <span role="alert" className="max-w-64 text-right text-xs text-destructive-foreground" data-testid={`screen-sharing-open-${permission.id}-failed`}>
          {state.reason}
        </span>
      ) : state.phase === "opened" ? (
        <span role="status" className="max-w-64 text-right text-xs text-muted-foreground">
          Opened on the computer.
        </span>
      ) : null}
    </div>
  );
}

function MacRows({ value, recheck }: { readonly value: MacPermissions; readonly recheck: () => void }) {
  const unknownReason = value.reason;
  const missing = PERMISSIONS.some(({ id }) => value[id] === false);
  return (
    <>
      {PERMISSIONS.map((permission) => {
        const granted = value[permission.id];
        const said =
          granted === true
            ? permission.use
            : granted === false
              ? `${permission.without} Turn on Cupola in System Settings → Privacy & Security → ${permission.title}.`
              : `${permission.use} Cupola couldn't check it${unknownReason === undefined ? "." : `: ${unknownReason}`}`;
        return (
          <SettingsRow
            key={permission.id}
            data-testid={`screen-sharing-${permission.id}`}
            data-state={grantState(granted)}
            title={
              <span className="inline-flex items-center gap-2">
                {permission.title}
                <GrantBadge granted={granted} />
              </span>
            }
            description={said}
            control={<OpenSettings permission={permission} onOpened={recheck} />}
          />
        );
      })}
      <p className="px-4 pb-3 text-xs text-muted-foreground sm:px-5" data-testid="screen-sharing-checked-for">
        {value.checkedFor === null ? "macOS answers for the app that started Cupola on the computer." : `Checked for ${value.checkedFor}.`}
        {missing ? ` ${STALE_ENTRY}` : ""}
      </p>
    </>
  );
}

export default function ScreenSharingSection() {
  const { status, run } = useHostCall({ t: "cupola.computer.permissions" }, { load: true });
  // The last answer stays while the section asks again (on focus, or after a pane opened).
  const last = useRef<ComputerPermissions | undefined>(undefined);
  if (status.state === "ready") last.current = status.value;
  if (status.state === "failed") last.current = undefined;
  const shown = status.state === "ready" ? status.value : status.state === "loading" ? last.current : undefined;

  const recheck = useCallback(() => void run(), [run]);
  useEffect(() => {
    // Back from System Settings: ask again, so a permission just turned on shows without a reload.
    const onFocus = () => recheck();
    const onVisible = () => {
      if (document.visibilityState === "visible") recheck();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [recheck]);

  const checking = status.state === "loading";
  return (
    <SettingsSection id="screen-sharing" title="Screen sharing">
      <ViewThisComputerRow />
      <div data-testid="screen-sharing" data-state={shown === undefined ? status.state : shown.ok && shown.applies ? "mac" : "not-mac"} aria-busy={checking}>
        {shown === undefined ? (
          <SettingsRow
            data-testid="screen-sharing-status"
            title="Screen sharing permissions"
            description={status.state === "failed" ? status.reason : "Checking the computer…"}
            control={
              status.state === "failed" ? (
                <Button size="sm" variant="outline" onClick={recheck}>
                  Try again
                </Button>
              ) : undefined
            }
          />
        ) : shown.ok && shown.applies ? (
          <MacRows value={shown} recheck={recheck} />
        ) : (
          <SettingsRow data-testid="screen-sharing-status" title="Nothing to turn on" description={shown.ok ? NOT_A_MAC : shown.reason} />
        )}
      </div>
    </SettingsSection>
  );
}
