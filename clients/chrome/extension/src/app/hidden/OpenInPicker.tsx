/**
 * Stands in for upstream's `components/chat/OpenInPicker.tsx` (standIns.ts): Open in VS Code,
 * another editor or the file manager opens an app on the computer's desktop, so Chrome shows no
 * such button. The files and diff panels show the code here.
 */
import { memo, type ComponentProps } from "react";

import type { OpenInPicker as UpstreamOpenInPicker } from "~/components/chat/OpenInPicker";

export const OpenInPicker = memo(function OpenInPicker(_props: ComponentProps<typeof UpstreamOpenInPicker>) {
  return null;
});
