/**
 * Settings → Threads → "Import chats from T3 Code" (registered in prelude.ts). The computer reads
 * the chats T3 Code keeps on it (`~/.t3`), skips the ones Cupola already has, and can run again
 * safely (t3Import.tsx, which this section shares with the welcome page and the empty chat list).
 * The section says what the computer said: how many chats are new or have new messages, not available (and why),
 * importing with its count, how many came in, or why it stopped.
 */
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";

import {
  failedText,
  importCountLabel,
  importedText,
  importingText,
  type Loaded,
  newMessagesText,
  startT3Import,
  useT3Import,
} from "./t3Import.tsx";

const SAFE = "Chats already in Cupola are skipped, so it is safe to run again.";

export function importDescription(status: Loaded): string {
  switch (status.state) {
    case "loading":
      return "Checking this computer for T3 Code chats…";
    case "ready": {
      const fresh =
        status.newChats === undefined
          ? undefined
          : `${status.newChats.toLocaleString()} ${status.newChats === 1 ? "chat is" : "chats are"} not in Cupola yet`;
      const updated = status.updatedChats === undefined ? undefined : newMessagesText(status.updatedChats);
      if (fresh === undefined && updated === undefined) return `Brings in the chats T3 Code keeps on this computer. ${SAFE}`;
      return `${[fresh, updated].filter((part) => part !== undefined).join(", and ")}. ${SAFE}`;
    }
    case "unavailable":
      return status.reason;
    case "running":
      return importingText(status);
    case "done":
      return importedText(status);
    case "failed":
      return failedText(status);
  }
}

export default function T3ImportSection() {
  const { status } = useT3Import();
  const busy = status.state === "loading" || status.state === "running";
  const label =
    status.state === "ready"
      ? importCountLabel(status)
      : status.state === "failed"
        ? "Try again"
        : "Import again";
  return (
    <SettingsSection id="cupola-t3-import" title="Import">
      <SettingsRow
        title="Import chats from T3 Code"
        description={<span data-testid="t3-import-status" data-state={status.state}>{importDescription(status)}</span>}
        control={
          <Button
            size="sm"
            variant="outline"
            data-testid="t3-import"
            disabled={busy || status.state === "unavailable"}
            onClick={() => void startT3Import()}
          >
            {status.state === "running" ? <Spinner size="sm" aria-hidden="true" role="presentation" /> : null}
            {status.state === "loading" || status.state === "running" || status.state === "unavailable" ? "Import" : label}
          </Button>
        }
      />
    </SettingsSection>
  );
}
