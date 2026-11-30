# 002-welcome-projects-rows

**Who needs it:** Cupola for Chrome (`clients/chrome`), whose pages are this web app. The owner asked
for "Import your T3 Code chats" inside T3's own new-user setup, on the Projects step next to the
project scan (EXT-FIRST-RUN, 2026-11-17).

**What it changes** (`apps/web/src`, 2 files, about 45 lines):

| File | Change |
| --- | --- |
| `onboarding/welcomeExtraRows.ts` (new) | A registry: `registerWelcomeProjectsRow({ id, Row })` and `welcomeProjectsRows()` |
| `components/onboarding/WelcomePage.tsx` | `ProjectsSection` draws its band through `ProjectsBand`, which renders the registered rows above the scan's own; with rows registered the band also shows when the scan finds nothing |

With nothing registered (T3's own builds and tests) every return of `ProjectsSection` renders exactly
as before: `ProjectsBand` is `WelcomeSection title="Projects"` with no extra rows, and the two `null`
returns stay `null`.

**Why composition could not do it:** the Projects step is a private function of `WelcomePage.tsx`
with five returns, and it renders nothing when the scan finds no candidates, which is exactly when a
new Chrome user has T3 Code chats to bring in. T3 has no slot or registration hook on that page.
Replacing `WelcomePage.tsx` at build time would copy about 1,900 lines and diverge on every pull.

**Checked:** `effect-tsgo tsrs --noEmit -p apps/web/tsconfig.json` has no errors; T3's welcome tests
(`vp test run --project browser src/components/onboarding/WelcomePage.import.browser.test.tsx`) are
listed in the EXT-FIRST-RUN report with their result; Cupola for Chrome's browser test
`tests/browser/t3-first-run.spec.ts` shows the row and imports through it.

**Re-derived for v0.1.11 (T3-PULL-2026-11-20):** upstream translated the page; `ProjectsBand` now
takes its title from the same `useGT()` call upstream's sections use (`gt("Projects")`), so the band
is translated exactly as upstream's was. v0.1.11 has no slot on the welcome page, so the patch stays.

**When it can be dropped:** when T3's welcome page accepts rows or steps from outside its module, or
when Cupola for Chrome no longer offers the import during setup.
