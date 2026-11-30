import {
  CalendarIcon,
  FileTextIcon,
  GripIcon,
  HardDriveIcon,
  ImagesIcon,
  MailIcon,
  MapIcon,
  SearchIcon,
  SquarePlayIcon,
  VideoIcon,
  type LucideIcon,
} from "lucide-react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";

/** Google's apps, as its own new tab's launcher lists them; plain icons shipped with the page. */
export const GOOGLE_APPS: ReadonlyArray<{ readonly name: string; readonly href: string; readonly icon: LucideIcon }> = [
  { name: "Search", href: "https://www.google.com", icon: SearchIcon },
  { name: "Gmail", href: "https://mail.google.com", icon: MailIcon },
  { name: "Drive", href: "https://drive.google.com", icon: HardDriveIcon },
  { name: "Docs", href: "https://docs.google.com", icon: FileTextIcon },
  { name: "Calendar", href: "https://calendar.google.com", icon: CalendarIcon },
  { name: "YouTube", href: "https://www.youtube.com", icon: SquarePlayIcon },
  { name: "Maps", href: "https://maps.google.com", icon: MapIcon },
  { name: "Photos", href: "https://photos.google.com", icon: ImagesIcon },
  { name: "Meet", href: "https://meet.google.com", icon: VideoIcon },
];

const TEXT_LINK =
  "rounded-md px-1.5 py-1 text-foreground/85 text-sm outline-none hover:text-foreground hover:underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring";

/**
 * The new tab's top right, as on Chrome's own new tab: Gmail and Images, Google's apps (a grid of
 * ordinary links, each opening in this tab). Google's own launcher is a Google-hosted frame an
 * extension page cannot embed, so the grid is drawn here. No account avatar: Cupola does not read
 * the Chrome profile (build/checkOutput.ts keeps the manifest from asking for it).
 */
export function TopLinks() {
  return (
    <nav aria-label="Google" data-testid="newtab-top-links" className="fixed top-3 right-3 flex items-center gap-1">
      <a href="https://mail.google.com" data-testid="newtab-gmail" className={TEXT_LINK}>
        Gmail
      </a>
      <a href="https://images.google.com" data-testid="newtab-images" className={TEXT_LINK}>
        Images
      </a>
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Google apps"
              data-testid="newtab-apps"
              className="ml-1 text-muted-foreground hover:text-foreground"
            />
          }
        >
          <GripIcon />
        </PopoverTrigger>
        <PopoverPopup side="bottom" align="end" padding="compact">
          <ul aria-label="Google apps" data-testid="newtab-apps-grid" className="grid grid-cols-3 gap-1">
            {GOOGLE_APPS.map(({ name, href, icon: Icon }) => (
              <li key={name}>
                <a
                  href={href}
                  data-testid="newtab-app"
                  className="flex w-20 flex-col items-center gap-1.5 rounded-lg px-1 py-2.5 text-foreground text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span aria-hidden="true" className="flex size-10 items-center justify-center rounded-full bg-muted">
                    <Icon className="size-5 text-muted-foreground" />
                  </span>
                  {name}
                </a>
              </li>
            ))}
          </ul>
        </PopoverPopup>
      </Popover>
    </nav>
  );
}
