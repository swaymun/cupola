# Cupola Product

<!-- impeccable:product-schema 1 -->

> Concise product record for design tooling. The full product contract is
> [docs/WONDER_PRODUCT_AND_UI.md](docs/WONDER_PRODUCT_AND_UI.md); working and
> release instructions live in [AGENTS.md](AGENTS.md).

## Platform

ios

## Users

Cupola is for someone who wants to continue agent work on their iPhone, iPad or
in Chrome while their own computer runs it. They return to a Project thread, understand what
has happened, answer requests and keep working. Phone and tablet are equal
product surfaces.

## Product Purpose

Cupola is a native messenger for Project threads. A Project supplies the working
folder; a thread preserves the conversation with its provider. The computer owns
execution, credentials and local data. The phone
and Chrome make that work accessible through readable conversations, files,
approvals and computer sharing.

## Positioning

Bring the agent's existing capabilities to mobile. Surface what the connected
harness actually supports; do not emulate a missing harness feature with
Cupola-side model calls or heuristics. Desktop-to-mobile handoff and remote
control of the Mac are deliberate Cupola additions.

## Operating Context

- Four parts: the host (T3 Code's server forked in TypeScript, `clients/t3`), Cupola
  for Chrome (an extension running T3's web app, `clients/chrome`), the SwiftUI iPhone
  and iPad app (`apps/ios`, `apps/native`), and computer sharing (`native/computer-use`
  on macOS, `crates/wonderd/computer-helper` on Linux and Windows).
- The `cupola` command (macOS, Linux and Windows) sets up and runs the host:
  `setup`, `start`, `stop`, `status`, `pair`/`allow` and `update`.
- The host runs the providers T3 Code supports on the owner's computer. Their limits
  are listed in [installation](INSTALL.md#agents).
- Paired devices reach the Mac directly on the same Wi-Fi, and optionally through
  Tailscale away from home. Push wakes the phone through
  APNs with encrypted previews; a working tunnel alone cannot wake it.
- Provider sign-in and execution happen on the owner's Mac. Pairing grants
  meaningful authority and must explain its consequences.

## Capabilities and Constraints

Preserve Project threads, sending, streaming, stop/retry, history, file previews,
attachments, diffs, approvals, questions, supported agent tasks, pairing and
recovery. Availability follows the installed provider's capabilities. Models,
permissions and provider changes retain their real consequences.

Bots and Group Chats are retired. Remove their routes, storage, fixtures and
copy; move any still-needed Project behavior to its active owner. A remaining
legacy implementation is removal work, not a supported product requirement.

Normal UI uses Project and thread names, provider identity and plain actions.
Keep protocol methods, transport state, internal IDs and raw tool inventories
in explicit developer details. Do not add a Cupola account, default telemetry,
T3's hosted relay, cloud or sign-in, or cloud conversation storage.

Release and publication permissions are defined by AGENTS.md and the owner's
current request. This document does not override standing upload authorization.

## Brand Commitments

Keep the Cupola sun mark, established native layouts, themes and typography.
Copy is brief: names, values and actions. Explain a consequence or recovery only
when it helps the person act. Avoid decorative metadata and nested status cards.

## Evidence on Hand

- Product decision: [ADR 0008](docs/adr/0008-native-project-threads.md).
- App shell and conversations: `apps/ios/Wonder/`.
- Shared native models: `apps/native/Sources/WonderPairing/`.
- Host commands: `clients/t3/cupola/cli/src/commands.ts`.
- Theme and typography owners: listed in [DESIGN.md](DESIGN.md).
- Scenario coverage: [apps/ios/CONTROL.md](apps/ios/CONTROL.md).

## Product Principles

1. Keep the conversation and composer easy to reach.
2. Derive status from the latest authoritative provider record.
3. Preserve user intent across navigation, backgrounding and reconnects.
4. Explain meaningful choices; keep internal machinery out of ordinary UI.
5. Every visible action works, persists when appropriate and reports failure.

## Accessibility & Inclusion

Preserve Dynamic Type, VoiceOver speaker and action labels, keyboard navigation,
selection, visible focus, reduced motion and readable contrast. Touch targets
are at least 44 points. A simulator capture does not establish physical-device
or full accessibility acceptance.
