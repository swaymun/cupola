# Cupola for Chrome

A Manifest V3 extension whose pages are T3 Code's web app (MIT), built from the one upstream copy in
`clients/t3/upstream/apps/web` and talking to Cupola Host on this computer through one sealed
connection held by the extension's service worker. Each tab's T3 session is a `t3.socket` inside
that connection (docs/protocol/RPC.md, "T3 socket"): the tab speaks T3's own protocol to T3 in the
host, and the worker only carries it. See `extension/SEAM.md` for how the app is built and where it
is cut, and `extension/CONTROL.md` for what Cupola's own pages ask the worker.

Run these on a Linux box, never on the MacBook.

```sh
./check.sh             # clients/t3 installed, frozen install, typecheck, unit tests, brand check, the link's and the page engine's own checks
./check.sh --browser   # the same, then build and every browser test against a throwaway host
bun run build          # dist/extension (unpacked), dist/cupola-chrome.zip and its SHA-256; gitignored
bash scripts/store-build.sh   # the Chrome Web Store upload: .local/release/chrome-store/cupola-<version>.zip, no "key", load-checked
bash scripts/store-images.sh  # the Store's screenshots and promo tile into distribution/chrome-store/images/
```

The Store listing, privacy policy, images and the extension ID plan are in
`distribution/chrome-store/` (`listing.md`, `privacy.md`, `images/`, `ID-PLAN.md`). The owner
uploads by hand; nothing here signs in or uploads. `tests/browser/store-zip.spec.ts` (part of
`test:browser`) checks that the Store zip is the build without `key` and loads unpacked.

`bun run build` needs `clients/t3` installed (`bash clients/t3/check.sh --only install`; `check.sh`
does it).

The browser tests start a throwaway Cupola host: Cupola's TypeScript entry
(`clients/t3/cupola/server/src/main.ts`) with T3's server inside, `CUPOLA_T3_SOCKET=1`, a temporary
home and data directory, loopback only, T3's telemetry off, no provider program on its PATH and a stub
release feed on loopback (`CUPOLA_UPDATE_URL`; it names nothing newer, so no test asks the public feed)
(`tests/browser/tsHost.ts`). The chat agent is T3's own replay agent: recorded turns, no model.
A test browser cannot reach port 3777 on this computer: a computer that runs Cupola answers there, the
pairing page asks it first, and Cupola.app would show its owner an "Allow" alert for the test's profile.
Every launch passes `extensionArgs()` (`tests/browser/extension.ts`, a Chromium host rule), and
`tests/browser/first-run.spec.ts`'s stand-in for that port listens on a free port the rule maps 3777 to.
`scripts/check-browser-launch.ts` (part of `bun run check`) fails on a launch without the rule.
`tests/browser/pair-command.spec.ts` connects with the page's command and Cupola's real CLI
(`cupola allow`), a reload replacing the code; captures and the terminal log go to
`.local/evidence/EXT-PAIR-COMMAND/ui/`. Its second test is Settings → About → This computer: name, address,
port, version and connection, Forget this computer and Pair again through the pairing page back to
connected, and the section's reason with Start Cupola once the computer stops; captures go to
`.local/evidence/W18-CHROME-THIS-COMPUTER/ui/`. `tests/browser/t3-host.spec.ts` is the whole product in one run: pair, the app lists the Project, the
new tab starts a chat that streams its reply, a second message from T3's composer, the right panel
(T3's surfaces and Cupola's Computer, no browser), the files panel, the Computer panel, recent chats
and a chat's address, nothing outside loopback, forget. Captures go to
`.local/evidence/EXT-T3-UI/ui/`. `tests/browser/computer-live.spec.ts` watches and controls a real window
(Linux only, with `CUPOLA_TEST_COMPUTER_PYTHON`: Xvfb, a throwaway xterm and the Python computer helper; its
header says how to run it): the live picture, a click and typing that reach the window with control on,
and the computer's reason when it allows viewing only; clips go to
`.local/evidence/W18-CHROME-WATCH-COMPUTER/`. `tests/browser/polish.spec.ts` covers the new tab's recent chats and
composer on T3's data, what Chrome hides from T3's app, Import chats from T3 Code and the "Moving your
chats…" banner; captures go to `.local/evidence/EXT-POLISH/ui/`. `tests/browser/t3-first-run.spec.ts`
is first run with T3 Code's history on the computer: a `~/.t3` made by T3's own server and test
provider, the welcome page and the empty chat list offering "Import N chats from T3 Code", the import's
progress and the filled list, a message that continues an imported chat's agent session, and a second
run that offers only the newer chat; captures go to `.local/evidence/EXT-FIRST-RUN/ui/`.
`tests/browser/chat-flows.spec.ts` is what a chat asks of a person: an approval approved (signed by
this browser, as the computer requires) and one declined, a question answered, a run stopped and a
command typed in the terminal panel; `tests/browser/entry-points.spec.ts` is the toolbar button and
the address bar keyword, before and after pairing; `tests/browser/computer-away.spec.ts` stops the
computer's Cupola and opens the app, the new tab and the pairing page; captures of the three go to
`.local/evidence/EXT-BUGHUNT/ui/`.
`tests/browser/first-tab-offline.spec.ts` is the app with the computer quiet and nothing kept to start
it from: the first tab after pairing, and a tab after the computer dropped before T3 saved its Projects,
say "Cupola isn't running on this computer." with Start Cupola, never T3's error page or "No projects
yet", and start the app by themselves when the same computer answers again; captures go to
`.local/evidence/W18-CHROME-FIRST-TAB-OFFLINE/ui/`.
`tests/browser/voice-input.spec.ts` is T3's voice input: Settings → Voice → Transcribe with this computer,
T3's "Whisper Base English" model taken from a Hugging Face cache in the host's home (fetched once per machine
into `~/.cache/cupola-speech-fixture` and checked against the SHA-256 T3 pins), and the composer's microphone
recording Chromium's fake microphone playing `tests/browser/fixtures/dictation.wav` until the transcript lands
in the draft; captures go to `.local/evidence/W18-VOICE-CHROME/ui/`.
`tests/browser/attach-assets.spec.ts` is files between a tab and the computer: a picture and a text file
attached in a chat upload (in chunks, through the worker) and show, a Project's icon loads, the computer
refuses a script named a picture, and Settings → About and the computer's name are Cupola's; captures go
to `.local/evidence/EXT-ATTACH-ASSETS/ui/`.
`tests/browser/followups.spec.ts` is a sent file saved with Download and with Save file through the browser's
download manager and opened in its own tab, the computer's reason for refusing an upload shown as a notice,
the computer's name following a rename on the computer without pairing again, the throwaway host's stub
release feed, and a chat's own Show choice kept through a host restart; captures and what each download was
go to `.local/evidence/HOST-EXT-FOLLOWUPS/ui/` (`CUPOLA_CAPTURE_PREFIX=before` names a run on the build
without a change).
`tests/browser/update-page.spec.ts` is the extension's own updates and version skew: an update opens one
"Cupola updated" tab while first install and a same-version reload open none, and a copy of the
extension newer or older than a throwaway host shows "Update Cupola on your computer" or "Update Cupola in
Chrome" with Restart to update; captures go to `.local/evidence/EXT-UPDATE-PAGE/ui/`.

## Using it

1. `chrome://extensions`, Developer mode, Load unpacked, choose `dist/extension`.
2. Click the Cupola toolbar button. With nothing paired it opens the pairing page.
3. The page shows one command, `cupola allow 123 456`. Copy it and run it in a terminal on the
   computer; the page turns to Connected by itself, and the terminal names this browser and its key
   fingerprint, the same as the page shows. Reloading the page makes a new code. On a Mac with
   Cupola.app, choose Allow in the alert instead. A computer with an older Cupola asks for the link
   `cupola pair` prints, as before.
4. "Open Cupola". The new tab page and the address bar keyword `c` start chats too.

Cupola Host must be running on the same computer as Chrome (`127.0.0.1:3777`; the pairing page has
a field for another port) and serve the T3 socket.

More computers: Settings → Connections → Other computers → Add a computer pairs another Cupola, by
the link `cupola pair` shows there (dialed at the https address it names) or by another port on this
computer. Their Projects and chats join T3's own chat list as saved environments, each chat naming
its computer, and New thread picks the computer; each computer connects and fails on its own
(`tests/browser/multi-computer.spec.ts`, captures in `.local/evidence/W18-CHROME-MULTI-COMPUTER/ui/`).
Cupola's relay is not dialed yet.

## Permissions

| Manifest entry | Why |
| --- | --- |
| `storage` | The saved pairing (address, host key pin, device id, session) and the computer's last descriptor in `chrome.storage.local`; a start counter in `chrome.storage.session`. The device key itself is a non-extractable key in IndexedDB. |
| `tabs` | The toolbar button finds an open Cupola tab by its address; a tab with no computer to show is sent to the pairing page; the address bar keyword opens a chat in the current tab. |
| `search` | Return on the new tab page searches with the browser's default search engine. |
| `host_permissions: http://127.0.0.1/*` | The pairing requests to Cupola Host on this computer (any port). Nothing else is requested from the network. |
| `optional_host_permissions: https://*/*` | Asked only when a person adds another computer by its pairing link, and only for the address that link names (`chrome.permissions.request`), so the worker can reach it. |
| `omnibox` keyword `c`, `chrome_url_overrides.newtab` | The address bar keyword and the new tab page. |
| `content_security_policy` | Chrome's default plus `'wasm-unsafe-eval'`, for the syntax highlighter (see SEAM.md). |

| Path | What |
| --- | --- |
| `extension/manifest.json` | Extension name, version and permissions. |
| `extension/src/app/` | What runs inside T3's app page: the prelude (the link's socket and fetch, Cupola's registrations), the Computer surface, the Import chats from T3 Code settings section, and the stand-ins for upstream modules, listed with what each hides in `standIns.ts` (SEAM.md, "What Cupola hides in Chrome"). |
| `extension/src/seam/` | The tab's side of the ports: a port-backed socket and fetch, and the message shapes. |
| `extension/src/worker/` | The service worker: the control interface, the address bar keyword. |
| `extension/src/worker/host/` | Pairing, the sealed connection and its reconnects, the T3 socket (`t3Socket.ts`), a tab's session over it (`tunnel.ts`), the side channels and Cupola's own pages' calls to T3 (`sideChannels.ts`, `newChat.ts`), files and attachment uploads through the computer (`t3Files.ts`; `../computerFiles.ts` answers the extension's `/computer-file/` addresses), the upgrade's progress and the T3 Code import (`upgrade.ts`). |
| `extension/src/pages/` | Cupola's own pages: pairing, the new tab and "Cupola updated" (`updated/`, its notes in `updated/notes.json`), styled with upstream's components; the "Moving your chats…" banner both the new tab and app tabs show. |
| `extension/brand/` | Cupola's icons and web manifest, copied over upstream's public files. |
| `extension/build/` | Build script, Vite plugins and the check on the built files. |
| `link/` | Device key, pairing transcripts, host proof and the sealed channel's cryptography (a workspace member). |
| `tests/browser/` | Playwright runs against the unpacked extension and a throwaway host. |
| `scripts/check-brand.ts` | Only "Cupola" is visible: Cupola's sources and the built files. |
| `scripts/refused-ui-audit.ts` | Every T3 call the host refuses to a browser is named in SEAM.md's refused-call table (hidden or never shown); `--list` names the T3 files that send each. |

## Checks

```sh
clients/chrome/check.sh            # typecheck and tests, headless
clients/chrome/check.sh --browser  # also Chromium if missing, `bun run build`, `bun run test:browser` (not part of land)
```

`check.sh` installs its pinned bun (version and SHA-256 in the script) under `~/.cache/cupola-chrome/` when
missing, and `clients/t3` with its pinned Node and pnpm (`clients/t3/check.sh --only install`). It runs
`bun install --frozen-lockfile` and `bun run check` at the workspace root, then the `check.sh` of each
immediate subdirectory that has one, and stops at the first failure, naming the directory. `drive/` is
self-contained (its own lockfile). `link/` is a workspace member that keeps its `check.sh`: its two
typechecks, bun tests and headless Chromium run are not in the root `check` script, and the file stays the
one definition of the link's check, runnable alone.

Run it on a Boat box (`scripts/vms/boat fork NAME`, then `scripts/vms/boat ssh NAME bash clients/chrome/check.sh`),
not on the MacBook. `scripts/ci-changes` selects the `chrome` group for any change here and nothing else (Markdown
also selects `docs`); `scripts/land` runs the group on a disposable Boat box and exits 75 when Boat is unavailable.
