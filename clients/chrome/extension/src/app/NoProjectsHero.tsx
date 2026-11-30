/**
 * Stands in for upstream's `components/NoProjectsHero.tsx` (standIns.ts), the page an empty chat
 * list shows. Cupola never shows it empty when there is history to bring in:
 *
 * - while the computer moves the previous host's chats (the upgrade): "Moving your chats", with
 *   the banner's "Moving your chats… n of m" beside it;
 * - when T3 Code on the computer has chats Cupola lacks: one action, "Import N chats from T3 Code",
 *   then its progress. The chats appear in the list as they arrive, and T3's home page opens the
 *   newest Project once one exists;
 * - otherwise upstream's page as it is.
 */
import { MessageSquareDashedIcon, PlusIcon } from "lucide-react";

import { openCommandPalette } from "~/commandPaletteBus";
import { NoProjectsHero as UpstreamNoProjectsHero } from "~/components/NoProjectsHero";
import { Button } from "~/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { SidebarInset } from "~/components/ui/sidebar";
import { Spinner } from "~/components/ui/spinner";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useScratchProject } from "~/hooks/useScratchProject";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { useUpgradeStatus } from "../pages/movingChats.tsx";
import { failedText, HERO_DETAIL, ImportAction, offerShown, useT3Import, WELCOME_TITLE } from "./t3Import.tsx";

function Hero(props: { readonly testId: string; readonly title: string; readonly children: React.ReactNode }) {
  return (
    <SidebarInset {...workspaceAreaProps("home", 1, "Home")} role="main" className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <Empty size="hero" className="flex-1">
          <div className="w-full max-w-lg px-8 py-12" data-testid={props.testId}>
            <EmptyHeader className="max-w-none">
              <EmptyTitle>{props.title}</EmptyTitle>
              {props.children}
            </EmptyHeader>
          </div>
        </Empty>
      </div>
    </SidebarInset>
  );
}

/** Upstream's two ways to start, kept below the import as quieter choices. */
function OtherStarts() {
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  const scratchTarget = scratchEnvironmentId(usePrimaryEnvironmentId());
  return (
    <div className="mt-3 flex justify-center gap-2">
      <Button size="sm" variant="ghost" onClick={() => openCommandPalette({ open: "add-project" })}>
        <PlusIcon className="size-4" />
        Add project
      </Button>
      {scratchTarget === null ? null : (
        <Button size="sm" variant="ghost" onClick={() => void startScratchThread(scratchTarget)}>
          <MessageSquareDashedIcon className="size-4" />
          Start without a project
        </Button>
      )}
    </div>
  );
}

export function NoProjectsHero() {
  const upgrade = useUpgradeStatus();
  const imported = useT3Import();

  if (upgrade.state === "running") {
    return (
      // The banner beside it says how far ("Moving your chats… n of m"); the page does not repeat it.
      <Hero testId="empty-moving-chats" title="Moving your chats">
        <EmptyDescription className="inline-flex items-center justify-center gap-2">
          <Spinner size="sm" tone="muted" aria-hidden="true" role="presentation" />
          They appear in the list as they arrive.
        </EmptyDescription>
      </Hero>
    );
  }
  if (!offerShown(imported)) return <UpstreamNoProjectsHero />;
  const { status } = imported;
  return (
    <Hero testId="empty-t3-import" title={WELCOME_TITLE}>
      <EmptyDescription>
        {status.state === "failed" ? failedText(status) : HERO_DETAIL}
      </EmptyDescription>
      <div className="mt-6 flex justify-center">
        <ImportAction view={imported} />
      </div>
      {status.state === "running" ? null : <OtherStarts />}
    </Hero>
  );
}
