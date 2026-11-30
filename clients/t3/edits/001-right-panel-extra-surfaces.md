# 001-right-panel-extra-surfaces

**Who needs it:** Cupola for Chrome (`clients/chrome`), whose pages are this web app. It adds a
right-panel surface, "Computer" (the paired computer's screen), beside T3's own surfaces.

**What it changes** (`apps/web/src`, 6 files, about 100 lines):

| File | Change |
| --- | --- |
| `rightPanelExtraSurfaces.ts` (new) | A registry: `registerRightPanelSurface({ kind, label, shortcut, icon, render })`, and `hideRightPanelLaunchers(labels)` for built-in launcher entries an embedding app cannot serve |
| `rightPanelStore.ts` | The surface union gains `{ id: "extra:<kind>", kind: "extra", extraKind }`; the store gains `openExtra(ref, kind)`; `selectActiveRightPanel` can return `"extra"` |
| `components/chat/RightPanelSurfaceContent.tsx` | The content switch renders a registered surface (`case "extra"`) |
| `components/RightPanelTabs.tsx` | Tab title and icon for `"extra"`; registered surfaces in the "+" menu and the empty panel's "Open a surface" list; hidden launcher labels left out of both |
| `components/ChatView.tsx` | Passes `onAddExtraSurface` (opens the surface in the active thread's panel) |
| `reopenClosedView.ts` | Reopening a closed extra surface calls `openExtra` |

With nothing registered (T3's own builds, the server's tests) every list and switch behaves as
before: `extraSurfaceActions` is empty and no stored surface has kind `"extra"`.

**Why composition could not do it:** the surface kinds are a closed union and closed `switch`
statements inside these modules (content, tab title, tab icon, both launcher lists). Nothing outside
them can add a case. Replacing whole modules at build time would copy about 1,600 lines of
`RightPanelTabs.tsx` and diverge on every pull; this patch is the seam instead.

**Checked:** `effect-tsgo tsrs --noEmit -p apps/web/tsconfig.json` has no errors; T3's own unit
tests for the touched modules pass (`vp test run --project unit src/rightPanelStore.test.ts
src/reopenClosedView.test.ts src/components/RightPanelTabs.test.tsx src/closedViewStore.test.ts`,
111 tests).

**Re-derived for v0.1.11 (T3-PULL-2026-11-20):** upstream added an `issue` surface to the same union
and switches and moved the panel's strings to its translation calls; the patch's hunks sit beside
both and change nothing else. A registered surface's `label` is shown as registered (not translated
by T3). v0.1.11 has no plugin or slot API for the right panel, so the patch stays.

**Re-derived for v0.1.12 (T3-PULL-2026-11-25):** upstream renamed the `side-chat` surface to `thread` and added
`linked-thread` (a linked environment's thread) to the union, the store's actions and all four switches, so 4
of the patch's 17 hunks no longer applied (the union member, `openExtra`'s declaration, the tab title and the
tab icon). The same lines now sit after `linked-thread`; the other 13 hunks are unchanged apart from their
positions. v0.1.12 still has no plugin or slot API for the right panel, so the patch stays.

**Re-derived for v0.1.13 (T3-PULL-2026-11-29):** upstream put `canAddSurface` directly after the tab bar's
"+" menu list (`addSurfaceActions`), so 1 of the patch's 19 hunks no longer applied (the one that appends the
registered surfaces to that list and filters the hidden labels). The same two lines now end the list above
`canAddSurface`, so a registered surface also counts toward it; the other 18 hunks are unchanged apart from
their positions. v0.1.13 still has no plugin or slot API for the right panel, so the patch stays.

**When it can be dropped:** when T3's right panel accepts surfaces from outside its own modules
(a plugin or slot API), or when Cupola for Chrome no longer shows the computer in the right panel.
