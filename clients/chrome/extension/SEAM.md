# The seam between a Cupola tab and the computer

A Cupola tab is T3 Code's web app running as an extension page, built from the one upstream copy
(`clients/t3/upstream/apps/web`, unchanged except `clients/t3/patches`). It never opens a socket or
makes an HTTP request to a computer. Everything it would ask a T3 server goes over
`chrome.runtime` ports to the service worker, which holds the one sealed connection to the paired
Cupola host and carries each tab's session to T3 in the host as a `t3.socket`
(docs/protocol/RPC.md, "T3 socket"). The tab and T3 speak T3's own protocol; the worker does not
adapt it.

Source of truth for the port message shapes: [`src/seam/protocol.ts`](src/seam/protocol.ts).

```
 tab (extension page)                          service worker                   Cupola host
 ┌──────────────────────────────────┐          ┌────────────────────────────┐   ┌──────────────┐
 │ T3's web app, state, RPC session │          │ host/tunnel.ts             │   │ t3.socket:   │
 │   WebSocket = seam/portSocket ───┼─cupola.rpc─▶ one t3.open per session ─┼─sealed─▶ browser   │
 │   fetch     = seam/linkFetch  ───┼─cupola.http▶ host/sideChannels.ts     │   │ allow-list → │
 │ (installed by app/prelude.ts)    │          │ (descriptor, session)      │   │ T3's /ws     │
 └──────────────────────────────────┘          └────────────────────────────┘   └──────────────┘
```

## How the app is built without changing upstream

`vite.config.ts` builds upstream's `index.html` with upstream's own plugins and defines, plus
Cupola's, in `build/plugins.ts`:

| Piece | What it does |
| --- | --- |
| `cupolaEntry` | Loads `src/app/prelude.ts` ahead of upstream's `bootstrap.ts`, and puts "Cupola" in the page title and splash. |
| `src/app/prelude.ts` | Before the app starts: `WebSocket` is the port-backed socket (`seam/portSocket.ts`; only link addresses `*.cupola.invalid`, anything else is refused) and `fetch` answers link addresses over a port (`seam/linkFetch.ts`; others go to the browser). Upstream reaches its server through these two globals (`lib/runtime.ts`, `environments/primary/httpLayer.ts`), plus an element's address and `XMLHttpRequest` for files (`src/app/computerFiles.ts`; "Files from the computer" below). Then it registers the Computer surface. |
| `cupolaModules` | Stand-ins for upstream modules. Files are listed in one table, `src/app/standIns.ts` (the name "Cupola", Cupola's icon, settings sections, and what Chrome hides; see below); the build fails when a listed file is no longer imported, so a T3 pull that moves one is noticed. Packages: `@tanstack/react-router` inside the app (`src/app/router.ts`: `createBrowserHistory` is hash history, so a tab's address is `index.html#/<environment>/<thread>` and a reload finds the page) and `@t3tools/shared/favicon` (`src/app/favicon.ts`: no site icons, which upstream fetches from Google's favicon service or the site, naming each linked domain to a third party). |
| `cupolaWording` | Only "Cupola" is visible: "T3 Code" in the app's and upstream packages' sources reads "Cupola" as they are bundled; the licenses page keeps T3 Code's credit. Listed exact swaps (the sidebar's "Code" beside the mark) fail the build when a pull moves them. `scripts/check-brand.ts` scans the built files. |
| `resolveFromWebApp` | Cupola's own code (src/app, src/pages, src/seam) resolves bare imports from the web app, so there is one React and one Effect: clients/t3's pnpm install. |
| `brand/` | Cupola's icons and web manifest replace upstream's public files of the same name. |
| `externalizeInlineBootScript`, `withoutDeviceModels` | See "Content security policy"; the Apple device models are not imported. |

Build-time settings do the rest: "this computer" is `http://this-computer.cupola.invalid`
(`.invalid` never resolves; anything that bypassed the seam would fail), and no T3 Connect, Clerk,
relay, tracing export, hosted app or desktop updater is configured (the `cloud/publicConfig.ts`
stand-in keeps T3 Connect off even if one were). Nothing defines
`window.desktopBridge`, so upstream's desktop branches are off.

**What Cupola hides in Chrome.** T3's desktop-only affordances, each a stand-in in
`src/app/standIns.ts` (its `hides` and `why`), not an upstream patch:

| Hidden | Why |
| --- | --- |
| Open in VS Code (or another editor, or the file manager): the chat's details panel, its "choose what to show" menu, the files panel, and its keyboard shortcut | It opens an app on the computer's desktop; the files and diff panels show the code here |
| Settings → SnapShots | Window capture exists only in T3's desktop app |
| Settings → Browser | T3's built-in browser exists only in its desktop app; Chrome is the browser (the right panel's Browser launcher is hidden too, below) |
| Settings → Environments: other T3 servers, SSH and WSL backends, linked environments, load balancing, pull request sharing (the page is Cupola's Settings → Connections instead, `src/app/connectionsSettings.tsx`, showing This computer and Other computers) | Cupola reaches only the computers it is paired with, each through its own sealed channel; other computers are added from Other computers, not T3's dialog |
| Settings → Sharing & access (the Connections group's heading goes too: its one page left is named Connections): network access, Tailscale HTTPS, WSL backend, pairing links, authorized clients, T3 Connect, the machine's version and permissions | T3's own remote access. Cupola reaches the computer only through its own pairing and relay, which the computer view needs; Cupola's devices and pairing replace this page. The WSL backend control is T3 desktop's (it needs `window.desktopBridge`) and never showed in Chrome |
| Settings → Labs → Guest links and Linked environments; Settings → Diagnostics → OpenTelemetry export (rows and search results, `HIDDEN_SETTINGS_ITEMS`) | Guests arrive through T3 Connect; links join other T3 servers through T3's relay; the export sends the computer's traces to an outside collector |
| T3 Connect and hosted sign-in (Clerk) everywhere, and T3's hosted home page (`HostedEmptyState`) | `hasCloudPublicConfig()` is always false here, so no build setting can turn them on; the hosted home page never applies to a tab that names the paired computer |
| Share with guest (chat header, chat list menu, command palette), the guest dialog, the shared-with-guest indicator and guests' pending messages | Guest links are T3 Connect's. Today the browser's session also lacks `access:write`, so this is a second guard |
| Linked environments in the composer (context and @-menu) and an agent's request to link a machine | Peer links are other T3 servers; with them on at the computer, upstream would list them over a refused `peerLinks.list` |
| T3's update pill and capsule in the sidebar; Update server, Retry update and Update to a version in Settings and the composer | T3's desktop and server updater; Cupola's own updater (CUPOLA-UPDATER) updates the host. The browser's session holds `environment:maintain`, so a version mismatch would offer them |
| The command palette's Use Cupola in another app (MCP) | T3's MCP wizard needs T3 Connect and said it was not available in this build |
| The command palette's Triage an issue | It starts an agent that investigates and files the problem with T3 Code's repository on GitHub, which is not where a Cupola problem goes |
| The "Enjoying Cupola?" toast after a few messages | It stars T3 Code's repository with the GitHub account on the computer (or opens it), and reads that account to decide whether to ask |
| The stop button on a dev server in the chat details panel's Servers (the servers themselves show, and open as Chrome tabs) | It stops the process through `preview.stopLocalServer`, which is refused to a browser |

**What Cupola rewords.** Privacy policy in Settings → About and on the welcome page opens Cupola's
policy (`src/app/legalLinks.ts`), and the sentences beside it say Cupola collects no usage data
(`vite.config.ts`, `cupolaWording`): the host runs T3 with its telemetry off. `scripts/check-brand.ts`
fails a build that carries T3 Code's policy address, the usage-data sentences or the star toast.
Still T3 Code's, and not reworded yet: the page shown when the app cannot start (`lib/bootError.ts`:
its download, `npx t3 triage` and bug-report links) and the FAQ link in the note about several
Codex or Claude accounts (`MultipleAccountsNote.tsx`).

A hidden page leaves the settings sidebar, settings search and the command palette's settings
entries; its address still opens (nothing links to it). `tests/browser/polish.spec.ts` checks each
hide except the command palette's settings entries and the update actions (the test host's T3
matches the app's version, so no update is offered to hide; the stand-in is not exercised there).

**Refused calls and the controls that send them.** The host refuses these to a browser
(`clients/t3/cupola/modules/t3-socket/src/allowList.ts`, the `browser` table). Every T3 control that
would send one is hidden above or listed here as never shown. `bun scripts/refused-ui-audit.ts`
(part of `bun run check`) diffs the table against T3's `WsRpcGroup` and dispatch commands and fails
when one is missing from this list; `--list` names the web and client-runtime files that send each.

| Refused | Control in T3's app | In Chrome |
| --- | --- | --- |
| `guestShare.create` | Share with guest dialog (chat header, chat list menu, palette) | Hidden |
| `thread.guest-share.close`, `thread.guest-message.dismiss` (commands) | The shared-with-guest indicator; guests' pending messages | Hidden |
| `peerLinks.list`, `peerLinks.link`, `peerLinks.unlink` | Settings → Environments → Linked environments; composer context; Labs toggle | Hidden |
| `peerLinks.answerRequest` | A chat's link-request card | Hidden |
| `peerLinks.names` | The names of linked machines, for the composer and for opening a thread on one (v0.1.12) | Hidden: the `state/peerLinks.ts` stand-in offers no links, so nothing asks |
| `peerLinks.pairLink` | Settings → Environments → Linked environments: pair through a link (v0.1.12) | Hidden with that page |
| `peerLinks.subscribeThread`, `peerLinks.threadHistoryPage`, `peerLinks.threadItem`, `peerLinks.pairClient` | A linked machine's thread read through this computer: a delegation row, a thread's relationships, a thread link in a message, a workflow's thread, the `/linked/…` address (v0.1.12) | Never shown by a Cupola host's own chats: it has no links, so no chat names a thread on another machine. Not hidden: an imported T3 Code chat that names one opens T3's read-only pane, whose request the host refuses |
| `cloud.getRelayClientStatus`, `cloud.installRelayClient` | The MCP wizard's T3 Connect step | Hidden (palette entry; the wizard needs T3 Connect) |
| `server.updateServer`, `server.updateServerWithProgress`, `server.commitDesktopUpdate` | Update pill and capsule, Update server, Retry update, Settings → Sharing & access → Version | Hidden |
| `server.checkOtlpEndpoint` | Settings → Diagnostics → OpenTelemetry export | Hidden |
| `preview.open`, `preview.resize`, `preview.adjust`, `preview.close`, `preview.list`, `preview.clearProfile`, `preview.reportProfiles`, `preview.reportStatus`, `subscribePreviewEvents` | T3's browser panel (right panel → Browser; Settings → Browser), and opening a dev server from the details panel's Servers in it | Hidden (computerSurface.tsx, settings); a server in Servers opens as a Chrome tab instead (openDiscoveredPort.ts) |
| `preview.stopLocalServer` | The stop button on a server in the details panel's Servers | Hidden (hidden/preview.ts) |
| `server.getSettings` | None: no web or client-runtime file sends it. T3 Code v0.1.10 serves it only for its own phone app's older builds; the app here reads settings from `server.getConfig` and the config stream | Nothing to hide |
| `thread.auto-settle`, `thread.tag.set`, `thread.pull-request-link.sync`, `thread.pull-request.sync`, `thread.title.regeneration.complete`, `thread.created.record`, `prepared-run.release`, `prepared-run.progress`, `prepared-run.fail`, `notification.delivery.accept`, `queued-run.reorder`, `delegated_task.request`, `delegated_task.wake-policy`, `delegated_task.completion-delivery.acknowledge`, `delegated_task.completion-delivery.dispose`, `provider.switch` (commands) | None: T3's server issues them itself; no web or client-runtime file sends one | Nothing to hide |

**Several computers.** A tab names a computer by its link address: `this-computer.cupola.invalid`
for the computer the extension was paired with first, `<key>.cupola.invalid` for each other
computer (`seam/protocol.ts` `linkComputer`). The worker keeps one runtime per computer
(`worker/host/computers.ts`: saved pairing, device key, sealed connection, kept descriptor) and
routes each `cupola.rpc` session (by its `open` address) and each `cupola.http` request (by its URL)
to that computer; a computer file is `/computer-file/@<key>/api/assets/…`. In the app,
`src/app/otherComputers.ts` registers each other computer in T3's own environment catalog as a
bearer environment at its link address with a placeholder token, once the worker has read its
descriptor, and removes it when the computer is forgotten. T3's app then shows it as it shows any
saved environment: its Projects and chats in the one list (the Chats layout names each chat's
computer), New thread on the Project's computer, and its own connection notice ("Mac mini is
reconnecting") while the other computers keep working. When one computer goes away only its
sessions close.

**Cupola's additions to the app, registered in the prelude.**

- The start gate (`src/app/startGate.tsx`), last in the prelude, before upstream's bootstrap: a paired
  computer that is not connected, with nothing kept to start T3's app from (the worker's copy of the
  descriptor and sign-in answer, `worker/host/sideChannels.ts`, and T3's saved Projects for that
  environment in IndexedDB), would start the app into "Something went wrong." or "No projects yet".
  The tab shows Cupola's sentence and action (`reconnect.tsx`) in place of the app, with its own
  stylesheet (`startGate.css`; T3's styles load with the app), and lets the app start once the
  computer connects. Nothing paired, connected, or everything kept: the app starts at once.
- Right-panel surfaces (`registerRightPanelSurface`, the patch below): Computer.
- Settings sections (`src/app/settingsSections.ts`: `registerSettingsSection({ page, id, load })`):
  a page's sections show after upstream's own, through the stand-in for upstream's
  `settingsLayout.tsx`. Settings → Threads → Import chats from T3 Code (`src/app/t3ImportSection.tsx`);
  Settings → About → Updates (`src/app/cupolaUpdateSection.tsx`).
- Cupola's own updates in the sidebar's update pill: a stand-in for upstream's `SidebarUpdatePill`
  (`src/app/updatePill.tsx`) shows the computer's newer Cupola, with the command to run there, in place
  of upstream's pill. T3's own updates (its desktop app, a T3 server updating itself from npm) stay off: no
  desktop bridge, and the host refuses T3's update tags. Chosen over answering T3's update tags in the host:
  T3's update UI compares a server's version with the web app's own build (`APP_VERSION`) and installs
  through `server.updateServer`, so it cannot say "Cupola 0.9.1 is out" without changing upstream or
  misreporting versions; the stand-in needs no upstream edit and no change to t3-socket.
- How the chat list starts (`src/app/sidebarDefaults.ts`), once per browser profile: grouped by Project
  (T3's own Settings → Labs → "Boring sidebar (group by project)") with the Settled shelf open, so a
  person who has just brought their chats in sees their Projects and their recent chats. T3's default is
  one list of unsettled chats with the shelf closed. Afterwards the person's own choice stands.
- The "Moving your chats… n of m" banner (`src/pages/movingChats.tsx`, also on the new tab), in its own
  React root, where T3's toasts appear.
- Settings → About → Version shows Cupola's version (the extension manifest's) through a stand-in
  for upstream's `AboutVersionTitle.tsx`; the version of the web app this build was made from is
  under Developer details in Cupola's own section (`src/app/cupolaUpdateSection.tsx`). The Welcome
  row's description no longer promises phone setup, which Chrome never offers (a `cupolaWording`
  swap in `vite.config.ts`).
- The computer's name: the descriptor a tab reads carries the name the pairing knows (Cupola's
  name for the computer: the owner's choice, or the system's), not T3's own label
  (`worker/host/sideChannels.ts` `namedDescriptor`), so T3's app, Cupola's pages and the phone show
  one name.
- Version skew (`src/app/versionSkew.tsx`): Cupola in Chrome expects Cupola on the computer at its own
  version (the manifest's `version` against `GET /api/v1/host/update`'s `version`), compared with T3's
  `resolveVersionMismatch` from upstream's `versionSkew.ts` in both directions. A computer behind shows
  "Update Cupola on your computer" (Open updater: Settings → About and `cupola update`); Chrome behind
  asks `chrome.runtime.requestUpdateCheck` and offers "Restart to update" (`chrome.runtime.reload`),
  except for an extension loaded unpacked (`chrome.management.getSelf` installType `development`),
  which Chrome cannot update: it says to replace the folder and Reload it on chrome://extensions. A
  development build (no `WONDER_BUILD_VERSION`; build.ts writes `version_name` "development build",
  `src/app/developmentBuild.ts`) shows no notice either way, and Settings → About names it. The
  notice joins the composer's machine notices through a stand-in for upstream's
  `useSystemComposerBanners` (`src/app/systemComposerBanners.tsx`), and Settings → About shows it too.
  T3's own notice compares T3's server and web app, built from the same upstream tag, so it stays quiet.
- "Cupola updated to X" (`src/pages/updated/`, opened by `src/worker/updated.ts` on
  `chrome.runtime.onInstalled` with reason `update` and a different previous version): what changed,
  from `src/pages/updated/notes.json` (keyed by the manifest version; add the release's lines there when
  the version changes), and Open Cupola Settings (Settings → About). First install and a same-version
  reload open nothing; an open page is reused.

Both read the computer through the control interface (CONTROL.md, "Upgrade and import").

**The one upstream patch.** `clients/t3/patches/001-right-panel-extra-surfaces.patch` lets the right
panel take surfaces an embedding app registers (`~/rightPanelExtraSurfaces`). `src/app/computerSurface.tsx`
registers "Computer" (the computer's windows; choosing one opens its live view and control,
`src/app/computerView.ts`, over the control interface's `cupola.computer.session`) and hides the "Browser" launcher: T3's browser panel is a Playwright preview the
host does not serve to a browser (`preview.*` are refused), and links open as Chrome tabs. Files,
diff, terminal and pull request panels are T3's own.

## Ports and messages

### `cupola.rpc`: one port per RPC session

The port behaves like a WebSocket carrying text frames.

| Direction | Message | Meaning |
| --- | --- | --- |
| tab → worker | `{ t: "open", url }` | First message. The worker opens a `t3.socket` (`t3.open`). |
| worker → tab | `{ t: "open" }` | T3 accepted the socket (`open` event on the tab's socket). |
| both | `{ t: "frame", data }` | One text frame: T3's Effect RPC JSON, as T3's server reads and writes it. |
| both | `{ t: "close", code, reason }` | Orderly close; T3's `t3.closed` code and reason when T3's socket ended. A port disconnect without it is close code 1006. |

The worker passes frames through with three exceptions, in `host/tunnel.ts`:

- **Request ids.** T3's web client numbers its requests (`"id": 0`; Effect RPC's `RequestId` is a
  string or a number), while the T3 socket contract takes a string id and refuses a numeric one as
  `malformed_frame`. T3's server and client each key a request by the id exactly as sent. So the
  worker sends a numeric id (and the tab's `Ack` and `Interrupt` for it) as its decimal string and
  turns T3's `requestId` back into the number for the tab (`RequestIds`, `tunnel.test.ts`).
- **An approval's signature.** An approval or a question's answer is `orchestration.dispatchCommand`
  with `type: "runtime-request.respond"`, which the host forwards to T3 only with this browser's
  `wonder-action-v1` signature in the Request header `x-cupola-approval` (RPC.md, "Approval
  signature"). T3's web app sends no header, so the worker signs the payload with the paired device
  key, bound to the connection's session (`host/approval.ts`; `approval.test.ts` checks the
  transcript against the contract's vectors, `tests/browser/chat-flows.spec.ts` approves, declines
  and answers against a real host). The host removes the header before T3 reads the frame.
- **A refused frame.** When the host refuses a Request (a tag not in the browser's table, say), the
  request fails in the tab with the host's sentence: an `Exit` whose cause is a `Die` with defect
  `{ _tag: "CupolaRefused", message }`. The socket stays open.

### `cupola.http`: one port per tab, for side channels

| Direction | Message |
| --- | --- |
| tab → worker | `{ t: "request", id, method, url, headers, body, upload? }` (`body` is text or `null`) |
| worker → tab | `{ t: "response", id, status, headers, body, bodyEncoding? }` (`body` is JSON text, or base64 bytes when `bodyEncoding` is `"base64"`) |
| worker → tab | `{ t: "pull", id, offset, length, acknowledged }`: send these bytes of request `id`'s body |
| tab → worker | `{ t: "body", id, offset, base64 }`: the bytes one `pull` asked for |
| tab → worker | `{ t: "abort", id }`: the tab cancelled request `id` (an upload) |

One response per request, matched by `id`. Only requests to a `*.cupola.invalid` address take this
path; `cupolaFetch` passes any other address to the browser's `fetch`.

**Binary bodies** (a file upload). A request whose content type is not text carries
`upload: { size, sha256, contentType }` instead of a body: the tab hashes the file (SHA-256, the
worker never holds the whole file) and keeps it, and the worker asks for it range by range with
`pull`, at most 128 KiB at a time (the computer's sealed chunk limit). The worker may ask for any
range again, so an upload resumes from what the computer acknowledged; `acknowledged` is the tab's
progress. A handler sees it as `request.upload` (`read(offset, length, acknowledged)`, `signal`).
The two messages are new and optional: a text request is unchanged, and a binary request to a worker
without a handler for it is answered 404 as before.

**Binary answers** (a file). A handler that returns `bytes` is sent base64 with
`bodyEncoding: "base64"` and its own `headers`; a tab reads it as a normal `Response`.

The worker answers (`host/sideChannels.ts`):

| Request | Answer |
| --- | --- |
| `GET /.well-known/t3/environment` | T3's descriptor from `server.getConfig` (over a `t3.socket`), with `serverBrowser` off. The last good answer is kept in `chrome.storage.local`, so a tab opened while the computer is away still starts and shows it as reconnecting. |
| `GET /api/auth/session` | Signed in, with T3's auth descriptor from `server.getConfig` and T3's standard client scopes: the host dials T3 with a session it holds for this browser, so the tab never holds a T3 credential. The last good auth descriptor is kept like the descriptor above, and both are answered from what was kept at once while the connection is reconnecting: without it a tab opened while the computer was away ended, after two 12 s waits, on T3's "Something went wrong." page (HTTP 503). Not paired: not signed in. |
| `POST /api/auth/websocket-ticket[/rpc\|/media]` | A placeholder ticket: the tab's socket is a port, which ignores it. |
| `POST /api/observability/v1/traces` | 204: the app's client traces are dropped, not forwarded. |
| `GET /api/assets/<token>/<file>` | The file behind T3's signed link, from the computer's `GET /api/v1/t3/assets/…` (`host/t3Files.ts`), base64 with its type. Shown only when its bytes are the ones the computer named (`sha256`); otherwise a sentence. T3's app fetches a Project's icon this way. |
| `POST /api/attachments/upload/<token>` with `upload` | An attachment upload: the worker pulls the file from the tab range by range and sends each as a chunk to the computer's `POST /api/v1/t3/attachments/upload/…`, which stages them and hands T3 the whole file (RPC.md, "HTTP through `http.request`", Uploads). A lost answer or a reconnect resumes from what the computer holds. T3's answer (204), or the computer's refusal as `{ message }`. |
| `/api/voice/<rest>` (status, models, a model's download and choice, transcript cleanup, cloud keys) | T3's voice input (`host/t3Voice.ts`): the same call to the computer's `/api/v1/t3/voice/<rest>`, which calls T3 with a T3 session it holds for this browser (`clients/t3/cupola/modules/voice/src/t3Voice.ts`). `GET /api/voice/status` is answered with `supportsStreaming` and `supportsBufferedStreaming` off: T3's live transcription is a WebSocket of binary audio, which a tab's link does not carry, so T3's app records and transcribes when the person stops. A model's download may take up to 15 minutes. |
| `POST /api/voice/transcribe` and `POST /api/voice/cloud/<provider>/transcribe` with `upload` | A recording: the worker pulls it from the tab range by range and sends it in chunks of 96 KiB to the computer, which stages them and hands T3 the whole recording after checking its SHA-256. T3's transcript, or its refusal. |
| anything else | 404 `{ _tag: "EnvironmentResourceNotFoundError", message }`. The shell snapshot (`/api/orchestration/shell`) falls back to the socket's snapshot. |

**Files from the computer.** T3's app builds every file address from "this computer"
(`http://this-computer.cupola.invalid/api/assets/<token>/<file>`), and two of the ways it uses one
cannot go through a port. `src/app/computerFiles.ts`, installed by the prelude, covers both without
an upstream edit:

- **An element's address** (`<img src>`, `<video src>`, `<a href>`): an attachment's preview in a
  sent message. As it is set, an address that names one of T3's assets on a link address becomes
  the extension's own `chrome-extension://<id>/computer-file/api/assets/<token>/<file>`
  (`seam/protocol.ts` `computerFileAddress`). The service worker answers that address from its
  `fetch` event (`worker/computerFiles.ts`) with the same checked bytes as the row above. A page
  from the computer never runs as an extension page: HTML is answered with T3's own sandbox policy
  (scripts in an origin of their own), and anything that is not a picture, sound, movie or PDF with
  a sandbox that allows nothing (`host/t3Files.ts` `fileHeaders`). Only the extension's own pages
  can ask: the manifest lists no web-accessible resource. A page's files may sit in its
  subfolders (`<token>/images/chart.png`): each name is checked (no `..`, `.`, empty, encoded
  separator or drive) and the path goes to the computer as one encoded name, which T3 joins to the
  page's folder (`host/t3Files.ts` `assetHostPath`).
- **A page in a sandboxed frame** (T3's HTML preview and `html_render`: `sandbox="allow-scripts
  allow-forms"`, an opaque origin): Chromium never sends an opaque-origin frame's requests to the
  worker, so the tab reads the page and its relative files itself, writes the files in as `data:`
  addresses, and the frame loads `render-frame.html`, the manifest's one `sandbox` page, which
  takes the page from the tab by `postMessage` (a per-frame ticket, from the frame's parent only)
  and writes it in place of itself (`src/app/sandboxedFrames.ts`, `sandbox/render-frame.js`). Its
  own policy, `content_security_policy.sandbox`, lets the page's inline scripts, its own script
  files and T3's theme, height and link scripts run, and loads no script from any other address;
  like every sandbox page it has an opaque origin and no extension API. Every other extension page
  keeps `extension_pages` unchanged (`build/checkOutput.ts` checks both exactly).
- **`XMLHttpRequest`** (upstream's `attachmentUploadQueue.ts` uploads with one, for progress): a
  request to a link address is the upload row above, through `seam/linkFetch.ts` `cupolaUpload`,
  with progress as the computer acknowledges chunks. Any other address is the browser's own XHR.
  Upstream shows a failed upload with a Retry button whose tip is "Upload rejected (422)"; the
  computer's sentence (too large, not the kind of file its type says) is shown by Cupola as one of
  T3's own notices, "Could not attach <name>" (`src/app/computerFiles.ts`), and goes to the page's
  console.
- **A download** (upstream's "Download" on a file sent alone clicks a link with `download` set and
  the asset's address): the browser's download manager does not ask the worker for an extension
  address (the download is cancelled), so a scripted click on such a link is `cupolaDownload`
  (`seam/linkFetch.ts`): the tab reads the file through the worker, which checks it against the
  computer's SHA-256, and hands the download manager the bytes. A failure is a notice, "Could not
  download <name>". "Save file" in a file's preview reads the bytes itself and needed nothing.
- **`window.open`** on one of T3's assets (a link followed with Ctrl or Cmd in a rendered document)
  opens the file in its own tab on the extension's address (`cupolaOpenFile`).

`tests/browser/attach-assets.spec.ts` attaches a picture and a text file, sends them, loads a
Project's icon and has the computer refuse a script named a picture, against a real host.
`tests/browser/followups.spec.ts` saves a sent file with Download and with Save file (the download
manager's file is the file's bytes), opens it in its own tab, and reads the refusal's notice.

**Not served yet:** T3's thread snapshot pages over HTTP (`/api/orchestration/…`; the app falls
back to its socket). A link with `download` that a person clicks themselves (rather than one T3's
code clicks) is not routed through `cupolaDownload`; upstream renders none for a file from the
computer today.

### Call log and link state (tests and diagnostics)

`chrome.runtime.sendMessage("cupola.call-log")` returns `[{ kind, name, count, outcome, firstAtMs }]`:
every RPC tag (commands by their type) and side channel tabs have used since the worker started, with
whether T3 answered (a success, or a stream that sent items) or it was refused.
`chrome.runtime.sendMessage("cupola.link-state")` returns `{ paired, phase, socketsConnected }`. Both
are answered only to Cupola's own pages.

## When the computer is not there

- **`open` waits.** The worker opens the T3 socket only once the computer is connected. If that
  takes longer than 8 s it sends `{ t: "close", code: 1013 }` and the tab's reconnect logic tries
  again.
- **The computer goes away.** The sealed connection's T3 sockets end with it; the worker closes
  every session (code 1012) and upstream shows the computer as reconnecting, then opens new
  sessions, which wait as above.
- **A tab opened while the computer is away** starts from the kept descriptor and sign-in answer and
  shows the computer as reconnecting; the new tab page and the pairing page say what to run
  (`tests/browser/computer-away.spec.ts`). They say it at once: after an attempt to reach the
  computer has failed, a call is refused immediately instead of after the connection's 12 s wait
  (`host/connection.ts` `#connected`; 124 ms against 12.5 s measured on the new tab), while the
  connection keeps trying and the first success ends it.
- **Nothing is paired, or the computer refuses this browser for good.** The tab is sent to the
  pairing page, which says why and what to do.

## When the worker restarts

Chrome stops an idle extension service worker and starts it again on the next event. The port
disconnects, `PortSocket` reports a close, upstream's `EnvironmentSupervisor` opens a new session
and `chrome.runtime.connect` starts the worker, which reconnects the sealed channel from the saved
pairing. Side-channel requests in flight fail as a dropped connection fails `fetch` (a `TypeError`),
which upstream's callers retry. Not measured against the TypeScript host yet.

## Content security policy

The manifest sets one policy, `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`: Chrome's
Manifest V3 default plus WebAssembly. Upstream's syntax highlighter compiles WebAssembly for any
fenced code block; under the default policy that fails, upstream takes the failure for a stale
chunk, and the tab reloads every few seconds without end (measured by CHROME-A2). With the policy a
chat with code blocks renders highlighted and the tab does not navigate for 15 s
(measured by the Rust-host suite this replaced; `tests/browser/t3-host.spec.ts` renders a code block the same way). `build/checkOutput.ts` fails the build if the manifest's policy
is anything but exactly that string, a page has inline script or an inline handler, or a script
comes from another origin.

| Problem | Fix |
| --- | --- |
| Upstream's `index.html` has two inline `<script>`s: the boot script that paints the saved theme before React mounts, and (since T3 Code v0.1.10) one that titles T3's desktop window from `window.desktopBridge`. Inline script does not run on an extension page. | `build/plugins.ts` moves the boot script, unchanged, to `boot-theme.js`, loaded by a blocking classic `<script src>` in the same place, and leaves the desktop one out (no `desktopBridge` here; the title is Cupola's). A third inline script fails the build. |

Not exercised, and likely to need attention in later units:

- Other WebAssembly (the terminal's `ghostty-vt.wasm`, PDF.js decoders, `sql.js`, `heic-to`) is
  allowed by the same keyword but has not been run here.
- Upstream's inline `<style>` block is allowed (the default policy does not restrict styles).
- Workers are built as packaged files (`worker: { format: "es" }`); a dependency that starts a
  worker from a `blob:` URL would be blocked.
