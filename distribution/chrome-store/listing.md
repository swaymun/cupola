# Cupola: Chrome Web Store listing

Everything the Developer Dashboard asks for, in the order it asks. Paste each block as is. Nothing
here has been uploaded or submitted; the owner does that by hand (Chrome blocks automation on the
dashboard).

- Upload: `.local/release/chrome-store/cupola-<version>.zip`, made by
  `WONDER_BUILD_VERSION=<version> bash clients/chrome/scripts/store-build.sh` with the version of
  the host release it ships with (Cupola in Chrome expects a computer at its own version; the
  script refuses a build without it). The zip is the built extension without the manifest's `key`,
  which the Store refuses; its SHA-256 is next to it in `cupola-<version>.zip.sha256`.
- Images: `distribution/chrome-store/images/` (sizes in [images/README.md](images/README.md)).
- Privacy policy: [privacy.md](privacy.md). `site/build.sh` renders it as
  `https://getcupola.app/chrome-privacy`; it is live once the owner deploys the site (see "Privacy practices").
- After the first upload: [ID-PLAN.md](ID-PLAN.md).

## Store listing tab

**Name** (from the manifest; the Store reads it from the zip)

```
Cupola
```

**Summary** (132 characters at most; the Store takes it from the manifest's `description`, which
this kit set to exactly this text, 117 characters)

```
Chat with the agents on your computer from any Chrome tab. Pairs with Cupola on your computer; your chats stay there.
```

**Description**

```
Cupola puts the agents running on your computer into Chrome. Start a chat from the new tab page or by typing "c" and your request in the address bar, follow the agent's reply as it streams in, and pick up any earlier chat from your recent chats.

What you need
Cupola on your computer. This extension is a window onto it: the agents, your Projects, your files and your chats all live on that computer, and the extension shows them. Install Cupola on the computer first, then click the Cupola button in Chrome. The pairing page walks you through linking the two: it shows one command with an 8-character code to run in a terminal on the computer (with Cupola.app on a Mac, you click Allow there instead).

What it does
- Chats: start a chat with any agent your computer offers, choose how much it may do without asking, and answer its questions and approval requests as they come.
- Projects: see each Project's chats, files and changes beside the conversation.
- New tab: your recent chats and a box to start a new one. Pressing Return on a plain search runs it with your browser's search engine.
- Address bar: type "c", a space and your request to start a chat; matching recent chats appear as suggestions.
- Computer panel: see which of your computer's windows and screens Cupola can show.

Privacy
Cupola talks only to the computer you paired, at 127.0.0.1 on that same computer, over an encrypted, authenticated connection. It has no account, no server of its own, no ads and no analytics, and it sells nothing. Details: the privacy policy linked on this page.
```

**Category**: Productivity → Developer Tools (the agents it reaches are coding agents; Workflow &
Planning is the alternative if the owner prefers).

**Language**: English (United States).

**Graphic assets**

| Field | File | Size |
| --- | --- | --- |
| Store icon | `images/icon-128.png` (the manifest's `icons/icon-128.png`, unchanged) | 128×128 |
| Screenshots, in this order | `images/screenshot-1-chat-and-diff.png`, `images/screenshot-2-chat.png`, `images/screenshot-3-newtab.png`, `images/screenshot-4-pairing.png` | 1280×800 each |
| Small promo tile | `images/promo-small-440x280.png` | 440×280 |
| Marquee promo tile | none (optional) | |

**Official URL / Homepage URL**: `https://getcupola.app` once the site serves a page for the
extension (owner decision; leave empty until then). **Support URL**: the same site's support page,
or empty.

**Mature content**: No.

## Privacy practices tab

**Single purpose**

```
Cupola lets you use the agents running on your own computer from Chrome: it pairs with Cupola on that computer and shows its chats and Projects in Chrome's tabs, new tab page and address bar.
```

**Permission justification** (one box per permission the dashboard lists)

`storage`

```
Keeps this browser's pairing with your computer (the computer's local address, its key fingerprint, this browser's device id and the current session) and the computer's last description, so Cupola reconnects without pairing again and an open tab can show "reconnecting" while the computer is away. Everything stays in this browser's extension storage.
```

`tabs`

```
The toolbar button finds an already open Cupola tab and switches to it instead of opening another; a Cupola tab that has no paired computer to show is sent to the pairing page; the address bar keyword opens the chat you started in the current tab. Cupola reads only the addresses of its own tabs and does not read or change other pages.
```

`search`

```
Cupola replaces the new tab page. When you type in its box and press Return on a search rather than a chat, Cupola hands the text to Chrome's search API so it runs with your own default search engine, as Chrome's normal new tab page would.
```

Host permission `http://127.0.0.1/*`

```
Cupola on your computer listens on 127.0.0.1 (port 3777 unless you choose another). The extension uses this address to check that it is running, to pair, and to hold the encrypted connection that carries your chats. It requests no other site; no other host permission is asked for.
```

New tab override (`chrome_url_overrides.newtab`)

```
The new tab page shows your recent chats and a box to start a new chat with your computer's agents; Return on a plain search runs it with your default search engine. Like Chrome's own new tab it links to Gmail, Google Images and Google's apps.
```

Omnibox keyword `c`

```
Typing "c", a space and a request in the address bar starts a chat with that request; matching recent chats are offered as suggestions. The keyword only acts on what you type after "c".
```

**Are you using remote code?** No.

```
No. Every script, style sheet and WebAssembly module Cupola runs is inside the uploaded package. The extension's content security policy is script-src 'self' 'wasm-unsafe-eval'; object-src 'self' ('wasm-unsafe-eval' is for the bundled syntax highlighter's WebAssembly file). Cupola does not load scripts from any server, does not use eval or new Function, and does not run code it receives from the computer: what the computer sends is data (chat messages, files, Project state) that the bundled pages display.
```

**Data usage**

Chrome's definition: data is collected when it leaves the browser to the developer or anyone
else. Cupola's data leaves the browser only to the computer the user paired, which the user owns
and runs; the developer never receives any of it. The boxes below declare what that connection
carries, which is the conservative reading. (Owner decision: if the owner reads "collect" as
"the developer receives", every box can be left unchecked. Either way, the three certifications
are true.)

| Category | Check | Why |
| --- | --- | --- |
| Personally identifiable information | No | Cupola has no account and reads nothing from the Chrome profile or Google account. |
| Health information | No | |
| Financial and payment information | No | |
| Authentication information | Yes | The pairing session and device key prove this browser to the paired computer; they stay in the browser and are used only on the connection to that computer. |
| Personal communications | Yes | What you write to agents, and their replies, travel between Chrome and your computer. |
| Location | No | |
| Web history | No | Cupola reads only its own tabs' addresses and keeps no history. |
| User activity | No | No clicks, keystrokes or browsing are recorded; text typed after the `c` keyword is a chat message (above). |
| Website content | Yes | Files, diffs and screens from your computer are shown in Cupola's pages. |

Certifications (check all three):

- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

**Privacy policy URL**

```
https://getcupola.app/chrome-privacy
```

(`site/build.sh` renders [privacy.md](privacy.md) there. Before deploying, set its "Effective" line to
the deploy date; deploying the site is the owner's action, not part of this kit.)

## Distribution tab

- Visibility: owner decision. Unlisted is the safe first step (only people with the link can
  install it) while the host release that trusts the Store ID is not out yet; see ID-PLAN.md.
- Regions: all.

## Notes for the reviewer field (optional, "Test instructions")

```
Cupola needs Cupola on the reviewer's computer, which the extension pairs with over 127.0.0.1. Without it the extension opens a page that says "Cupola needs Cupola Host on this computer" and how to install it; nothing else is reachable and no request leaves 127.0.0.1.
```
