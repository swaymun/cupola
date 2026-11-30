// mac-dialogs: what a paired device sees of the Mac's dialog watcher (crates/wonderd/src/mac_dialogs.rs)
// on a Mac with a computer helper (fake-helper.py) and no turn running. The watcher starts only while
// a turn runs or a dialog it saw still waits, so here it never starts: the dialog count is not known
// yet. Cupola no longer opens a view of "the dialog" (owner 2026-11-17: the alert opens the main
// screen). A scenario with a running turn needs chat setup on both hosts (tests/oracle/gaps.json).
import { scenario } from "../scenario.ts";
import { HELPER } from "./computer.ts";

const DIALOGS = "/api/v1/computer/sources/windows?macDialogs=true";

scenario(
  "mac-dialogs",
  "no-turn-running",
  async ({ host, device }) => {
    const { sealed } = await device();
    // Reading the count does not start the watcher: no snapshot is known.
    await sealed.http("GET", DIALOGS);
    await host.owner("GET", DIALOGS);
    await sealed.http("GET", DIALOGS);
  },
  HELPER,
  { os: "darwin", reason: "macOS only: the dialog watcher runs on a Mac; a Linux host answers the same routes in computer-screens" },
);
