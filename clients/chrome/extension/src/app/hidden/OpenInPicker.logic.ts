/**
 * Stands in for upstream's `components/chat/OpenInPicker.logic.ts` (standIns.ts): the chat's
 * details panel never makes room for Open in editor, its keyboard shortcut stays off, and (since
 * T3 Code v0.1.12, where the files panel asks this module) no path can be opened or shown in the
 * computer's file manager.
 */
import type {
  fileManagerActionForPath as upstreamFileManagerActionForPath,
  shouldShowOpenInPicker as upstream,
} from "~/components/chat/OpenInPicker.logic";

export type * from "~/components/chat/OpenInPicker.logic";

export const shouldShowOpenInPicker: typeof upstream = () => false;

export const fileManagerActionForPath: typeof upstreamFileManagerActionForPath = () => "unavailable";
