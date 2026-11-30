/**
 * The number of Mac dialogs waiting now (crates/wonderd/src/mac_dialogs.rs snapshot()["count"]),
 * as push reads it before it sends a computer alert (`external:mac-permission:computer:…`). Group
 * `mac-dialogs` watches the dialogs and depends on this module, so this module owns the seam and
 * `mac-dialogs` fills it; both provide `layer`, which the host builds once. Zero until a watcher
 * fills it, so a host that watches no dialogs sends no computer alert.
 */
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export interface Cell {
  count: () => number;
}

export class MacDialogCount extends Context.Service<MacDialogCount, Cell>()("@cupola/module-push/macDialogCount") {}

export const layer = Layer.sync(MacDialogCount, () => MacDialogCount.of({ count: () => 0 }));
