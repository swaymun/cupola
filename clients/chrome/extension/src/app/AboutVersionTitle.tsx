/**
 * Stands in for upstream's `components/settings/AboutVersionTitle.tsx` (standIns.ts): Settings →
 * About → Version. Upstream shows its web app's own version there, which is the upstream release this
 * build was made from, not anything a person installed. The version a person has is Cupola's: the
 * extension's, from its manifest (the same number Chrome's extensions page and Cupola on the
 * computer show). The web app's version is under Developer details in Cupola's section of this
 * page (cupolaUpdateSection.tsx). A development build (developmentBuild.ts) says so: its version is
 * the source placeholder, not a release.
 */
import { InlineButton } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";

import { isDevelopmentBuild } from "./developmentBuild.ts";

/** Cupola's version in this browser: the extension manifest's. */
export const cupolaVersion = (): string => chrome.runtime.getManifest().version;

export function AboutVersionTitle() {
  const version = cupolaVersion();
  const { copyToClipboard } = useCopyToClipboard<void>({
    // T3 Code v0.1.11: a target carries the sentences shown when the copy fails; this is upstream's own pair.
    target: namedClipboardTarget("version"),
    onError: (error) => {
      toastManager.add(stackedThreadToast({ type: "error", title: "Could not copy version", description: error.message }));
    },
  });

  return (
    <span className="inline-flex items-baseline gap-2">
      <span data-testid="cupola-version-label">
        {isDevelopmentBuild(chrome.runtime.getManifest()) ? "Development build of Cupola for Chrome" : "Version"}
      </span>
      <code className="text-2xs font-medium">
        <Tooltip>
          <TooltipTrigger
            render={
              <InlineButton
                tone="muted"
                data-testid="cupola-version"
                aria-label={`Copy version ${version}`}
                onClick={() => copyToClipboard(version, undefined)}
              >
                {version}
              </InlineButton>
            }
          />
          <TooltipPopup>Copy version</TooltipPopup>
        </Tooltip>
      </code>
    </span>
  );
}
