/**
 * Stands in for upstream's `components/chat/LinkedThreadPane.tsx` (standIns.ts): a chat that lives
 * on another computer. Upstream reads it through a peer link with `peerLinks.readThread`, which
 * the host refuses to a browser, so the pane would only show a failure. It says where the chat is.
 */
import type { ReactNode } from "react";

import type {
  LinkedThread as UpstreamLinkedThread,
  LinkedThreadPane as UpstreamLinkedThreadPane,
} from "~/components/chat/LinkedThreadPane";

interface Where {
  readonly label: string;
  readonly title: string | null;
}

function OnAnotherComputer(props: {
  readonly surface: Where;
  readonly header?: ((title: string) => ReactNode) | undefined;
}) {
  const { surface } = props;
  const title = surface.title ?? "This chat";
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="chat-on-another-computer">
      {props.header?.(title)}
      <div className="flex flex-1 items-center justify-center p-6 text-center">
        <p role="status" className="max-w-sm text-sm text-muted-foreground">
          This chat lives on another computer. Open Cupola there to read it.
        </p>
      </div>
    </div>
  );
}

export function LinkedThread(props: Parameters<typeof UpstreamLinkedThread>[0]) {
  return <OnAnotherComputer surface={props.surface} header={props.renderHeader} />;
}

export function LinkedThreadPane(props: Parameters<typeof UpstreamLinkedThreadPane>[0]) {
  return <OnAnotherComputer surface={props.surface} />;
}
