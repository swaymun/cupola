/**
 * "Cupola updated to X" (worker/updated.ts opens it once per update): what changed, from the notes
 * bundled with this version (notes.json, keyed by the extension's version), and a way into Cupola's
 * Settings. With no notes for this version the list is left out rather than made up.
 */
import { Button } from "~/components/ui/button";

import NOTES from "./notes.json" with { type: "json" };

/** Settings → About: Cupola's version on this computer and its update (app/cupolaUpdateSection.tsx). */
export const SETTINGS_PATH = "index.html#/settings/about";

/** The notes for one version, or none. */
export function notesFor(notes: Readonly<Record<string, ReadonlyArray<string>>>, version: string): ReadonlyArray<string> {
  const list = Object.hasOwn(notes, version) ? notes[version] : undefined;
  return Array.isArray(list) ? list.filter((line) => typeof line === "string" && line.trim() !== "") : [];
}

export function UpdatedPage() {
  const version = chrome.runtime.getManifest().version;
  const from = new URLSearchParams(window.location.search).get("from")?.trim() || null;
  const notes = notesFor(NOTES, version);
  return (
    <main className="flex min-h-full items-start justify-center bg-background px-6 pt-[18vh] text-foreground">
      <div className="flex w-full max-w-[440px] flex-col gap-5" data-testid="updated-page" data-version={version}>
        <header className="flex items-center gap-3">
          <img src="/icons/icon-48.png" alt="" className="size-9 rounded-lg" />
          <div className="flex flex-col">
            <h1 className="font-semibold text-xl">Cupola updated to {version}</h1>
            {from !== null && <p className="text-muted-foreground text-sm">Updated from {from}</p>}
          </div>
        </header>
        {notes.length > 0 && (
          <section className="flex flex-col gap-2" aria-labelledby="updated-notes">
            <h2 id="updated-notes" className="font-medium text-sm">
              What changed
            </h2>
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-muted-foreground text-sm" data-testid="updated-notes">
              {notes.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </section>
        )}
        <div>
          <Button onClick={() => window.location.assign(SETTINGS_PATH)} data-testid="updated-settings">
            Open Cupola Settings
          </Button>
        </div>
      </div>
    </main>
  );
}
