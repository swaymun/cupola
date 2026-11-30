# The control interface

What Cupola's own pages (the pairing page, the new tab page and app tabs) and the address bar keyword `c`
ask the service worker for. It is separate from [the seam](SEAM.md): the seam carries upstream's
RPC and side channels for app tabs; the control interface is Cupola's own, small and plain.

Source of truth for the shapes: [`src/worker/control.ts`](src/worker/control.ts). The answers come
from a `Control`: [`src/worker/host/runtime.ts`](src/worker/host/runtime.ts) answers from the
paired computer, through T3's own calls over a `t3.socket` (`src/worker/host/newChat.ts`:
`server.getConfig`, `orchestration.subscribeShell`, `orchestration.launchThread`) and, for the
Computer panel, the host's own routes over `http.request`. The config and the shell come from one
kept socket (`src/worker/host/shellCache.ts`): the shell is followed while the computer is
connected (T3's items applied to its first snapshot) and the config is read again only when
`subscribeServerConfig` says it changed, so address-bar keystrokes and new tabs open no socket and
download nothing. The same live shell counts the chats waiting for an approval or a question on the
toolbar button's badge (`src/worker/badge.ts`).

The worker keeps `chrome.storage.session` `cupolaLinkPhase` at the connection's phase (`connecting`,
`connected`, `reconnecting`, `stopped`, `none`); pages listen for its changes (`onLinkChange` in
`src/pages/control.ts`) instead of asking on a timer.

## Messages

Pages send these with `chrome.runtime.sendMessage` and get one answer.

| Request | Answer |
| --- | --- |
| `{ t: "cupola.pair.start", link, port? }` | `{ ok: true, verification, computer, deviceId }` or `{ ok: false, reason }` (an older computer's pasted link) |
| `{ t: "cupola.pair.local", port? }` | connects without a link (`POST /api/v1/pairing/local`): `{ ok: true, computer, command, fingerprint, expiresAtMs }` while the owner is to run `command` on the computer, `{ ok: true, computer, verification, deviceId }` while Cupola.app's "Allow" alert asks, or `{ ok: false, reason, linkOnly? }` |
| `{ t: "cupola.pair.status" }` | `{ state: "none" \| "waiting" \| "connected" \| "failed", computer?, reason?, verification?, deviceId?, local?, command?, fingerprint?, expiresAtMs?, connection?, action?, stop?, address? }`; `address` once paired (`http://127.0.0.1:<port>`, where the worker dials the computer now); `command` while waiting for `cupola allow`, `local` while the owner answers the computer's "Allow" alert |
| `{ t: "cupola.pair.forget" }` | `{ ok: true }` |
| `{ t: "cupola.computers.list" }` | `{ computers: [{ key, primary, state, name?, address?, connection?, reason?, environmentId? }] }`: this computer first (`primary`, key `this-computer`), then every other computer whose pairing finished, in the order added |
| `{ t: "cupola.computers.add" }` | `{ key }`: a new computer to pair (`computer-<12 hex>`); the `cupola.pair.*` messages that pair it name it |
| `{ t: "cupola.chats.recent", query, limit }` | `{ chats: [{ id, environmentId, title, project, computer, updatedAt }] }`, newest first |
| `{ t: "cupola.chat.start", prompt, choice? }` | `{ ok: true, chatId, environmentId }` or `{ ok: false, reason }` |
| `{ t: "cupola.composer.options" }` | `{ ok: true, environmentId, providers, projects: [{ id, title, lastFamily, lastModels }] }` or `{ ok: false, reason }` |
| `{ t: "cupola.computer.view" }` | `{ ok: true, computer, connection, available, sources: [{ id, name, appName?, windowTitle? }], reason? }` or `{ ok: false, reason }` |
| `{ t: "cupola.computer.session", method, path, body? }` (the Computer panel's live view: `src/app/computerView.ts`) | `{ ok: true, status, json }` with the host's answer, or `{ ok: false, reason }` when the computer could not be asked. Only the phone's computer-view routes pass (`COMPUTER_SESSION_PATH`: open, read and end a view, its signaling poll, answer, candidate and close, and control acquire, heartbeat, input and release), each with its own method; the worker sets `hostInstallationId` and `conversationId` (the host view) in the open and signaling bodies |
| `{ t: "cupola.upgrade.status" }` | `{ state: "none" }`, `{ state: "running", done?, total? }`, `{ state: "done" }` or `{ state: "failed", reason }` |
| `{ t: "cupola.t3import.status" }` | `{ state: "unavailable", reason }`, `{ state: "ready" }`, `{ state: "running", done?, total? }`, `{ state: "done", imported, skipped }` or `{ state: "failed", reason, imported?, skipped? }` |
| `{ t: "cupola.t3import.start" }` | the same as `cupola.t3import.status`, once the computer has started (or finished) the import |
| `{ t: "cupola.update.status", fresh? }` (`fresh: true` skips the worker's minute-long answer: About's Check again, and every page when the computer reconnects) | `{ state: "unknown" }`, `{ state: "current", version, latestVersion }` (`latestVersion` null when the computer could not read its feed) or `{ state: "available", version, latestVersion, command }` |
| `{ t: "cupola.computer.installed" }` (a notice asks when Start Cupola brought nothing up in 30 s, app/reconnect.tsx) | `"running"`, `"stopped"`, `"absent"` or `"unknown"`: what Cupola on this computer says through Chrome's native messaging (`src/worker/host/native.ts`; the host is `clients/t3/cupola/cli/src/chromeNative.ts`, registered by `cupola setup` and every host start for Cupola's extension IDs). `absent`: Chrome finds no Cupola registered here. The worker also asks it, at most every 30 s while the saved address is quiet, where each Cupola here listens, and looks there for the paired computer (only a host that proves the pinned key is used) |
| `{ t: "cupola.tab.openBeside", url }` | `{ ok: true, tabId, split }` or `{ ok: false, reason }` |

- Pairing talks to Cupola on this computer only, at `127.0.0.1` port 3777 unless `port` names
  another. The link's own address (a Tailscale name, for example) is not dialed for this computer.
- **Other computers.** Every `cupola.pair.*` message takes `computer`, a key from
  `cupola.computers.add`; without it the message is about this computer. For another computer
  `cupola.pair.start` dials the https address the pasted link names (Chrome asks the person for leave
  to reach it first, `optional_host_permissions`), and `cupola.pair.local` with `port` pairs another
  Cupola on this computer's loopback. Each other computer has its own saved pairing, device key and
  connection (`worker/host/computers.ts`); `cupola.pair.forget` with `computer` forgets only that one,
  and its key is gone for good. A `computer` that is not a key the worker made is not a control
  message. Pages hear every computer's phase change through `chrome.storage.session`
  `cupolaComputersState` (`onComputersChange`). Cupola's relay is not dialed yet.
- `state: "connected"` means paired. `connection` then says whether the computer is reachable
  right now: `connecting`, `connected`, `reconnecting` (it is not running; the worker keeps
  trying) or `stopped` (it refused this browser for good), with `reason` saying what to do.
- **Connecting in one step.** The pairing page asks `cupola.pair.local` as soon as it finds the
  computer, and again on every reload; the previous code stops working then. Most computers answer
  with one command, `command` (`cupola allow 123 456`), which the page shows with a Copy button;
  the owner runs it in a terminal on that computer and the page turns to Connected by itself (the
  worker asks the computer every second; docs/protocol/RPC.md, "Connecting a browser in one
  step"). `fingerprint` is this browser's key fingerprint (`1a2b 3c4d`, computed by the worker from
  its own key and checked against the computer's answer); `cupola allow` prints the same one. The
  code works once and for 10 minutes; 5 wrong codes end the request. A request that ended
  (expired, replaced, too many wrong codes) turns `failed` with a sentence saying so, and Try again
  asks for a new code.
- On a Mac with Cupola.app the computer asks its owner with an "Allow" alert instead: `local` is
  set and there is no command.
- `linkOnly`: the computer does not offer either (an older Cupola). The page then shows the pasted
  link's form: while `waiting`, `verification` is the six-digit code (`123456`; the page shows `123 456`) the person types where
  `cupola pair` is waiting, and `deviceId` completes `cupola pair --approve <deviceId> --code
  <verification>`. Pairing a phone is unchanged.
- `cupola.pair.forget` removes the saved session and this browser's device key. It does not
  disconnect the browser on the computer: `cupola devices` still lists it until it is revoked
  there, and the page says so.
- `choice` is what the new tab's pickers show: `{ projectId, instanceId, model, runtimeMode }`
  (upstream's names: `instanceId` is the agent, e.g. `claude`; `runtimeMode` the access mode, e.g.
  `auto-accept-edits`). The chat starts with exactly those, through the same
  `orchestration.launchThread` the app's draft uses (`src/worker/host/newChat.ts`). A request whose
  `choice` lacks a field, or has an empty one, is not a control message and gets no answer.
- Without `choice` (the address bar keyword) a chat goes to the Project used last, with that
  Project's last agent and the agent's default model, as the computer decides.
- `cupola.composer.options` is what the new tab's composer offers: `providers` are the computer's
  agents and models in upstream's `ServerProvider` shape (what `server.refreshProviders` answers the
  app), `projects` the Projects shown in Chats, last used first, each with the agent family it last
  used and the model it last used with each family.
- `reason` is always a plain sentence a person can act on ("This link is cut short. Copy the whole
  link from cupola pair, …"). Pages show it as it is.
- `environmentId` is the one field added to the first draft of this interface: a chat's address is
  upstream's thread route, `index.html#/<environmentId>/<chatId>` (`chatPagePath`), which needs
  the computer as well as the chat.
- The new tab remembers the choice its last started chat used (`localStorage`
  `cupola.newtab.lastChoice`, on the extension's own origin) and starts the next new tab from it
  while the computer still offers it.
- `cupola.chats.recent` matches titles: every word of `query` appears in the title, any case.
  `project` is the Project's name (empty when the computer did not list it), `computer` the paired
  computer's name as pairing showed it, and `updatedAt` an ISO 8601 time.

- `cupola.tab.openBeside` opens `url` beside the tab that sent it (`src/worker/openBeside.ts`): in
  Chrome's split view with that tab when the browser offers split view to extensions
  (`chrome.tabs.create({ splitWithTabId })`, Chrome 155 and later), otherwise as the next tab in the
  same window and the same tab group. The new tab is focused and `split` says which happened. A chat
  already in a split view gets the page after its pair. The sending tab is never navigated and no
  other tab is moved, grouped or split. Only `http` and `https` addresses are control messages;
  anything else gets no answer. It needs no computer and no permission beyond `tabs`
  (`chrome.tabs.group` and split view need none, measured by `tests/browser/open-beside.spec.ts`).

## Upgrade and import

What the "Moving your chats…" banner and Settings → Threads → Import chats from T3 Code ask. The
worker asks the paired computer over `http.request` (`src/worker/host/upgrade.ts`, which owns the
paths and how answers are read; `upgrade.test.ts`):

| Host call | Answer the extension reads |
| --- | --- |
| `GET /api/v1/upgrade` | `{ state: "none" \| "running" \| "done" \| "failed", done, total, reason? }`: the move of the previous host's chats on the new host's first start; `done` and `total` count chats |
| `GET /api/v1/t3-code/import` | `{ state: "unavailable" \| "ready" \| "running" \| "done" \| "failed", newChats?, updatedChats?, done?, total?, imported?, updated?, skipped?, reason? }`: whether `~/.t3` has chats to import (`ready` with `newChats`, the chats not yet in Cupola, and `updatedChats`, chats brought before that have new messages there), and the last or running import (`done` of `total` chats; `updated` counts the chats that got new messages) |
| `POST /api/v1/t3-code/import` (body `{}`) | the same shape: 202 once started. A chat already in Cupola only gets the messages it lacks, so it is safe to run again |

- A computer that does not serve a path (404) shows no banner, and the import says it is not
  available on this computer yet with the button off. The TypeScript host serves the import
  (`clients/t3/cupola/server/src/t3Import.ts`); the upgrade's path is the upgrade runner's to serve.
- The offer "Import N chats from T3 Code" shows on T3's welcome page (the Projects step), on the
  empty chat list and in Settings → Threads (`src/app/t3Import.tsx`). A page that starts an import
  asks every 1 s until it ends; the banner says how far it is on every page of that tab.
- `reason` is the computer's sentence, shown as it is; a refusal's plain-text body counts as one.
- A page asks `cupola.upgrade.status` every 2 s while a move runs and every 15 s after a failed one;
  with nothing to move it stops, and asks once more when the connection becomes `connected`. The
  worker asks the computer at most once per 1.5 s for all tabs together. Not paired or not
  connected: `none`, and the import is `unavailable` with what to do.

The fixture worker also answers two test-only messages, `cupola.fixture.confirm` (the person confirmed
on the computer: "waiting" becomes "connected") and `cupola.fixture.started` (the prompts it was
asked to start chats with, and the `choice` each carried). They go away with the fixture.

## Who can start a chat

Only Cupola's own pages and the address bar keyword. No web page can:

- **No way to message the worker.** The manifest has no `externally_connectable` and no content
  scripts, so a web page has no `chrome.runtime` to send with. The worker also ignores any message
  whose sender is not a page of this extension (`isOwnPage`).
- **No way to load Cupola's pages.** Nothing is `web_accessible_resources`, so a web page cannot
  link to, frame or open `chrome-extension://…/newtab.html` or `pair.html`.
- **No prompt from an address.** The pages read nothing from their URL; a prompt comes only from
  what a person types in the field or after `c` in the address bar.

`build/checkOutput.ts` fails the build if `web_accessible_resources` or `externally_connectable`
appears.

## Cupola's own updates

What the sidebar's update pill and Settings → About → Updates ask
(`src/worker/host/update.ts`, `update.test.ts`): `GET /api/v1/host/update` on the paired computer,
`{ version, latestVersion, available, command }` (clients/t3/cupola/modules/host-update). The worker asks
at most once a minute for all tabs; a page asks on load and every 30 minutes. Not paired, not connected,
a 404 or an answer that makes no sense: `unknown`, and nothing shows. An update restarts Cupola, so the
pages show `command` (`cupola update`) to run on the computer, with Copy; nothing installs from Chrome.

## Where each is used

| Surface | File | Uses |
| --- | --- | --- |
| Pairing page (`pair.html`) | `src/pages/pair/` | `pair.local` when it finds the computer (and on reload), `pair.start` (an older computer's link), `pair.status` (every second while waiting; once paired, only when `cupolaLinkPhase` changes), `pair.forget`; `pair.html#again` forgets and asks for a new code at once, `pair.html#forget` forgets and offers Connect this browser |
| Settings → About → This computer | `src/app/thisComputerSection.tsx` | `pair.status` (when `cupolaLinkPhase` changes) and `update.status` (the version); Pair again and Forget this computer open `pair.html#again` and `pair.html#forget` |
| New tab (`newtab.html`) | `src/pages/newtab/` | `pair.status`, `chats.recent` (six), `composer.options` (the pickers; not asked while nothing is paired), `chat.start` with `choice` on Command-Return (Control-Return off a Mac) or the send button |
| Address bar `c` | `src/worker/omnibox.ts` | `pair.status`, `chats.recent` per keystroke, `chat.start` on Return |
| Toolbar button | `src/worker/main.ts` | `pair.status`: the pairing page when nothing is paired, Cupola otherwise |
| Moving your chats banner (app tabs, new tab) | `src/pages/movingChats.tsx` | `upgrade.status` |
| Settings → Threads → Import chats from T3 Code | `src/app/t3ImportSection.tsx` | `t3import.status`, `t3import.start` |
| Sidebar update pill, Settings → About → Updates | `src/app/updatePill.tsx`, `src/app/cupolaUpdateSection.tsx` (`src/app/cupolaUpdate.tsx`) | `update.status` |
| Computer panel (app tabs' right panel) | `src/app/computerSurface.tsx` | `computer.view` when the panel shows, and on Refresh |
| App tabs (a web link in a message) | upstream's own links | none: T3's browser panel is hidden, so a link opens as a Chrome tab (`target="_blank"` / `window.open`). `tab.openBeside` stays for Cupola's pages; nothing in the app calls it now that upstream is not edited. |
