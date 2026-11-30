/**
 * Stands in for upstream's `components/sidebar/SidebarUpdatePill.tsx` (standIns.ts). When the
 * paired computer's feed has a newer Cupola, the sidebar shows it, and its popover has the same
 * Install update as Settings → About (or, for a computer from before it, the command to run there;
 * cupolaUpdate.tsx). Upstream's own pill and capsule (Check for updates, Update
 * everything, release notes) are not shown: they run T3's desktop and server updater
 * (`server.updateServer`, `server.updateServerWithProgress`, `server.commitDesktopUpdate`), which
 * the host refuses to a browser.
 */
import { useState } from "react";

import { DesktopUpdateStatusIcon } from "~/components/sidebar/DesktopUpdateStatusIcon";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";
import { SidebarMenuItem } from "~/components/ui/sidebar";

import { availableDetail, availableTitle, UpdateControls, useCupolaUpdate } from "./cupolaUpdate.tsx";

export * from "~/components/sidebar/SidebarUpdatePill";

function CupolaUpdatePill() {
  const update = useCupolaUpdate();
  const [open, setOpen] = useState(false);
  if (update.state !== "available") return null;
  const title = availableTitle(update);
  return (
    <SidebarMenuItem className="ml-auto shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={title}
              data-testid="cupola-update-pill"
              className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full bg-sidebar-control-surface text-sidebar-foreground outline-hidden ring-ring transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset"
            >
              <DesktopUpdateStatusIcon status="available" />
            </button>
          }
        />
        <PopoverPopup side="top" align="end" className="w-80" data-testid="cupola-update-popover">
          <div className="flex flex-col gap-2">
            <PopoverTitle className="text-sm font-medium">{title}</PopoverTitle>
            <p className="text-muted-foreground text-xs">{availableDetail(update)}</p>
            <UpdateControls update={update} />
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

export function SidebarUpdatePill() {
  return <CupolaUpdatePill />;
}
