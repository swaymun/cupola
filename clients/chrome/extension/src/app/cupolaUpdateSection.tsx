/**
 * Settings → About → "Updates" (registered in prelude.ts): the computer's Cupola
 * version and whether its feed has a newer one, with Install update, what changed, and where the
 * update is while the computer runs it (cupolaUpdate.tsx; a computer from before Install update
 * gets the command to run there), and when Chrome's Cupola is another version, which one to update
 * and how Chrome updates its own (versionSkew.tsx). A computer that does not say shows that it could not be read. Developer
 * details holds the version of the web app this build was made from, which About's Version row
 * no longer shows (AboutVersionTitle.tsx).
 */
import { useState } from "react";

import { APP_VERSION } from "~/branding";
import { Button } from "~/components/ui/button";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";

import type { CupolaUpdateDetails as CupolaUpdate } from "./cupolaUpdateTypes.ts";
import { availableTitle, checkCupolaUpdate, installsItself, RUN_ON_COMPUTER, UpdateCommand, UpdateControls, useCupolaUpdate } from "./cupolaUpdate.tsx";
import { offersRestart, RestartButton, skewDetail, skewTitle, useChromeUpdateCheck, useCupolaSkew } from "./versionSkew.tsx";

export function updateDescription(update: CupolaUpdate): string {
  switch (update.state) {
    case "unknown":
      return "Cupola's version on the computer could not be read. Connect to the computer, then open this page again.";
    case "development":
      return "This computer runs Cupola from its source code, not a release, so it has no release version and Cupola offers it no update.";
    case "current": {
      // An update a device installed just now, said once the computer is back on it.
      const updated = update.install?.step === "done" && update.install.to === update.version ? `Updated from Cupola ${update.install.from}. ` : "";
      return update.latestVersion === null
        ? `${updated}Cupola ${update.version}. Cupola could not check for a newer release just now.`
        : `${updated}Cupola ${update.version} is up to date.`;
    }
    case "available":
      // The row's title already names the version this computer runs.
      return installsItself(update)
        ? `${availableTitle(update)}. Installing restarts Cupola on the computer; Cupola in Chrome reconnects by itself.`
        : `${availableTitle(update)}. ${RUN_ON_COMPUTER}`;
  }
}

/** Asks the computer again; says so while it asks. After an update it shows the new version. */
function CheckAgain() {
  const [checking, setChecking] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      data-testid="cupola-update-check"
      disabled={checking}
      onClick={() => {
        setChecking(true);
        void checkCupolaUpdate().finally(() => setChecking(false));
      }}
    >
      {checking ? "Checking…" : "Check again"}
    </Button>
  );
}

export default function CupolaUpdateSection() {
  const update = useCupolaUpdate();
  return (
    <SettingsSection id="cupola-update" title="Updates">
      <SettingsRow
        title={update.state === "unknown" ? "Version" : update.state === "development" ? "Development build" : `Version ${update.version}`}
        description={
          <span data-testid="cupola-update-status" data-state={update.state}>
            {updateDescription(update)}
          </span>
        }
        control={update.state === "development" ? undefined : <CheckAgain />}
      />
      {update.state === "available" ? (
        <div className="px-4 pb-4 sm:px-5">
          <UpdateControls update={update} />
        </div>
      ) : null}
      <SkewRow commandShown={update.state === "available"} />
      {/* The web app's own version is not a version of Cupola: for whoever is diagnosing a build. */}
      <details className="px-4 pb-3 text-xs text-muted-foreground sm:px-5" data-testid="cupola-developer-details">
        <summary className="cursor-pointer select-none">Developer details</summary>
        <p className="pt-1">
          Web app <code>{APP_VERSION}</code>
        </p>
      </details>
    </SettingsSection>
  );
}

/**
 * When Cupola in Chrome and Cupola on the computer are different versions (versionSkew.tsx): which
 * to update. The computer's command shows here unless the row above already shows it.
 */
function SkewRow({ commandShown }: { readonly commandShown: boolean }) {
  const skew = useCupolaSkew();
  const chromeCheck = useChromeUpdateCheck(skew);
  if (skew === null) return null;
  return (
    <SettingsRow
      data-testid="cupola-skew-notice"
      data-kind={skew.kind}
      title={skewTitle(skew)}
      description={
        skew.kind === "computer-older" && !commandShown ? `${skewDetail(skew, chromeCheck)} ${RUN_ON_COMPUTER}` : skewDetail(skew, chromeCheck)
      }
      control={offersRestart(skew, chromeCheck) ? <RestartButton size="sm" /> : undefined}
    >
      {skew.kind === "computer-older" && !commandShown ? (
        <div className="pt-2">
          <UpdateCommand command={skew.command} />
        </div>
      ) : null}
    </SettingsRow>
  );
}
