/**
 * Settings → Connections → "This computer" (registered in prelude.ts; the page is
 * connectionsSettings.tsx): the paired computer's name, the
 * address and port this browser dials, Cupola's version there and whether it is connected, in the
 * words the new tab, the composer and the pairing page use (reconnect.tsx). Its `cupola setup`
 * settings (the name, Start Cupola when you sign in) and "Check this computer" (`cupola status
 * --check`) come from the computer (hostSettings.tsx, computerChecks.tsx). Two actions, both on the
 * pairing page so it stays the one place that pairs:
 * - **Pair again** opens `pair.html#again`: it forgets this pairing and asks the computer for a new
 *   code at once.
 * - **Forget this computer** opens `pair.html#forget`: it forgets the pairing and shows that page's
 *   "Connect this browser".
 * The address and port follow the computer when it moves to the default port with the same key
 * (worker/host/connection.ts `lookElsewhere`).
 */
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";

import { PAIR_PAGE, type PairStatus } from "../pages/control.ts";
import type { CupolaUpdate } from "../worker/control.ts";
import { ComputerChecks } from "./computerChecks.tsx";
import { useCupolaUpdate } from "./cupolaUpdate.tsx";
import { RowNote, SettingFieldRow, SettingSwitchRow, SettingsUnavailableRow, useHostSettings } from "./hostSettings.tsx";
import { PAIR_AGAIN_URL, ReconnectAction, usePairStatus, useReconnectNotice } from "./reconnect.tsx";

/** The pairing page, told to forget this computer (PairPage.tsx). */
export const FORGET_URL = `${PAIR_PAGE}#forget`;

/** `http://127.0.0.1:3790` → host and port as a person reads them. */
function hostAndPort(address: string | undefined): { readonly host: string; readonly port: string } | null {
  if (address === undefined) return null;
  try {
    const url = new URL(address);
    return { host: url.hostname, port: url.port || (url.protocol === "https:" ? "443" : "80") };
  } catch {
    return null;
  }
}

function versionText(update: CupolaUpdate): string {
  switch (update.state) {
    case "unknown":
      return "Shown once Cupola connects";
    case "development":
      return "Built from source";
    case "current":
    case "available":
      return update.version;
  }
}

/** The connection as the pairing page says it, without the computer's name (the row above names it). */
function connectionTitle(connection: NonNullable<PairStatus["connection"]>): string {
  switch (connection) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting…";
    case "reconnecting":
      return "Reconnecting";
    case "differentComputer":
    case "stopped":
      return "Not connected";
  }
}

function Value({ testId, children, mono = true }: { readonly testId: string; readonly children: string; readonly mono?: boolean }) {
  return (
    <span className={mono ? "font-mono text-sm text-foreground" : "text-sm text-foreground"} data-testid={testId}>
      {children}
    </span>
  );
}

export default function ThisComputerSection() {
  const status = usePairStatus();
  const update = useCupolaUpdate();
  const { notice, onStart } = useReconnectNotice(status);

  if (status === null) return null;
  if (status.state !== "connected") {
    return (
      <SettingsSection id="this-computer" title="This computer">
        <SettingsRow
          data-testid="this-computer"
          data-connection="none"
          title="Not paired"
          description="This browser isn't connected to Cupola on a computer."
          control={
            <Button size="sm" data-testid="this-computer-pair" render={<a href={chrome.runtime.getURL(PAIR_PAGE)} />}>
              Pair
            </Button>
          }
        />
      </SettingsSection>
    );
  }

  const where = hostAndPort(status.address);
  const connection = status.connection ?? "connected";
  return (
    <SettingsSection id="this-computer" title="This computer">
      <ComputerSettingsRows connection={connection} computer={status.computer ?? "This computer"} />
      {where !== null && (
        <>
          <SettingsRow title="Address" control={<Value testId="this-computer-address">{where.host}</Value>} />
          <SettingsRow title="Port" control={<Value testId="this-computer-port">{where.port}</Value>} />
        </>
      )}
      <SettingsRow title="Cupola version" control={<Value testId="this-computer-version">{versionText(update)}</Value>} />
      <SettingsRow
        title={<span data-testid="this-computer-state">{connectionTitle(connection)}</span>}
        description={
          notice !== null ? (
            <span data-testid="this-computer-reason" role={notice.kind === "pairAgain" ? "alert" : "status"}>
              {notice.sentence}
            </span>
          ) : connection === "connected" ? (
            "This browser can reach the computer now."
          ) : (
            status.reason
          )
        }
        // Pair again has its own button below; the other notices' one action shows here.
        control={notice !== null && notice.kind !== "pairAgain" ? <ReconnectAction notice={notice} onStart={onStart} size="sm" /> : undefined}
      />
      <SettingsRow
        title="Pairing"
        description="Pair again asks the computer for a new code. Forget disconnects this browser until you pair it again."
        control={
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant={notice?.kind === "pairAgain" ? "default" : "outline"}
              data-testid="this-computer-pair-again"
              render={<a href={chrome.runtime.getURL(PAIR_AGAIN_URL)} />}
            >
              Pair again
            </Button>
            <Button
              size="sm"
              variant="destructive-outline"
              data-testid="this-computer-forget"
              render={<a href={chrome.runtime.getURL(FORGET_URL)} />}
            >
              Forget this computer
            </Button>
          </div>
        }
      />
      <AutostartRow />
      <ComputerChecks />
    </SettingsSection>
  );
}

/** `cupola setup --name` and `--autostart`, saved through the same setup on the computer (hostSettings.tsx). */
function ComputerSettingsRows({ connection, computer }: { readonly connection: string; readonly computer: string }) {
  const shown = useHostSettings();
  const [renaming, setRenaming] = useState(false);
  const settings = shown.settings;
  const saving = shown.saving.has("name");
  // Renamed: the paired name follows once the computer restarted; until then the saved one shows.
  const name = settings?.name ?? computer;
  return (
    <>
      {renaming && settings !== null ? (
        <SettingFieldRow
          id="this-computer-rename"
          title="Name"
          description="The name your phone and browsers show for this computer."
          value={settings.name ?? computer}
          setting="name"
          shown={shown}
          change={(text) => (text === "" ? "Type a name first." : { name: text })}
          onDone={() => setRenaming(false)}
        />
      ) : (
        <SettingsRow
          data-testid="this-computer"
          data-connection={connection}
          title="Name"
          description={<RowNote id="this-computer-rename" saving={saving} failure={shown.failures.name} />}
          control={
            <div className="flex items-center gap-2">
              <Value testId="this-computer-name" mono={false}>{name}</Value>
              {settings !== null ? (
                <Button size="sm" variant="outline" data-testid="this-computer-rename-start" disabled={saving} onClick={() => setRenaming(true)}>
                  Rename
                </Button>
              ) : null}
            </div>
          }
        />
      )}
      {settings === null ? <SettingsUnavailableRow shown={shown} id="this-computer-settings" title="Start Cupola when you sign in" /> : null}
    </>
  );
}

/** `cupola setup --autostart`, and turning it off again. */
function AutostartRow() {
  const shown = useHostSettings();
  const settings = shown.settings;
  if (settings === null) return null;
  return (
    <>
      <SettingSwitchRow
        id="this-computer-autostart"
        title="Start Cupola when you sign in"
        description={
          settings.autostart.installed
            ? "Cupola starts by itself after this computer restarts."
            : "Cupola runs until this computer restarts; turn this on so it starts again by itself."
        }
        checked={settings.autostart.installed}
        setting="autostart"
        shown={shown}
        change={(autostart) => ({ autostart })}
      />
    </>
  );
}
