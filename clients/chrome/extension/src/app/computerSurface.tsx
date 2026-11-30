/**
 * Cupola's "Computer" surface in T3's right panel (clients/t3/patches/001: registered surfaces),
 * and the launcher entries Cupola hides. The panel shows the paired computer and what it can show:
 * its windows and screens as its helper lists them, or the sentence that says why it shows none.
 * Choosing a window opens its live view (computerViewer.tsx), with control behind the computer's
 * own permission gate, as on the phone.
 */
import { MonitorIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { hideRightPanelLaunchers, registerRightPanelSurface } from "~/rightPanelExtraSurfaces";

import { ask, onLinkChange } from "../pages/control.ts";
import type { ComputerSource, ComputerView } from "../worker/control.ts";
import { ComputerViewer } from "./computerViewer.tsx";

/** T3's browser panel is a Playwright preview Cupola does not offer; links open as Chrome tabs. */
hideRightPanelLaunchers(["Browser"]);

type Loaded = { readonly state: "loading" } | { readonly state: "loaded"; readonly view: ComputerView };

const sourceTitle = (source: ComputerSource): string => {
  const app = source.appName ?? source.name;
  return source.windowTitle && source.windowTitle !== app ? `${app} — ${source.windowTitle}` : app;
};

export function ComputerPanel(props: { readonly visible: boolean }) {
  const [watching, setWatching] = useState<ComputerSource | undefined>(undefined);
  // Hiding the panel ends the view, as leaving the phone's computer screen does.
  useEffect(() => {
    if (!props.visible) setWatching(undefined);
  }, [props.visible]);
  if (watching !== undefined) {
    return <ComputerViewer key={watching.id} sourceId={watching.id} title={sourceTitle(watching)} onBack={() => setWatching(undefined)} />;
  }
  return <ComputerList visible={props.visible} onWatch={setWatching} />;
}

function ComputerList(props: { readonly visible: boolean; readonly onWatch: (source: ComputerSource) => void }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const load = useCallback(() => {
    setLoaded({ state: "loading" });
    void ask({ t: "cupola.computer.view" }).then(
      (view) => setLoaded({ state: "loaded", view }),
      () => setLoaded({ state: "loaded", view: { ok: false, reason: "Cupola could not reach the computer. Try again." } }),
    );
  }, []);
  useEffect(() => {
    if (props.visible) load();
  }, [props.visible, load]);

  const view = loaded.state === "loaded" ? loaded.view : undefined;
  // What was said while the computer was away is asked again once it is connected.
  const sawAway = view !== undefined && (!view.ok || view.connection !== "connected");
  useEffect(() => {
    if (!props.visible || !sawAway) return;
    return onLinkChange((phase) => {
      if (phase === "connected") load();
    });
  }, [props.visible, sawAway, load]);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4" data-testid="computer-panel">
      <div className="flex items-center gap-2">
        <MonitorIcon className="size-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 truncate font-medium text-sm" data-testid="computer-name">
          {view?.ok ? view.computer : "This computer"}
        </h2>
        <Button
          aria-label="Refresh"
          size="icon-xs"
          variant="ghost"
          disabled={loaded.state === "loading"}
          onClick={load}
        >
          <RefreshCwIcon className="size-3.5" />
        </Button>
      </div>
      <div className="mt-3 text-sm" data-testid="computer-state" data-state={loaded.state === "loading" ? "loading" : view?.ok && view.available ? "available" : "unavailable"}>
        {loaded.state === "loading" ? (
          <p className="text-muted-foreground">Asking the computer what it can show…</p>
        ) : !view?.ok ? (
          <p className="text-muted-foreground">{view?.reason}</p>
        ) : !view.available ? (
          <p className="text-muted-foreground">{view.reason}</p>
        ) : view.sources.length === 0 ? (
          <p className="text-muted-foreground">The computer has no open windows to show.</p>
        ) : (
          <>
            <p className="text-muted-foreground">Choose a window to watch it here.</p>
            <ul className="mt-2 flex flex-col gap-0.5" data-testid="computer-sources">
              {view.sources.map((source) => (
                <li key={source.id}>
                  <button
                    type="button"
                    className="w-full truncate rounded-(--control-radius) px-2 py-1.5 text-left hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none"
                    onClick={() => props.onWatch(source)}
                  >
                    <span className="font-medium">{source.appName ?? source.name}</span>
                    {source.windowTitle && source.windowTitle !== (source.appName ?? source.name) ? (
                      <span className="text-muted-foreground"> — {source.windowTitle}</span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        {loaded.state !== "loading" && view?.ok && view.controlReason ? (
          <p className="mt-2 text-muted-foreground" data-testid="computer-control-reason">
            View only. {view.controlReason}
          </p>
        ) : null}
      </div>
    </div>
  );
}

registerRightPanelSurface({
  kind: "computer",
  label: "Computer",
  description: "Watch and control a window on the paired computer.",
  shortcut: "C",
  icon: MonitorIcon,
  render: ({ visible }) => <ComputerPanel visible={visible} />,
});
